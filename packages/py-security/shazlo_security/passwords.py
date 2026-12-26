import asyncio
import re
import secrets
from dataclasses import dataclass
from importlib.resources import files

from argon2 import PasswordHasher, extract_parameters
from argon2.exceptions import InvalidHashError, VerificationError
from argon2.low_level import ARGON2_VERSION


class PasswordPolicyError(ValueError):
    """The password breaks the policy. The message never contains the password."""


# Argon2 accepts long inputs, but hashing megabytes per request is a cheap way to burn CPU.
MAX_PASSWORD_LENGTH = 128

# Words an attacker tries first, besides the ones of the email address. The list of common
# passwords holds them with usual endings only; here any digits and symbols count.
COMMON_WORDS = (
    "password",
    "passw0rd",
    "p@ssword",
    "p@ssw0rd",
    "welcome",
    "letmein",
    "iloveyou",
    "changeme",
    "admin",
    "administrator",
    "master",
    "secret",
    "qwerty",
    "qwertyuiop",
)
SERVICE_NAMES = ("shazlo", "shazlo one", "shazlo.store")
# A shorter local part (`a@...`) says too little: digits chosen at random could contain it.
_MIN_WORD_LENGTH = 3
# Twelve times the same character is long enough and still among the first guesses.
_MIN_DISTINCT_CHARACTERS = 4


def _load_common_passwords() -> frozenset[str]:
    text = (files(__package__) / "common_passwords.txt").read_text(encoding="utf-8")
    return frozenset(line for line in text.split("\n") if line and not line.startswith("#"))


# Read once, at import: a wheel built without the file fails at startup, not at a sign-up.
COMMON_PASSWORDS = _load_common_passwords()


# Symbols and spaces at either end: they add little to a common password.
_OUTER_SYMBOLS = re.compile(r"^[\W_]+|[\W_]+$")


def _is_only(password: str, word: str) -> bool:
    """Whether the password is just `word`, once or repeated, with digits or symbols around it or
    in between. One that contains the word among other letters is not."""
    # `jane.doe`, `jane_doe` and `janedoe` are the same word here.
    password, word = (re.sub(r"[\W_]", "", text) for text in (password, word))
    if len(word) < _MIN_WORD_LENGTH or word not in password:
        return False
    return not any(char.isalpha() for char in password.replace(word, ""))


def check_password(password: str, *, email: str, min_length: int) -> None:
    """Raises PasswordPolicyError if the password is not acceptable.

    Shared by account creation, change-password and the seed commands. Only for a password being
    set, never at login: an account whose password the policy now refuses can still sign in.
    """
    if len(password) < min_length:
        raise PasswordPolicyError(f"Password must be at least {min_length} characters long")
    if len(password) > MAX_PASSWORD_LENGTH:
        raise PasswordPolicyError(f"Password must be at most {MAX_PASSWORD_LENGTH} characters long")
    if password.strip().lower() == email.strip().lower():
        raise PasswordPolicyError("Password must not be the same as the email address")
    # Compared without letter case and outer spaces; the password itself is never changed.
    folded = password.strip().casefold()
    if (
        len(set(folded)) < _MIN_DISTINCT_CHARACTERS
        # Letters and digits of any script count.
        or not any(char.isalnum() for char in folded)
        or folded in COMMON_PASSWORDS
        or _OUTER_SYMBOLS.sub("", folded) in COMMON_PASSWORDS
        or any(_is_only(folded, word) for word in COMMON_WORDS)
    ):
        raise PasswordPolicyError("Password is too common. Choose one that is harder to guess")
    if _is_only(folded, email.strip().casefold().partition("@")[0]):
        raise PasswordPolicyError(
            "Password must be more than your email name with digits or symbols"
        )
    if any(_is_only(folded, name) for name in SERVICE_NAMES):
        raise PasswordPolicyError("Password must be more than the name Shazlo")


@dataclass(frozen=True)
class PasswordConfig:
    """Argon2id cost (OWASP baseline: 19 MiB, 2 passes, 1 lane). A stored hash weaker than this
    (fewer passes or less memory) is rehashed at the next successful login. A stronger one is
    kept: lowering the cost applies to new passwords only, so a typo cannot weaken stored hashes.
    Nothing here stops a weak cost; each service's settings set the floor."""

    time_cost: int = 2
    memory_cost_kib: int = 19_456
    parallelism: int = 1


@dataclass(frozen=True)
class PasswordCheck:
    ok: bool
    # Set when the password was right but the stored hash uses outdated parameters. The caller
    # saves it in the same transaction as the login.
    new_hash: str | None = None


class PasswordService:
    """Argon2id hashing. The CPU-heavy calls run in a thread so they do not block the loop."""

    def __init__(self, config: PasswordConfig) -> None:
        self._hasher = PasswordHasher(
            time_cost=config.time_cost,
            memory_cost=config.memory_cost_kib,
            parallelism=config.parallelism,
        )
        # Verified against when the account is unknown, so that path costs the same as a real one.
        self._dummy_hash = self._hasher.hash(secrets.token_urlsafe(32))

    async def hash(self, password: str) -> str:
        return await asyncio.to_thread(self._hasher.hash, password)

    async def verify_login(self, stored_hash: str | None, password: str) -> PasswordCheck:
        """Checks a login attempt; `stored_hash` is None when no account has that email.

        An unknown email still pays for a full verification, and the result is the same
        `ok=False` as for a wrong password.
        """
        target = stored_hash or self._dummy_hash
        matches = await asyncio.to_thread(self._verify, target, password)
        if stored_hash is None or not matches:
            return PasswordCheck(ok=False)
        new_hash = None
        if self._is_weaker(stored_hash):
            new_hash = await self.hash(password)
        return PasswordCheck(ok=True, new_hash=new_hash)

    def _is_weaker(self, password_hash: str) -> bool:
        """Whether the hash is weaker than the configured cost, so worth rewriting.

        Not argon2-cffi's `check_needs_rehash`: that is true for any difference, so a lowered
        cost would rewrite every strong hash as a weak one. The lane count is left out: lanes
        split the same memory and passes over threads and are not a cost of their own.
        """
        wanted = self._hasher
        stored = extract_parameters(password_hash)
        return (
            (stored.type, stored.version) != (wanted.type, ARGON2_VERSION)
            or stored.time_cost < wanted.time_cost
            or stored.memory_cost < wanted.memory_cost
            or stored.hash_len < wanted.hash_len
            or stored.salt_len < wanted.salt_len
        )

    def _verify(self, password_hash: str, password: str) -> bool:
        try:
            return self._hasher.verify(password_hash, password)
        except (VerificationError, InvalidHashError):
            # Wrong password or a hash we cannot parse: both are a failed login.
            return False
