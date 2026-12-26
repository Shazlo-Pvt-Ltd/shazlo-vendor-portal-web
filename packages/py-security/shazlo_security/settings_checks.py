"""Checks on settings both services have. Each raises `ValueError`, without the value it was given:
the services print the error when they refuse to start."""

import ipaddress
from collections.abc import Sequence
from urllib.parse import urlsplit

LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "0.0.0.0"})  # noqa: S104
# The widest proxy networks production accepts: as wide as the private ranges (10.0.0.0/8,
# fc00::/7). A client inside a trusted network can write its own X-Forwarded-For.
WIDEST_PROXY_PREFIX = {4: 8, 6: 7}


def exact_origins(values: Sequence[str]) -> list[str]:
    """Browser origins allowed to send credentials, as a browser writes them: lower case, without
    the slash people copy from the address bar. No wildcard, `null` or path."""
    origins = []
    for value in values:
        if "*" in value:
            raise ValueError("a wildcard origin is not allowed: credentials are enabled")
        origin = value.removesuffix("/").lower()
        parts = urlsplit(origin)
        if (
            parts.scheme not in ("http", "https")
            or not parts.hostname
            or parts.username is not None
            or origin != f"{parts.scheme}://{parts.netloc}"
        ):
            raise ValueError("each origin must be an exact origin like https://host, with no path")
        origins.append(origin)
    return origins


def public_https_origins(values: Sequence[str]) -> bool:
    """Whether there is an origin, every one is https and none is this machine, as production
    needs."""
    parts = [urlsplit(value) for value in values]
    return bool(parts) and all(p.scheme == "https" and p.hostname not in LOCAL_HOSTS for p in parts)


def check_proxy_networks(values: Sequence[str], *, production: bool) -> None:
    """CIDRs; in production none so wide that it takes in clients as well as proxies."""
    for value in values:
        network = ipaddress.ip_network(value)
        if production and network.prefixlen < WIDEST_PROXY_PREFIX[network.version]:
            raise ValueError(
                "a trusted proxy network is too wide for prod: name the proxies' own network "
                "(at most a /8, or a /7 for IPv6)"
            )
