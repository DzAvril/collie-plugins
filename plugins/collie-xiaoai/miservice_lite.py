"""Zero-dependency pure-Python Xiaomi Cloud client (MiAccount + MiNA + MIoT).

Adapted from Yonsm/MiService protocol for synchronous threaded use in Collie plugins:
- Pure Python 3.9+ stdlib (`urllib.request`, `http.cookies`, `hashlib`, `hmac`, `json`)
- Interactive web-friendly OTP state machine (no terminal input, never persists passwords)
- Automatic `passToken` persistence (0600) and silent `serviceToken` refresh
- MiNA device list, ubus TTS, `player_stop`, `play_by_url` / `play_by_music_url`
- Conversation polling (`device_profile/v2/conversation` with `nlp_result_get` fallback)
- MIoT Action TTS fallback (LX06 `[5,1]`, OH2P `[7,3]`, L15A `[7,3]`, etc.) and home room mapping
"""

from __future__ import annotations

from base64 import b64decode, b64encode
from dataclasses import dataclass
from hashlib import md5, sha1, sha256
from hmac import new as hmac_new
from http.cookiejar import CookieJar
from http.cookies import SimpleCookie
import json
import os
import secrets
from string import ascii_letters, digits
import sys
import threading
import time
from typing import Any, Callable
from urllib import parse, request as urlrequest

ACCOUNT_BASE = "https://account.xiaomi.com"
_JSON_PREFIX = b"&&&START&&&"
_RATE_LIMIT_CODE = 70022
_RETRY_MAX = 5
_COOLDOWN_SEC = 7200
_OTP_TTL_SEC = 300

UA_LOGIN = (
    "APP/com.xiaomi.mihome APPV/11.3.203 iosPassportSDK/4.2.50 iOS/26.3.1 "
    "MK/aVBob25lMTcsMg== DEVT/aVBob25l DEVS/aU9T BRA/QXBwbGU= L/zh_CN"
)
UA_OTP = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Mobile/15E148 iOS/26.3.1 MiHome/11.3.203 iPhone/iPhone17,2 "
    "Platform/iPhone Region/CN /xiaomi/miuibrowser/4.3/smartHome/ios/iPhone17,2/11.3.203 "
    "APP/com.xiaomi.mihome APPV/11.3.203 iosPassportSDK/4.2.50 iOS/26.3.1 L/zh_CN"
)
UA_MIIO = (
    "iOS-18.5-9.6.603-iPhone12,3--D7744744F7AF32F0544445285880DD63E47D9BE9-"
    "8816080-84A3F44E137B71AE-iPhone"
)
UA_MINA = (
    "MiHome/6.0.103 (com.xiaomi.mihome; build:6.0.103.1; iOS 14.4.0) "
    "Alamofire/6.0.103 MICO/iOSApp/appStore/6.0.103"
)

# Devices requiring player_play_music instead of player_play_url
USE_PLAY_MUSIC_API = frozenset({
    "LX04", "LX05", "LX5A", "L05B", "L05C", "L06", "L06A",
    "X08A", "X10A", "X08C", "X08E", "X8F", "X4B", "ASX4B",
    "OH2", "OH2P", "X6A",
})


@dataclass(frozen=True)
class HardwareProfile:
    code: str
    label: str
    miot_tts: tuple[int, int] | None = None
    miot_cmd: tuple[int, int] | None = None
    miot_playing: tuple[int, int, int] | None = None
    play_music: bool = False


HARDWARE_PROFILES: dict[str, HardwareProfile] = {
    "LX06": HardwareProfile("LX06", "小爱音箱 Pro", miot_tts=(5, 1), miot_cmd=(5, 5), miot_playing=(3, 1, 1), play_music=False),
    "OH2P": HardwareProfile("OH2P", "小爱音箱 Pro（新款）", miot_tts=(7, 3), miot_cmd=(7, 4), miot_playing=(3, 1, 1), play_music=True),
    "L15A": HardwareProfile("L15A", "小米 AI 音箱（第二代）", miot_tts=(7, 3), miot_cmd=(7, 4), miot_playing=(3, 1, 1), play_music=False),
    "L06A": HardwareProfile("L06A", "小爱音箱", miot_tts=(5, 1), miot_cmd=(5, 5), miot_playing=(3, 1, 1), play_music=True),
    "L09A": HardwareProfile("L09A", "小爱音箱 Art", miot_tts=(3, 1), miot_cmd=(3, 4), miot_playing=(3, 1, 1), play_music=False),
    "L09B": HardwareProfile("L09B", "小爱音箱 Art 电池版", miot_tts=(3, 1), miot_cmd=(3, 4), miot_playing=(3, 1, 1), play_music=False),
    "S12": HardwareProfile("S12", "小米 AI 音箱", miot_tts=(5, 1), miot_cmd=(5, 5), miot_playing=(3, 1, 1), play_music=False),
    "S12A": HardwareProfile("S12A", "小米 AI 音箱", miot_tts=(5, 1), miot_cmd=(5, 5), miot_playing=(3, 1, 1), play_music=False),
    "LX01": HardwareProfile("LX01", "小爱音箱 mini", miot_tts=(5, 1), miot_cmd=(5, 5), play_music=False),
    "LX04": HardwareProfile("LX04", "小爱触屏音箱", miot_tts=(5, 1), miot_cmd=(5, 4), play_music=True),
    "LX05": HardwareProfile("LX05", "小爱音箱 Play", miot_tts=(5, 1), miot_cmd=(5, 5), play_music=True),
    "LX05A": HardwareProfile("LX05A", "小爱音箱 Play 增强版", miot_tts=(5, 1), miot_cmd=(5, 5), play_music=True),
    "LX5A": HardwareProfile("LX5A", "小爱音箱 Play（增强版）", miot_tts=(5, 1), miot_cmd=(5, 5), play_music=True),
    "L05B": HardwareProfile("L05B", "小爱音箱 Play", miot_tts=(5, 3), miot_cmd=(5, 4), play_music=True),
    "L05C": HardwareProfile("L05C", "小爱音箱 Play 增强版", miot_tts=(5, 3), miot_cmd=(5, 4), play_music=True),
    "L17A": HardwareProfile("L17A", "Xiaomi Sound Pro", miot_tts=(7, 3), miot_cmd=(7, 4), miot_playing=(3, 1, 1), play_music=False),
    "L16A": HardwareProfile("L16A", "Xiaomi Sound", miot_tts=(7, 3), miot_cmd=(7, 4), miot_playing=(3, 1, 1), play_music=False),
    "OH2": HardwareProfile("OH2", "Xiaomi Sound Move", miot_tts=(7, 3), miot_cmd=(7, 4), play_music=True),
    "X10A": HardwareProfile("X10A", "小米智能家庭屏 10", miot_tts=(7, 3), miot_cmd=(7, 4), play_music=True),
    "X6A": HardwareProfile("X6A", "小米智能家庭屏 6", miot_tts=(7, 3), miot_cmd=(7, 4), play_music=True),
    "X08E": HardwareProfile("X08E", "红米小爱触屏音箱 Pro 8", miot_tts=(7, 3), miot_cmd=(7, 4), play_music=True),
    "X8F": HardwareProfile("X8F", "小米小爱音箱触屏版 Pro 8", miot_tts=(7, 3), miot_cmd=(7, 4), play_music=True),
}


