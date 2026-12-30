#!/usr/bin/env python3
"""Resolve pump.yml into the config train.py actually reads.

train.py consumes `custom_negative_phrases` once, at the front of a list of
~n_samples generated adversarial texts, and cycles through that list in order.
Listed once, each hard negative would be synthesised a single time out of
~25,000 clips. `custom_negative_repeat` repeats each phrase so the hand-picked
confusables get real weight (each repeat lands on a different speaker/speed).

`--set key=value` overrides any top-level key (value parsed as YAML); the smoke
test uses it to shrink the run.
"""
import argparse
import yaml


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="src", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--set", action="append", default=[], metavar="KEY=VALUE")
    a = ap.parse_args()

    with open(a.src, encoding="utf-8") as f:
        cfg = yaml.safe_load(f)
    for kv in a.set:
        k, v = kv.split("=", 1)
        cfg[k] = yaml.safe_load(v)

    repeat = int(cfg.pop("custom_negative_repeat", 1))
    cfg["custom_negative_phrases"] = list(cfg["custom_negative_phrases"]) * repeat

    with open(a.out, "w", encoding="utf-8") as f:
        yaml.safe_dump(cfg, f, sort_keys=False)
    print(f"wrote {a.out}: {len(cfg['custom_negative_phrases'])} custom negative texts, "
          f"n_samples={cfg['n_samples']}, steps={cfg['steps']}")


if __name__ == "__main__":
    main()
