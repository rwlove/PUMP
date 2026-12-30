#!/usr/bin/env python3
"""Fallback ONNX -> TFLite converter: python convert_tflite.py in.onnx out.tflite

Same chain train.py uses (onnx -> onnx_tf SavedModel -> TFLiteConverter), but
standalone, so run.sh can retry a failed export without retraining. train.py
always writes the .onnx before it attempts the conversion, so a failure there
never loses the trained model.
"""
import sys
import tempfile
from pathlib import Path

import onnx
import tensorflow as tf
from onnx_tf.backend import prepare


def main(src, dst):
    rep = prepare(onnx.load(src), device="CPU")
    with tempfile.TemporaryDirectory() as tmp:
        sm = str(Path(tmp) / "saved_model")
        rep.export_graph(sm)
        Path(dst).write_bytes(tf.lite.TFLiteConverter.from_saved_model(sm).convert())
    print(f"wrote {dst}")


if __name__ == "__main__":
    main(*sys.argv[1:3])