def hardware_profile(hardware: str) -> HardwareProfile:
    code = (hardware or "").strip().upper()
    if code in HARDWARE_PROFILES:
        return HARDWARE_PROFILES[code]
    return HardwareProfile(
        code=code or "UNKNOWN",
        label=f"小爱音箱（{code}）" if code else "小爱音箱",
        miot_tts=(5, 1),
        miot_cmd=(5, 5),
        miot_playing=(3, 1, 1),
        play_music=code in USE_PLAY_MUSIC_API,
    )


def random_alnum(length: int) -> str:
    alphabet = ascii_letters + digits
    return "".join(secrets.choice(alphabet) for _ in range(length))


def parse_mi_json(raw: bytes) -> dict:
    if raw.startswith(_JSON_PREFIX):
        raw = raw[len(_JSON_PREFIX) :]
    if not raw:
        return {}
    try:
        parsed = json.loads(raw.decode("utf-8", errors="replace"))
        return parsed if isinstance(parsed, dict) else {"data": parsed}
    except ValueError:
        return {}


def mask_user_id(user_id: str | int | None) -> str:
    s = str(user_id or "").strip()
    if not s:
        return ""
    if len(s) <= 4:
        return "*" * len(s)
    return f"{s[:2]}****{s[-2:]}"


def rc4(key: bytes, data: bytes) -> bytes:
    """Pure-Python RC4 with 1024-byte drop (matching MiIO protocol)."""
    s = list(range(256))
    j = 0
    klen = len(key)
    for i in range(256):
        j = (j + s[i] + key[i % klen]) & 0xFF
        s[i], s[j] = s[j], s[i]
    i = j = 0
    for _ in range(1024):
        i = (i + 1) & 0xFF
        j = (j + s[i]) & 0xFF
        s[i], s[j] = s[j], s[i]
    out = bytearray(len(data))
    for idx, byte in enumerate(data):
        i = (i + 1) & 0xFF
        j = (j + s[i]) & 0xFF
        s[i], s[j] = s[j], s[i]
        out[idx] = byte ^ s[(s[i] + s[j]) & 0xFF]
    return bytes(out)


class MiError(Exception):
    """Base error for Xiaomi Cloud operations."""


class MiAuthError(MiError):
    """Raised when Xiaomi authentication or token refresh fails."""


@dataclass
class HttpResponse:
    status: int
    body: bytes
    cookies: dict[str, str]
    url: str

    def text(self) -> str:
        return self.body.decode("utf-8", errors="replace")

    def json(self) -> dict:
        return parse_mi_json(self.body)


class _MergingCookieProcessor(urlrequest.HTTPCookieProcessor):
    """Cookie processor that forwards Set-Cookie across every 302 redirect hop and merges per-request cookies."""

    def __init__(
        self,
        cookiejar: CookieJar,
        extra_cookies: dict[str, str] | None = None,
        extra_host: str = "",
    ) -> None:
        super().__init__(cookiejar)
        self._extra_cookies = {k: str(v) for k, v in (extra_cookies or {}).items() if v is not None}
        self._extra_host = extra_host.lower()
        self.collected_cookies: dict[str, str] = {}

    def http_request(self, request):
        # Clear any stale Cookie header carried across redirect hops so CookieJar recomputes fresh cookies
        request.unredirected_hdrs.pop("Cookie", None)
        request.headers.pop("Cookie", None)
        self.cookiejar.add_cookie_header(request)

        req_host = (parse.urlparse(request.full_url).hostname or "").lower()
        if self._extra_cookies and (not self._extra_host or req_host == self._extra_host):
            existing_hdr = request.get_header("Cookie") or ""
            pairs: dict[str, str] = {}
            for part in existing_hdr.split(";"):
                if "=" in part:
                    k, v = part.split("=", 1)
                    pairs[k.strip()] = v.strip()
            # Explicit caller cookies override stale jar values on the target host
            pairs.update(self._extra_cookies)
            if pairs:
                request.add_unredirected_header("Cookie", "; ".join(f"{k}={v}" for k, v in pairs.items()))
        return request

    def http_response(self, request, response):
        # Store Set-Cookie into CookieJar (handles Domain, Path, Expires, Max-Age=0 per RFC 6265)
        self.cookiejar.extract_cookies(response, request)
        resp_headers = getattr(response, "headers", None)
        if resp_headers is not None:
            sc = SimpleCookie()
            for hdr in resp_headers.get_all("Set-Cookie") or []:
                try:
                    sc.load(hdr)
                except Exception:
                    continue
            for k, morsel in sc.items():
                max_age = str(morsel.get("max-age") or "").strip()
                if max_age == "0" or morsel.value in ("", "EXPIRED"):
                    continue
                self.collected_cookies[k] = morsel.value
        return response

    https_request = http_request
    https_response = http_response


