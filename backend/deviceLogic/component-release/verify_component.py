#!/usr/bin/env python3
"""Verify one pinned component candidate without persisting or installing it."""

import argparse
import datetime as dt
import email.utils
import hashlib
import http.client
import io
import json
import lzma
import os
from pathlib import Path
import re
import signal
import ssl
import stat
import subprocess
import tempfile
import urllib.request
import zlib
from contextlib import contextmanager

REPOSITORY = "https://deb.opensource-opennetworking.org/current"
SUITE = "trixie"
COMPONENT = "main"
ARCHITECTURE = "amd64"
PACKAGE = "flexiwan-agent"
DEVICE_RELEASE = "6.6.7"
VERSION = "6.6.7-2"
SHA256 = "b0881bbe94f8eccd681c31fa1305d92a94ab11448e83d27aec8c2bfac55871d6"
FINGERPRINT = "9C855899E18B3020823AFDF1B0664CC7C45B00BD"
RELEASE_LIMIT = 1024 * 1024
INDEX_LIMIT = 16 * 1024 * 1024
PACKAGE_LIMIT = 128 * 1024 * 1024
KEYRING_LIMIT = 1024 * 1024
SOCKET_TIMEOUT = 8
DOWNLOAD_TIMEOUT = 25
GPG_TIMEOUT = 5


class VerificationError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@contextmanager
def download_deadline():
    # The CLI runs on the main thread. A socket timeout alone permits slow trickles.
    def expired(_signum, _frame):
        raise VerificationError("download deadline exceeded")

    previous = signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, DOWNLOAD_TIMEOUT)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def safe_path(path):
    if not all(
        part not in {".", ".."} and re.fullmatch(r"[A-Za-z0-9_+~.-]+", part)
        for part in path.split("/")
    ):
        raise VerificationError("unsafe repository path")
    return path


def fetch(path, limit, sink):
    url = REPOSITORY + "/" + safe_path(path)
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        NoRedirect(),
        urllib.request.HTTPSHandler(context=ssl.create_default_context()),
    )
    opener.addheaders = [("User-Agent", "curl/8.5.0")]
    with download_deadline(), opener.open(url, timeout=SOCKET_TIMEOUT) as response:
        if response.status != 200 or response.headers.get("Content-Encoding", "identity") != "identity":
            raise VerificationError("unexpected HTTP response")
        count = 0
        while chunk := response.read(min(65536, limit - count + 1)):
            count += len(chunk)
            if count > limit:
                raise VerificationError("download exceeds size limit")
            sink(chunk)


def read_artifact(download, name, limit):
    result = io.BytesIO()
    download(name, limit, result.write)
    return result.getvalue()


def verify_signature(inrelease, keyring, fingerprint, work):
    signed = work / "InRelease"
    payload = work / "Release"
    pinned = work / "pinned.gpg"
    with open_keyring(keyring) as source:
        key_data = source.read(KEYRING_LIMIT + 1)
    if not key_data or len(key_data) > KEYRING_LIMIT:
        raise VerificationError("invalid pinned keyring size")
    require_public_keyring(key_data)
    pinned.write_bytes(key_data)
    signed.write_bytes(inrelease)
    result = subprocess.run(
        ["gpgv", "--homedir", str(work), "--keyring", str(pinned),
         "--status-fd", "1", "--output", str(payload), str(signed)],
        stdin=subprocess.DEVNULL, capture_output=True, timeout=GPG_TIMEOUT, check=False,
    )
    statuses = [
        line.split()[1:] for line in result.stdout.decode("ascii", errors="replace").splitlines()
        if line.startswith("[GNUPG:] ")
    ]
    signatures = [status for status in statuses if status and status[0] == "VALIDSIG"]
    rejected = {"BADSIG", "ERRSIG", "EXPSIG", "EXPKEYSIG", "REVKEYSIG", "NO_PUBKEY"}
    if result.returncode or len(signatures) != 1 or any(s and s[0] in rejected for s in statuses):
        raise VerificationError("InRelease signature verification failed")
    if len(signatures[0]) < 10 or signatures[0][1] != fingerprint:
        raise VerificationError("InRelease signing key fingerprint mismatch")
    return payload.read_bytes()


def require_public_keyring(data):
    # Accept binary OpenPGP exports with definite-length packets. Reject secret
    # key packets before copying the supplied keyring into the temporary home.
    stream = io.BytesIO(data)
    public_key = False
    while header := stream.read(1):
        byte = header[0]
        if not byte & 0x80:
            raise VerificationError("invalid OpenPGP packet header")
        if byte & 0x40:
            tag = byte & 0x3f
            first = stream.read(1)
            if not first or 224 <= first[0] < 255:
                raise VerificationError("invalid or partial OpenPGP packet length")
            length = first[0]
            if length == 255:
                length = packet_length(stream, 4)
            elif length >= 192:
                length = ((length - 192) << 8) + packet_length(stream, 1) + 192
        else:
            tag = (byte >> 2) & 0x0f
            form = byte & 3
            if form == 3:
                raise VerificationError("indeterminate OpenPGP packet length")
            length = packet_length(stream, 1 << form)
        if tag not in {2, 6, 12, 13, 14, 17}:
            raise VerificationError("pinned keyring must contain only public OpenPGP certificates")
        public_key |= tag == 6
        if length > len(data) - stream.tell():
            raise VerificationError("truncated OpenPGP packet")
        stream.seek(length, io.SEEK_CUR)
    if not public_key:
        raise VerificationError("pinned keyring contains no public key")


