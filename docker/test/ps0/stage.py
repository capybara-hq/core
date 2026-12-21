"""Copy the validated tree and only the SDK runtime dependencies from the frozen install."""

import hashlib
import json
import pathlib
import shutil

if not __debug__:
    raise RuntimeError("Assertions must be enabled")

P = pathlib.Path
ctx = P("scratch/context")
root = ctx / "tree/node_modules"
root.mkdir(parents=True)
pin = json.loads(P("pin.json").read_text())
for f, h in pin["hashes"].items():
    assert hashlib.sha256((P("scratch/reviewed") / f).read_bytes()).hexdigest() == h
shutil.copytree("scratch/reviewed", ctx / "tree/provider")
sdk = P("scratch/source/packages/plugin-sdk").resolve()
out = root / "@capybara-hq/plugin-sdk"
shutil.copytree(sdk / "dist", out / "dist")
shutil.copy(sdk / "package.json", out)


def deps(pkg, origin):
    for dep in json.loads((pkg / "package.json").read_text()).get("dependencies", {}):
        if dep.startswith("@types/"):
            continue
        src = next(
            (
                x / "node_modules" / dep
                for x in [origin, *origin.parents]
                if (x / "node_modules" / dep / "package.json").exists()
            ),
            None,
        )
        if not src:
            raise FileNotFoundError(dep)
        src = src.resolve()
        assert src.is_relative_to(P("scratch/source").resolve())
        if (root / dep).exists():
            assert (root / dep / "package.json").read_bytes() == (
                src / "package.json"
            ).read_bytes(), dep
            continue
        shutil.copytree(
            src,
            root / dep,
            ignore=shutil.ignore_patterns("node_modules", ".git", "*.map", "*.d.ts"),
        )
        deps(root / dep, src)


deps(out, sdk)
