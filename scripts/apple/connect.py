"""Prepare automatic signing, verify a signed IPA, submit to App Store Connect, and clean up credentials."""

import base64
import http.client
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import urllib.error
import urllib.parse
import urllib.request
from uuid import UUID


BUNDLE_ID = "org.railmapgen"
CHILDREN = ("rmg", "rmg-palette", "rmg-templates", "rmp", "rmp-gallery", "rmp-designer", "rma", "rsg")
RELEASE_MODES = {"publish", "appstore-upload", "internal"}
PRIVATE_SUFFIXES = {".p12", ".pfx", ".p8", ".pem", ".key"}
MACHO_MAGIC = {bytes.fromhex(value) for value in (
    "feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"
)}
ASC_API_HOST = "api.appstoreconnect.apple.com"
ASC_API_BASE = f"https://{ASC_API_HOST}/v1"
ASC_JWT_TTL_SECONDS = 900
ASC_JWT_CLOCK_SKEW_SECONDS = 30
ASC_HTTP_TIMEOUT_SECONDS = 30
ASC_HTTP_MAX_RETRIES = 3
ASC_RETRYABLE_STATUSES = {429, 500, 502, 503, 504}
ASC_RETRYABLE_METHODS = {"GET", "HEAD", "PUT", "DELETE", "PATCH"}
BUILD_POLL_INTERVAL_SECONDS = 30
BUILD_POLL_TIMEOUT_SECONDS = 1500
WHATS_NEW_MAX_LENGTH = 4000
BUILD_NUMBER_RE = re.compile(r"^(0|[1-9]\d*)(\.(0|[1-9]\d*)){0,2}$")

EDITABLE_VERSION_STATES = {
    "PREPARE_FOR_SUBMISSION",
    "DEVELOPER_REJECTED",
    "REJECTED",
    "METADATA_REJECTED",
    "INVALID_BINARY",
}
RELEASED_VERSION_STATES = {
    "READY_FOR_SALE",
    "READY_FOR_DISTRIBUTION",
    "REPLACED_WITH_NEW_VERSION",
    "DEVELOPER_REMOVED_FROM_SALE",
    "REMOVED_FROM_SALE",
}
ACTIVE_REVIEW_SUBMISSION_STATES = {"WAITING_FOR_REVIEW", "IN_REVIEW", "CANCELING", "COMPLETING"}
REUSABLE_REVIEW_SUBMISSION_STATES = {"READY_FOR_REVIEW", "UNRESOLVED_ISSUES"}

