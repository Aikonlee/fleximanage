#!/usr/bin/env python3
"""Generate the device software metadata feed from the signed APT repository.

The platform's SwVersionUpdateManager expects a small JSON document:

    {
      "device": "6.6.7",
      "components": {
        "agent": {"version": "6.6.7-2"},
        "vpp": {"version": "26.02-rc0"}
      },
      "distributionDueDate": "2026-12-24T06:47:10Z"
    }

The APT supplies the signed repository identity, the agent/VPP package versions,
and the release Valid-Until.  Optional manifests can add components that are not
packages in this APT (for example frr, edgeui or router) or override the device
version / due date.  Never use an unsigned index: the InRelease signature is
verified with the pinned key before any package is read.
"""

from __future__ import annotations

import argparse
import datetime as dt
import email.utils
import json
import sys
from pathlib import Path

import verify_component as verifier


def parse_date(value: str) -> str:
    """Return an ISO-8601 UTC timestamp for an RFC-822 or ISO-8601 date."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError("missing distributionDueDate / Valid-Until")
    raw = value.strip()
    try:
        parsed = dt.datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")
    except ValueError:
        pass
    try:
        parsed = email.utils.parsedate_to_datetime(raw)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")
    except (TypeError, ValueError) as exc:
        raise ValueError(f"invalid date {value!r}") from exc


def normalize_component(name: str, value) -> dict:
    if isinstance(value, str):
        return {"version": value}
    if isinstance(value, dict) and isinstance(value.get("version"), str):
        return {"version": value["version"]}
    raise ValueError(f"component {name!r} must be a string or an object with a version")


def load_manifest(path: str | None) -> dict:
    if not path:
        return {}
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("manifest must be a JSON object")
    components = data.get("components", {})
    if components is None:
        components = {}
    if not isinstance(components, dict):
        raise ValueError("manifest components must be an object")
    normalized = {
        name: normalize_component(name, value)
        for name, value in components.items()
    }
    result = dict(data)
    result["components"] = normalized
    return result


def build_metadata(keyring: str, repository: str, manifest_path: str | None) -> dict:
    # verify_component uses REPOSITORY as the module global; point it at the
    # requested repository before any fetch/verify call.
    verifier.REPOSITORY = repository

    # Use the same authenticated snapshot for the agent, VPP and expiry.
    candidate, release, packages = verifier.verify_snapshot(keyring)
    release_fields = next(iter(verifier.paragraphs(release)))
    records = verifier.paragraphs(packages)

    if candidate["component_version"] != verifier.VERSION:
        raise verifier.VerificationError("verified agent version differs from pin")

    components: dict[str, dict] = {
        "agent": {"version": candidate["component_version"]},
    }
    vpp = next(
        (
            record["version"]
            for record in records
            if record.get("package") == "vpp"
            and record.get("architecture") == verifier.ARCHITECTURE
            and record.get("version")
        ),
        None,
    )
    if vpp:
        components["vpp"] = {"version": vpp}

    manifest = load_manifest(manifest_path)
    device = manifest.get("device") or verifier.DEVICE_RELEASE
    due_date = manifest.get("distributionDueDate") or release_fields["valid-until"]
    for name, component in manifest.get("components", {}).items():
        if name in ("agent", "vpp") and component != components.get(name):
            raise verifier.VerificationError(f"manifest conflicts with signed {name}")
        components[name] = component

    return {
        "device": device,
        "components": components,
        "distributionDueDate": parse_date(due_date),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--keyring", required=True, help="pinned public OpenPGP keyring")
    parser.add_argument(
        "--repository",
        default=verifier.REPOSITORY,
        help=f"signed APT base URL (default: {verifier.REPOSITORY})",
    )
    parser.add_argument(
        "--manifest",
        help="optional JSON manifest with device/components/distributionDueDate overrides",
    )
    parser.add_argument(
        "--output",
        default="-",
        help="output path (default: stdout; use - for stdout)",
    )
    args = parser.parse_args()

    try:
        metadata = build_metadata(args.keyring, args.repository, args.manifest)
    except (
        verifier.VerificationError,
        OSError,
        ValueError,
        KeyError,
        json.JSONDecodeError,
    ) as exc:
        print(f"apt-metadata: {exc}", file=sys.stderr)
        return 1

    rendered = json.dumps(metadata, indent=2, sort_keys=True) + "\n"
    if args.output == "-":
        sys.stdout.write(rendered)
    else:
        Path(args.output).write_text(rendered, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
