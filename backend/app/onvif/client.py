"""Minimal async ONVIF SOAP client.

Covers what live view needs: device info, media profiles (Media2 first, Media1 fallback)
and RTSP stream URIs. Auth: WS-Security UsernameToken (digest), with HTTP Digest/Basic fallback.
"""

from __future__ import annotations

import base64
import hashlib
import logging
import os
import xml.etree.ElementTree as ET
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse, urlunparse

import httpx

log = logging.getLogger(__name__)

NS_DEVICE = "http://www.onvif.org/ver10/device/wsdl"
NS_MEDIA1 = "http://www.onvif.org/ver10/media/wsdl"
NS_MEDIA2 = "http://www.onvif.org/ver20/media/wsdl"
NS_SCHEMA = "http://www.onvif.org/ver10/schema"


class OnvifError(Exception):
    pass


class OnvifAuthError(OnvifError):
    pass


@dataclass
class MediaProfile:
    token: str
    name: str
    encoding: str | None
    width: int | None
    height: int | None
    fps: float | None
    bitrate_kbps: int | None
    rtsp_url: str | None = None

    @property
    def resolution(self) -> str | None:
        return f"{self.width}x{self.height}" if self.width and self.height else None

    def to_dict(self) -> dict:
        d = asdict(self)
        d["resolution"] = self.resolution
        return d


def _find(el: ET.Element | None, path: str) -> ET.Element | None:
    """Namespace-agnostic find: 'A/B' -> './/{*}A/{*}B'."""
    if el is None:
        return None
    return el.find(".//" + "/".join(f"{{*}}{p}" for p in path.split("/")))


def _txt(el: ET.Element | None, path: str) -> str | None:
    found = _find(el, path)
    return found.text.strip() if found is not None and found.text else None


def _int(v: str | None) -> int | None:
    try:
        return int(float(v)) if v is not None else None
    except ValueError:
        return None


def _float(v: str | None) -> float | None:
    try:
        return float(v) if v is not None else None
    except ValueError:
        return None


def normalize_codec(enc: str | None) -> str | None:
    if not enc:
        return None
    e = enc.upper().replace(".", "")
    if e in ("H265", "HEVC"):
        return "H265"
    if e in ("H264", "AVC"):
        return "H264"
    return e


