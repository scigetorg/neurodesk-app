#!/usr/bin/env python3
"""Download, SHA-256 verify, and safely extract a pinned TinyRange release."""

import argparse
import hashlib
import json
import os
import stat
import sys
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CHECKSUMS_PATH = Path(__file__).resolve().parent / "tinyrange-checksums.json"
PACKAGE_JSON_PATH = ROOT / "package.json"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def safe_extract(zip_path: Path, dest_dir: Path) -> None:
    dest_resolved = dest_dir.resolve()
    with zipfile.ZipFile(zip_path, "r") as zf:
        for info in zf.infolist():
            target = (dest_resolved / info.filename).resolve()
            if target != dest_resolved and dest_resolved not in target.parents:
                raise RuntimeError(
                    f"Refusing to extract path outside destination: {info.filename}"
                )
            # Refuse symlink entries in release archives
            unix_mode = info.external_attr >> 16
            if stat.S_ISLNK(unix_mode):
                raise RuntimeError(
                    f"Refusing to extract symlink from archive: {info.filename}"
                )

            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src, target.open("wb") as dst:
                    while True:
                        buf = src.read(65536)
                        if not buf:
                            break
                        dst.write(buf)
                # Restore Unix executable bits if set in the archive
                if os.name != "nt" and unix_mode:
                    perms = stat.S_IMODE(unix_mode)
                    if perms:
                        os.chmod(target, perms)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--target",
        required=True,
        help="TinyRange release target (e.g. linux-amd64, darwin-arm64, windows-amd64)",
    )
    parser.add_argument(
        "--version",
        default=None,
        help="TinyRange version (defaults to package.json tinyrange_version)",
    )
    parser.add_argument(
        "--dest",
        default=".",
        help="Destination directory for extraction (default: current directory)",
    )
    args = parser.parse_args()

    version = args.version
    if not version:
        pkg = json.loads(PACKAGE_JSON_PATH.read_text(encoding="utf-8"))
        version = pkg["tinyrange_version"]

    checksums = json.loads(CHECKSUMS_PATH.read_text(encoding="utf-8"))
    expected = checksums.get(version, {}).get(args.target)
    if not expected:
        print(
            f"ERROR: No pinned SHA-256 checksum for tinyrange v{version} ({args.target}) "
            f"in {CHECKSUMS_PATH}",
            file=sys.stderr,
        )
        return 1

    url = (
        f"https://github.com/tinyrange/tinyrange/releases/download/"
        f"v{version}/tinyrange-{args.target}.zip"
    )
    dest_dir = Path(args.dest)
    zip_path = dest_dir / f"tinyrange-{args.target}.zip"

    print(f"Downloading {url} ...")
    req = urllib.request.Request(url, headers={"User-Agent": "sciget-app-ci"})
    with urllib.request.urlopen(req, timeout=120) as resp, zip_path.open("wb") as out:
        while True:
            chunk = resp.read(1024 * 1024)
            if not chunk:
                break
            out.write(chunk)

    actual = sha256_file(zip_path)
    if actual.lower() != expected.lower():
        zip_path.unlink(missing_ok=True)
        print(
            f"ERROR: SHA-256 mismatch for {url}\n"
            f"  expected: {expected}\n"
            f"  actual:   {actual}",
            file=sys.stderr,
        )
        return 1

    print(f"Verified SHA-256: {actual}")
    safe_extract(zip_path, dest_dir)
    zip_path.unlink(missing_ok=True)
    print(f"Extracted tinyrange v{version} ({args.target}) into {dest_dir.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
