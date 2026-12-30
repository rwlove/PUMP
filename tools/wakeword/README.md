# "pump" wake word: openWakeWord training recipe

Reproducible CPU-only training of a custom [openWakeWord](https://github.com/dscripka/openWakeWord)
model for the wake word **"pump"**, for the gym kiosk. The deliverable is
`out/pump.tflite` (plus `out/pump.onnx`), loaded by
[wyoming-openwakeword](https://github.com/rhasspy/wyoming-openwakeword) 2.1.0,
which globs `*.tflite` in its `--custom-model-dir` and names the wake word after
the **file stem**. The file must be called `pump.tflite`.

No model is committed. `out/` is gitignored; the model is a build artifact of this recipe.

## What it does

| Stage | Tool | Output |
|---|---|---|
| Positives | piper-sample-generator, `en_US-libritts_r-medium` voice (many speakers, 3 speeds, noise variation) | 25,000 synthetic "pump" clips (+2,500 held out) |
| Hard negatives | openWakeWord phoneme-overlap generator **plus** the hand-picked list in `pump.yml` (bump, jump, dump, thump, plump, pumped, pumpkin, pomp, pub, pup, bum, pop, up, "pump it up", pumping, lump, stump; 60 renderings each) | 25,000 adversarial clips (+2,500 held out) |
| Augmentation | MIT room impulse responses, AudioSet + FMA music/noise backgrounds | feature arrays (`positive_features_*.npy`, ...) |
| Training | `openwakeword/train.py --train_model`: 50,000 steps + two refinement passes, ACAV100M (~2,000 h) pre-computed negative features, auto-raised negative weight, checkpoint averaging | `pump.onnx` |
| Export | `train.py --convert_to_tflite` (ONNX -> TF -> TFLite); standalone fallback `convert_tflite.py` | `pump.tflite` |
| Evaluation | `eval_tflite.py`: runs the exported files themselves, checks tflite == onnx, tabulates recall / adversarial acceptance / false triggers per hour per threshold | `eval_summary.txt/.json` |

Files here:

- `Containerfile`: x86-64 image, Python 3.10, every dependency and source commit pinned. `pip-freeze.txt` is the resolved set as built (reference only).
- `pump.yml`: the training config (schema of `openwakeword/examples/custom_model.yml` at the pinned commit).
- `run.sh`: downloads, the three stages, collection, evaluation.
- `prep_data.py`, `prepare_config.py`, `eval_tflite.py`, `convert_tflite.py`: helpers that run inside the container.

## Requirements

- x86-64 Linux with rootless `podman`. CPU only; the GPU fleet is not involved.
  (The old TF 2.8.1 / onnx_tf 1.10 / piper-phonemize pins used by the export path
  do not exist for arm64 or Python > 3.10, hence a dedicated image.)
- **RAM:** ~8 GB peak during the training stage (measured 7.9 GB: the 11.3 h
  false-positive validation set is expanded to ~3 GB of sliding windows, plus
  4 dataloader workers). Keep >= 10 GB free; close browsers and IDEs.
- **Disk** (cache dir, default `~/.cache/pump-wakeword`, override with
  `PUMP_WAKEWORD_CACHE`): ~22 GB, plus the 3.7 GB image.

  | Item | Size |
  |---|---|
  | ACAV100M features (`openwakeword_features_ACAV100M_2000_hrs_16bit.npy`) | 17.3 GB |
  | Generated clips + features (`train/`) | ~3 GB |
  | AudioSet balanced-train, 3 shards decoded to 16 kHz wav (the ~690 MB parquet per shard is deleted after decode) | ~0.5 GB |
  | FMA-small, 480 clips (4 h of music) | ~0.5 GB |
  | Piper voice model, validation features, MIT RIRs | 0.4 GB |

- Network for the first run. All downloads resume and are size-checked, so an
  interrupted run can simply be restarted.

## Run it

```sh
tools/wakeword/run.sh               # full run
SMOKE=1 tools/wakeword/run.sh       # ~6 min plumbing check: 50 clips, 300 steps, no 17 GB download
```

The image is built on first use (`podman build`, ~5-10 min, 3.7 GB). Each stage is
logged to `out/train_<stage>.log`. Re-running resumes: downloads continue, clip
generation tops up to the target count, existing feature files are skipped.

**Expected wall-clock on 8 cores** (TTS and augmentation rates are measured on
this machine; training time is an estimate because the smoke run uses a small
feature file):

| Stage | Estimate |
|---|---|
| Downloads (~19 GB; speed of your link) | 10-40 min |
| Generate clips (positives ~40/s, hard negatives ~20/s, 55k clips) | ~35-45 min |
| Augment + features (~49/s, 55k clips) | ~20-40 min |
| Train (50k + 5k + 5k steps, ~60 validation passes) | 0.5-1.5 h |
| Export + eval | ~5 min |
| **Total** | **~2-3.5 h** |

It is single-run and unattended; do not run other heavy jobs alongside it.

### Outputs (`tools/wakeword/out/`, gitignored)

- `pump.tflite`, `pump.onnx`: the model.
- `eval_summary.txt` / `.json`: per-threshold recall, adversarial acceptance, false triggers per hour.
- `train_summary.txt`: train.py's own final accuracy / recall / false positives per hour.
- `train_generate.log`, `train_augment.log`, `train_train.log`.

## Acceptance

Targets: **false accepts <= 0.2 per hour** and **recall >= 0.7**, at the threshold
you will deploy. Read the table in `eval_summary.txt` and find the row that meets both:

```
threshold  recall  adv_neg_accept  false_triggers/hour
     0.60   0.8xx           0.0xx                 0.xx
```

- `recall` is measured on held-out *synthetic* "pump" clips; real microphones in a
  real room will be worse. Treat 0.7 here as a floor, not a promise.
- `adv_neg_accept` is the share of held-out bump/jump/dump/... clips that trigger.
- `fp_per_hour` is on the ~11.3 h validation set of speech, noise and music (one trigger per 2 s).
  It contains no gym-specific audio, so expect real-world false triggers to differ.
- `tflite-vs-onnx max |diff|` must be tiny (~1e-6). If not, the conversion is broken; do not deploy.

If no threshold meets both targets, do not ship it. Levers, in order: raise
`max_negative_weight` and `steps`, set `layer_size: 64`, add more entries to
`custom_negative_phrases`, set `augmentation_rounds: 2`. Then `run.sh clean-scratch` and re-run.

## Deploying the model

wyoming-openwakeword runs as a sidecar in the pump pod, with its own threshold:

1. Make `pump.tflite` available to the sidecar as a file in a directory, for example a
   ConfigMap `binaryData` entry (the model is ~200 KB, well under the 1 MiB limit)
   mounted at `/custom`, or baked into a small image.
2. Start the sidecar with `--custom-model-dir /custom --threshold 0.6` (and its usual
   `--uri`). The wake word is advertised as `pump`, from the file stem. Check
   `--help` of the pinned 2.1.0 image for `--trigger-level` and `--preload-model`.
3. Confirm the sidecar lists `pump` in its Wyoming `info` and that a spoken "pump" fires it.

The model takes 16 frames x 96 features in, one score out: the same I/O signature as
the stock openWakeWord models, so no runtime changes are needed.

### Tuning the threshold

Start at **0.6**. The sidecar's threshold is independent of the one used while
evaluating, so use the `eval_summary.txt` table as the map:

- Wakes on things other than "pump" (gym music, "bump", plates dropping): raise in 0.05-0.1 steps.
  `fp_per_hour` falls and recall falls with it.
- Misses real "pump": lower in 0.05 steps, but only while the false-trigger rate stays tolerable.
- Change one thing at a time and observe over a few real sessions; the validation set is
  not the gym.

## The single-syllable caveat

"pump" is one syllable, four phonemes (P-AH-M-P), roughly 300-400 ms of speech. Typical
openWakeWord words ("hey jarvis") are 3-5 syllables and give the network far more evidence.
Here that means:

- **False accepts are the main risk.** Anything with an "uh" vowel between plosives can
  look close: bump, dump, jump, pop, pub, a plate or dumbbell clank, a cough, music with a
  kick/vowel pattern. The recipe leans against this (1,000+ hand-picked confusable clips,
  adversarial negatives at 3x the upstream per-batch share, negative weight ceiling doubled), but the numbers above are
  measured on synthetic and generic audio, not the room.
- **Everyone else in the gym is a trigger source.** People say "pump" in conversation.
  This is a property of the word, not a tuning problem; a longer or rarer phrase ("hey pump") would
  be far more robust if false triggers in practice are a problem. Changing it is a one-line
  edit of `target_phrase` and `model_name` in `pump.yml` (and the file stem on deploy).
- Real-voice recall is the second unknown. If it is poor, the next step is a handful of
  real recordings of the actual users through the kiosk microphone as positive test data.

## Cleaning up

```sh
tools/wakeword/run.sh clean-scratch   # generated clips + features + smoke data; keeps the downloads (~18 GB left)
tools/wakeword/run.sh clean-all       # the whole cache dir (~22 GB); the next run re-downloads everything
podman rmi pump-wakeword-train        # the 3.7 GB image
```

`out/pump.tflite` and `out/pump.onnx` are kept by both clean commands (they live in the repo
checkout, not the cache). Both clean commands refuse a cache path that does not contain `pump-wakeword`.

## Pinned versions

| Component | Pin |
|---|---|
| Base image | `python:3.10-slim-bookworm` by digest (see Containerfile) |
| openWakeWord | `dscripka/openWakeWord@368c037` (`train.py`; package 0.6.0) |
| piper-sample-generator | `rhasspy/piper-sample-generator@195e3bd` (tag `v2.0.0`; later commits dropped the `generate_samples.py` that `train.py` imports) |
| Voice model | `en_US-libritts_r-medium.pt` from the piper-sample-generator `v2.0.0` release |
| Feature models | openWakeWord `v0.5.1` release (mel-spectrogram + embedding) |
| torch / torchaudio | 2.5.1+cpu (>= 2.6 refuses piper's pickled model) |
| numpy | 1.23.5 (TF 2.8.1 breaks on >= 1.24) |
| Export chain | tensorflow-cpu 2.8.1, onnx 1.14.0, onnx_tf 1.10.0, protobuf 3.20.3 |
| Datasets | HF `davidscripka/openwakeword_features` (ACAV100M + validation), `davidscripka/MIT_environmental_impulse_responses`, `agkphysics/AudioSet` (bal_train shards 0-2), FMA-small |

Local patch applied at image build: piper-sample-generator's `torch.load(model_path)` is
changed to load onto the CPU (the upstream call assumes a GPU host).

## Troubleshooting

- **Training stage killed / host swaps:** out of RAM. Free memory and re-run; the generate
  and augment stages are skipped, only training repeats.
- **No `pump.tflite` but `pump.onnx` exists:** `run.sh` retries the export with
  `convert_tflite.py`. If that also fails, the model is intact in `pump.onnx`; the ONNX -> TF -> TFLite
  chain is old (TF 2.8.1) and the next option is converting the ONNX with a current `onnx2tf` in a
  separate environment, then re-running `eval_tflite.py` against the result.
- **A download keeps failing the size check:** delete the `.part` file under the cache dir and re-run.
- Progress bars are noisy by design; the INFO log lines (and the final `Final Model ...` metrics) are in `out/train_train.log`.
