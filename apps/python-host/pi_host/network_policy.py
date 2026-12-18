"""Shared network host checks for Python Host admission and execution."""

from __future__ import annotations

import ipaddress
import socket

_CLOUD_METADATA_HOSTS = frozenset({
    "169.254.169.254",
    "metadata.google.internal",
    "metadata",
    "instance-data",
    "100.100.100.200",
    "fd00:ec2::254",
})
_CLOUD_METADATA_IPS = frozenset({
    "169.254.169.254",
    "100.100.100.200",
    "fd00:ec2::254",
})


def is_cloud_metadata_host(host: str) -> bool:
    """Return True for cloud metadata hostnames or any IP representation targeting them."""
    normalized = (host or "").strip().lower().rstrip(".")
    if normalized.startswith("[") and normalized.endswith("]"):
        normalized = normalized[1:-1]
    if not normalized:
        return False
    if normalized in _CLOUD_METADATA_HOSTS:
        return True
    try:
        addr = ipaddress.ip_address(normalized)
    except ValueError:
        try:
            addr = ipaddress.IPv4Address(socket.inet_aton(normalized))
        except OSError:
            return False
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    return str(addr) in _CLOUD_METADATA_IPS


def resolve_public_addresses(
    host: str, port: int, *, loopback_allowed: bool, max_addresses: int = 16,
) -> list[tuple[int, str]]:
    answers = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    unique: dict[tuple[int, str], None] = {}
    for family, _, _, _, sockaddr in answers:
        address = sockaddr[0]
        if family not in {socket.AF_INET, socket.AF_INET6} or not isinstance(address, str):
            raise OSError("DNS resolution returned a non-IP address")
        unique[family, address] = None
    addresses = list(unique)
    if not addresses:
        raise OSError("DNS resolution returned no addresses")
    if len(addresses) > max_addresses:
        raise OSError("DNS resolution returned too many addresses")
    for _, address in addresses:
        parsed = ipaddress.ip_address(address.split("%", 1)[0])
        if not parsed.is_global and not (loopback_allowed and parsed.is_loopback):
            raise PermissionError("resolved destination is not public")
    return addresses