class SyncHttpSession:
    """Thread-safe urllib HTTP session backed by http.cookiejar.CookieJar.

    Properly forwards Set-Cookie headers across multi-hop 302 redirects and respects
    Domain/Path/Expires/Max-Age=0 semantics required by Xiaomi's OTP redirect chain.
    """

    def __init__(self, timeout: float = 15.0) -> None:
        self._timeout = timeout
        self._lock = threading.Lock()
        self._cookie_jar = CookieJar()

    def clear_cookies(self) -> None:
        with self._lock:
            self._cookie_jar.clear()

    def get_cookie(self, name: str, domain_suffix: str = "") -> str | None:
        suffix = domain_suffix.lower().lstrip(".")
        with self._lock:
            matched: str | None = None
            for c in self._cookie_jar:
                if c.name != name or not c.value or c.value == "EXPIRED":
                    continue
                if suffix and not c.domain.lower().lstrip(".").endswith(suffix):
                    continue
                matched = c.value
            return matched

    def cookie_names(self, domain_suffix: str = "") -> list[str]:
        suffix = domain_suffix.lower().lstrip(".")
        with self._lock:
            names: list[str] = []
            for c in self._cookie_jar:
                if not c.value or c.value == "EXPIRED":
                    continue
                if suffix and not c.domain.lower().lstrip(".").endswith(suffix):
                    continue
                if c.name not in names:
                    names.append(c.name)
            return names

    def request(
        self,
        method: str,
        url: str,
        *,
        data: dict | str | bytes | None = None,
        headers: dict[str, str] | None = None,
        cookies: dict[str, str] | None = None,
        timeout: float | None = None,
    ) -> HttpResponse:
        req_headers = dict(headers or {})
        body: bytes | None = None
        if data is not None:
            if isinstance(data, dict):
                body = parse.urlencode(data).encode("utf-8")
                req_headers.setdefault("Content-Type", "application/x-www-form-urlencoded")
            elif isinstance(data, str):
                body = data.encode("utf-8")
            else:
                body = data

        req = urlrequest.Request(url, data=body, method=method.upper(), headers=req_headers)
        target_host = (parse.urlparse(url).hostname or "").lower()
        cookie_proc = _MergingCookieProcessor(self._cookie_jar, extra_cookies=cookies, extra_host=target_host)
        opener = urlrequest.build_opener(cookie_proc)

        try:
            resp = opener.open(req, timeout=timeout or self._timeout)
        except urlrequest.HTTPError as exc:
            resp = exc
        except OSError as exc:
            raise MiError(f"网络请求失败：{exc}") from None

        try:
            raw_body = resp.read(2 * 1024 * 1024)
            status = int(getattr(resp, "status", None) or getattr(resp, "code", 0) or 0)
            final_url = str(getattr(resp, "url", url) or url)
            resp_cookies = dict(cookie_proc.collected_cookies)
        finally:
            try:
                resp.close()
            except Exception:
                pass

        return HttpResponse(status=status, body=raw_body, cookies=resp_cookies, url=final_url)


@dataclass
class _PendingOtp:
    sid: str
    device_id: str
    flag: int
    otp_method: str  # "Phone" or "Email"
    created_at: float
    account_hint: str


