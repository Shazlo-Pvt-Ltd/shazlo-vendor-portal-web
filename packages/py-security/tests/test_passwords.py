import pytest
from argon2 import PasswordHasher, Type

from shazlo_security.passwords import PasswordConfig, PasswordService

PASSWORD = "correct horse battery"


def make_service(**overrides: int) -> PasswordService:
    # Small costs keep the tests fast.
    cheap = {"memory_cost_kib": 8, "time_cost": 1, "parallelism": 1}
    return PasswordService(PasswordConfig(**{**cheap, **overrides}))


async def test_hash_is_argon2id_and_not_the_password() -> None:
    hashed = await make_service().hash(PASSWORD)
    assert hashed.startswith("$argon2id$")
    assert PASSWORD not in hashed


async def test_hash_is_salted() -> None:
    service = make_service()
    assert await service.hash(PASSWORD) != await service.hash(PASSWORD)


async def test_correct_password_verifies() -> None:
    service = make_service()
    result = await service.verify_login(await service.hash(PASSWORD), PASSWORD)
    assert result.ok
    assert result.new_hash is None


async def test_wrong_password_fails() -> None:
    service = make_service()
    assert not (await service.verify_login(await service.hash(PASSWORD), "wrong")).ok


async def test_unknown_email_looks_like_wrong_password() -> None:
    service = make_service()
    unknown = await service.verify_login(None, PASSWORD)
    wrong = await service.verify_login(await service.hash(PASSWORD), "wrong")
    assert unknown == wrong


async def test_unknown_email_still_runs_a_verification() -> None:
    service = make_service()
    calls: list[str] = []
    original = service._verify  # noqa: SLF001

    def spy(password_hash: str, password: str) -> bool:
        calls.append(password_hash)
        return original(password_hash, password)

    service._verify = spy  # type: ignore[method-assign]  # noqa: SLF001
    await service.verify_login(None, PASSWORD)
    assert calls == [service._dummy_hash]  # noqa: SLF001


async def test_garbage_stored_hash_is_a_failed_login() -> None:
    assert not (await make_service().verify_login("not-a-hash", PASSWORD)).ok


async def test_rehash_when_parameters_change() -> None:
    old = await make_service(time_cost=1).hash(PASSWORD)
    stronger = make_service(time_cost=2)

    result = await stronger.verify_login(old, PASSWORD)

    assert result.ok
    assert result.new_hash is not None
    # The new hash verifies and needs no further rehash.
    again = await stronger.verify_login(result.new_hash, PASSWORD)
    assert again.ok
    assert again.new_hash is None


@pytest.mark.parametrize(
    "stronger",
    [{"time_cost": 2}, {"memory_cost_kib": 16}, {"time_cost": 2, "memory_cost_kib": 16}],
    ids=["time", "memory", "both"],
)
async def test_a_lowered_cost_never_rewrites_a_stronger_hash(stronger: dict[str, int]) -> None:
    """argon2-cffi rehashes on any difference, so a cost lowered by mistake would rewrite every
    strong hash as a weak one, one login at a time. New hashes use the lower cost; old ones stay."""
    strong_hash = await make_service(**stronger).hash(PASSWORD)
    result = await make_service().verify_login(strong_hash, PASSWORD)
    assert result.ok
    assert result.new_hash is None


async def test_a_hash_weaker_in_one_cost_is_rehashed_even_if_stronger_in_another() -> None:
    mixed = await make_service(time_cost=3, memory_cost_kib=8).hash(PASSWORD)
    result = await make_service(time_cost=1, memory_cost_kib=16).verify_login(mixed, PASSWORD)
    assert result.new_hash is not None


async def test_a_lane_count_change_alone_does_not_rehash() -> None:
    # Lanes spread the same memory and passes over threads; they are not a cost of their own.
    two_lanes = await make_service(parallelism=2, memory_cost_kib=16).hash(PASSWORD)
    result = await make_service(memory_cost_kib=16).verify_login(two_lanes, PASSWORD)
    assert result.ok
    assert result.new_hash is None


@pytest.mark.parametrize(
    "hasher",
    [
        PasswordHasher(time_cost=1, memory_cost=8, parallelism=1, type=Type.I),
        PasswordHasher(time_cost=1, memory_cost=8, parallelism=1, hash_len=16),
        PasswordHasher(time_cost=1, memory_cost=8, parallelism=1, salt_len=8),
    ],
    ids=["argon2i", "short-hash", "short-salt"],
)
async def test_another_variant_or_a_shorter_hash_or_salt_is_rehashed(
    hasher: PasswordHasher,
) -> None:
    service = make_service()
    result = await service.verify_login(hasher.hash(PASSWORD), PASSWORD)
    assert result.ok
    assert result.new_hash is not None
    assert (await service.verify_login(result.new_hash, PASSWORD)).new_hash is None


async def test_no_rehash_on_wrong_password() -> None:
    old = await make_service(time_cost=1).hash(PASSWORD)
    result = await make_service(time_cost=2).verify_login(old, "wrong")
    assert not result.ok
    assert result.new_hash is None