class OnvifClient:
    def __init__(self, host: str, port: int = 80, username: str | None = None,
                 password: str | None = None, timeout: float = 8.0, scheme: str = "http"):
        self.host = host
        self.port = port
        self.username = username or ""
        self.password = password or ""
        self.device_url = f"{scheme}://{host}:{port}/onvif/device_service"
        self._time_offset = timedelta(0)
        self._http_auth: httpx.Auth | None = None
        self._services: dict[str, str] = {}
        self._client = httpx.AsyncClient(timeout=timeout, verify=False)

    async def __aenter__(self) -> "OnvifClient":
        return self

    async def __aexit__(self, *exc) -> None:
        await self._client.aclose()

    # ---------------------------------------------------------------- transport
    def _security_header(self) -> str:
        if not self.username:
            return ""
        nonce = os.urandom(16)
        created = (datetime.now(timezone.utc) + self._time_offset).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        digest = base64.b64encode(hashlib.sha1(nonce + created.encode() + self.password.encode()).digest()).decode()
        return f"""<s:Header><Security s:mustUnderstand="1"
 xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
<UsernameToken><Username>{_xml_escape(self.username)}</Username>
<Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">{digest}</Password>
<Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">{base64.b64encode(nonce).decode()}</Nonce>
<Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">{created}</Created>
</UsernameToken></Security></s:Header>"""

    async def _call(self, url: str, body: str, auth: bool = True) -> ET.Element:
        envelope = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            f'<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" '
            f'xmlns:tds="{NS_DEVICE}" xmlns:trt="{NS_MEDIA1}" xmlns:tr2="{NS_MEDIA2}" xmlns:tt="{NS_SCHEMA}">'
            f'{self._security_header() if auth else ""}<s:Body>{body}</s:Body></s:Envelope>'
        )
        headers = {"Content-Type": "application/soap+xml; charset=utf-8"}
        try:
            r = await self._client.post(url, content=envelope, headers=headers, auth=self._http_auth or httpx.USE_CLIENT_DEFAULT)
            if r.status_code == 401 and auth and self.username and self._http_auth is None:
                # Some cameras require HTTP Digest instead of / in addition to WS-Security.
                self._http_auth = httpx.DigestAuth(self.username, self.password)
                r = await self._client.post(url, content=envelope, headers=headers, auth=self._http_auth)
        except httpx.HTTPError as e:
            raise OnvifError(f"Cannot reach {url}: {e}") from e

        try:
            root = ET.fromstring(r.content)
        except ET.ParseError:
            if r.status_code == 401:
                raise OnvifAuthError("Authentication failed (HTTP 401)")
            raise OnvifError(f"Invalid SOAP response (HTTP {r.status_code})")

        fault = _find(root, "Fault")
        if fault is not None:
            reason = _txt(fault, "Text") or _txt(fault, "faultstring") or "SOAP fault"
            subcode = " ".join(filter(None, (e.text for e in fault.iter() if e.tag.endswith("Value"))))
            if r.status_code in (400, 401) and ("NotAuthorized" in subcode or "auth" in reason.lower()):
                raise OnvifAuthError(f"Authentication failed: {reason}")
            raise OnvifError(reason)
        if r.status_code == 401:
            raise OnvifAuthError("Authentication failed (HTTP 401)")
        return root

    # ---------------------------------------------------------------- device
    async def sync_time(self) -> None:
        """Align WS-Security timestamps with the camera clock (cameras reject skewed tokens)."""
        try:
            root = await self._call(self.device_url, "<tds:GetSystemDateAndTime/>", auth=False)
            utc = _find(root, "UTCDateTime")
            if utc is None:
                return
            cam = datetime(
                _int(_txt(utc, "Date/Year")) or 1970, _int(_txt(utc, "Date/Month")) or 1,
                _int(_txt(utc, "Date/Day")) or 1, _int(_txt(utc, "Time/Hour")) or 0,
                _int(_txt(utc, "Time/Minute")) or 0, _int(_txt(utc, "Time/Second")) or 0,
                tzinfo=timezone.utc,
            )
            self._time_offset = cam - datetime.now(timezone.utc)
        except (OnvifError, ValueError) as e:
            log.debug("GetSystemDateAndTime failed on %s: %s", self.host, e)

    async def get_device_information(self) -> dict:
        root = await self._call(self.device_url, "<tds:GetDeviceInformation/>")
        return {k: _txt(root, k) for k in ("Manufacturer", "Model", "FirmwareVersion", "SerialNumber", "HardwareId")}

    async def load_services(self) -> dict[str, str]:
        try:
            root = await self._call(self.device_url, "<tds:GetServices><tds:IncludeCapability>false</tds:IncludeCapability></tds:GetServices>")
            for svc in root.iter():
                if svc.tag.endswith("}Service"):
                    ns, xaddr = _txt(svc, "Namespace"), _txt(svc, "XAddr")
                    if ns and xaddr:
                        self._services[ns] = self._fix_xaddr(xaddr)
        except OnvifAuthError:
            raise
        except OnvifError:
            pass
        if NS_MEDIA1 not in self._services:
            # Older devices: GetCapabilities
            root = await self._call(self.device_url, "<tds:GetCapabilities><tds:Category>All</tds:Category></tds:GetCapabilities>")
            media = _txt(root, "Media/XAddr")
            if media:
                self._services[NS_MEDIA1] = self._fix_xaddr(media)
        return self._services

    def _fix_xaddr(self, xaddr: str) -> str:
        """Cameras behind NAT / with multiple NICs often advertise an unreachable IP; keep the path, use our host."""
        u = urlparse(xaddr)
        return urlunparse(u._replace(netloc=f"{self.host}:{self.port}"))

    # ---------------------------------------------------------------- media
    async def get_profiles(self) -> list[MediaProfile]:
        if not self._services:
            await self.load_services()

        if NS_MEDIA2 in self._services:
            try:
                return await self._media2_profiles(self._services[NS_MEDIA2])
            except OnvifAuthError:
                raise
            except OnvifError as e:
                log.info("Media2 failed on %s (%s), falling back to Media1", self.host, e)

        if NS_MEDIA1 in self._services:
            return await self._media1_profiles(self._services[NS_MEDIA1])
        raise OnvifError("Device exposes no ONVIF media service")

    async def _media1_profiles(self, url: str) -> list[MediaProfile]:
        root = await self._call(url, "<trt:GetProfiles/>")
        profiles: list[MediaProfile] = []
        for p in root.iter():
            if not p.tag.endswith("}Profiles"):
                continue
            vec = _find(p, "VideoEncoderConfiguration")
            if vec is None:
                continue
            prof = MediaProfile(
                token=p.get("token", ""),
                name=_txt(p, "Name") or p.get("token", ""),
                encoding=normalize_codec(_txt(vec, "Encoding")),
                width=_int(_txt(vec, "Resolution/Width")),
                height=_int(_txt(vec, "Resolution/Height")),
                fps=_float(_txt(vec, "RateControl/FrameRateLimit")),
                bitrate_kbps=_int(_txt(vec, "RateControl/BitrateLimit")),
            )
            uri_root = await self._call(url, f"""<trt:GetStreamUri><trt:StreamSetup>
<tt:Stream>RTP-Unicast</tt:Stream><tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport>
</trt:StreamSetup><trt:ProfileToken>{_xml_escape(prof.token)}</trt:ProfileToken></trt:GetStreamUri>""")
            prof.rtsp_url = _txt(uri_root, "MediaUri/Uri")
            profiles.append(prof)
        return profiles

    async def _media2_profiles(self, url: str) -> list[MediaProfile]:
        root = await self._call(url, "<tr2:GetProfiles><tr2:Type>VideoEncoder</tr2:Type></tr2:GetProfiles>")
        profiles: list[MediaProfile] = []
        for p in root.iter():
            if not p.tag.endswith("}Profiles"):
                continue
            vec = _find(p, "Configurations/VideoEncoder")
            if vec is None:
                continue
            prof = MediaProfile(
                token=p.get("token", ""),
                name=_txt(p, "Name") or p.get("token", ""),
                encoding=normalize_codec(_txt(vec, "Encoding")),
                width=_int(_txt(vec, "Resolution/Width")),
                height=_int(_txt(vec, "Resolution/Height")),
                fps=_float(_txt(vec, "RateControl/FrameRateLimit")),
                bitrate_kbps=_int(_txt(vec, "RateControl/BitrateLimit")),
            )
            uri_root = await self._call(url, f"<tr2:GetStreamUri><tr2:Protocol>RTSP</tr2:Protocol>"
                                             f"<tr2:ProfileToken>{_xml_escape(prof.token)}</tr2:ProfileToken></tr2:GetStreamUri>")
            prof.rtsp_url = _txt(uri_root, "Uri")
            profiles.append(prof)
        if not profiles:
            raise OnvifError("No Media2 video profiles")
        return profiles


def _xml_escape(s: str) -> str:
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def fix_rtsp_host(url: str | None, host: str) -> str | None:
    """Replace an advertised (possibly unreachable) host in an RTSP URI, keeping port/path."""
    if not url:
        return url
    u = urlparse(url)
    port = f":{u.port}" if u.port else ""
    return urlunparse(u._replace(netloc=f"{host}{port}"))