class MiAccountLite:
    """Manages Xiaomi Cloud authentication, interactive web OTP, and 0600 passToken storage."""

    def __init__(
        self,
        *,
        token_loader: Callable[[], dict | None],
        token_saver: Callable[[dict | None], None],
        http_session: SyncHttpSession | None = None,
    ) -> None:
        self._load_store = token_loader
        self._save_store = token_saver
        self._http = http_session or SyncHttpSession()
        self._lock = threading.RLock()
        self._token: dict | None = self._load_store()
        self._pending_otp: _PendingOtp | None = None
        self._login_failures = 0
        self._cooldown_until = 0.0
        self._auth_expired = False

    @property
    def is_logged_in(self) -> bool:
        with self._lock:
            tok = self._token
            return bool(tok and tok.get("userId") and tok.get("passToken"))

    def public_status(self) -> dict:
        """Return safe UI status; NEVER exposes passToken, serviceToken, ssecurity, or password."""
        with self._lock:
            self._expire_stale_otp()
            tok = self._token or {}
            logged_in = bool(tok.get("userId") and tok.get("passToken"))
            otp = self._pending_otp
            return {
                "logged_in": logged_in,
                "user_id_masked": mask_user_id(tok.get("userId")) if logged_in else "",
                "auth_expired": bool(self._auth_expired and not logged_in),
                "otp_pending": otp is not None,
                "otp_method": ("sms" if otp.otp_method == "Phone" else "email") if otp else "",
                "otp_hint": otp.account_hint if otp else "",
            }

    def _expire_stale_otp(self) -> None:
        if self._pending_otp and (time.monotonic() - self._pending_otp.created_at) > _OTP_TTL_SEC:
            self._pending_otp = None

    def logout(self) -> None:
        with self._lock:
            self._token = None
            self._pending_otp = None
            self._auth_expired = False
            self._http.clear_cookies()
            self._save_store(None)

    def _service_login(self, uri: str, device_id: str, data: dict | None = None, *, use_pass_token: bool = True) -> dict:
        headers = {"User-Agent": UA_LOGIN}
        cookies: dict[str, str] = {"sdkVersion": "3.9", "deviceId": device_id}
        if use_pass_token and self._token and "passToken" in self._token and "userId" in self._token:
            cookies["userId"] = str(self._token["userId"])
            cookies["passToken"] = str(self._token["passToken"])
        url = f"{ACCOUNT_BASE}/pass/{uri}"
        resp = self._http.request("GET" if data is None else "POST", url, data=data, headers=headers, cookies=cookies)
        return resp.json()

    def _security_token_service(self, location: str, nonce: Any, ssecurity: str) -> str:
        nsec = f"nonce={nonce}&{ssecurity}"
        client_sign = b64encode(sha1(nsec.encode("utf-8")).digest()).decode("ascii")
        sep = "&" if "?" in location else "?"
        url = f"{location}{sep}clientSign={parse.quote(client_sign)}"
        resp = self._http.request("GET", url)
        service_token = resp.cookies.get("serviceToken")
        if not service_token and hasattr(self._http, "get_cookie"):
            service_token = self._http.get_cookie("serviceToken")
        if not service_token:
            raise MiAuthError("未能换取服务访问凭证，请重新登录")
        return service_token

    def _finalize_auth_response(self, sid: str, device_id: str, resp: dict) -> None:
        merged = dict(resp)
        if hasattr(self._http, "get_cookie"):
            if not merged.get("passToken"):
                pt = self._http.get_cookie("passToken", "xiaomi.com")
                if pt:
                    merged["passToken"] = pt
            if not merged.get("userId"):
                uid = self._http.get_cookie("userId", "xiaomi.com")
                if uid:
                    merged["userId"] = uid
        for key in ("userId", "passToken", "location", "nonce", "ssecurity"):
            if not merged.get(key):
                raise MiAuthError("小米登录返回缺少必要凭证字段")
        service_token = self._security_token_service(merged["location"], merged["nonce"], merged["ssecurity"])
        if not isinstance(self._token, dict):
            self._token = {}
        self._token["deviceId"] = device_id
        self._token["userId"] = str(merged["userId"])
        self._token["passToken"] = str(merged["passToken"])
        self._token[sid] = [str(merged["ssecurity"]), str(service_token)]
        self._auth_expired = False
        self._pending_otp = None
        self._login_failures = 0
        self._save_store(self._token)

    def start_login(self, username: str, password: str, sid: str = "micoapi") -> dict:
        """Start interactive Xiaomi login. Password is used in-memory only and never saved."""
        user = (username or "").strip()
        pwd = password or ""
        if not user or not pwd:
            raise MiAuthError("请输入小米账号和密码")

        with self._lock:
            if self._login_failures >= _RETRY_MAX:
                if time.monotonic() < self._cooldown_until:
                    mins = max(1, int((self._cooldown_until - time.monotonic()) / 60))
                    raise MiAuthError(f"登录失败次数过多，请约 {mins} 分钟后再试")
                self._login_failures = 0

            self._http.clear_cookies()
            self._pending_otp = None
            device_id = random_alnum(16).upper()

            resp = self._service_login(f"serviceLogin?sid={sid}&_json=true", device_id, use_pass_token=False)
            if resp.get("code") != 0:
                if resp.get("code") == _RATE_LIMIT_CODE:
                    self._login_failures += 1
                    if self._login_failures >= _RETRY_MAX:
                        self._cooldown_until = time.monotonic() + _COOLDOWN_SEC
                    raise MiAuthError("小米账号风控限制，请稍后再试")

                for req_key in ("qs", "sid", "_sign", "callback"):
                    if req_key not in resp:
                        raise MiAuthError("无法初始化小米登录会话，请稍后重试")

                auth_data = {
                    "_json": "true",
                    "qs": resp["qs"],
                    "sid": resp["sid"],
                    "_sign": resp["_sign"],
                    "callback": resp["callback"],
                    "user": user,
                    "hash": md5(pwd.encode("utf-8")).hexdigest().upper(),
                }
                resp = self._service_login("serviceLoginAuth2", device_id, auth_data, use_pass_token=False)
                if resp.get("code") != 0:
                    desc = str(resp.get("desc") or resp.get("description") or "").strip()
                    if resp.get("code") == 70016 or "password" in desc.lower():
                        raise MiAuthError("账号或密码不正确，请检查后重试")
                    if resp.get("code") == _RATE_LIMIT_CODE:
                        self._login_failures += 1
                        raise MiAuthError("操作过于频繁，请稍后再试")
                    raise MiAuthError(f"登录失败：{desc or '请检查账号密码后重试'}")

                ntf = resp.get("notificationUrl")
                if ntf:
                    return self._begin_otp(sid, device_id, str(ntf))

            self._finalize_auth_response(sid, device_id, resp)
            # Proactively fetch xiaomiio token using passToken (best-effort)
            try:
                self.refresh_service_token("xiaomiio")
            except MiError:
                pass
            return {
                "status": "logged_in",
                "user_id_masked": mask_user_id(self._token.get("userId") if self._token else ""),
                "message": "登录成功",
            }

    def _begin_otp(self, sid: str, device_id: str, ntf: str) -> dict:
        if not ntf.startswith("http"):
            ntf = ACCOUNT_BASE + ntf
        headers = {"User-Agent": UA_OTP}
        cookies = {"deviceId": device_id}

        r1 = self._http.request("GET", ntf, headers=headers, cookies=cookies)
        if r1.status != 200:
            raise MiAuthError("无法打开安全验证流程，请重试")

        ntf_query = parse.parse_qs(parse.urlparse(ntf).query)
        context = ntf_query.get("context", [""])[0]
        sid_param = ntf_query.get("sid", [sid])[0]
        list_url = f"{ACCOUNT_BASE}/identity/list?sid={sid_param}&supportedMask=0&_locale=zh_CN&context={context}"
        idata = self._http.request("GET", list_url, headers=headers, cookies=cookies).json()

        flag = int(idata.get("flag", 4) or 4)
        otp_method = "Email" if flag == 8 else "Phone"

        tresp = self._http.request(
            "GET",
            f"{ACCOUNT_BASE}/identity/auth/verify{otp_method}?_flag={flag}&_json=true",
            headers=headers,
            cookies=cookies,
        ).json()
        if tresp.get("code") not in (0, None):
            raise MiAuthError("触发安全验证码失败，请稍后重试")

        if otp_method == "Phone":
            sresp = self._http.request(
                "POST",
                f"{ACCOUNT_BASE}/identity/auth/sendPhoneTicket",
                data={"retry": "0", "icode": "", "_json": "true"},
                headers=headers,
                cookies=cookies,
            ).json()
            if sresp.get("code") not in (0, None):
                raise MiAuthError("发送短信验证码失败，请稍后重试")

        hint = str(tresp.get("maskedPhone") or tresp.get("maskedEmail") or "").strip()
        self._pending_otp = _PendingOtp(
            sid=sid,
            device_id=device_id,
            flag=flag,
            otp_method=otp_method,
            created_at=time.monotonic(),
            account_hint=hint,
        )
        method_cn = "邮箱" if otp_method == "Email" else "短信"
        return {
            "status": "otp_required",
            "method": "email" if otp_method == "Email" else "sms",
            "hint": hint,
            "message": f"小米需要安全验证，已发送{method_cn}验证码，请在下方输入",
        }

    def submit_otp(self, code: str) -> dict:
        clean_code = (code or "").strip()
        if not clean_code or len(clean_code) > 16:
            raise MiAuthError("请输入收到的验证码")

        with self._lock:
            self._expire_stale_otp()
            otp = self._pending_otp
            if otp is None:
                raise MiAuthError("验证会话已过期，请重新点击登录")

            headers = {"User-Agent": UA_OTP}
            cookies = {"deviceId": otp.device_id}
            vresp = self._http.request(
                "POST",
                f"{ACCOUNT_BASE}/identity/auth/verify{otp.otp_method}?_dc={int(time.time() * 1000)}",
                data={
                    "_flag": str(otp.flag),
                    "ticket": clean_code,
                    "trust": "false",
                    "_json": "true",
                },
                headers=headers,
                cookies=cookies,
            ).json()

            location = vresp.get("location")
            if not location:
                raise MiAuthError("验证码不正确或已失效，请检查后重试")
            if not str(location).startswith("http"):
                location = ACCOUNT_BASE + str(location)

            r_loc = self._http.request("GET", str(location), headers=headers, cookies=cookies)
            final_resp: dict | None = None
            loc_json = r_loc.json()
            if loc_json.get("code") == 0 and loc_json.get("ssecurity") and loc_json.get("location"):
                final_resp = loc_json

            if final_resp is None:
                confirm_urls = parse.parse_qs(parse.urlparse(r_loc.url).query).get("confirmUrl")
                if confirm_urls:
                    confirm_url = confirm_urls[0]
                    if not confirm_url.startswith("http"):
                        confirm_url = ACCOUNT_BASE + confirm_url
                    r_confirm = self._http.request("GET", confirm_url, headers=headers, cookies=cookies)
                    c_json = r_confirm.json()
                    if c_json.get("code") == 0 and c_json.get("ssecurity") and c_json.get("location"):
                        final_resp = c_json

            if final_resp is None:
                extra_login_cookies: dict[str, str] = {"sdkVersion": "3.9", "deviceId": otp.device_id}
                if hasattr(self._http, "get_cookie"):
                    jar_pt = self._http.get_cookie("passToken", "xiaomi.com")
                    jar_uid = self._http.get_cookie("userId", "xiaomi.com")
                    if jar_pt and jar_uid:
                        extra_login_cookies["passToken"] = jar_pt
                        extra_login_cookies["userId"] = jar_uid
                resp = self._http.request(
                    "GET",
                    f"{ACCOUNT_BASE}/pass/serviceLogin?sid={otp.sid}&_json=true",
                    headers={"User-Agent": UA_LOGIN},
                    cookies=extra_login_cookies,
                ).json()
                if resp.get("code") != 0:
                    loc_path = parse.urlparse(r_loc.url).path
                    cnames = self._http.cookie_names("xiaomi.com") if hasattr(self._http, "cookie_names") else []
                    try:
                        sys.stderr.write(
                            f"[otp] resume failed: loc_status={r_loc.status} loc_path={loc_path} "
                            f"serviceLogin_code={resp.get('code')} cookies={cnames}\n"
                        )
                    except Exception:
                        pass
                    self._pending_otp = None
                    raise MiAuthError("验证通过但登录未完成，请重新点击登录")
                final_resp = resp

            self._finalize_auth_response(otp.sid, otp.device_id, final_resp)
            try:
                self.refresh_service_token("xiaomiio")
            except MiError:
                pass
            return {
                "status": "logged_in",
                "user_id_masked": mask_user_id(self._token.get("userId") if self._token else ""),
                "message": "验证成功，已登录小米账号",
            }

    def refresh_service_token(self, sid: str) -> bool:
        """Silently refresh a service token (e.g. micoapi / xiaomiio) using saved passToken."""
        with self._lock:
            if not self._token or not self._token.get("passToken") or not self._token.get("userId"):
                raise MiAuthError("尚未登录小米账号")
            device_id = str(self._token.get("deviceId") or random_alnum(16).upper())
            resp = self._service_login(f"serviceLogin?sid={sid}&_json=true", device_id, use_pass_token=True)
            if resp.get("code") != 0:
                self._auth_expired = True
                raise MiAuthError("小米登录凭证已失效，请在网页重新登录")
            self._finalize_auth_response(sid, device_id, resp)
            return True

    def get_token_pair(self, sid: str) -> tuple[str, str, str, str]:
        """Return (user_id, device_id, ssecurity, service_token), refreshing if missing."""
        with self._lock:
            if self._token is None:
                self._token = self._load_store()
            if not self._token or not self._token.get("passToken"):
                raise MiAuthError("尚未登录小米账号")
            if sid not in self._token or not isinstance(self._token[sid], (list, tuple)) or len(self._token[sid]) < 2:
                self.refresh_service_token(sid)
            ssec, stoken = self._token[sid][0], self._token[sid][1]
            return str(self._token["userId"]), str(self._token["deviceId"]), str(ssec), str(stoken)

    def mi_request(
        self,
        sid: str,
        url: str,
        data: Any = None,
        headers: dict[str, str] | None = None,
        extra_cookies: dict[str, str] | None = None,
        *,
        allow_refresh: bool = True,
        timeout: float = 12.0,
    ) -> dict:
        user_id, device_id, ssec, stoken = self.get_token_pair(sid)
        cookies = {"userId": user_id, "serviceToken": stoken}
        if extra_cookies:
            cookies.update(extra_cookies)

        if callable(data):
            with self._lock:
                token_snapshot = dict(self._token or {})
            content = data(token_snapshot, cookies)
            method = "POST"
        else:
            content = data
            method = "GET" if data is None else "POST"

        resp = self._http.request(method, url, data=content, headers=headers, cookies=cookies, timeout=timeout)
        status = resp.status
        parsed: dict = {}
        if status == 200:
            parsed = resp.json()
            code = parsed.get("code", 0)
            if code == 0:
                return parsed
            msg = str(parsed.get("message") or "").lower()
            if "auth" in msg or code in (401, 403):
                status = 401
        if status == 401 and allow_refresh:
            self.refresh_service_token(sid)
            return self.mi_request(
                sid,
                url,
                data,
                headers,
                extra_cookies,
                allow_refresh=False,
                timeout=timeout,
            )
        raise MiError(f"小米云端接口异常 (HTTP {status})")


