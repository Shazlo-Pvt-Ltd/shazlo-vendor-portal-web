"""TLS to Postgres as DATABASE_URL asks for it, in each of its three readers: the app's engine,
`/ready` and Alembic. The server here only negotiates TLS, reads who logs in and refuses them, so
the tests need no Postgres; what counts is whether a client gets as far as logging in."""

import contextlib
import ipaddress
import socket
import ssl
import struct
import threading
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
from sqlalchemy import create_engine as create_sync_engine
from sqlalchemy import text

from identity_api.api.health import default_readiness_checks
from identity_api.core.settings import Settings
from identity_api.db.session import create_engine, sync_url

SSL_REQUEST, GSS_REQUEST = 80877103, 80877104
READERS = ["app", "ready", "alembic"]


class Authority:
    """A CA of the test's own, and certificates it signs."""

    def __init__(self, folder: Path, name: str) -> None:
        self.folder, self.key = folder, ec.generate_private_key(ec.SECP256R1())
        self.name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
        certificate = self._certificate(self.name, self.key.public_key(), ca=True)
        self.file = folder / f"{name}.crt"
        self.file.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))

    def _certificate(
        self,
        subject: x509.Name,
        key: ec.EllipticCurvePublicKey,
        *names: x509.GeneralName,
        ca: bool = False,
    ) -> x509.Certificate:
        now = datetime.now(UTC)
        builder = (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(self.name)
            .public_key(key)
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(days=1))
            .not_valid_after(now + timedelta(days=1))
            .add_extension(x509.BasicConstraints(ca=ca, path_length=None), critical=True)
        )
        if names:
            builder = builder.add_extension(x509.SubjectAlternativeName(names), critical=False)
        return builder.sign(self.key, hashes.SHA256())

    def server(self, *names: x509.GeneralName) -> ssl.SSLContext:
        key = ec.generate_private_key(ec.SECP256R1())
        subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "server")])
        certificate = self._certificate(subject, key.public_key(), *names)
        pem = self.folder / "server.pem"
        pem.write_bytes(
            key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            )
            + certificate.public_bytes(serialization.Encoding.PEM)
        )
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(pem)
        return context


class Server:
    """Answers like a Postgres that refuses every login, with TLS or (None) without."""

    def __init__(self, tls: ssl.SSLContext | None) -> None:
        self.tls = tls
        self.logins: list[str] = []  # "tls" or "clear", for each client that sent its login
        self.socket = socket.create_server(("127.0.0.1", 0))
        self.port: int = self.socket.getsockname()[1]
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self) -> None:
        while True:
            try:
                client, _ = self.socket.accept()
            except OSError:
                return  # closed: the test is over
            # A client that does not trust the certificate, or wants TLS, just hangs up.
            with client, contextlib.suppress(OSError, struct.error):
                client.settimeout(5)
                self._answer(client)

    def _answer(self, client: socket.socket) -> None:
        connection, how = client, "clear"
        while True:
            length, code = struct.unpack("!ii", connection.recv(8))
            if code == SSL_REQUEST and self.tls is not None:
                client.sendall(b"S")
                connection, how = self.tls.wrap_socket(client, server_side=True), "tls"
            elif code in (SSL_REQUEST, GSS_REQUEST):
                client.sendall(b"N")
            else:
                break
        connection.recv(length)
        self.logins.append(how)
        fields = b"SFATAL\0VFATAL\0C28000\0Mno logins here\0\0"
        connection.sendall(b"E" + struct.pack("!i", len(fields) + 4) + fields)
        connection.close()


@pytest.fixture
def ca(tmp_path: Path) -> Authority:
    return Authority(tmp_path, "ca")


@pytest.fixture
def serve() -> Iterator[Callable[[ssl.SSLContext | None], Server]]:
    servers: list[Server] = []

    def start(tls: ssl.SSLContext | None) -> Server:
        servers.append(Server(tls))
        return servers[-1]

    yield start
    for server in servers:
        server.socket.close()


@pytest.fixture(autouse=True)
def no_libpq_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("PGSSLMODE", "PGSSLROOTCERT", "PGSSLNEGOTIATION"):
        monkeypatch.delenv(name, raising=False)


async def connect(reader: str, settings: Settings, url: str) -> str:
    """Connects as that reader does and returns the error it ends with."""
    with pytest.raises(Exception) as error:  # noqa: PT011 (each driver has its own)
        if reader == "app":
            engine = create_engine(url)
            try:
                async with engine.connect() as connection:
                    await connection.execute(text("SELECT 1"))
            finally:
                await engine.dispose()
        elif reader == "ready":
            changed = settings.model_copy(update={"database_url": url})
            await default_readiness_checks(changed)["postgres"]()
        else:
            create_sync_engine(sync_url(url)).connect()
    return str(error.value)


LOCALHOST = x509.IPAddress(ipaddress.ip_address("127.0.0.1"))


@pytest.mark.parametrize("reader", READERS)
@pytest.mark.parametrize("mode", ["require", "verify-full"])
async def test_the_urls_tls_parameters_work_everywhere(
    ca: Authority,
    serve: Callable[[ssl.SSLContext | None], Server],
    settings: Settings,
    reader: str,
    mode: str,
) -> None:
    server = serve(ca.server(LOCALHOST))
    url = f"postgresql://u:p@127.0.0.1:{server.port}/db?sslmode={mode}&sslrootcert={ca.file}"
    assert "no logins here" in await connect(reader, settings, url)
    assert server.logins == ["tls"]


@pytest.mark.parametrize("reader", READERS)
@pytest.mark.parametrize("problem", ["another-ca", "another-host", "no-tls"])
async def test_verify_full_never_logs_in_to_a_server_it_cannot_verify(
    ca: Authority,
    serve: Callable[[ssl.SSLContext | None], Server],
    settings: Settings,
    tmp_path: Path,
    reader: str,
    problem: str,
) -> None:
    certificates: dict[str, Callable[[], ssl.SSLContext | None]] = {
        "another-ca": lambda: Authority(tmp_path, "another").server(LOCALHOST),
        "another-host": lambda: ca.server(x509.DNSName("db.example.com")),
        "no-tls": lambda: None,
    }
    server = serve(certificates[problem]())
    url = f"postgresql://u:p@127.0.0.1:{server.port}/db?sslmode=verify-full&sslrootcert={ca.file}"
    assert "no logins here" not in await connect(reader, settings, url)
    assert server.logins == []
