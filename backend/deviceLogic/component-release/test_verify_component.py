#!/usr/bin/env -S python3 -B
"""Exercise verification using real GPG signatures and in-memory downloads."""

import base64
import datetime as dt
import email.utils
import hashlib
import io
import lzma
import runpy
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import verify_component as verifier

NOW = dt.datetime(2025, 1, 1, tzinfo=dt.timezone.utc)
DIST = "dists/trixie/"
INDEX = "main/binary-amd64/Packages.xz"
FILENAME = "pool/main/f/flexiwan-agent/flexiwan-agent_6.6.7-2_amd64.deb"
DEB = b"offline package bytes"
DIGEST = hashlib.sha256(DEB).hexdigest()


KEY_TIME = (1704067200).to_bytes(4, "big")


def mpi(value):
    bits = value.bit_length()
    return bits.to_bytes(2, "big") + value.to_bytes((bits + 7) // 8, "big")


def packet(tag, data):
    return bytes([0xc0 | tag, 255]) + len(data).to_bytes(4, "big") + data


class FetchTests(unittest.TestCase):
    def test_fetch_sets_user_agent(self):
        path = DIST + "InRelease"
        payload = b"offline response"
        response = io.BytesIO(payload)
        response.status = 200
        response.headers = {}

        with patch.object(verifier.urllib.request, "build_opener") as build_opener:
            opener = build_opener.return_value

            def open_response(url, *, timeout):
                self.assertEqual(opener.addheaders, [("User-Agent", "curl/8.5.0")])
                return response

            opener.open.side_effect = open_response
            result = verifier.read_artifact(verifier.fetch, path, len(payload))

        opener.open.assert_called_once_with(
            verifier.REPOSITORY + "/" + path, timeout=verifier.SOCKET_TIMEOUT
        )
        self.assertEqual(result, payload)


class VerifierTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = cls.enterClassContext(
            tempfile.TemporaryDirectory(prefix=".g-", dir=Path(__file__).resolve().parent)
        )
        cls.home = Path(directory)
        cls.fingerprints = []
        cls.keyrings = []
        cls.private_keys = []
        for index in range(2):
            private = cls.home / f"private-{index}.pem"
            cls.openssl("genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", str(private))
            modulus = cls.openssl("rsa", "-in", str(private), "-noout", "-modulus")
            public = b"\x04" + KEY_TIME + b"\x01" + mpi(int(modulus.split(b"=")[1], 16)) + mpi(65537)
            fingerprint = hashlib.sha1(b"\x99" + len(public).to_bytes(2, "big") + public).hexdigest().upper()
            keyring = cls.home / f"public-{index}.gpg"
            uid = f"Offline fixture {index} <fixture{index}@example.invalid>".encode()
            certificate_data = (
                b"\x99" + len(public).to_bytes(2, "big") + public
                + b"\xb4" + len(uid).to_bytes(4, "big") + uid
            )
            certificate = cls.sign_packet(certificate_data, private, fingerprint, 0x13)
            keyring.write_bytes(packet(6, public) + packet(13, uid) + certificate)
            cls.fingerprints.append(fingerprint)
            cls.keyrings.append(keyring)
            cls.private_keys.append(private)

    @staticmethod
    def openssl(*args, data=None):
        return subprocess.run(
            ["openssl", *args], input=data, capture_output=True, check=True, timeout=10,
        ).stdout

    @classmethod
    def sign_packet(cls, data, private, fingerprint, signature_type):
        fingerprint = bytes.fromhex(fingerprint)
        # OpenPGP v4 signature with SHA-256 and an issuer fingerprint.
        hashed = b"\x05\x02" + KEY_TIME + b"\x16\x21\x04" + fingerprint
        header = bytes([4, signature_type, 1, 8]) + len(hashed).to_bytes(2, "big") + hashed
        signed_data = data + header + b"\x04\xff" + len(header).to_bytes(4, "big")
        signature = cls.openssl("dgst", "-sha256", "-sign", str(private), data=signed_data)
        issuer = b"\x00\x0a\x09\x10" + fingerprint[-8:]
        return packet(
            2, header + issuer + hashlib.sha256(signed_data).digest()[:2]
            + mpi(int.from_bytes(signature, "big"))
        )

    def clearsign(self, release, signer):
        canonical = release.rstrip(b"\n").replace(b"\n", b"\r\n")
        armored = base64.encodebytes(self.sign_packet(
            canonical, self.private_keys[signer], self.fingerprints[signer], 0x01
        ))
        return (
            b"-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA256\n\n" + release
            + b"-----BEGIN PGP SIGNATURE-----\n\n" + armored + b"-----END PGP SIGNATURE-----\n"
        )

    def setUp(self):
        self.enterContext(patch.object(verifier, "SHA256", DIGEST))
        self.enterContext(patch.object(verifier.urllib.request.OpenerDirector, "open", side_effect=AssertionError("network forbidden")))
        self.downloads = []

    def fixture(self, *, record=None, days=1, signer=0, duplicate_index=False, valid_until=True):
        if record is None:
            record = (
                f"Package: flexiwan-agent\nVersion: 6.6.7-2\nArchitecture: amd64\n"
                f"SHA256: {DIGEST}\nFilename: {FILENAME}\n"
            )
        index = lzma.compress(record.encode())
        expires = email.utils.format_datetime(NOW + dt.timedelta(days=days), usegmt=True)
        expiry = f"Valid-Until: {expires}\n" if valid_until else ""
        entry = f" {hashlib.sha256(index).hexdigest()} {len(index)} {INDEX}\n"
        release = ("Suite: stable\nCodename: trixie\n" + expiry + "SHA256:\n" + entry * (1 + duplicate_index)).encode()
        signed = self.clearsign(release, signer)
        return {DIST + "InRelease": signed, DIST + INDEX: index, FILENAME: DEB}

    def verify(self, files, keyring=0):
        def download(path, limit, sink):
            self.downloads.append(path)
            artifact = files[path]
            if len(artifact) > limit:
                raise verifier.VerificationError("fixture exceeds size limit")
            sink(artifact)

        return verifier.verify(
            self.keyrings[keyring] if isinstance(keyring, int) else keyring,
            download=download, fingerprint=self.fingerprints[0], now=NOW,
        )

    def test_valid_candidate(self):
        result = self.verify(self.fixture())
        self.assertEqual(result, {
            "device_release": "6.6.7", "component_version": "6.6.7-2",
            "package": "flexiwan-agent", "architecture": "amd64",
            "sha256": DIGEST, "filename": FILENAME, "signing_fingerprint": self.fingerprints[0],
        })
        self.assertEqual(self.downloads, [DIST + "InRelease", DIST + INDEX, FILENAME])

    def test_metadata_uses_signed_components(self):
        build = runpy.run_path(str(Path(__file__).with_name("apt-metadata.py")))["build_metadata"]
        snapshot = (
            {"component_version": verifier.VERSION},
            b"Valid-Until: Thu, 24 Dec 2026 06:47:10 GMT\n",
            b"Package: vpp\nArchitecture: amd64\nVersion: 26.02-rc0\n",
        )
        with patch.object(verifier, "verify_snapshot", return_value=snapshot):
            result = build(None, verifier.REPOSITORY, None)
            self.assertEqual(result["components"], {
                "agent": {"version": "6.6.7-2"}, "vpp": {"version": "26.02-rc0"},
            })
            self.assertEqual(result["distributionDueDate"], "2026-12-24T06:47:10Z")
            with tempfile.NamedTemporaryFile() as manifest:
                Path(manifest.name).write_text('{"components":{"agent":"6.6.7-1"}}')
                with self.assertRaisesRegex(verifier.VerificationError, "conflicts"):
                    build(None, verifier.REPOSITORY, manifest.name)

    def test_tampered_release(self):
        files = self.fixture()
        files[DIST + "InRelease"] = files[DIST + "InRelease"].replace(b"Suite: stable", b"Suite: forged")
        with self.assertRaisesRegex(verifier.VerificationError, "signature verification"):
            self.verify(files)
        self.assertEqual(self.downloads, [DIST + "InRelease"])

    def test_tampered_index(self):
        files = self.fixture()
        index = files[DIST + INDEX]
        files[DIST + INDEX] = bytes([index[0] ^ 1]) + index[1:]
        with self.assertRaisesRegex(verifier.VerificationError, "Packages checksum"):
            self.verify(files)
        self.assertEqual(self.downloads, [DIST + "InRelease", DIST + INDEX])

    def test_tampered_package(self):
        files = self.fixture()
        files[FILENAME] += b"tampered"
        with self.assertRaisesRegex(verifier.VerificationError, "downloaded package SHA256"):
            self.verify(files)

    def test_expired_or_missing_valid_until(self):
        for options in ({"days": -1}, {"days": 0}, {"valid_until": False}):
            with self.subTest(options=options):
                with self.assertRaisesRegex(verifier.VerificationError, "Valid-Until"):
                    self.verify(self.fixture(**options))

    def test_wrong_key_in_supplied_keyring(self):
        with self.assertRaisesRegex(verifier.VerificationError, "fingerprint mismatch"):
            self.verify(self.fixture(signer=1), keyring=1)

    def test_signer_absent_from_supplied_keyring(self):
        with self.assertRaisesRegex(verifier.VerificationError, "signature verification"):
            self.verify(self.fixture(signer=1))

    def test_secret_keyring_rejected(self):
        secret = self.home / "secret.gpg"
        secret.write_bytes(self.keyrings[0].read_bytes() + packet(5, b"secret fixture"))
        with self.assertRaisesRegex(verifier.VerificationError, "only public"):
            self.verify(self.fixture(), keyring=secret)

    def test_duplicate_index(self):
        with self.assertRaisesRegex(verifier.VerificationError, "duplicate Release SHA256"):
            self.verify(self.fixture(duplicate_index=True))

    def test_candidate_mismatches(self):
        for field, old, new, message in (
            ("Package", "flexiwan-agent", "another-package", "exact package"),
            ("Version", "6.6.7-2", "6.6.7", "exact package"),
            ("Architecture", "amd64", "all", "exact package"),
            ("SHA256", DIGEST, "0" * 64, "candidate SHA256"),
            ("Filename", FILENAME, "../candidate.deb", "unsafe repository path"),
            ("Filename", FILENAME, "pool/%2e%2e/candidate.deb", "unsafe repository path"),
            ("Filename", FILENAME, "/candidate.deb", "unsafe repository path"),
        ):
            with self.subTest(field=field, new=new):
                record = (
                    f"Package: flexiwan-agent\nVersion: 6.6.7-2\nArchitecture: amd64\n"
                    f"SHA256: {DIGEST}\nFilename: {FILENAME}\n"
                ).replace(f"{field}: {old}\n", f"{field}: {new}\n")
                with self.assertRaisesRegex(verifier.VerificationError, message):
                    self.verify(self.fixture(record=record))
                self.assertNotIn(FILENAME, self.downloads)

    def test_duplicate_candidate(self):
        record = (
            f"Package: flexiwan-agent\nVersion: 6.6.7-2\nArchitecture: amd64\n"
            f"SHA256: {DIGEST}\nFilename: {FILENAME}\n"
        )
        with self.assertRaisesRegex(verifier.VerificationError, "duplicate candidate"):
            self.verify(self.fixture(record=record + "\n" + record))

    def test_duplicate_candidate_field(self):
        with self.assertRaisesRegex(verifier.VerificationError, "duplicate metadata field"):
            self.verify(self.fixture(record="Package: flexiwan-agent\npackage: flexiwan-agent\n"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