def packet_length(stream, width):
    encoded = stream.read(width)
    if len(encoded) != width:
        raise VerificationError("truncated OpenPGP packet length")
    return int.from_bytes(encoded, "big")


def open_keyring(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise VerificationError("pinned keyring must be a regular file")
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def paragraphs(data):
    fields = {}
    current = None
    for line in data.decode("utf-8").split("\n"):
        line = line.removesuffix("\r")
        if not line:
            if fields:
                yield {name: "\n".join(lines) for name, lines in fields.items()}
            fields, current = {}, None
        elif line.startswith((" ", "\t")):
            if current is None:
                raise VerificationError("unexpected field continuation")
            fields[current].append(line)
        else:
            name, separator, value = line.partition(":")
            current = name.lower()
            if not separator or not re.fullmatch(r"[A-Za-z0-9-]+", name) or current in fields:
                raise VerificationError("malformed or duplicate metadata field")
            fields[current] = [value.strip(" \t")]
    if fields:
        yield {name: "\n".join(lines) for name, lines in fields.items()}


def release_index(data, now):
    records = list(paragraphs(data))
    if len(records) != 1:
        raise VerificationError("expected one Release paragraph")
    release = records[0]
    if SUITE not in {release.get("suite"), release.get("codename")}:
        raise VerificationError("Release suite mismatch")
    try:
        expires = email.utils.parsedate_to_datetime(release["valid-until"])
        if "\n" in release["valid-until"] or expires.tzinfo is None or expires <= now:
            raise ValueError
    except (KeyError, ValueError, TypeError, OverflowError):
        raise VerificationError("missing, invalid or expired Valid-Until") from None

    entries = {}
    for line in release.get("sha256", "").splitlines():
        if not line.strip():
            continue
        parts = line.split()
        if len(parts) != 3:
            raise VerificationError("malformed Release SHA256 entry")
        digest, size, path = parts
        safe_path(path)
        if path in entries or not re.fullmatch(r"[0-9a-fA-F]{64}", digest) or not re.fullmatch(r"[0-9]{1,12}", size):
            raise VerificationError("malformed or duplicate Release SHA256 entry")
        entries[path] = (digest.lower(), int(size))

    base = f"{COMPONENT}/binary-{ARCHITECTURE}/Packages"
    for path in (base + ".xz", base + ".gz", base):
        if path in entries:
            digest, size = entries[path]
            if not 0 < size <= INDEX_LIMIT:
                raise VerificationError("signed index size outside limits")
            return path, digest, size
    raise VerificationError("missing signed Packages index")


def unpack_index(path, data):
    if path.endswith(".xz"):
        decoder = lzma.LZMADecompressor(format=lzma.FORMAT_XZ, memlimit=64 * 1024 * 1024)
    elif path.endswith(".gz"):
        decoder = zlib.decompressobj(wbits=31)
    else:
        return data
    result = decoder.decompress(data, INDEX_LIMIT + 1)
    if len(result) > INDEX_LIMIT or not decoder.eof or decoder.unused_data:
        raise VerificationError("invalid or oversized compressed Packages index")
    return result


def candidate_filename(data):
    candidate = None
    for record in paragraphs(data):
        if (record.get("package"), record.get("version"), record.get("architecture")) != (
            PACKAGE, VERSION, ARCHITECTURE
        ):
            continue
        if candidate is not None:
            raise VerificationError("duplicate candidate records")
        candidate = record
    if candidate is None:
        raise VerificationError("exact package, version and architecture not found")
    if candidate.get("sha256", "").lower() != SHA256:
        raise VerificationError("candidate SHA256 mismatch")
    name = safe_path(candidate.get("filename", ""))
    if not name.endswith(".deb"):
        raise VerificationError("candidate Filename must reference a .deb")
    return name


def verify_snapshot(keyring, *, download=fetch, fingerprint=FINGERPRINT, now=None):
    if not re.fullmatch(r"[0-9A-F]{40}", fingerprint):
        raise VerificationError("invalid pinned fingerprint")
    dist = f"dists/{SUITE}/"
    with tempfile.TemporaryDirectory(prefix=".component-verifier-") as directory:
        signed = read_artifact(download, dist + "InRelease", RELEASE_LIMIT)
        release = verify_signature(signed, keyring, fingerprint, Path(directory))
    path, digest, size = release_index(release, now if now is not None else dt.datetime.now(dt.timezone.utc))
    index = read_artifact(download, dist + path, size)
    if len(index) != size or hashlib.sha256(index).hexdigest() != digest:
        raise VerificationError("Packages checksum or size mismatch")
    packages = unpack_index(path, index)
    filename = candidate_filename(packages)
    package_hash = hashlib.sha256()
    download(filename, PACKAGE_LIMIT, package_hash.update)
    if package_hash.hexdigest() != SHA256:
        raise VerificationError("downloaded package SHA256 mismatch")
    candidate = {
        "device_release": DEVICE_RELEASE,
        "component_version": VERSION,
        "package": PACKAGE,
        "architecture": ARCHITECTURE,
        "sha256": SHA256,
        "filename": filename,
        "signing_fingerprint": fingerprint,
    }
    return candidate, release, packages


def verify(keyring, **kwargs):
    candidate, _, _ = verify_snapshot(keyring, **kwargs)
    return candidate


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--keyring", required=True, help="path to an independently provisioned binary OpenPGP public keyring")
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.keyring), sort_keys=True))
    except (
        VerificationError, OSError, ValueError, http.client.HTTPException,
        subprocess.TimeoutExpired, lzma.LZMAError, zlib.error,
    ) as exc:
        parser.exit(1, f"verification failed: {exc}\n")


if __name__ == "__main__":
    main()
