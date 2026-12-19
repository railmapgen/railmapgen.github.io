"""Offline tests; Apple signing and upload services are never contacted."""

import base64
import importlib.util
import io
import json
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import urllib.error
import zipfile


SPEC = importlib.util.spec_from_file_location("connect", Path(__file__).resolve().parents[1] / "connect.py")
connect = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(connect)

TEAM = "ABCDE12345"
IPA = "gen/apple/build/arm64/Rail Map Toolkit.ipa"


def encode_der_int(raw):
    trimmed = raw.lstrip(b"\x00") or b"\x00"
    if trimmed[0] & 0x80:
        trimmed = b"\x00" + trimmed
    return bytes([0x02, len(trimmed)]) + trimmed


def raw_ecdsa_to_der(raw):
    r = encode_der_int(raw[:32])
    s = encode_der_int(raw[32:])
    body = r + s
    return bytes([0x30, len(body)]) + body


class FakeClient:
    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def request(self, method, path, query=None, payload=None):
        self.calls.append((method, path, query, payload))
        return self.handler(method, path, query, payload)


class ConnectTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.environment = {
            "RUNNER_TEMP": str(self.root / "runner"),
            "HOME": str(self.root / "home"),
            "GITHUB_ENV": str(self.root / "github-env"),
            "GITHUB_OUTPUT": str(self.root / "github-output"),
            "GITHUB_WORKSPACE": str(self.root / "workspace"),
            "RMT_RELEASE_MODE": "internal",
            "RMT_APPLE_CHANNEL": "testflight",
            "RMT_APPLE_BUILD_NUMBER": "84.2",
            "APPLE_DEVELOPMENT_TEAM": TEAM,
            "APP_STORE_CONNECT_API_KEY_ID": "KEY1234567",
            "APP_STORE_CONNECT_API_ISSUER_ID": "12345678-1234-1234-1234-123456789abc",
            "APP_STORE_CONNECT_API_PRIVATE_KEY": "-----BEGIN PRIVATE KEY-----\nprivate-key-sentinel\n-----END PRIVATE KEY-----",
        }

    def test_release_modes_export_with_automatic_signing_without_renumbering(self):
        for mode in ("publish", "appstore-upload", "internal"):
            with self.subTest(mode=mode):
                options = connect.export_options(mode, TEAM)
                self.assertEqual(options["method"], "app-store-connect")
                self.assertEqual(options["destination"], "export")
                self.assertEqual(options["signingStyle"], "automatic")
                self.assertEqual(options["teamID"], TEAM)
                self.assertIs(options["testFlightInternalTestingOnly"], mode == "internal")
                self.assertIs(options["manageAppVersionAndBuildNumber"], False)
                self.assertNotIn("signingCertificate", options)
                self.assertNotIn("provisioningProfiles", options)
        for invalid in ("appstore", "testflight", ""):
            with self.assertRaises(connect.ConnectError):
                connect.export_options(invalid, TEAM)

    @patch.object(connect.subprocess, "run")
    def test_prepare_and_cleanup_all_release_modes_without_local_signing_material(self, run):
        for mode in ("publish", "appstore-upload", "internal"):
            with self.subTest(mode=mode):
                self.environment["RMT_RELEASE_MODE"] = mode
                env_file = Path(self.environment["GITHUB_ENV"])
                env_file.unlink(missing_ok=True)
                with patch("builtins.print"):
                    connect.prepare(self.environment)
                root = connect.signing_root(self.environment)
                options = plistlib.loads((root / "ExportOptions.plist").read_bytes())
                self.assertEqual(options, connect.export_options(mode, TEAM))
                self.assertEqual(root.stat().st_mode & 0o777, 0o700)
                key = root / "AuthKey_KEY1234567.p8"
                self.assertEqual(key.stat().st_mode & 0o777, 0o600)
                self.assertEqual(key.read_text().strip(), self.environment["APP_STORE_CONNECT_API_PRIVATE_KEY"])
                outputs = dict(line.split("=", 1) for line in env_file.read_text().splitlines())
                self.assertEqual(outputs, {
                    "RMT_CONNECT_API_KEY_PATH": str(key),
                    "RMT_EXPORT_OPTIONS_PLIST": str(root / "ExportOptions.plist"),
                })
                self.assertNotIn("private-key-sentinel", env_file.read_text())
                self.assertEqual({item.name for item in root.iterdir()}, {key.name, "ExportOptions.plist"})
                with patch("builtins.print"):
                    connect.cleanup(self.environment)
                self.assertFalse(root.exists())
        run.assert_not_called()

    def test_invalid_configuration_fails_before_writing_private_material(self):
        invalid_values = {
            "RMT_RELEASE_MODE": "testflight",
            "APPLE_DEVELOPMENT_TEAM": "invalid-team-sentinel",
            "APP_STORE_CONNECT_API_KEY_ID": "invalid-key-id-sentinel",
            "APP_STORE_CONNECT_API_ISSUER_ID": "invalid-issuer-sentinel",
            "APP_STORE_CONNECT_API_PRIVATE_KEY": "invalid-private-key-sentinel",
        }
        for name, value in invalid_values.items():
            with self.subTest(name=name):
                environment = {**self.environment, name: value}
                with self.assertRaises(connect.ConnectError) as failure:
                    connect.prepare(environment)
                self.assertNotIn(value, str(failure.exception))
                self.assertFalse(connect.signing_root(environment).exists())
                self.assertFalse(Path(environment["GITHUB_ENV"]).exists())

    def test_cleanup_after_partial_prepare_preserves_unrelated_files(self):
        self.environment["GITHUB_ENV"] = str(self.root / "missing/github-env")
        with self.assertRaises(OSError):
            connect.prepare(self.environment)
        root = connect.signing_root(self.environment)
        self.assertTrue((root / "AuthKey_KEY1234567.p8").is_file())
        unrelated = root.parent / "unrelated.p8"
        unrelated.write_text("preserve")
        with patch("builtins.print"):
            connect.cleanup(self.environment)
            connect.cleanup(self.environment)
        self.assertFalse(root.exists())
        self.assertEqual(unrelated.read_text(), "preserve")

    def make_ipa(self):
        tauri = self.root / "workspace/tauri"
        tauri.mkdir(parents=True)
        app = self.root / "fixture/Payload/Rail Map Toolkit.app"
        app.mkdir(parents=True)
        (tauri.parent / "package.json").write_text(json.dumps({"version": "3.2.49"}))
        info = {
            "CFBundleIdentifier": connect.BUNDLE_ID,
            "CFBundleShortVersionString": "3.2.49",
            "CFBundleVersion": "84.2",
            "CFBundleExecutable": "Rail Map Toolkit",
            "MinimumOSVersion": "16.0",
            "RMTAppleChannel": "testflight",
        }
        (app / "Info.plist").write_bytes(plistlib.dumps(info))
        (app / "PrivacyInfo.xcprivacy").write_bytes(plistlib.dumps({"NSPrivacyTracking": False}))
        (app / "Rail Map Toolkit").write_bytes(bytes.fromhex("cffaedfe") + b"device binary")
        (app / "embedded.mobileprovision").write_bytes(b"public signed profile")
        (app / "assets/fonts").mkdir(parents=True, exist_ok=True)
        (app / "assets/fonts/Vegur-Regular.ttf").write_bytes(b"font")
        for component in ("", *connect.CHILDREN):
            resource = app / "assets/ui" / component
            resource.mkdir(parents=True, exist_ok=True)
            (resource / "index.html").write_text("<html></html>")
            (resource / "info.json").write_text(json.dumps({"instance": "AppStore"}))
        self.write_ipa(tauri, app)
        return tauri, app

    def write_ipa(self, tauri, app):
        ipa = tauri / IPA
        ipa.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(ipa, "w") as package:
            for item in app.rglob("*"):
                package.write(item, item.relative_to(app.parent.parent))

    def ipa_command(self, arguments, **kwargs):
        output = b""
        if arguments[:3] == ["ditto", "-x", "-k"]:
            with zipfile.ZipFile(arguments[-2]) as package:
                package.extractall(arguments[-1])
        elif arguments[:3] == ["xcrun", "lipo", "-archs"]:
            output = b"arm64\n"
        elif arguments[:3] == ["xcrun", "vtool", "-show-build"]:
            output = b"    platform IOS\n"
        elif arguments[:2] == ["codesign", "-dv"]:
            output = f"Authority=Apple Distribution: Example\nTeamIdentifier={TEAM}\n".encode()
        return subprocess.CompletedProcess(arguments, 0, stdout=output, stderr=b"")

    @patch.object(connect.subprocess, "run")
    def test_verify_signed_ipa_checks_signature_and_removes_extracted_files(self, run):
        run.side_effect = self.ipa_command
        tauri, _ = self.make_ipa()
        with patch("builtins.print"):
            connect.verify(self.environment, tauri)
        calls = [call.args[0] for call in run.call_args_list]
        self.assertTrue(any(arguments[:4] == ["codesign", "--verify", "--deep", "--strict"] for arguments in calls))
        extraction = next(arguments[-1] for arguments in calls if arguments[:3] == ["ditto", "-x", "-k"])
        self.assertFalse(Path(extraction).exists())

    @patch.object(connect.subprocess, "run")
    def test_verify_rejects_wrong_build_minimum_os_and_missing_resources(self, run):
        run.side_effect = self.ipa_command
        tauri, app = self.make_ipa()
        self.environment["RMT_APPLE_BUILD_NUMBER"] = "85.1"
        with self.assertRaisesRegex(connect.ConnectError, "build number"):
            connect.verify(self.environment, tauri)
        self.environment["RMT_APPLE_BUILD_NUMBER"] = "84.2"
        (app / "assets/ui/rmp/index.html").unlink()
        self.write_ipa(tauri, app)
        with self.assertRaisesRegex(connect.ConnectError, "missing a bundled application"):
            connect.verify(self.environment, tauri)
        (app / "assets/ui/rmp/index.html").write_text("<html></html>")
        info = plistlib.loads((app / "Info.plist").read_bytes())
        info["MinimumOSVersion"] = "15.0"
        (app / "Info.plist").write_bytes(plistlib.dumps(info))
        self.write_ipa(tauri, app)
        with self.assertRaisesRegex(connect.ConnectError, "MinimumOSVersion"):
            connect.verify(self.environment, tauri)
        info["MinimumOSVersion"] = "16.0"
        info["RMTAppleChannel"] = "stable"
        (app / "Info.plist").write_bytes(plistlib.dumps(info))
        self.write_ipa(tauri, app)
        with self.assertRaisesRegex(connect.ConnectError, "RMTAppleChannel"):
            connect.verify(self.environment, tauri)
        info["RMTAppleChannel"] = "testflight"
        (app / "Info.plist").write_bytes(plistlib.dumps(info))
        (app / "PrivacyInfo.xcprivacy").unlink()
        self.write_ipa(tauri, app)
        with self.assertRaisesRegex(connect.ConnectError, "PrivacyInfo.xcprivacy"):
            connect.verify(self.environment, tauri)

    @patch.object(connect.subprocess, "run")
    def test_verify_rejects_unsigned_wrong_team_or_unprovisioned_ipa(self, run):
        tauri, app = self.make_ipa()

        def unsigned(arguments, **kwargs):
            if arguments[:2] == ["codesign", "--verify"]:
                return subprocess.CompletedProcess(arguments, 1, stdout=b"", stderr=b"not signed")
            return self.ipa_command(arguments, **kwargs)

        run.side_effect = unsigned
        with self.assertRaisesRegex(connect.ConnectError, "signature verification failed"):
            connect.verify(self.environment, tauri)

        def wrong_team(arguments, **kwargs):
            if arguments[:2] == ["codesign", "-dv"]:
                return subprocess.CompletedProcess(arguments, 0, stdout=b"TeamIdentifier=OTHER12345\n", stderr=b"")
            return self.ipa_command(arguments, **kwargs)

        run.side_effect = wrong_team
        with self.assertRaisesRegex(connect.ConnectError, "different Apple team"):
            connect.verify(self.environment, tauri)
        run.side_effect = self.ipa_command
        (app / "embedded.mobileprovision").unlink()
        self.write_ipa(tauri, app)
        with self.assertRaisesRegex(connect.ConnectError, "embedded provisioning profile"):
            connect.verify(self.environment, tauri)

    def test_sign_jwt_produces_valid_verifiable_es256_token(self):
        ec_key = self.root / "ec.pem"
        p8_key = self.root / "AuthKey_KEY1234567.p8"
        pub_key = self.root / "pub.pem"
        subprocess.run(["/usr/bin/openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", str(ec_key)], check=True)
        subprocess.run(["/usr/bin/openssl", "pkcs8", "-topk8", "-nocrypt", "-in", str(ec_key), "-out", str(p8_key)], check=True)
        subprocess.run(["/usr/bin/openssl", "ec", "-in", str(p8_key), "-pubout", "-out", str(pub_key)], check=True, stderr=subprocess.DEVNULL)

        token, exp = connect.sign_jwt(p8_key, "KEY1234567", "12345678-1234-1234-1234-123456789abc", now=1_700_000_000)
        self.assertEqual(exp, 1_700_000_870)
        header_b64, payload_b64, sig_b64 = token.split(".")
        decode = lambda segment: base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4))
        self.assertEqual(json.loads(decode(header_b64)), {"alg": "ES256", "kid": "KEY1234567", "typ": "JWT"})
        self.assertEqual(
            json.loads(decode(payload_b64)),
            {
                "iss": "12345678-1234-1234-1234-123456789abc",
                "iat": 1_699_999_970,
                "exp": 1_700_000_870,
                "aud": "appstoreconnect-v1",
            },
        )
        raw_sig = decode(sig_b64)
        self.assertEqual(len(raw_sig), 64)
        sig_der_file = self.root / "sig.der"
        sig_der_file.write_bytes(raw_ecdsa_to_der(raw_sig))
        verified = subprocess.run(
            ["/usr/bin/openssl", "dgst", "-sha256", "-verify", str(pub_key), "-signature", str(sig_der_file)],
            input=f"{header_b64}.{payload_b64}".encode("ascii"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        self.assertEqual(verified.returncode, 0, verified.stderr.decode())

    def test_children_loaded_from_shared_apps_manifest(self):
        manifest = json.loads((Path(__file__).resolve().parents[3] / "tauri/scripts/apps.json").read_text())
        self.assertEqual(connect.CHILDREN, tuple(manifest["children"]))

    def test_render_release_notes_matches_github_release_and_excludes_commits(self):
        manifest = {
            "instance": "AppStore",
            "host": {
                "component": "railmapgen.github.io",
                "version": "3.2.50",
                "commit": "abcdef1234567890abcdef1234567890abcdef12",
            },
            "sources": [
                {"component": name, "version": f"1.{index}.0", "commit": "1111111111111111111111111111111111111111"}
                for index, name in enumerate(connect.CHILDREN)
            ],
        }
        notes = connect.render_release_notes(manifest)
        self.assertIn("This application bundles all necessary resources", notes)
        self.assertIn("- railmapgen.github.io: 3.2.50", notes)
        self.assertIn("- rmp: 1.3.0", notes)
        self.assertIn("- rmg-palette: 1.1.0", notes)
        self.assertNotIn("abcdef123456", notes)
        self.assertNotIn("111111111111", notes)

    def test_connect_client_sanitizes_errors_and_retries_transient_failures(self):
        attempts = {"count": 0}
        secret_jwt = "eyJhbGciOiJFUzI1NiJ9.eyJpc3MiOiIxMjMifQ.sig123456789"

        class FlakyOpener:
            def open(self, req, timeout=None):
                attempts["count"] += 1
                if attempts["count"] == 1:
                    raise urllib.error.HTTPError(req.full_url, 503, "Unavailable", {"Retry-After": "1"}, io.BytesIO(b"{}"))
                body = json.dumps({"errors": [{"code": "CONFLICT", "title": "Fail", "detail": f"token {secret_jwt} user@example.com KEY1234567"}]}).encode()
                raise urllib.error.HTTPError(req.full_url, 409, "Conflict", {}, io.BytesIO(body))

        client = connect.ConnectClient(
            self.root / "fake.p8",
            "KEY1234567",
            "12345678-1234-1234-1234-123456789abc",
            opener=FlakyOpener(),
            sleep=lambda _s: None,
        )
        client._token = secret_jwt
        client._token_exp = 9_999_999_999
        with self.assertRaises(connect.ConnectError) as failure:
            client.request("GET", "/apps")
        self.assertEqual(attempts["count"], 2)
        message = str(failure.exception)
        self.assertIn("HTTP 409", message)
        self.assertNotIn(secret_jwt, message)
        self.assertNotIn("user@example.com", message)
        self.assertNotIn("KEY1234567", message)

    def test_preflight_silently_skips_already_live_or_active_review_and_allows_new_version(self):
        tauri = self.root / "workspace/tauri"
        tauri.mkdir(parents=True)
        (tauri.parent / "package.json").write_text(json.dumps({"version": "3.2.49"}))
        output_file = Path(self.environment["GITHUB_OUTPUT"])

        # Non-publish mode skips API calls and proceeds
        self.environment["RMT_RELEASE_MODE"] = "appstore-upload"
        with patch("builtins.print"):
            self.assertTrue(connect.preflight(self.environment, tauri))
        self.assertIn("should_proceed=true", output_file.read_text())

        # Publish mode with READY_FOR_SALE version silently skips
        self.environment["RMT_RELEASE_MODE"] = "publish"
        output_file.unlink()
        live_client = FakeClient(lambda m, p, q, b: (
            {"data": [{"id": "app-1", "attributes": {"bundleId": connect.BUNDLE_ID}}]} if p == "/apps"
            else {"data": [{"id": "ver-1", "attributes": {"versionString": "3.2.49", "appStoreState": "READY_FOR_SALE"}}]}
        ))
        with patch("builtins.print"):
            self.assertFalse(connect.preflight(self.environment, tauri, client=live_client))
        outputs = dict(line.split("=", 1) for line in output_file.read_text().splitlines())
        self.assertEqual(outputs["should_proceed"], "false")
        self.assertIn("READY_FOR_SALE", outputs["skip_reason"])

        # Publish mode with active review submission silently skips
        output_file.unlink()
        active_review_client = FakeClient(lambda m, p, q, b: (
            {"data": [{"id": "app-1", "attributes": {"bundleId": connect.BUNDLE_ID}}]} if p == "/apps"
            else {"data": [{"id": "ver-0", "attributes": {"versionString": "3.2.48", "appStoreState": "READY_FOR_SALE"}}]} if p.endswith("/appStoreVersions")
            else {"data": [{"id": "sub-1", "attributes": {"state": "IN_REVIEW"}}]}
        ))
        with patch("builtins.print"):
            self.assertFalse(connect.preflight(self.environment, tauri, client=active_review_client))
        outputs = dict(line.split("=", 1) for line in output_file.read_text().splitlines())
        self.assertEqual(outputs["should_proceed"], "false")
        self.assertIn("IN_REVIEW", outputs["skip_reason"])

        # Publish mode with new version proceeds
        output_file.unlink()
        eligible_client = FakeClient(lambda m, p, q, b: (
            {"data": [{"id": "app-1", "attributes": {"bundleId": connect.BUNDLE_ID}}]} if p == "/apps"
            else {"data": [{"id": "ver-0", "attributes": {"versionString": "3.2.48", "appStoreState": "READY_FOR_SALE"}}]} if p.endswith("/appStoreVersions")
            else {"data": []}
        ))
        with patch("builtins.print"):
            self.assertTrue(connect.preflight(self.environment, tauri, client=eligible_client))
        outputs = dict(line.split("=", 1) for line in output_file.read_text().splitlines())
        self.assertEqual(outputs["should_proceed"], "true")

    def test_submit_polls_build_updates_compliance_notes_and_submits_with_after_approval(self):
        tauri = self.root / "workspace/tauri"
        artifacts = tauri / ".build/artifacts"
        artifacts.mkdir(parents=True)
        (tauri.parent / "package.json").write_text(json.dumps({"version": "3.2.50"}))
        manifest = {
            "instance": "AppStore",
            "host": {"component": "railmapgen.github.io", "version": "3.2.50", "commit": "a" * 40},
            "sources": [{"component": name, "version": f"2.{i}.0", "commit": "b" * 40} for i, name in enumerate(connect.CHILDREN)],
        }
        (artifacts / "ui-sources.json").write_text(json.dumps(manifest))
        self.environment["RMT_RELEASE_MODE"] = "publish"

        build_polls = {"count": 0}
        now = {"t": 0.0}

        def advance(seconds):
            now["t"] += seconds

        def handler(method, path, query, payload):
            if method == "GET" and path == "/apps":
                return {"data": [{"id": "app-1", "attributes": {"bundleId": connect.BUNDLE_ID}}]}
            if method == "GET" and path == "/builds":
                build_polls["count"] += 1
                state = "PROCESSING" if build_polls["count"] == 1 else "VALID"
                return {"data": [{"id": "build-42", "attributes": {"processingState": state, "usesNonExemptEncryption": None}}]}
            if method == "PATCH" and path == "/builds/build-42":
                return {"data": {"id": "build-42"}}
            if method == "GET" and path == "/apps/app-1/appStoreVersions":
                return {"data": [{"id": "ver-old", "attributes": {"versionString": "3.2.49", "appStoreState": "READY_FOR_SALE"}}]}
            if method == "POST" and path == "/appStoreVersions":
                self.assertEqual(payload["data"]["attributes"]["releaseType"], "AFTER_APPROVAL")
                self.assertEqual(payload["data"]["attributes"]["versionString"], "3.2.50")
                return {"data": {"id": "ver-new"}}
            if method == "GET" and path == "/appStoreVersions/ver-new/appStoreVersionLocalizations":
                return {
                    "data": [
                        {"id": "loc-en", "attributes": {"locale": "en-US"}},
                        {"id": "loc-zh", "attributes": {"locale": "zh-Hans"}},
                    ]
                }
            if method == "PATCH" and path.startswith("/appStoreVersionLocalizations/"):
                self.assertIn("3.2.50", payload["data"]["attributes"]["whatsNew"])
                return {"data": {"id": path.rsplit("/", 1)[-1]}}
            if method == "PATCH" and path == "/appStoreVersions/ver-new/relationships/build":
                self.assertEqual(payload["data"]["id"], "build-42")
                return {}
            if method == "GET" and path == "/apps/app-1/reviewSubmissions":
                return {"data": [{"id": "sub-existing", "attributes": {"state": "READY_FOR_REVIEW"}}]}
            if method == "GET" and path == "/reviewSubmissions/sub-existing/items":
                return {"data": [{"id": "item-stale"}]}
            if method == "DELETE" and path == "/reviewSubmissionItems/item-stale":
                return {}
            if method == "POST" and path == "/reviewSubmissionItems":
                self.assertEqual(payload["data"]["relationships"]["reviewSubmission"]["data"]["id"], "sub-existing")
                self.assertEqual(payload["data"]["relationships"]["appStoreVersion"]["data"]["id"], "ver-new")
                return {"data": {"id": "item-1"}}
            if method == "PATCH" and path == "/reviewSubmissions/sub-existing":
                self.assertIs(payload["data"]["attributes"]["submitted"], True)
                return {"data": {"id": "sub-existing"}}
            raise AssertionError(f"Unexpected API call: {method} {path}")

        client = FakeClient(handler)
        with patch("builtins.print"):
            record = connect.submit(
                self.environment,
                tauri_root=tauri,
                client=client,
                poll_interval=1,
                timeout=30,
                sleep=advance,
                monotonic=lambda: now["t"],
            )
        self.assertEqual(build_polls["count"], 2)
        self.assertTrue(record["submitted"])
        self.assertEqual(record["releaseType"], "AFTER_APPROVAL")
        self.assertEqual(record["localesUpdated"], ["en-US", "zh-Hans"])
        saved = json.loads((artifacts / "asc-submission.json").read_text())
        self.assertEqual(saved, record)
        self.assertNotIn("app-1", json.dumps(saved))
        self.assertNotIn("build-42", json.dumps(saved))

    def test_submit_fails_fast_on_invalid_build(self):
        tauri = self.root / "workspace/tauri"
        artifacts = tauri / ".build/artifacts"
        artifacts.mkdir(parents=True)
        (tauri.parent / "package.json").write_text(json.dumps({"version": "3.2.50"}))
        (artifacts / "ui-sources.json").write_text(
            json.dumps({"appVersion": "3.2.50", "sources": [{"component": "rmg", "version": "1.0.0"}]})
        )
        self.environment["RMT_RELEASE_MODE"] = "publish"
        client = FakeClient(lambda m, p, q, b: (
            {"data": [{"id": "app-1", "attributes": {"bundleId": connect.BUNDLE_ID}}]} if p == "/apps"
            else {"data": [{"id": "build-bad", "attributes": {"processingState": "INVALID"}}]}
        ))
        with self.assertRaisesRegex(connect.ConnectError, "failed Apple processing"):
            connect.submit(self.environment, tauri_root=tauri, client=client, poll_interval=1, timeout=10, sleep=lambda _: None)

    def test_connect_client_does_not_retry_non_idempotent_post(self):
        attempts = {"count": 0}

        class FailingPostOpener:
            def open(self, req, timeout=None):
                attempts["count"] += 1
                raise urllib.error.HTTPError(req.full_url, 503, "Unavailable", {}, io.BytesIO(b"{}"))

        client = connect.ConnectClient(
            self.root / "fake.p8",
            "KEY1234567",
            "12345678-1234-1234-1234-123456789abc",
            opener=FailingPostOpener(),
            sleep=lambda _s: None,
        )
        client._token = "tok"
        client._token_exp = 9_999_999_999
        with self.assertRaises(connect.ConnectError):
            client.request("POST", "/reviewSubmissions", payload={"data": {}})
        self.assertEqual(attempts["count"], 1)

    def test_preflight_paginates_versions_and_recognizes_app_version_state(self):
        tauri = self.root / "workspace/tauri"
        tauri.mkdir(parents=True)
        (tauri.parent / "package.json").write_text(json.dumps({"version": "3.2.49"}))
        self.environment["RMT_RELEASE_MODE"] = "publish"

        def handler(method, path, query, payload):
            if path == "/apps":
                return {"data": [{"id": "app-1", "attributes": {"bundleId": connect.BUNDLE_ID}}]}
            if path == "/apps/app-1/appStoreVersions":
                return {
                    "data": [{"id": "ver-0", "attributes": {"versionString": "3.2.48", "appVersionState": "READY_FOR_DISTRIBUTION"}}],
                    "links": {"next": "https://api.appstoreconnect.apple.com/v1/apps/app-1/appStoreVersions?cursor=p2"},
                }
            if path == "https://api.appstoreconnect.apple.com/v1/apps/app-1/appStoreVersions?cursor=p2":
                return {"data": [{"id": "ver-1", "attributes": {"versionString": "3.2.49", "appVersionState": "WAITING_FOR_EXPORT_COMPLIANCE"}}]}
            raise AssertionError(f"Unexpected call: {method} {path}")

        with patch("builtins.print"):
            self.assertFalse(connect.preflight(self.environment, tauri, client=FakeClient(handler)))

    def test_submit_skips_whats_new_on_first_version_and_clears_earliest_release_date(self):
        tauri = self.root / "workspace/tauri"
        artifacts = tauri / ".build/artifacts"
        artifacts.mkdir(parents=True)
        (tauri.parent / "package.json").write_text(json.dumps({"version": "1.0.0"}))
        (artifacts / "ui-sources.json").write_text(
            json.dumps({"appVersion": "1.0.0", "sources": [{"component": "rmg", "version": "1.0.0"}]})
        )
        self.environment["RMT_RELEASE_MODE"] = "publish"
        patched_version = {}

        def handler(method, path, query, payload):
            if path == "/apps":
                return {"data": [{"id": "app-1", "attributes": {"bundleId": connect.BUNDLE_ID}}]}
            if path == "/builds":
                return {"data": [{"id": "build-1", "attributes": {"processingState": "VALID", "usesNonExemptEncryption": False}}]}
            if path == "/apps/app-1/appStoreVersions":
                return {
                    "data": [{
                        "id": "ver-1",
                        "attributes": {
                            "versionString": "0.9.0",
                            "appVersionState": "PREPARE_FOR_SUBMISSION",
                            "releaseType": "SCHEDULED",
                            "earliestReleaseDate": "2027-01-01T00:00:00Z",
                        },
                    }]
                }
            if method == "PATCH" and path == "/appStoreVersions/ver-1":
                patched_version.update(payload["data"]["attributes"])
                return {"data": {"id": "ver-1"}}
            if method == "PATCH" and path == "/appStoreVersions/ver-1/relationships/build":
                return {}
            if method == "GET" and path == "/apps/app-1/reviewSubmissions":
                return {"data": []}
            if method == "POST" and path == "/reviewSubmissions":
                return {"data": {"id": "sub-1"}}
            if method == "POST" and path == "/reviewSubmissionItems":
                return {"data": {"id": "item-1"}}
            if method == "PATCH" and path == "/reviewSubmissions/sub-1":
                return {"data": {"id": "sub-1"}}
            raise AssertionError(f"Unexpected call: {method} {path}")

        with patch("builtins.print"):
            record = connect.submit(self.environment, tauri_root=tauri, client=FakeClient(handler), poll_interval=1, timeout=10, sleep=lambda _: None)
        self.assertEqual(record["localesUpdated"], [])
        self.assertEqual(patched_version["versionString"], "1.0.0")
        self.assertEqual(patched_version["releaseType"], "AFTER_APPROVAL")
        self.assertIsNone(patched_version["earliestReleaseDate"])

    def test_submit_preserves_non_version_review_submission_items(self):
        tauri = self.root / "workspace/tauri"
        artifacts = tauri / ".build/artifacts"
        artifacts.mkdir(parents=True)
        (tauri.parent / "package.json").write_text(json.dumps({"version": "1.0.0"}))
        (artifacts / "ui-sources.json").write_text(
            json.dumps({"appVersion": "1.0.0", "sources": [{"component": "rmg", "version": "1.0.0"}]})
        )
        self.environment["RMT_RELEASE_MODE"] = "publish"
        deleted = []

        def handler(method, path, query, payload):
            if path == "/apps":
                return {"data": [{"id": "app-1", "attributes": {"bundleId": connect.BUNDLE_ID}}]}
            if path == "/builds":
                return {"data": [{"id": "build-1", "attributes": {"processingState": "VALID", "usesNonExemptEncryption": False}}]}
            if path == "/apps/app-1/appStoreVersions":
                return {"data": [{"id": "ver-1", "attributes": {"versionString": "1.0.0", "appVersionState": "PREPARE_FOR_SUBMISSION"}}]}
            if method == "PATCH" and path == "/appStoreVersions/ver-1":
                return {"data": {"id": "ver-1"}}
            if method == "PATCH" and path == "/appStoreVersions/ver-1/relationships/build":
                return {}
            if method == "GET" and path == "/apps/app-1/reviewSubmissions":
                return {"data": [{"id": "sub-existing", "attributes": {"state": "READY_FOR_REVIEW"}}]}
            if method == "GET" and path == "/reviewSubmissions/sub-existing/items":
                return {
                    "data": [
                        {"id": "item-old-ver", "relationships": {"appStoreVersion": {"data": {"type": "appStoreVersions", "id": "ver-old"}}}},
                        {"id": "item-iap", "relationships": {"inAppPurchaseV2": {"data": {"type": "inAppPurchases", "id": "iap-1"}}}},
                    ]
                }
            if method == "DELETE":
                deleted.append(path)
                return {}
            if method == "POST" and path == "/reviewSubmissionItems":
                return {"data": {"id": "item-new"}}
            if method == "PATCH" and path == "/reviewSubmissions/sub-existing":
                return {"data": {"id": "sub-existing"}}
            raise AssertionError(f"Unexpected call: {method} {path}")

        with patch("builtins.print"):
            connect.submit(self.environment, tauri_root=tauri, client=FakeClient(handler), poll_interval=1, timeout=10, sleep=lambda _: None)
        self.assertEqual(deleted, ["/reviewSubmissionItems/item-old-ver"])


if __name__ == "__main__":
    unittest.main()
