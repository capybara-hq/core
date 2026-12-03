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

    paths = sorted(args.results.glob("[0-9]*-*.json"), key=lambda path: int(path.name.split("-", 1)[0]))
    samples = [json.loads(path.read_text()) for path in paths]
    groups = [samples[index:index + 3] for index in range(0, len(samples), 3)]
    modes = {"off", "force-off", "enforce"}
    if len(groups) < 3 or any({sample["label"] for sample in group} != modes for group in groups):
        raise SystemExit("Expected at least three groups of off, force-off, and enforce runs")

    print("| Metric | Dark off (ms) | Forced off (ms) | Enforce (ms) | Forced off vs dark | Enforce vs dark | Alert above |")
    print("| --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    regressions = []
    for metric, (keys, threshold) in METRICS.items():
        measured = [{sample["label"]: value(sample, keys) for sample in group} for group in groups]
        off = median(group["off"] for group in measured)
        force_off = median(group["force-off"] for group in measured)
        enforce = median(group["enforce"] for group in measured)
        force_overhead = median(100 * (group["force-off"] / group["off"] - 1) for group in measured)
        overhead = median(100 * (group["enforce"] / group["off"] - 1) for group in measured)
        print(f"| {metric} | {off:.2f} | {force_off:.2f} | {enforce:.2f} | {force_overhead:+.1f}% | {overhead:+.1f}% | +{threshold}% |")
        if overhead > threshold:
            regressions.append(f"{metric} overhead {overhead:+.1f}% exceeds +{threshold}%")

    if regressions and not args.smoke:
        print()
        for regression in regressions:
            print(f"::warning title=RLS benchmark regression::{regression}")


if __name__ == "__main__":
    raise SystemExit(main())