class MiNALite:
    """MiNA (XiaoAi Speaker) API client."""

    def __init__(self, account: MiAccountLite) -> None:
        self.account = account

    def mina_request(self, uri: str, data: dict | None = None) -> dict:
        req_id = "app_ios_" + random_alnum(30)
        if data is not None:
            payload = dict(data)
            payload["requestId"] = req_id
        else:
            sep = "&" if "?" in uri else "?"
            uri = f"{uri}{sep}requestId={req_id}"
            payload = None
        return self.account.mi_request(
            "micoapi",
            "https://api2.mina.mi.com" + uri,
            payload,
            headers={"User-Agent": UA_MINA},
        )

    def device_list(self, master: int = 0) -> list[dict]:
        res = self.mina_request(f"/admin/v2/device_list?master={master}")
        data = res.get("data")
        return data if isinstance(data, list) else []

    def ubus_raw(self, device_id: str, method: str, path: str, message: dict) -> dict:
        return self.mina_request(
            "/remote/ubus",
            {
                "deviceId": device_id,
                "message": json.dumps(message, ensure_ascii=False),
                "method": method,
                "path": path,
            },
        )

    def ubus_ok(self, device_id: str, method: str, path: str, message: dict) -> bool:
        try:
            res = self.ubus_raw(device_id, method, path, message)
            return isinstance(res, dict) and res.get("code") == 0
        except MiError:
            return False

    def text_to_speech(self, device_id: str, text: str) -> bool:
        return self.ubus_ok(device_id, "text_to_speech", "mibrain", {"text": text})

    def player_stop(self, device_id: str) -> bool:
        return self.ubus_ok(device_id, "player_play_operation", "mediaplayer", {"action": "stop", "media": "app_ios"})

    def player_pause(self, device_id: str) -> bool:
        return self.ubus_ok(device_id, "player_play_operation", "mediaplayer", {"action": "pause", "media": "app_ios"})

    def player_get_status(self, device_id: str) -> dict | None:
        try:
            res = self.ubus_raw(device_id, "player_get_play_status", "mediaplayer", {"media": "app_ios"})
        except MiError:
            return None
        if not isinstance(res, dict) or res.get("code") != 0:
            return None
        data = res.get("data")
        if not isinstance(data, dict):
            return None
        info = data.get("info")
        if isinstance(info, str):
            try:
                parsed = json.loads(info)
                if isinstance(parsed, dict):
                    return parsed
            except ValueError:
                pass
        return data

    def play_by_url(self, device_id: str, url: str, hardware: str = "", audio_type: int = 2) -> bool:
        hw = (hardware or "").strip().upper()
        if hw in USE_PLAY_MUSIC_API:
            return self.play_by_music_url(device_id, url, audio_type=audio_type)
        return self.ubus_ok(
            device_id,
            "player_play_url",
            "mediaplayer",
            {"url": url, "type": audio_type, "media": "app_ios"},
        )

    def play_by_music_url(
        self,
        device_id: str,
        url: str,
        *,
        audio_type: int = 2,
        audio_id: str = "1582971365183456177",
        cp_id: str = "355454500",
    ) -> bool:
        music = {
            "payload": {
                "audio_type": "MUSIC" if audio_type == 1 else "",
                "audio_items": [
                    {
                        "item_id": {
                            "audio_id": audio_id,
                            "cp": {"album_id": "-1", "episode_index": 0, "id": cp_id, "name": "xiaowei"},
                        },
                        "stream": {"url": url},
                    }
                ],
                "list_params": {"listId": "-1", "loadmore_offset": 0, "origin": "xiaowei", "type": "MUSIC"},
            },
            "play_behavior": "REPLACE_ALL",
        }
        return self.ubus_ok(
            device_id,
            "player_play_music",
            "mediaplayer",
            {"startaudioid": audio_id, "music": json.dumps(music, ensure_ascii=False)},
        )

    def get_conversations(self, device_id: str, hardware: str, limit: int = 2) -> list[dict]:
        """Fetch latest conversation records for a specific speaker.

        Primary endpoint: userprofile.mina.mi.com/device_profile/v2/conversation
        Fallback: MiNA ubus mibrain/nlp_result_get
        """
        records = self._get_conversations_profile(device_id, hardware, limit=limit)
        if records:
            return records
        return self._get_conversations_ubus(device_id)

    def _get_conversations_profile(self, device_id: str, hardware: str, limit: int = 2) -> list[dict]:
        ts_ms = int(time.time() * 1000)
        hw = parse.quote((hardware or "").strip(), safe="")
        url = (
            f"https://userprofile.mina.mi.com/device_profile/v2/conversation"
            f"?source=dialogu&hardware={hw}&timestamp={ts_ms}&limit={max(1, int(limit))}"
        )
        try:
            res = self.account.mi_request(
                "micoapi",
                url,
                data=None,
                headers={"User-Agent": UA_MINA},
                extra_cookies={"deviceId": device_id},
                timeout=8.0,
            )
        except MiError:
            return []

        raw_data = res.get("data")
        if isinstance(raw_data, str):
            try:
                raw_data = json.loads(raw_data)
            except ValueError:
                return []
        if not isinstance(raw_data, dict):
            return []
        raw_records = raw_data.get("records")
        if not isinstance(raw_records, list):
            return []

        out: list[dict] = []
        for rec in raw_records:
            if not isinstance(rec, dict):
                continue
            query = str(rec.get("query") or "").strip()
            if not query:
                continue
            ts = int(rec.get("time") or rec.get("timestamp") or 0)
            req_id = str(rec.get("requestId") or rec.get("request_id") or "")
            answer_text = ""
            answers = rec.get("answers")
            if isinstance(answers, list) and answers:
                first = answers[0]
                if isinstance(first, dict):
                    tts = first.get("tts")
                    if isinstance(tts, dict):
                        answer_text = str(tts.get("text") or "").strip()
                    elif isinstance(first.get("text"), str):
                        answer_text = first["text"].strip()
            out.append(
                {
                    "request_id": req_id,
                    "timestamp_ms": ts,
                    "query": query,
                    "native_answer": answer_text,
                }
            )
        return out

    def _get_conversations_ubus(self, device_id: str) -> list[dict]:
        try:
            res = self.ubus_raw(device_id, "nlp_result_get", "mibrain", {})
        except MiError:
            return []
        if not isinstance(res, dict) or res.get("code") != 0:
            return []
        data = res.get("data")
        if not isinstance(data, dict) or data.get("code") != 0:
            return []
        try:
            items = json.loads(data.get("info") or "{}").get("result") or []
        except (ValueError, TypeError):
            return []

        out: list[dict] = []
        for item in items:
            if not isinstance(item, dict) or "nlp" not in item:
                continue
            try:
                nlp = json.loads(item["nlp"])
                meta = nlp.get("meta") or {}
                answers = (nlp.get("response") or {}).get("answer") or []
                query = ""
                native_ans = ""
                for ans in answers:
                    if not isinstance(ans, dict):
                        continue
                    q = (ans.get("intention") or {}).get("query") if isinstance(ans.get("intention"), dict) else ""
                    if q and not query:
                        query = str(q).strip()
                    c = ans.get("content")
                    if isinstance(c, dict) and c.get("to_speak") and not native_ans:
                        native_ans = str(c["to_speak"]).strip()
                if query:
                    out.append(
                        {
                            "request_id": str(meta.get("request_id") or ""),
                            "timestamp_ms": int(meta.get("timestamp") or 0),
                            "query": query,
                            "native_answer": native_ans,
                        }
                    )
            except (ValueError, TypeError, KeyError):
                continue
        return out


