"""Check the public config and topic seeds in built release archives."""
import sys
import tarfile
import zipfile
from pathlib import Path

EXPECTED = {"config/squid.yaml.example", "context/topics/default/memory.md"}


def check(path: Path) -> None:
    if path.suffix == ".whl":
        with zipfile.ZipFile(path) as wheel:
            names = wheel.namelist()
    else:
        with tarfile.open(path) as source:
            # Source distributions wrap all files in a versioned directory.
            names = [item.name.partition("/")[2] for item in source if not item.isdir()]
    seeds = {name for name in names if name.startswith(("config/", "context/topics/"))
             and not name.endswith("/")}
    if seeds != EXPECTED:
        raise SystemExit(
            f"{path}: unexpected files {sorted(seeds - EXPECTED)}, "
            f"missing files {sorted(EXPECTED - seeds)}"
        )


if __name__ == "__main__":
    for archive in sys.argv[1:]:
        check(Path(archive))
