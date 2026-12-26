import pytest

from shazlo_security.settings_checks import (
    check_proxy_networks,
    exact_origins,
    public_https_origins,
)


def test_origins_are_kept_as_a_browser_writes_them() -> None:
    given = ["http://localhost:5192", "https://One.Example.com/", "https://a.example:8443"]
    assert exact_origins(given) == [
        "http://localhost:5192",
        "https://one.example.com",
        "https://a.example:8443",
    ]


@pytest.mark.parametrize(
    "origin",
    [
        "*",
        "https://*.example.com",
        "null",
        "one.example.com",
        "ftp://one.example.com",
        "https://",
        "https://one.example.com/path",
        "https://one.example.com?x=1",
        "https://one.example.com#x",
        "https://user@one.example.com",
    ],
)
def test_anything_but_an_exact_origin_is_refused_without_repeating_it(origin: str) -> None:
    with pytest.raises(ValueError, match="origin") as error:
        exact_origins([origin])
    assert origin in ("*", "https://") or origin not in str(error.value)


@pytest.mark.parametrize(
    ("origins", "public"),
    [
        (["https://one.example.com", "https://two.example.com"], True),
        (["https://one.example.com", "http://two.example.com"], False),
        (["https://localhost:5192"], False),
        (["https://127.0.0.1"], False),
        ([], False),  # nobody could sign in
    ],
)
def test_production_origins_are_public_https_ones(origins: list[str], public: bool) -> None:
    assert public_https_origins(origins) is public


@pytest.mark.parametrize("network", ["0.0.0.0/0", "0.0.0.0/1", "128.0.0.0/1", "::/0", "2000::/3"])
def test_production_trusts_no_network_that_takes_in_the_clients(network: str) -> None:
    check_proxy_networks([network], production=False)
    with pytest.raises(ValueError, match="too wide"):
        check_proxy_networks(["10.0.0.0/8", network], production=True)


def test_private_networks_are_fine_and_a_bad_one_never_is() -> None:
    private = ["10.0.0.0/8", "172.16.0.0/12", "192.168.1.5/32", "fc00::/7"]
    check_proxy_networks(private, production=True)
    with pytest.raises(ValueError, match="not-a-network"):
        check_proxy_networks(["not-a-network"], production=False)
