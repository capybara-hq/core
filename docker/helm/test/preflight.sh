#!/usr/bin/env bash
set -euo pipefail
missing=()
for name in SANDBOX_IMAGE EGRESS_IMAGE AGENT_DIGEST PUBLIC_IP PUBLIC_PORT; do
  [[ -n ${!name:-} ]] || missing+=("HELM_SMOKE_$name")
done
[[ -f docker/helm/test/conformance.sh ]] || missing+=("docker/helm/test/conformance.sh")
if ((${#missing[@]})); then
  echo "::error::Missing Helm smoke prerequisites: ${missing[*]}" >&2
  exit 1
fi
python3 - <<'PY'
import ipaddress, os, re
for name in ("SANDBOX_IMAGE", "EGRESS_IMAGE"):
    if not re.fullmatch(r"[a-z0-9][a-z0-9._:/-]+@sha256:(?!0{64})[a-f0-9]{64}", os.environ[name]):
        raise SystemExit("Expected a reviewed manifest reference for HELM_SMOKE_" + name)
if not re.fullmatch(r"(?!0{64})[a-f0-9]{64}", os.environ["AGENT_DIGEST"]):
    raise SystemExit("Invalid HELM_SMOKE_AGENT_DIGEST")
ip = ipaddress.ip_address(os.environ["PUBLIC_IP"])
if not ip.is_global or ip.is_multicast or not 1 <= int(os.environ["PUBLIC_PORT"]) <= 65535:
    raise SystemExit("Expected an operator-controlled public TCP responder")
PY
