#!/usr/bin/env bash
# Train the "pump" openWakeWord model on this machine (CPU only, rootless podman).
#
#   tools/wakeword/run.sh                 full run (hours; see README.md)
#   SMOKE=1 tools/wakeword/run.sh         tiny end-to-end plumbing check (minutes, no 17 GB download)
#   tools/wakeword/run.sh clean-scratch   delete generated clips/features (keeps downloads)
#   tools/wakeword/run.sh clean-all       delete the whole cache dir
#
# Env: PUMP_WAKEWORD_CACHE (default ~/.cache/pump-wakeword), IMAGE, PODMAN_EXTRA.
# Safe to re-run: downloads resume, clip generation resumes, feature files that
# already exist are skipped. Run clean-scratch to force a fresh training pass.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CACHE="${PUMP_WAKEWORD_CACHE:-$HOME/.cache/pump-wakeword}"
IMAGE="${IMAGE:-pump-wakeword-train}"
SMOKE="${SMOKE:-0}"
NAME=pump

# Refuse to delete anything that is not clearly this tool's own cache dir.
guard_cache() {
  case "$CACHE" in
    */pump-wakeword*) ;;
    *) echo "refusing to clean '$CACHE': path must contain 'pump-wakeword'" >&2; exit 2 ;;
  esac
}
case "${1:-}" in
  clean-scratch) guard_cache; rm -r -f -- "$CACHE/train" "$CACHE/smoke" "$CACHE/config"
                 echo "removed generated clips/features under $CACHE (downloads kept)"; exit 0 ;;
  clean-all)     guard_cache; rm -r -f -- "$CACHE"; echo "removed $CACHE"; exit 0 ;;
  "") ;;
  *) echo "usage: $0 [clean-scratch|clean-all]" >&2; exit 2 ;;
esac

if [ "$SMOKE" = 1 ]; then OUT="$CACHE/smoke/out"; else OUT="$HERE/out"; fi
mkdir -p "$CACHE/piper" "$CACHE/config" "$OUT"

log() { printf '\n==> %s\n' "$*"; }

# fetch URL DEST EXPECTED_BYTES - resumable, size-verified, no-op when present.
fetch() {
  local url="$1" dest="$2" want="$3" rc=0
  if [ -f "$dest" ] && [ "$(stat -c %s "$dest")" = "$want" ]; then return 0; fi
  local prog=-sS; [ -t 2 ] && prog=--progress-bar
  curl -fL "$prog" --retry 5 --retry-delay 5 -C - -o "$dest.part" "$url" || rc=$?
  # 33 = the .part from an earlier run was already complete
  [ "$rc" = 0 ] || [ "$rc" = 33 ] || { echo "download failed ($rc): $url" >&2; exit 1; }
  [ "$(stat -c %s "$dest.part")" = "$want" ] || { echo "size mismatch for $dest.part (want $want bytes)" >&2; exit 1; }
  mv "$dest.part" "$dest"
}

# ctr IMAGE cmd... - cache -> /data, outputs -> /out, voice model bind-mounted
# where piper-sample-generator expects it.
ctr() {
  # shellcheck disable=SC2086
  podman run --rm \
    -v "$CACHE:/data:Z" -v "$OUT:/out:Z" \
    -v "$CACHE/piper/en_US-libritts_r-medium.pt:/opt/piper-sample-generator/models/en_US-libritts_r-medium.pt:ro,z" \
    --shm-size=2g ${PODMAN_EXTRA:-} "$@"
}

# ---- 0. image ---------------------------------------------------------------
if ! podman image exists "$IMAGE"; then
  log "building $IMAGE"
  podman build -t "$IMAGE" -f "$HERE/Containerfile" "$HERE"
fi

# ---- 1. host-side downloads (resumable) --------------------------------------
log "downloads -> $CACHE"
HF=https://huggingface.co/datasets/davidscripka/openwakeword_features/resolve/main
fetch https://github.com/rhasspy/piper-sample-generator/releases/download/v2.0.0/en_US-libritts_r-medium.pt \
      "$CACHE/piper/en_US-libritts_r-medium.pt" 204089915