class MiIOLite:
    """MiIO/MIoT cloud API client (for MIoT TTS fallback and room mapping)."""

    def __init__(self, account: MiAccountLite, region: str = "cn") -> None:
        self.account = account
        prefix = "" if not region or region == "cn" else f"{region}."
        self.server = f"https://{prefix}api.io.mi.com/app"

    @staticmethod
    def sign_nonce(ssecurity: str, nonce: str) -> str:
        m = sha256()
        m.update(b64decode(ssecurity))
        m.update(b64decode(nonce))
        return b64encode(m.digest()).decode("ascii")

    @staticmethod
    def sign_data(uri: str, data: Any, ssecurity: str) -> dict:
        if not isinstance(data, str):
            data = json.dumps(data, ensure_ascii=False)
        nonce = b64encode(os.urandom(8) + int(time.time() / 60).to_bytes(4, "big")).decode("ascii")
        snonce = MiIOLite.sign_nonce(ssecurity, nonce)
        msg = "&".join([uri, snonce, nonce, "data=" + data])
        sig = hmac_new(key=b64decode(snonce), msg=msg.encode("utf-8"), digestmod=sha256).digest()
        return {"_nonce": nonce, "data": data, "signature": b64encode(sig).decode("ascii")}

    def miio_request(self, uri: str, data: Any) -> Any:
        def _prepare(token: dict, cookies: dict) -> dict:
            cookies["PassportDeviceId"] = str(token["deviceId"])
            ssec = token["xiaomiio"][0]
            return MiIOLite.sign_data(uri, data, ssec)

        headers = {"User-Agent": UA_MIIO, "x-xiaomi-protocal-flag-cli": "PROTOCAL-HTTP2"}
        resp = self.account.mi_request("xiaomiio", self.server + uri, _prepare, headers)
        if "result" not in resp:
            raise MiError("MIoT 接口未返回有效结果")
        return resp["result"]

    def miot_action(self, did: str, siid: int, aiid: int, args: list | None = None) -> int:
        res = self.miio_request(
            "/miotspec/action",
            {"params": {"did": str(did), "siid": int(siid), "aiid": int(aiid), "in": args or []}},
        )
        if isinstance(res, dict):
            return int(res.get("code", -1))
        return -1

    def miot_get_prop(self, did: str, siid: int, piid: int) -> Any:
        res = self.miio_request(
            "/miotspec/prop/get",
            {"params": [{"did": str(did), "siid": int(siid), "piid": int(piid)}]},
        )
        if isinstance(res, list) and res and isinstance(res[0], dict) and res[0].get("code") == 0:
            return res[0].get("value")
        return None

    def miot_get_props_batch(self, items: list[tuple[str, int, int]]) -> dict[tuple[str, int, int], Any]:
        """Batch-read MIoT properties in chunks of 40. Returns {(did, siid, piid): value}."""
        out: dict[tuple[str, int, int], Any] = {}
        if not items:
            return out
        chunk_size = 40
        for i in range(0, len(items), chunk_size):
            batch = items[i : i + chunk_size]
            params = [{"did": str(d), "siid": int(s), "piid": int(p)} for d, s, p in batch]
            try:
                res = self.miio_request("/miotspec/prop/get", {"params": params})
            except MiError:
                continue
            if not isinstance(res, list):
                continue
            for entry in res:
                if not isinstance(entry, dict) or entry.get("code") != 0:
                    continue
                key = (str(entry.get("did") or ""), int(entry.get("siid") or 0), int(entry.get("piid") or 0))
                out[key] = entry.get("value")
        return out

    def miot_set_props(self, items: list[tuple[str, int, int, Any]]) -> list[int]:
        """Write one or more MIoT properties. Returns list of status codes (0 = success)."""
        if not items:
            return []
        params = [{"did": str(d), "siid": int(s), "piid": int(p), "value": v} for d, s, p, v in items]
        res = self.miio_request("/miotspec/prop/set", {"params": params})
        if isinstance(res, list):
            return [int(it.get("code", -1)) if isinstance(it, dict) else -1 for it in res]
        return [-1] * len(items)

    def get_homes(self) -> list[dict]:
        """Fetch Mi Home homes and rooms hierarchy."""
        res = self.miio_request(
            "/homeroom/gethome",
            {"fg": True, "fetch_share": True, "fetch_share_dev": True, "limit": 300},
        )
        homes = res if isinstance(res, list) else ((res or {}).get("homelist") or (res or {}).get("list") or [])
        out: list[dict] = []
        for h in homes:
            if not isinstance(h, dict):
                continue
            rooms: list[dict] = []
            for r in h.get("roomlist") or []:
                if not isinstance(r, dict):
                    continue
                rooms.append(
                    {
                        "id": str(r.get("id") or ""),
                        "name": str(r.get("name") or "").strip() or "未命名房间",
                        "dids": [str(d) for d in (r.get("dids") or [])],
                    }
                )
            out.append(
                {
                    "id": str(h.get("id") or ""),
                    "name": str(h.get("name") or "").strip() or "我的家",
                    "dids": [str(d) for d in (h.get("dids") or [])],
                    "rooms": rooms,
                }
            )
        return out

    def get_all_devices(self) -> list[dict]:
        """Fetch all Mi Home devices with pagination support (including virtual IR models)."""
        all_devs: list[dict] = []
        seen_dids: set[str] = set()
        next_start: str | None = None
        for _ in range(10):
            payload: dict[str, Any] = {"getVirtualModel": True, "getHuamiDevices": 0}
            if next_start:
                payload["start_did"] = next_start
            res = self.miio_request("/home/device_list", payload)
            items = (res or {}).get("list") or [] if isinstance(res, dict) else []
            for it in items:
                if not isinstance(it, dict):
                    continue
                did = str(it.get("did") or "").strip()
                if not did or did in seen_dids:
                    continue
                seen_dids.add(did)
                all_devs.append(it)
            has_more = bool(res.get("has_more")) if isinstance(res, dict) else False
            next_start = str(res.get("next_start_did") or "").strip() if isinstance(res, dict) else ""
            if not has_more or not next_start:
                break
        return all_devs

    def did_to_room_map(self) -> dict[str, str]:
        """Return {miot_did: room_name} from Mi Home room list."""
        try:
            homes = self.get_homes()
        except MiError:
            return {}
        mapping: dict[str, str] = {}
        for home in homes:
            for room in home.get("rooms") or []:
                room_name = str(room.get("name") or "").strip()
                if not room_name:
                    continue
                for did in room.get("dids") or []:
                    mapping[str(did)] = room_name
        return mapping
