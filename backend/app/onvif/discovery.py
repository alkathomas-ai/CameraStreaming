"""ONVIF WS-Discovery: multicast Probe for NetworkVideoTransmitter devices."""

from __future__ import annotations

import logging
import socket
import time
import uuid
import xml.etree.ElementTree as ET
from dataclasses import asdict, dataclass, field
from urllib.parse import unquote, urlparse

import ifaddr

log = logging.getLogger(__name__)

MCAST_ADDR = ("239.255.255.250", 3702)

PROBE_TEMPLATE = """<?xml version="1.0" encoding="UTF-8"?>
<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope"
            xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing"
            xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery"
            xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
  <e:Header>
    <w:MessageID>uuid:{msg_id}</w:MessageID>
    <w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>
    <w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action>
  </e:Header>
  <e:Body>
    <d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe>
  </e:Body>
</e:Envelope>"""


@dataclass
class DiscoveredDevice:
    address: str  # endpoint reference (urn:uuid:...)
    host: str
    port: int
    xaddrs: list[str] = field(default_factory=list)
    name: str | None = None
    hardware: str | None = None
    location: str | None = None
    scopes: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return asdict(self)


def _local_ipv4s() -> list[str]:
    ips: list[str] = []
    for adapter in ifaddr.get_adapters():
        for ip in adapter.ips:
            if isinstance(ip.ip, str) and not ip.ip.startswith("127."):
                ips.append(ip.ip)
    return ips or ["0.0.0.0"]


def _text(el: ET.Element | None, tag: str) -> str | None:
    if el is None:
        return None
    found = el.find(f".//{{*}}{tag}")
    return found.text.strip() if found is not None and found.text else None


def _scope_value(scopes: list[str], key: str) -> str | None:
    prefix = f"onvif://www.onvif.org/{key}/"
    for s in scopes:
        if s.startswith(prefix):
            return unquote(s[len(prefix):]).replace("_", " ")
    return None


def _parse_probe_match(data: bytes, sender_ip: str) -> DiscoveredDevice | None:
    try:
        root = ET.fromstring(data)
    except ET.ParseError:
        return None
    match = root.find(".//{*}ProbeMatch")
    if match is None:
        return None
    xaddrs = (_text(match, "XAddrs") or "").split()
    scopes = (_text(match, "Scopes") or "").split()
    address = _text(match, "Address") or f"ip:{sender_ip}"

    # Prefer the XAddr reachable on the sender IP (devices often list several).
    chosen = next((x for x in xaddrs if urlparse(x).hostname == sender_ip), xaddrs[0] if xaddrs else None)
    host, port = sender_ip, 80
    if chosen:
        u = urlparse(chosen)
        host = u.hostname or sender_ip
        port = u.port or (443 if u.scheme == "https" else 80)

    return DiscoveredDevice(
        address=address,
        host=host,
        port=port,
        xaddrs=xaddrs,
        name=_scope_value(scopes, "name"),
        hardware=_scope_value(scopes, "hardware"),
        location=_scope_value(scopes, "location"),
        scopes=scopes,
    )


def discover(timeout: float = 3.0) -> list[DiscoveredDevice]:
    """Blocking multicast probe on every local IPv4 interface."""
    socks: list[socket.socket] = []
    for ip in _local_ipv4s():
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
            s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
            if ip != "0.0.0.0":
                s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(ip))
            s.bind((ip, 0))
            s.setblocking(False)
            probe = PROBE_TEMPLATE.format(msg_id=uuid.uuid4()).encode()
            s.sendto(probe, MCAST_ADDR)
            socks.append(s)
        except OSError as e:
            log.debug("discovery: cannot probe on %s: %s", ip, e)

    found: dict[str, DiscoveredDevice] = {}
    deadline = time.monotonic() + timeout
    try:
        import select

        while socks and (remaining := deadline - time.monotonic()) > 0:
            readable, _, _ = select.select(socks, [], [], remaining)
            for s in readable:
                try:
                    data, (sender, _) = s.recvfrom(65535)
                except OSError:
                    continue
                dev = _parse_probe_match(data, sender)
                if dev and dev.address not in found:
                    found[dev.address] = dev
    finally:
        for s in socks:
            s.close()

    return sorted(found.values(), key=lambda d: tuple(int(p) if p.isdigit() else 0 for p in d.host.split(".")))