fetch "$HF/validation_set_features.npy" "$CACHE/validation_set_features.npy" 184836608
if [ "$SMOKE" != 1 ]; then
  fetch "$HF/openwakeword_features_ACAV100M_2000_hrs_16bit.npy" \
        "$CACHE/openwakeword_features_ACAV100M_2000_hrs_16bit.npy" 17280000128
fi

# ---- 2. background audio + RIRs (inside the container) -----------------------
log "background audio / RIRs"
if [ "$SMOKE" = 1 ]; then
  ctr "$IMAGE" python /opt/pump-wakeword/prep_data.py rirs
  ctr "$IMAGE" python /opt/pump-wakeword/prep_data.py fma --fma-clips 10 --data /data/smoke
else
  ctr "$IMAGE" python /opt/pump-wakeword/prep_data.py rirs audioset fma
fi

# ---- 3. resolved config ------------------------------------------------------
cp "$HERE/pump.yml" "$CACHE/config/pump.yml"
SMOKE_SET=()
if [ "$SMOKE" = 1 ]; then
  # Same code path, tiny numbers. validation_set_features.npy doubles as the
  # negative-feature file so the 17 GB ACAV download is not needed.
  SMOKE_SET=(
    --set n_samples=50 --set n_samples_val=50 --set steps=300 --set tts_batch_size=10
    --set custom_negative_repeat=2 --set output_dir=/data/smoke/train
    --set 'background_paths=["/data/smoke/fma_16k"]' --set 'background_paths_duplication_rate=[1]'
    --set 'feature_data_files={"val_standin":"/data/validation_set_features.npy"}'
    --set 'batch_n_per_class={"val_standin":256,"adversarial_negative":20,"positive":20}'
  )
fi
ctr "$IMAGE" python /opt/pump-wakeword/prepare_config.py \
    --in /data/config/pump.yml --out /data/config/pump.resolved.yml "${SMOKE_SET[@]}"

# ---- 4. the three stages -----------------------------------------------------
# logging.basicConfig is needed: train.py logs progress and the final metrics at
# INFO and configures no handler, so without it a multi-hour run is silent.
oww_train() {
  local stage="$1"; shift
  log "stage: $stage"
  ctr "$IMAGE" python -c '
import logging, runpy
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
runpy.run_module("openwakeword.train", run_name="__main__")
' --training_config /data/config/pump.resolved.yml "$@" 2>&1 | tee -a "$OUT/train_$stage.log"
  [ "${PIPESTATUS[0]}" = 0 ]
}
oww_train generate --generate_clips || { echo "stage generate failed; re-run to resume" >&2; exit 1; }
oww_train augment  --augment_clips  || { echo "stage augment failed; re-run to resume" >&2; exit 1; }
# --convert_to_tflite runs after the onnx is saved, so a conversion failure does
# not lose the model; it is retried standalone below.
oww_train train --train_model --convert_to_tflite || echo "train stage exited non-zero; checking for outputs" >&2

# ---- 5. collect + verify -----------------------------------------------------
TRAIN="$CACHE/train";  CTRAIN=/data/train
if [ "$SMOKE" = 1 ]; then TRAIN="$CACHE/smoke/train"; CTRAIN=/data/smoke/train; fi

[ -f "$TRAIN/$NAME.onnx" ] || { echo "training produced no $NAME.onnx; see $OUT/train_train.log" >&2; exit 1; }
if [ ! -f "$TRAIN/$NAME.tflite" ]; then
  log "tflite export failed inside train.py; trying the standalone converter"
  ctr "$IMAGE" python /opt/pump-wakeword/convert_tflite.py "$CTRAIN/$NAME.onnx" "$CTRAIN/$NAME.tflite"
fi
cp "$TRAIN/$NAME.onnx" "$TRAIN/$NAME.tflite" "$OUT/"

log "evaluating the exported files"
ctr "$IMAGE" python /opt/pump-wakeword/eval_tflite.py \
    --model-dir /out --feature-dir "$CTRAIN" --val-features /data/validation_set_features.npy --out /out

grep -hE "Final Model|Starting training sequence" "$OUT/train_train.log" > "$OUT/train_summary.txt" || true
log "done. Deliverables in $OUT:"
ls -lh "$OUT"
echo
cat "$OUT/eval_summary.txt"
