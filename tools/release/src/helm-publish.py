"""Publish once, including when a previous push succeeded but its job failed."""

import hashlib
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile

registry = "ghcr.io/capybara-hq/charts"
version = os.environ["VERSION"]
archive = Path(os.environ["RUNNER_TEMP"]) / f"capybara-{version}.tgz"


def contents(path):
    # Helm timestamps change on repack. Compare every regular file without extracting.
    files = {}
    with tarfile.open(path, "r:gz") as package:
        for item in package:
            if not item.isfile() or item.name in files:
                raise SystemExit("Unexpected chart entry")
            with package.extractfile(item) as data:
                files[item.name] = hashlib.sha256(data.read()).digest()
    if not files:
        raise SystemExit("Empty chart")
    return files


def verified():
    with tempfile.TemporaryDirectory() as dest:
        pull = subprocess.run(
            ["helm", "pull", f"oci://{registry}/capybara", "--version", version,
             "--destination", dest],
            capture_output=True, text=True,
        )
        if pull.returncode:
            if pull.stderr.strip() == f"Error: {registry}/capybara:{version}: not found":
                return False
            raise SystemExit(pull.stderr or "Could not check chart publication")
        if contents(Path(dest) / archive.name) != contents(archive):
            raise SystemExit("Refusing to replace a different chart at this version")
        return True


if not verified():
    if subprocess.run(["helm", "push", archive, f"oci://{registry}"]).returncode:
        raise SystemExit("Chart push failed")
    if not verified():
        raise SystemExit("Chart missing after push")
print("Published chart matches this run")