JWT_RE = re.compile(r"eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
EMAIL_RE = re.compile(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}")
PRIVATE_KEY_RE = re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----")


class ConnectError(Exception):
    pass


def check(condition, message):
    if not condition:
        raise ConnectError(message)


def required(environment, name):
    value = environment.get(name)
    check(isinstance(value, str) and bool(value.strip()), f"{name} is not configured.")
    return value


def command(arguments, message, combine=False, input_bytes=None):
    result = subprocess.run(
        [str(argument) for argument in arguments],
        input=input_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT if combine else subprocess.PIPE,
        check=False,
    )
    check(result.returncode == 0, message)
    return result.stdout


def validate_uuid(value, message):
    try:
        check(isinstance(value, str) and str(UUID(value)) == value.lower(), message)
    except ValueError:
        raise ConnectError(message) from None
    return value


def sanitize_text(text, secrets=()):
    result = str(text)
    for secret in secrets:
        if isinstance(secret, str) and secret.strip():
            result = result.replace(secret, "[redacted]")
            result = result.replace(secret.strip(), "[redacted]")
    result = PRIVATE_KEY_RE.sub("[redacted-private-key]", result)
    result = JWT_RE.sub("[redacted-jwt]", result)
    result = EMAIL_RE.sub("[redacted-email]", result)
    return result


def export_options(release_mode, team):
    check(release_mode in RELEASE_MODES, "Choose publish, appstore-upload, or internal for RMT_RELEASE_MODE.")
    return {
        "method": "app-store-connect",
        "destination": "export",
        "signingStyle": "automatic",
        "teamID": team,
        "manageAppVersionAndBuildNumber": False,
        "uploadSymbols": True,
        "testFlightInternalTestingOnly": release_mode == "internal",
    }


def signing_root(environment):
    runner = Path(required(environment, "RUNNER_TEMP"))
    check(runner.is_absolute(), "RUNNER_TEMP must be an absolute path.")
    return runner / "rmt-app-store-connect"


def write_github_output(environment, values):
    output_path = environment.get("GITHUB_OUTPUT")
    if not output_path:
        return
    check(all("\n" not in str(v) and "\r" not in str(v) for v in values.values()), "Invalid GitHub output value.")
    with Path(output_path).open("a", encoding="utf-8") as stream:
        stream.writelines(f"{name}={value}\n" for name, value in values.items())


def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _read_der_length(data, offset):
    check(offset < len(data), "Invalid DER signature length.")
    first = data[offset]
    offset += 1
    if first < 0x80:
        return first, offset
    num_bytes = first & 0x7F
    check(num_bytes in (1, 2) and offset + num_bytes <= len(data), "Unsupported DER signature length encoding.")
    length = int.from_bytes(data[offset:offset + num_bytes], "big")
    return length, offset + num_bytes


def der_to_raw_ecdsa_signature(der, size=32):
    """Convert an ASN.1 DER ECDSA signature to fixed-width IEEE P1363 (r || s) bytes for JWT ES256."""
    check(len(der) >= 8 and der[0] == 0x30, "Invalid DER ECDSA signature header.")
    seq_len, offset = _read_der_length(der, 1)
    check(offset + seq_len == len(der), "Invalid DER ECDSA signature sequence length.")
    parts = []
    for _ in range(2):
        check(offset < len(der) and der[offset] == 0x02, "Invalid DER ECDSA integer tag.")
        int_len, offset = _read_der_length(der, offset + 1)
        check(int_len > 0 and offset + int_len <= len(der), "Invalid DER ECDSA integer length.")
        value = der[offset:offset + int_len]
        offset += int_len
        if len(value) > 1 and value[0] == 0x00:
            value = value[1:]
        check(len(value) <= size, "ECDSA signature component exceeds P-256 size.")
        parts.append(value.rjust(size, b"\x00"))
    check(offset == len(der), "Unexpected trailing bytes in DER ECDSA signature.")
    return b"".join(parts)


def sign_jwt(key_path, key_id, issuer_id, now=None):
    key_file = Path(key_path)
    check(key_file.is_file(), "App Store Connect API key file is missing.")
    issued = int(time.time()) - ASC_JWT_CLOCK_SKEW_SECONDS if now is None else int(now)
    header = {"alg": "ES256", "kid": key_id, "typ": "JWT"}
    payload = {
        "iss": issuer_id,
        "iat": issued,
        "exp": issued + ASC_JWT_TTL_SECONDS,
        "aud": "appstoreconnect-v1",
    }
    signing_input = (
        f"{b64url(json.dumps(header, separators=(',', ':')).encode('utf-8'))}."
        f"{b64url(json.dumps(payload, separators=(',', ':')).encode('utf-8'))}"
    ).encode("ascii")
    der_signature = command(
        ["/usr/bin/openssl", "dgst", "-sha256", "-sign", str(key_file)],
        "Could not sign App Store Connect API JWT.",
        input_bytes=signing_input,
    )
    raw_signature = der_to_raw_ecdsa_signature(der_signature, size=32)
    return f"{signing_input.decode('ascii')}.{b64url(raw_signature)}", issued + ASC_JWT_TTL_SECONDS


class _RestrictedRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urllib.parse.urlparse(newurl)
        if parsed.scheme != "https" or parsed.hostname != ASC_API_HOST:
            raise ConnectError("Refused unexpected redirect outside App Store Connect API.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class ConnectClient:
    """Minimal zero-dependency App Store Connect REST API client."""

    def __init__(self, key_path, key_id, issuer_id, secrets=(), opener=None, sleep=time.sleep):
        self.key_path = Path(key_path)
        self.key_id = key_id
        self.issuer_id = issuer_id
        self.secrets = tuple(s for s in (*secrets, key_id, issuer_id) if isinstance(s, str) and s.strip())
        self.opener = opener or urllib.request.build_opener(_RestrictedRedirectHandler())
        self.sleep = sleep
        self._token = None
        self._token_exp = 0

    def _bearer_token(self):
        now = time.time()
        if not self._token or now >= self._token_exp - 120:
            self._token, self._token_exp = sign_jwt(self.key_path, self.key_id, self.issuer_id, now=now)
        return self._token

    def _format_api_error(self, status, body_bytes):
        details = []
        try:
            parsed = json.loads(body_bytes.decode("utf-8", errors="replace"))
            for item in parsed.get("errors", [])[:3]:
                code = item.get("code", "")
                title = item.get("title", "")
                detail = item.get("detail", "")
                parts = [part for part in (code, title, detail) if part]
                if parts:
                    details.append(" - ".join(parts))
        except Exception:
            pass
        summary = "; ".join(details) if details else "request rejected by App Store Connect"
        return sanitize_text(f"App Store Connect API error (HTTP {status}): {summary}", self.secrets)

    def request(self, method, path, query=None, payload=None):
        if path.startswith("https://"):
            parsed = urllib.parse.urlparse(path)
            check(
                parsed.scheme == "https" and parsed.hostname == ASC_API_HOST and parsed.path.startswith("/v1/"),
                "Invalid App Store Connect API endpoint.",
            )
            url = path
        else:
            check(path.startswith("/"), "Invalid App Store Connect API path.")
            url = f"{ASC_API_BASE}{path}"
            if query:
                url = f"{url}?{urllib.parse.urlencode(query)}"
            parsed = urllib.parse.urlparse(url)
            check(parsed.scheme == "https" and parsed.hostname == ASC_API_HOST, "Invalid App Store Connect API endpoint.")
        body = None if payload is None else json.dumps(payload).encode("utf-8")
        can_retry = method.upper() in ASC_RETRYABLE_METHODS

        for attempt in range(ASC_HTTP_MAX_RETRIES):
            headers = {
                "Authorization": f"Bearer {self._bearer_token()}",
                "Accept": "application/json",
            }
            if body is not None:
                headers["Content-Type"] = "application/json"
            req = urllib.request.Request(url, data=body, headers=headers, method=method)
            try:
                with self.opener.open(req, timeout=ASC_HTTP_TIMEOUT_SECONDS) as response:
                    raw = response.read()
                    return json.loads(raw.decode("utf-8")) if raw else {}
            except urllib.error.HTTPError as error:
                raw_error = error.read() if error.fp else b""
                if can_retry and error.code in ASC_RETRYABLE_STATUSES and attempt + 1 < ASC_HTTP_MAX_RETRIES:
                    retry_after = error.headers.get("Retry-After") if error.headers else None
                    try:
                        delay = min(30.0, max(1.0, float(retry_after))) if retry_after else float(2 ** (attempt + 1))
                    except ValueError:
                        delay = float(2 ** (attempt + 1))
                    self.sleep(delay)
                    continue
                raise ConnectError(self._format_api_error(error.code, raw_error)) from None
            except (urllib.error.URLError, TimeoutError, http.client.HTTPException, OSError) as error:
                if can_retry and attempt + 1 < ASC_HTTP_MAX_RETRIES:
                    self.sleep(float(2 ** (attempt + 1)))
                    continue
                raise ConnectError(
                    sanitize_text(f"App Store Connect API network failure: {error}", self.secrets)
                ) from None


def make_client(environment):
    key_id = required(environment, "APP_STORE_CONNECT_API_KEY_ID")
    check(bool(re.fullmatch(r"[A-Z0-9]{10}", key_id)), "APP_STORE_CONNECT_API_KEY_ID must be a 10-character key ID.")
    issuer_id = validate_uuid(
        required(environment, "APP_STORE_CONNECT_API_ISSUER_ID"),
        "APP_STORE_CONNECT_API_ISSUER_ID must be a UUID.",
    )
    key_path = required(environment, "RMT_CONNECT_API_KEY_PATH")
    secrets = [
        environment.get(name, "")
        for name in (
            "APPLE_DEVELOPMENT_TEAM",
            "APP_STORE_CONNECT_API_KEY_ID",
            "APP_STORE_CONNECT_API_ISSUER_ID",
            "APP_STORE_CONNECT_API_PRIVATE_KEY",
            "HOME",
            "GITHUB_WORKSPACE",
        )
    ]
    return ConnectClient(key_path, key_id, issuer_id, secrets=secrets)


def load_release_notes_config(config_path=None):
    path = Path(config_path) if config_path else Path(__file__).resolve().with_name("release-notes.json")
    data = json.loads(path.read_text(encoding="utf-8"))
    check(isinstance(data, dict) and "locales" in data and "components" in data, "Invalid release-notes.json format.")
    return data


def resolve_locale_key(locale, available_locales):
    normalized = (locale or "").strip()
    if normalized in available_locales:
        return normalized
    lower = normalized.lower()
    if lower.startswith("zh-hans") or lower in {"zh-cn", "zh-sg"}:
        return "zh-Hans" if "zh-Hans" in available_locales else "en"
    if lower.startswith("zh-hant") or lower in {"zh-tw", "zh-hk", "zh-mo"}:
        return "zh-Hant" if "zh-Hant" in available_locales else "en"
    prefix = lower.split("-", 1)[0]
    for candidate in available_locales:
        if candidate.lower() == prefix:
            return candidate
    return "en"


def render_release_notes(locale, manifest, config=None):
    config = config or load_release_notes_config()
    locales = config["locales"]
    components = config["components"]
    template = locales[resolve_locale_key(locale, locales)]
    app_version = manifest.get("appVersion")
    check(isinstance(app_version, str) and bool(app_version.strip()), "Manifest is missing appVersion.")
    lines = [
        template["summary"].strip(),
        "",
        template["versionsHeading"].strip(),
        f"- {template['hostLabel']}: {app_version.strip()}",
    ]
    sources = manifest.get("sources")
    check(isinstance(sources, list) and bool(sources), "Manifest is missing bundled application sources.")
    for source in sources:
        component = source.get("component", "")
        version = source.get("version", "")
        check(bool(component) and bool(version), "Invalid bundled application entry in manifest.")
        label = components.get(component, component)
        lines.append(f"- {label}: {version}")
    rendered = "\n".join(lines)
    check(len(rendered) <= WHATS_NEW_MAX_LENGTH, "Rendered release notes exceed App Store Connect length limit.")
    return rendered


def version_state(item):
    attrs = item.get("attributes", {})
    return attrs.get("appVersionState") or attrs.get("appStoreState") or ""


def list_all(client, path, query=None, max_pages=20):
    items = []
    next_path = path
    next_query = query
    for _ in range(max_pages):
        response = client.request("GET", next_path, query=next_query)
        items.extend(response.get("data", []))
        next_link = (response.get("links") or {}).get("next")
        if not next_link:
            return items
        next_path = next_link
        next_query = None
    raise ConnectError("App Store Connect pagination exceeded safety limit.")


def validate_build_number(value):
    check(
        isinstance(value, str) and value.strip() == value and bool(BUILD_NUMBER_RE.fullmatch(value)),
        "RMT_APPLE_BUILD_NUMBER must contain one to three dot-separated integers without leading zeros.",
    )
    return value


def find_app_id(client):
    response = client.request("GET", "/apps", query={"filter[bundleId]": BUNDLE_ID, "limit": "5"})
    apps = response.get("data", [])
    matches = [app for app in apps if app.get("attributes", {}).get("bundleId") == BUNDLE_ID]
    check(len(matches) == 1, f"Expected one App Store Connect app for {BUNDLE_ID}, found {len(matches)}.")
    return matches[0]["id"]


def prepare(environment):
    release_mode = required(environment, "RMT_RELEASE_MODE")
    export_options(release_mode, "")
    if environment.get("RMT_APPLE_BUILD_NUMBER"):
        validate_build_number(environment["RMT_APPLE_BUILD_NUMBER"])
    team = required(environment, "APPLE_DEVELOPMENT_TEAM")
    check(bool(re.fullmatch(r"[A-Z0-9]{10}", team)), "APPLE_DEVELOPMENT_TEAM must be a 10-character team ID.")
    key_id = required(environment, "APP_STORE_CONNECT_API_KEY_ID")
    check(bool(re.fullmatch(r"[A-Z0-9]{10}", key_id)), "APP_STORE_CONNECT_API_KEY_ID must be a 10-character key ID.")
    validate_uuid(required(environment, "APP_STORE_CONNECT_API_ISSUER_ID"), "APP_STORE_CONNECT_API_ISSUER_ID must be a UUID.")
    key = required(environment, "APP_STORE_CONNECT_API_PRIVATE_KEY").replace("\r\n", "\n").replace("\r", "\n").strip()
    check(key.startswith("-----BEGIN PRIVATE KEY-----") and key.endswith("-----END PRIVATE KEY-----"), "APP_STORE_CONNECT_API_PRIVATE_KEY must contain the contents of the .p8 file.")
    github_env = Path(required(environment, "GITHUB_ENV"))
    root = signing_root(environment)
    check(not root.exists() and not root.is_symlink(), "The temporary Connect signing directory already exists.")
    root.mkdir(mode=0o700, parents=True)
    api_key = root / f"AuthKey_{key_id}.p8"
    fd = os.open(api_key, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        stream.write(key + "\n")
    options_file = root / "ExportOptions.plist"
    options_file.write_bytes(plistlib.dumps(export_options(release_mode, team)))
    values = {
        "RMT_CONNECT_API_KEY_PATH": str(api_key),
        "RMT_EXPORT_OPTIONS_PLIST": str(options_file),
    }
    check(all("\n" not in value and "\r" not in value for value in values.values()), "Invalid path in the signing environment.")
    with github_env.open("a", encoding="utf-8") as stream:
        stream.writelines(f"{name}={value}\n" for name, value in values.items())
    print(f"Prepared App Store Connect API key and automatic-signing options ({release_mode}).")


def preflight(environment, tauri_root=None, client=None):
    release_mode = required(environment, "RMT_RELEASE_MODE")
    export_options(release_mode, "")
    if environment.get("RMT_APPLE_BUILD_NUMBER"):
        validate_build_number(environment["RMT_APPLE_BUILD_NUMBER"])
    if release_mode != "publish":
        write_github_output(environment, {"should_proceed": "true", "skip_reason": ""})
        print(f"Preflight skipped for release mode {release_mode}.")
        return True
    tauri_root = Path(tauri_root or Path.cwd())
    version = json.loads((tauri_root.parent / "package.json").read_text(encoding="utf-8"))["version"]
    client = client or make_client(environment)
    app_id = find_app_id(client)

    versions = list_all(
        client,
        f"/apps/{app_id}/appStoreVersions",
        query={"filter[platform]": "IOS", "limit": "50"},
    )
    for item in versions:
        attrs = item.get("attributes", {})
        state = version_state(item)
        if attrs.get("versionString") == version and state not in EDITABLE_VERSION_STATES:
            reason = (
                f"Version {version} is already in state {state or 'UNKNOWN'} on App Store Connect; "
                "bump package.json version before publishing a new App Store release."
            )
            write_github_output(environment, {"should_proceed": "false", "skip_reason": reason})
            print(f"::notice::{reason}")
            return False

    submissions = list_all(
        client,
        f"/apps/{app_id}/reviewSubmissions",
        query={"filter[platform]": "IOS", "filter[state]": ",".join(sorted(ACTIVE_REVIEW_SUBMISSION_STATES)), "limit": "50"},
    )
    if submissions:
        state = submissions[0].get("attributes", {}).get("state", "IN_REVIEW")
        reason = f"An iOS App Review submission is already active ({state}); skipping automated release."
        write_github_output(environment, {"should_proceed": "false", "skip_reason": reason})
        print(f"::notice::{reason}")
        return False

    write_github_output(environment, {"should_proceed": "true", "skip_reason": ""})
    print(f"Preflight passed: iOS version {version} is eligible for App Store Connect submission.")
    return True


def verify(environment, tauri_root=None):
    tauri_root = Path(tauri_root or Path.cwd())
    ipa = tauri_root / "gen/apple/build/arm64/Rail Map Toolkit.ipa"
    check(ipa.is_file(), "The signed device IPA is missing.")
    with TemporaryDirectory(prefix="rmt-connect-verify-") as extracted:
        # ditto preserves bundle metadata and symlinks for codesign verification.
        command(["ditto", "-x", "-k", ipa, extracted], "Could not extract the signed IPA.")
        apps = list((Path(extracted) / "Payload").glob("*.app"))
        check(len(apps) == 1, "Expected one signed device application in the IPA.")
        verify_app(environment, tauri_root, apps[0])


def verify_privacy_manifest(privacy_path):
    check(privacy_path.is_file(), "IPA is missing PrivacyInfo.xcprivacy.")
    privacy = plistlib.loads(privacy_path.read_bytes())
    check(privacy.get("NSPrivacyTracking") is False, "PrivacyInfo.xcprivacy must set NSPrivacyTracking to false.")
    accessed = privacy.get("NSPrivacyAccessedAPITypes")
    check(isinstance(accessed, list), "PrivacyInfo.xcprivacy is missing NSPrivacyAccessedAPITypes.")
    required_reasons = (
        ("NSPrivacyAccessedAPICategoryFileTimestamp", "C617.1"),
        ("NSPrivacyAccessedAPICategorySystemBootTime", "35F9.1"),
    )
    for api_type, reason in required_reasons:
        declared = any(
            isinstance(entry, dict)
            and entry.get("NSPrivacyAccessedAPIType") == api_type
            and reason in (entry.get("NSPrivacyAccessedAPITypeReasons") or [])
            for entry in accessed
        )
        check(declared, f"PrivacyInfo.xcprivacy must declare {api_type} ({reason}).")


def verify_app(environment, tauri_root, app):
    info = plistlib.loads((app / "Info.plist").read_bytes())
    version = json.loads((tauri_root.parent / "package.json").read_text())["version"]
    build_number = required(environment, "RMT_APPLE_BUILD_NUMBER")
    team = required(environment, "APPLE_DEVELOPMENT_TEAM")
    check(info.get("CFBundleIdentifier") == BUNDLE_ID, "IPA bundle identifier does not match the Connect application.")
    check(info.get("CFBundleShortVersionString") == version, "IPA version does not match package.json.")
    check(info.get("CFBundleVersion") == build_number, "IPA build number does not match this workflow run.")
    check(sorted(info.get("UIDeviceFamily", [])) == [1, 2], "IPA must support iPhone and iPad.")
    check(bool(info.get("NSPhotoLibraryAddUsageDescription")), "Missing photo-library export purpose.")
    check(info.get("ITSAppUsesNonExemptEncryption") is False, "IPA must declare ITSAppUsesNonExemptEncryption as false.")
    verify_privacy_manifest(app / "PrivacyInfo.xcprivacy")
    scene = info.get("UIApplicationSceneManifest", {})
    check(scene.get("UIApplicationSupportsMultipleScenes") is False, "Expected the single-scene host.")
    configurations = scene.get("UISceneConfigurations", {}).get("UIWindowSceneSessionRoleApplication", [])
    check(bool(configurations) and configurations[0].get("UISceneDelegateClassName") == "RMTSceneDelegate", "Missing native scene lifecycle.")
    executable_name = info.get("CFBundleExecutable", "")
    check(bool(executable_name) and Path(executable_name).name == executable_name, "Invalid IPA executable.")
    executable = app / executable_name
    check(command(["xcrun", "lipo", "-archs", executable], "Could not inspect IPA architecture.").strip() == b"arm64", "IPA is not an arm64 device build.")
    platform = command(["xcrun", "vtool", "-show-build", executable], "Could not inspect the IPA platform.").decode()
    check(bool(re.search(r"^\s*platform IOS\s*$", platform, re.M)), "IPA is not an iPhone device binary.")
    check((app / "embedded.mobileprovision").is_file(), "The signed IPA has no embedded provisioning profile.")
    command(["codesign", "--verify", "--deep", "--strict", app], "IPA code signature verification failed.")
    signature = command(["codesign", "-dv", "--verbose=4", app], "Could not inspect the IPA signature.", combine=True).decode()
    check(bool(re.search(rf"^TeamIdentifier={re.escape(team)}\s*$", signature, re.M)), "IPA signature belongs to a different Apple team.")

    ui = app / "assets/ui"
    for entry in [Path("index.html"), *(Path(name) / "index.html" for name in CHILDREN)]:
        html = ui / entry
        check(html.is_file(), "IPA is missing a bundled application.")
        check("rmt-native-edge-to-edge" in html.read_text(), "A bundled application is missing the native adapter.")
        runtime_info = json.loads(html.with_name("info.json").read_text())
        check(runtime_info.get("instance") == "AppStore", "A bundled application has the wrong runtime instance.")
    ui_sources_path = ui / "_rmt-native/ui-sources.json"
    if ui_sources_path.is_file():
        ui_sources = json.loads(ui_sources_path.read_text())
        check(
            all(source.get("kind") != "local" for source in ui_sources.get("sources", [])),
            "IPA includes a local resource override.",
        )
    fonts = app / "assets/fonts"
    check(fonts.is_dir() and any(fonts.iterdir()), "IPA is missing bundled fonts.")
    check(not list(ui.rglob(".git")), "IPA includes bundled Git metadata.")
    private_paths = [environment[name].encode() for name in ("HOME", "GITHUB_WORKSPACE") if environment.get(name)]
    for path in app.rglob("*"):
        check(path.suffix.lower() not in PRIVATE_SUFFIXES, "IPA includes a private signing file.")
        check(path.suffix.lower() not in {".dsym", ".bcsymbolmap"}, "IPA includes debug symbols in the application.")
        if path.is_file() and not path.is_symlink():
            with path.open("rb") as stream:
                is_macho = stream.read(4) in MACHO_MAGIC
            if is_macho:
                data = path.read_bytes()
                check(all(value not in data for value in private_paths), "IPA binary contains a private runner path.")
    print(f"Verified signed arm64 iOS IPA {version} ({build_number}).")


def wait_for_build(client, app_id, version, build_number, poll_interval=BUILD_POLL_INTERVAL_SECONDS, timeout=BUILD_POLL_TIMEOUT_SECONDS, sleep=time.sleep, monotonic=time.monotonic):
    deadline = monotonic() + timeout
    while True:
        builds = client.request(
            "GET",
            "/builds",
            query={
                "filter[app]": app_id,
                "filter[preReleaseVersion.version]": version,
                "filter[version]": build_number,
                "limit": "5",
            },
        ).get("data", [])
        if builds:
            build = builds[0]
            state = build.get("attributes", {}).get("processingState", "")
            if state == "VALID":
                return build
            if state in {"FAILED", "INVALID"}:
                raise ConnectError(f"Uploaded iOS build {version} ({build_number}) failed Apple processing ({state}).")
        if monotonic() >= deadline:
            raise ConnectError(f"Timed out waiting for iOS build {version} ({build_number}) to finish Apple processing.")
        sleep(poll_interval)


def ensure_app_store_version(client, app_id, version):
    versions = list_all(
        client,
        f"/apps/{app_id}/appStoreVersions",
        query={"filter[platform]": "IOS", "limit": "50"},
    )
    has_released_version = any(version_state(item) in RELEASED_VERSION_STATES for item in versions)
    for item in versions:
        attrs = item.get("attributes", {})
        state = version_state(item)
        if attrs.get("versionString") == version and state not in EDITABLE_VERSION_STATES:
            raise ConnectError(
                f"Version {version} is already in state {state or 'UNKNOWN'} on App Store Connect."
            )

    editable = [item for item in versions if version_state(item) in EDITABLE_VERSION_STATES]
    exact = next((item for item in editable if item.get("attributes", {}).get("versionString") == version), None)
    target = exact or (editable[0] if editable else None)
    if target:
        target_attrs = target.get("attributes", {})
        attrs = {"releaseType": "AFTER_APPROVAL"}
        if target_attrs.get("versionString") != version:
            attrs["versionString"] = version
        if target_attrs.get("releaseType") == "SCHEDULED" or target_attrs.get("earliestReleaseDate"):
            attrs["earliestReleaseDate"] = None
        updated = client.request(
            "PATCH",
            f"/appStoreVersions/{target['id']}",
            payload={"data": {"type": "appStoreVersions", "id": target["id"], "attributes": attrs}},
        )
        return updated.get("data", target)["id"], has_released_version

    created = client.request(
        "POST",
        "/appStoreVersions",
        payload={
            "data": {
                "type": "appStoreVersions",
                "attributes": {
                    "platform": "IOS",
                    "versionString": version,
                    "releaseType": "AFTER_APPROVAL",
                },
                "relationships": {
                    "app": {"data": {"type": "apps", "id": app_id}},
                },
            }
        },
    )
    return created["data"]["id"], has_released_version


def submit(
    environment,
    tauri_root=None,
    client=None,
    poll_interval=BUILD_POLL_INTERVAL_SECONDS,
    timeout=BUILD_POLL_TIMEOUT_SECONDS,
    sleep=time.sleep,
    monotonic=time.monotonic,
):
    release_mode = required(environment, "RMT_RELEASE_MODE")
    check(release_mode == "publish", "submit is only valid when RMT_RELEASE_MODE is publish.")
    tauri_root = Path(tauri_root or Path.cwd())
    version = json.loads((tauri_root.parent / "package.json").read_text(encoding="utf-8"))["version"]
    build_number = validate_build_number(required(environment, "RMT_APPLE_BUILD_NUMBER"))
    manifest = json.loads((tauri_root / ".build/artifacts/ui-sources.json").read_text(encoding="utf-8"))
    notes_config = load_release_notes_config()
    client = client or make_client(environment)

    app_id = find_app_id(client)
    build = wait_for_build(
        client,
        app_id,
        version,
        build_number,
        poll_interval=poll_interval,
        timeout=timeout,
        sleep=sleep,
        monotonic=monotonic,
    )
    build_id = build["id"]

    if build.get("attributes", {}).get("usesNonExemptEncryption") is not False:
        client.request(
            "PATCH",
            f"/builds/{build_id}",
            payload={"data": {"type": "builds", "id": build_id, "attributes": {"usesNonExemptEncryption": False}}},
        )

    version_id, has_released_version = ensure_app_store_version(client, app_id, version)

    updated_locales = []
    if has_released_version:
        localizations = list_all(
            client,
            f"/appStoreVersions/{version_id}/appStoreVersionLocalizations",
            query={"limit": "50"},
        )
        check(bool(localizations), "App Store version has no localizations to update.")
        for loc in localizations:
            locale = loc.get("attributes", {}).get("locale", "en-US")
            whats_new = render_release_notes(locale, manifest, config=notes_config)
            client.request(
                "PATCH",
                f"/appStoreVersionLocalizations/{loc['id']}",
                payload={
                    "data": {
                        "type": "appStoreVersionLocalizations",
                        "id": loc["id"],
                        "attributes": {"whatsNew": whats_new},
                    }
                },
            )
            updated_locales.append(locale)

    client.request(
        "PATCH",
        f"/appStoreVersions/{version_id}/relationships/build",
        payload={"data": {"type": "builds", "id": build_id}},
    )

    reusable = list_all(
        client,
        f"/apps/{app_id}/reviewSubmissions",
        query={"filter[platform]": "IOS", "filter[state]": ",".join(sorted(REUSABLE_REVIEW_SUBMISSION_STATES)), "limit": "50"},
    )
    if reusable:
        submission_id = reusable[0]["id"]
        existing_items = list_all(client, f"/reviewSubmissions/{submission_id}/items", query={"limit": "50"})
        for item in existing_items:
            client.request("DELETE", f"/reviewSubmissionItems/{item['id']}")
    else:
        submission = client.request(
            "POST",
            "/reviewSubmissions",
            payload={
                "data": {
                    "type": "reviewSubmissions",
                    "attributes": {"platform": "IOS"},
                    "relationships": {"app": {"data": {"type": "apps", "id": app_id}}},
                }
            },
        )["data"]
        submission_id = submission["id"]

    client.request(
        "POST",
        "/reviewSubmissionItems",
        payload={
            "data": {
                "type": "reviewSubmissionItems",
                "relationships": {
                    "reviewSubmission": {"data": {"type": "reviewSubmissions", "id": submission_id}},
                    "appStoreVersion": {"data": {"type": "appStoreVersions", "id": version_id}},
                },
            }
        },
    )

    client.request(
        "PATCH",
        f"/reviewSubmissions/{submission_id}",
        payload={"data": {"type": "reviewSubmissions", "id": submission_id, "attributes": {"submitted": True}}},
    )

    record = {
        "version": version,
        "buildNumber": build_number,
        "releaseMode": release_mode,
        "releaseType": "AFTER_APPROVAL",
        "localesUpdated": sorted(updated_locales),
        "submitted": True,
    }
    artifacts = tauri_root / ".build/artifacts"
    artifacts.mkdir(parents=True, exist_ok=True)
    (artifacts / "asc-submission.json").write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    print(f"Submitted iOS {version} ({build_number}) for App Review with automatic release after approval.")
    return record


def cleanup(environment):
    root = signing_root(environment)
    check(not root.is_symlink(), "Refusing to clean an unexpected signing directory.")
    if not root.exists():
        return
    check(root.is_dir(), "Refusing to clean an unexpected signing directory.")
    shutil.rmtree(root)
    print("Removed temporary App Store Connect API key.")


def main(arguments=None):
    arguments = sys.argv[1:] if arguments is None else arguments
    actions = {
        "prepare": prepare,
        "preflight": preflight,
        "verify": verify,
        "submit": submit,
        "cleanup": cleanup,
    }
    check(
        len(arguments) == 1 and arguments[0] in actions,
        "Usage: connect.py prepare|preflight|verify|submit|cleanup",
    )
    actions[arguments[0]](os.environ)


if __name__ == "__main__":
    try:
        main()
    except ConnectError as error:
        print(f"::error::{error}", file=sys.stderr)
        sys.exit(1)
    except Exception:
        # Filesystem/parser errors can contain credentials or private paths.
        print("::error::App Store Connect helper failed; check signing configuration and IPA contents.", file=sys.stderr)
        sys.exit(1)
