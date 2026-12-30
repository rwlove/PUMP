#!/usr/bin/env python3
"""Evaluate the exported pump.tflite / pump.onnx independently of train.py.

train.py reports metrics for the in-memory PyTorch model. This checks the files
that actually ship: it runs the .tflite (the same LiteRT runtime family
wyoming-openwakeword uses) and the .onnx on identical inputs, asserts they agree
(catches a bad onnx->tf->tflite conversion), and tabulates, per threshold:

  recall        fraction of held-out synthetic "pump" clips whose best window
                score reaches the threshold
  adv_fp_rate   same, for held-out adversarial-negative clips (bump, jump, ...)
  fp_per_hour   threshold crossings on the ~11.3 h validation set, counting one
                trigger per 2 s refractory period (how a detector behaves live)

Writes eval_summary.json and eval_summary.txt into --out.
"""
import argparse
import json
from pathlib import Path

import numpy as np

STEP_S = 0.08          # one feature frame = 80 ms
VAL_HOURS = 11.3       # train.py's hardcoded duration of validation_set_features.npy
REFRACTORY = int(2.0 / STEP_S)
THRESHOLDS = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]


def windows(feats, n):
    """(frames, 96) -> (frames-n+1, n, 96) sliding windows, stride 1."""
    idx = np.arange(0, feats.shape[0] - n + 1)[:, None] + np.arange(n)[None, :]
    return feats[idx]


class Tflite:
    def __init__(self, path):
        import ai_edge_litert.interpreter as lit
        self.it = lit.Interpreter(model_path=str(path))
        self.it.allocate_tensors()
        self.inp = self.it.get_input_details()[0]
        self.out = self.it.get_output_details()[0]

    def __call__(self, x, batch=2048):
        res = []
        for i in range(0, len(x), batch):
            xb = np.ascontiguousarray(x[i:i + batch], dtype=np.float32)
            self.it.resize_tensor_input(self.inp["index"], list(xb.shape))
            self.it.allocate_tensors()
            self.it.set_tensor(self.inp["index"], xb)
            self.it.invoke()
            res.append(self.it.get_tensor(self.out["index"]).reshape(len(xb)).copy())
        return np.concatenate(res)


class Onnx:
    """The exported onnx has a fixed batch of 1, so score one window per call."""

    def __init__(self, path):
        import onnxruntime as ort
        self.s = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
        self.name = self.s.get_inputs()[0].name

    def __call__(self, x):
        return np.array([self.s.run(None, {self.name: w[None].astype(np.float32)})[0].reshape(-1)[0] for w in x])


def clip_scores(model, clips, n):
    """Best window score for each clip of shape (frames, 96)."""
    return np.array([model(windows(c, n)).max() for c in clips])


def triggers(scores, thr):
    """Count rising crossings, suppressing re-triggers within the refractory period."""
    hits = np.flatnonzero(scores >= thr)
    count, last = 0, -10**9
    for h in hits:
        if h - last >= REFRACTORY:
            count += 1
        last = h
    return count


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model-dir", type=Path, required=True, help="dir holding pump.tflite / pump.onnx")
    ap.add_argument("--feature-dir", type=Path, required=True, help="train dir: <name>/positive_features_test.npy etc.")
    ap.add_argument("--val-features", type=Path, required=True)
    ap.add_argument("--name", default="pump")
    ap.add_argument("--out", type=Path, required=True)
    a = ap.parse_args()

    tfl = Tflite(a.model_dir / f"{a.name}.tflite")
    onx = Onnx(a.model_dir / f"{a.name}.onnx")
    n = tfl.inp["shape"][1]
    print(f"tflite input {tfl.inp['shape']} -> output {tfl.out['shape']}; window = {n} frames")

    pos = np.load(a.feature_dir / a.name / "positive_features_test.npy")
    neg = np.load(a.feature_dir / a.name / "negative_features_test.npy")
    val = np.load(a.val_features)

    # 1. tflite vs onnx agreement on real windows
    probe = windows(val, n)[:: max(1, (len(val) - n) // 3000)][:3000]
    d = np.abs(tfl(probe) - onx(probe))
    agree = {"windows": int(len(probe)), "max_abs_diff": float(d.max()), "mean_abs_diff": float(d.mean())}
    assert d.max() < 1e-3, f"tflite and onnx disagree: {agree}"

    # 2. recall + adversarial acceptance on held-out synthetic clips
    ps = clip_scores(tfl, pos, n)
    ns = clip_scores(tfl, neg, n)

    # 3. false triggers per hour on the validation set (every window, stride 1)
    vs = tfl(windows(val, n))
    hours = VAL_HOURS * len(vs) / (len(val) - n + 1)

    rows = []
    for t in THRESHOLDS:
        rows.append({
            "threshold": t,
            "recall": float((ps >= t).mean()),
            "adv_negative_accept": float((ns >= t).mean()),
            "fp_per_hour": triggers(vs, t) / hours,
        })

    summary = {"model": f"{a.name}.tflite", "tflite_vs_onnx": agree,
               "n_positive_clips": len(pos), "n_adv_negative_clips": len(neg),
               "validation_hours": hours, "rows": rows}
    a.out.mkdir(parents=True, exist_ok=True)
    (a.out / "eval_summary.json").write_text(json.dumps(summary, indent=2))
    lines = [f"{a.name}.tflite   tflite-vs-onnx max |diff| = {agree['max_abs_diff']:.2e}",
             f"positives={len(pos)} adversarial negatives={len(neg)} validation={hours:.1f} h",
             "", "threshold  recall  adv_neg_accept  false_triggers/hour"]
    lines += [f"{r['threshold']:>9.2f}  {r['recall']:>6.3f}  {r['adv_negative_accept']:>14.3f}  {r['fp_per_hour']:>19.2f}" for r in rows]
    (a.out / "eval_summary.txt").write_text("\n".join(lines) + "\n")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
