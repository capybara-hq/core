"""Report a matched off-versus-enforce RLS benchmark and flag regressions."""

import argparse
import json
import math
from pathlib import Path
from statistics import median


METRICS = {
    "Workspace home p95": (("http", "workspace home", "p95"), 12.5),
    "Conversation open p95": (("http", "open a conversation", "p95"), 12.5),
    "Agent turn p95": (("turn", "p95"), 12.5),
    "Database CPU per HTTP flow": (("httpDb", "containerCpuMsPerItem"), 30),
    "Database CPU per turn": (("turnDb", "containerCpuMsPerItem"), 30),
}


def value(sample, keys):
    for key in keys:
        sample = sample[key]
    if not math.isfinite(sample) or sample <= 0:
        raise ValueError(f"Expected a positive measurement for {'.'.join(keys)}")
    return sample


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("results", type=Path)
    parser.add_argument("--smoke", action="store_true", help="Report timings without alerting")
    args = parser.parse_args()

    samples = [json.loads(path.read_text()) for path in sorted(args.results.glob("[0-9]*-*.json"))]
    pairs = [samples[index:index + 2] for index in range(0, len(samples), 2)]
    if not pairs or any({sample["label"] for sample in pair} != {"off", "enforce"} for pair in pairs):
        raise SystemExit("Each benchmark pair must contain one off and one enforce run")

    print("| Metric | Off (ms) | Enforce (ms) | Median pair overhead | Alert above |")
    print("| --- | ---: | ---: | ---: | ---: |")
    regressions = []
    for metric, (keys, threshold) in METRICS.items():
        measured = [{sample["label"]: value(sample, keys) for sample in pair} for pair in pairs]
        off = median(pair["off"] for pair in measured)
        enforce = median(pair["enforce"] for pair in measured)
        overhead = median(100 * (pair["enforce"] / pair["off"] - 1) for pair in measured)
        print(f"| {metric} | {off:.2f} | {enforce:.2f} | {overhead:+.1f}% | +{threshold}% |")
        if overhead > threshold:
            regressions.append(f"{metric} overhead {overhead:+.1f}% exceeds +{threshold}%")

    if regressions and not args.smoke:
        print()
        for regression in regressions:
            print(f"::error title=RLS benchmark regression::{regression}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
