"""What a production `DATABASE_URL` must say about TLS.

By default both asyncpg and libpq use TLS only if the server offers it and never check its
certificate. `sslmode=verify-full` in the URL makes TLS required and checks the certificate and
the host name; both drivers read it from the URL (or from `PGSSLMODE`).
"""

import ipaddress
import os
from urllib.parse import parse_qs, unquote, urlsplit

VERIFIED_MODE = "verify-full"


class DatabaseTlsError(ValueError):
    """The URL does not protect the connection. The message never repeats the URL."""


def _hosts(url: str) -> list[str]:
    """Every host the URL names: in its address, as `?host=` or as libpq's `?hostaddr=`."""
    parts = urlsplit(url)
    query = parse_qs(parts.query)
    named = parts.netloc.rpartition("@")[2].split(",")
    for value in query.get("host", []) + query.get("hostaddr", []):
        named += value.split(",")
    hosts = []
    for name in named:
        host = unquote(name)
        if host.startswith("["):  # an IPv6 address, maybe with a port after the bracket
            host = host[1:].partition("]")[0]
        elif not host.startswith("/") and host.count(":") <= 1:
            host = host.partition(":")[0]
        if host:
            hosts.append(host)
    return hosts


def _is_private(host: str) -> bool:
    """A Unix socket, this machine, a private address, or a name only a private network knows
    (one without a dot, such as a container's, or under `.internal`)."""
    if host.startswith("/"):
        return True
    try:
        return ipaddress.ip_address(host).is_private
    except ValueError:
        name = host.lower().rstrip(".")
        return "." not in name or name.endswith(".internal")


def check_database_tls(url: str, *, allow_private_without_tls: bool) -> None:
    """Raises `DatabaseTlsError` unless the connection's TLS is verified, or the caller opted out
    for a database that every host in the URL places on this machine or a private network."""
    query = parse_qs(urlsplit(url).query)
    mode = query.get("sslmode", [os.environ.get("PGSSLMODE", "")])[-1]
    if mode == VERIFIED_MODE:
        root = query.get("sslrootcert", [os.environ.get("PGSSLROOTCERT", "")])[-1]
        if root == "system":
            raise DatabaseTlsError(
                "sslrootcert must be the path of a CA file (asyncpg does not know `system`; the "
                "public CAs are in /etc/ssl/certs/ca-certificates.crt)"
            )
        return
    if not allow_private_without_tls:
        raise DatabaseTlsError(
            "DATABASE_URL must verify the server in prod: add ?sslmode=verify-full&sslrootcert="
            "<CA file>, or, only for a database on this machine or a private network, set "
            "DATABASE_ALLOW_PRIVATE_WITHOUT_TLS=true"
        )
    hosts = _hosts(url)
    if not hosts or not all(_is_private(host) for host in hosts):
        raise DatabaseTlsError(
            "DATABASE_ALLOW_PRIVATE_WITHOUT_TLS is only for a Unix socket, localhost, a private "
            "address or a private network's own host name: DATABASE_URL names another host, or none"
        )
