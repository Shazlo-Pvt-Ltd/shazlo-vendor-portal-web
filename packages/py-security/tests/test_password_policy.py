import tomllib
from pathlib import Path

import pytest

from shazlo_security.passwords import (
    COMMON_PASSWORDS,
    MAX_PASSWORD_LENGTH,
    PasswordPolicyError,
    check_password,
)

EMAIL = "alice@example.com"


def test_accepts_a_long_enough_password() -> None:
    check_password("correct horse battery", email=EMAIL, min_length=12)


def test_rejects_short_password() -> None:
    with pytest.raises(PasswordPolicyError, match="at least 12"):
        check_password("short", email=EMAIL, min_length=12)


def test_rejects_overlong_password() -> None:
    with pytest.raises(PasswordPolicyError, match="at most"):
        check_password("x" * (MAX_PASSWORD_LENGTH + 1), email=EMAIL, min_length=12)


@pytest.mark.parametrize("password", [EMAIL, EMAIL.upper(), f"  {EMAIL} "])
def test_rejects_password_equal_to_email(password: str) -> None:
    with pytest.raises(PasswordPolicyError, match="email"):
        check_password(password, email=EMAIL, min_length=12)


def test_error_never_contains_the_password() -> None:
    password = "hunter2-but-too-short"
    with pytest.raises(PasswordPolicyError) as info:
        check_password(password, email=EMAIL, min_length=40)
    assert password not in str(info.value)


@pytest.mark.parametrize(
    "password",
    [
        "password1234",
        "PassWord1234",
        " password1234 ",
        "123456789012",
        "qwerty123456",
        "password1234.",
        "!!iloveyou1234!!",
        "password12345!",
        "Password2026!",
        "Welcome2026!",
        "Qwertyuiop123!",
        "P@ssw0rd#7391",
        "pass-word-7391",
        "administrator",
        "123456789012!",
        "lightpower12345!",
    ],
)
def test_rejects_a_common_password_in_any_letter_case(password: str) -> None:
    with pytest.raises(PasswordPolicyError, match="too common") as info:
        check_password(password, email=EMAIL, min_length=12)
    assert password not in str(info.value)


@pytest.mark.parametrize(
    "password",
    [
        " " * 12,
        "!" * 12,
        "\u200b" * 12,
        "_" * 12,
        "!@#$%^&*()_+",  # many symbols, but no letter or digit
        "x" * 12,
        "aAbBaAbBaAbB",  # two characters once folded
        "abcabcabcabc",
        "171-171-171-",
        "  \u0905\u0905\u0905\u0905\u0905\u0905\u0905\u0905  ",
    ],
)
def test_rejects_a_password_of_very_few_characters_or_of_symbols_only(password: str) -> None:
    with pytest.raises(PasswordPolicyError, match="too common"):
        check_password(password, email=EMAIL, min_length=12)


@pytest.mark.parametrize(
    "password",
    [
        "\u0928\u0940\u0932 \u0914\u0930 \u092e\u0902\u091c\u093f\u0937\u094d\u0920\u093e",  # Hindi
        "\u85cd\u8272\u306e\u7d72\u3068\u8d64\u3044\u6728\u7dbf\u306e\u5e03\u5730",  # Japanese
        "!@#$%^&*()_7",
        "abcd" * 3,
    ],
)
def test_letters_of_any_script_and_four_characters_are_enough(password: str) -> None:
    check_password(password, email=EMAIL, min_length=12)


@pytest.mark.parametrize(
    ("password", "email"),
    [
        ("ashameena1234", "ashameena@atelier.test"),
        ("AshaMeena@2026", "ashameena@atelier.test"),
        ("ashameena.ashameena", "AshaMeena@atelier.test"),
        ("jane.doe123456", "jane.doe@atelier.test"),
        ("janedoe123456", "jane.doe@atelier.test"),
        ("jane_doe12345", "jane.doe@atelier.test"),
        ("Jane.Doe-2026", "janedoe@atelier.test"),
        ("shazlo123456", EMAIL),
        ("Shazlo One 2026", EMAIL),
        ("shazloone2026", EMAIL),
        ("shazlo-one-2026", EMAIL),
        ("ShazloStore2026", EMAIL),
        ("Shazlo@Shazlo1", EMAIL),
    ],
)
def test_rejects_the_email_name_or_the_service_name_with_padding(password: str, email: str) -> None:
    with pytest.raises(PasswordPolicyError, match="must be more than"):
        check_password(password, email=email, min_length=12)


@pytest.mark.parametrize(
    ("password", "email"),
    [
        ("ashameena sells indigo", "ashameena@atelier.test"),
        ("my shazlo passphrase", EMAIL),
        ("password of the third loom", EMAIL),
        ("welcome to the third loom", EMAIL),
        ("jane doe sells indigo", "jane.doe@atelier.test"),
        ("demo-password-1234", "owner@atelier.test"),  # the dev seed's
        ("compose-ci-password-1", "admin@shazlo.test"),  # the compose check's
        ("e2e-admin-password-1", "admin@shazlo.test"),  # the browser tests'
        ("7402-9918-3365-a", "a@atelier.test"),  # too short a name to say anything
        ("7402-ab-9918-3365", "a.b@atelier.test"),
        ("1234-not-that-one-5678", "@atelier.test"),
    ],
)
def test_accepts_a_passphrase_that_only_contains_such_a_word(password: str, email: str) -> None:
    check_password(password, email=email, min_length=12)


def test_the_blocklist_is_folded_and_holds_nothing_the_length_already_refuses() -> None:
    assert len(COMMON_PASSWORDS) > 5000
    assert all(
        12 <= len(entry) <= MAX_PASSWORD_LENGTH and entry == entry.strip().casefold()
        for entry in COMMON_PASSWORDS
    )


def test_the_blocklist_is_declared_as_package_data() -> None:
    """The service images install a wheel, which holds only the data files listed here."""
    project = tomllib.loads((Path(__file__).parents[1] / "pyproject.toml").read_text())
    data = project["tool"]["setuptools"]["package-data"]["shazlo_security"]
    assert "common_passwords.txt" in data
