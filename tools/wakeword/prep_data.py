#!/usr/bin/env python3
"""Idempotent dataset prep for the pump wake word training run.

Runs inside the training container; everything lands under --data (the host
cache dir, mounted at /data). Each step writes a `.complete` marker and is a
no-op on re-run, and partially finished steps resume (existing files skipped).

  rirs      MIT environmental impulse responses (16 kHz wavs, ~10 MB total)
  audioset  AudioSet balanced-train shard(s), decoded to 16 kHz mono wav
  fma       FMA-small music clips, pulled by HTTP range out of the 7.7 GB zip
            (only the clips we use are downloaded), decoded to 16 kHz wav
"""
import argparse
import subprocess
import sys
import time
import wave
import zipfile
from pathlib import Path

import requests

HF = "https://huggingface.co"
RIR_REPO = "davidscripka/MIT_environmental_impulse_responses"
AUDIOSET_URL = HF + "/datasets/agkphysics/AudioSet/resolve/main/data/bal_train/{shard:02d}.parquet"
FMA_URL = "https://os.unil.cloud.switch.ch/fma/fma_small.zip"


def log(msg):
    print(f"[prep_data] {msg}", flush=True)


def download(url, dest: Path, retries=5):
    """Resumable download to dest (via dest.part)."""
    if dest.exists():
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_suffix(dest.suffix + ".part")
    for attempt in range(retries):
        try:
            have = part.stat().st_size if part.exists() else 0
            hdr = {"Range": f"bytes={have}-"} if have else {}
            with requests.get(url, headers=hdr, stream=True, timeout=60) as r:
                if r.status_code == 416:  # already complete
                    break
                r.raise_for_status()
                mode = "ab" if r.status_code == 206 else "wb"
                with open(part, mode) as f:
                    for chunk in r.iter_content(1 << 20):
                        f.write(chunk)
            break
        except requests.RequestException as e:
            log(f"download retry {attempt + 1}/{retries}: {e}")
            time.sleep(5 * (attempt + 1))
    else:
        sys.exit(f"download failed: {url}")
    part.rename(dest)


def to_wav16k(data: bytes, dest: Path):
    """Decode any audio container from bytes to 16 kHz mono 16-bit wav via ffmpeg.

    ffmpeg is asked for raw PCM and the wav is written with `wave`: ffmpeg cannot
    seek a pipe, so its own wav output carries a bogus length in the header.
    """
    p = subprocess.run(
        ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", "pipe:0", "-ac", "1", "-ar", "16000",
         "-f", "s16le", "pipe:1"],
        input=data, capture_output=True)
    if p.returncode != 0 or len(p.stdout) < 2 * 8000:  # reject < ~0.5 s
        return False
    with wave.open(str(dest), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(p.stdout)
    return True


def done(d: Path):
    return (d / ".complete").exists()


def mark(d: Path, note):
    (d / ".complete").write_text(note + "\n")


def step_rirs(data: Path, **_):
    out = data / "mit_rirs"
    if done(out):
        return log("rirs: already complete")
    out.mkdir(parents=True, exist_ok=True)
    info = requests.get(f"{HF}/api/datasets/{RIR_REPO}", timeout=60).json()
    files = [s["rfilename"] for s in info["siblings"] if s["rfilename"].startswith("16khz/") and s["rfilename"].endswith(".wav")]
    for i, f in enumerate(files):
        download(f"{HF}/datasets/{RIR_REPO}/resolve/main/{f}", out / Path(f).name)
    mark(out, f"{len(files)} rirs")
    log(f"rirs: {len(files)} files")


def step_audioset(data: Path, audioset_shards, audioset_max_clips, **_):
    import pyarrow.parquet as pq
    out = data / "audioset_16k"
    if done(out):
        return log("audioset: already complete")
    out.mkdir(parents=True, exist_ok=True)
    n = 0
    for shard in audioset_shards:
        pq_path = data / ".downloads" / f"audioset_bal_train_{shard:02d}.parquet"
        log(f"audioset: shard {shard:02d} (~690 MB)")
        download(AUDIOSET_URL.format(shard=shard), pq_path)
        pf = pq.ParquetFile(pq_path)
        for rg in range(pf.num_row_groups):
            tbl = pf.read_row_group(rg, columns=["video_id", "audio"]).to_pylist()
            for row in tbl:
                if audioset_max_clips and n >= audioset_max_clips:
                    break
                dest = out / f"as_{row['video_id']}.wav"
                if dest.exists() or to_wav16k(row["audio"]["bytes"], dest):
                    n += 1
        pq_path.unlink()  # decoded copies are what training uses
    mark(out, f"{n} clips")
    log(f"audioset: {n} clips")


def step_fma(data: Path, fma_clips, **_):
    from remotezip import RemoteZip
    out = data / "fma_16k"
    if done(out):
        return log("fma: already complete")
    out.mkdir(parents=True, exist_ok=True)
    with RemoteZip(FMA_URL) as z:
        names = sorted(n for n in z.namelist() if n.endswith(".mp3"))
        stride = max(1, len(names) // fma_clips)  # spread across all genres/dirs
        pick = names[::stride][:fma_clips]
        n = 0
        for name in pick:
            dest = out / (Path(name).stem + ".wav")
            if dest.exists() or to_wav16k(z.read(name), dest):
                n += 1
    mark(out, f"{n} clips")
    log(f"fma: {n} clips")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("steps", nargs="+", choices=["rirs", "audioset", "fma"])
    ap.add_argument("--data", type=Path, default=Path("/data"))
    ap.add_argument("--audioset-shards", type=int, nargs="+", default=[0, 1, 2],
                    help="bal_train parquet shard numbers (~490 clips / ~1.4 h each, ~690 MB download each)")
    ap.add_argument("--audioset-max-clips", type=int, default=0, help="0 = all (smoke test uses a few)")
    ap.add_argument("--fma-clips", type=int, default=480, help="30 s each; 480 = 4 h")
    a = ap.parse_args()
    kw = dict(data=a.data, audioset_shards=a.audioset_shards,
              audioset_max_clips=a.audioset_max_clips, fma_clips=a.fma_clips)
    for s in a.steps:
        {"rirs": step_rirs, "audioset": step_audioset, "fma": step_fma}[s](**kw)


if __name__ == "__main__":
    main()
