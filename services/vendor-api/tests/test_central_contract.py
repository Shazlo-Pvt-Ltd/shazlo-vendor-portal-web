"""The ADR 0003 contract (docs/adr/0003-contract/) stays true.

Both teams build against the schemas and examples there, so a change that makes them disagree
must fail CI. These tests read the files as they are; they need no database.
"""

import json
import re
from pathlib import Path
from typing import Any

import pytest
import yaml
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from shazlo_security.signing import sign_v1, sign_v2

from vendor_api.db.models import COMMISSION_CONTRACT_MAX_BPS
from vendor_api.services.central_contract import WEBSITE_URL, Contract, contract, formats_in

CONTRACT = Path(__file__).resolve().parents[3] / "docs" / "adr" / "0003-contract"
SCHEMAS = CONTRACT / "schemas"
EXAMPLES = CONTRACT / "examples"
ENVELOPE = "envelope.schema.json"


def load(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def event_types() -> list[str]:
    return sorted(
        p.name.removesuffix(".schema.json")
        for p in SCHEMAS.glob("*.schema.json")
        if p.name != ENVELOPE
    )


def registry() -> Registry:
    """Every schema by its file name, so `$ref: envelope.schema.json` resolves offline."""
    registry: Registry = Registry()
    for path in SCHEMAS.glob("*.schema.json"):
        schema = load(path)
        resource = Resource.from_contents(schema)
        registry = registry.with_resources([(path.name, resource), (schema["$id"], resource)])
    return registry


def validator(event_type: str) -> Draft202012Validator:
    schema = load(SCHEMAS / f"{event_type}.schema.json")
    return Draft202012Validator(
        schema, registry=registry(), format_checker=Draft202012Validator.FORMAT_CHECKER
    )


def example(event_type: str) -> dict[str, Any]:
    event: dict[str, Any] = load(EXAMPLES / f"{event_type}.json")
    return event


EVENT_TYPES = event_types()


def test_the_contract_has_six_event_types() -> None:
    assert EVENT_TYPES == [
        "brand_profile.published",
        "brand_profile.unpublished",
        "product.published",
        "product.unpublished",
        "vendor.commission_changed",
        "vendor.status_changed",
    ]


def test_every_event_type_has_an_example_and_the_reverse() -> None:
    assert sorted(p.name.removesuffix(".json") for p in EXAMPLES.glob("*.json")) == EVENT_TYPES


@pytest.mark.parametrize("event_type", EVENT_TYPES)
def test_every_schema_is_a_valid_schema(event_type: str) -> None:
    Draft202012Validator.check_schema(load(SCHEMAS / f"{event_type}.schema.json"))


@pytest.mark.parametrize("event_type", EVENT_TYPES)
def test_every_example_validates_against_its_schema(event_type: str) -> None:
    errors = sorted(validator(event_type).iter_errors(example(event_type)), key=str)
    assert not errors, [e.message for e in errors]


@pytest.mark.parametrize("event_type", EVENT_TYPES)
def test_an_example_is_of_the_type_its_file_says(event_type: str) -> None:
    assert example(event_type)["type"] == event_type


@pytest.mark.parametrize("event_type", EVENT_TYPES)
def test_an_example_does_not_validate_against_another_types_schema(event_type: str) -> None:
    for other in EVENT_TYPES:
        if other != event_type:
            assert not validator(other).is_valid(example(event_type)), other


def test_the_envelope_lists_the_same_types_as_the_schemas() -> None:
    envelope = load(SCHEMAS / ENVELOPE)
    assert sorted(envelope["properties"]["type"]["enum"]) == EVENT_TYPES


# --- the schemas refuse what must never be sent ------------------------------------------


def objects_in(value: Any) -> list[dict[str, Any]]:
    """`value` and every object nested in it (a variant, an image, the price range...)."""
    if isinstance(value, dict):
        return [value, *(o for child in value.values() for o in objects_in(child))]
    if isinstance(value, list):
        return [o for child in value for o in objects_in(child)]
    return []


def property_names(schema: Any) -> set[str]:
    """Every name declared under any `properties` anywhere in a schema."""
    if isinstance(schema, dict):
        declared = schema.get("properties")
        names: set[str] = set(declared) if isinstance(declared, dict) else set()
        return names.union(*(property_names(child) for child in schema.values()))
    if isinstance(schema, list):
        return set[str]().union(*(property_names(child) for child in schema))
    return set[str]()


FORBIDDEN_FIELDS = [
    "stock",
    "stock_quantity",
    "inventory",
    "quantity",
    "contact_email",
    "email",
    "phone",
    "contact_phone",
    "address",
    "owner_name",
    "discount",
    "weight",
]


@pytest.mark.parametrize("event_type", EVENT_TYPES)
@pytest.mark.parametrize("field", FORBIDDEN_FIELDS)
def test_no_payload_accepts_stock_or_contact_data(event_type: str, field: str) -> None:
    # In the payload and in every object nested in it (`stock` belongs on a variant if anywhere),
    # with a number and a string, so a schema that declared the field with either type would fail
    # here rather than be rejected only for the value's type.
    check = validator(event_type)
    count = len(objects_in(example(event_type)["payload"]))
    for index in range(count):
        for value in (1, "x"):
            event = example(event_type)
            objects_in(event["payload"])[index][field] = value
            assert not check.is_valid(event), (index, value)


@pytest.mark.parametrize("schema", sorted(p.name for p in SCHEMAS.glob("*.schema.json")))
def test_no_schema_declares_stock_or_contact_data(schema: str) -> None:
    # Also covers optional objects an example leaves out.
    assert not property_names(load(SCHEMAS / schema)) & set(FORBIDDEN_FIELDS)


@pytest.mark.parametrize("event_type", EVENT_TYPES)
def test_the_envelope_refuses_unknown_fields(event_type: str) -> None:
    event = example(event_type)
    event["vendor_email"] = "owner@example.com"
    assert not validator(event_type).is_valid(event)


@pytest.mark.parametrize("event_type", EVENT_TYPES)
def test_the_aggregate_refuses_unknown_fields(event_type: str) -> None:
    event = example(event_type)
    event["aggregate"]["name"] = "x"
    assert not validator(event_type).is_valid(event)


@pytest.mark.parametrize("event_type", EVENT_TYPES)
@pytest.mark.parametrize(
    "field", ["event_id", "type", "version", "occurred_at", "producer", "payload"]
)
def test_the_envelope_fields_are_required(event_type: str, field: str) -> None:
    event = example(event_type)
    del event[field]
    assert not validator(event_type).is_valid(event)


@pytest.mark.parametrize("event_type", EVENT_TYPES)
@pytest.mark.parametrize("version", [0, -1, "1", 1.5])
def test_a_version_is_a_positive_integer(event_type: str, version: object) -> None:
    event = example(event_type)
    event["version"] = version
    assert not validator(event_type).is_valid(event)


@pytest.mark.parametrize("event_type", EVENT_TYPES)
def test_the_producer_is_vendor_api(event_type: str) -> None:
    event = example(event_type)
    event["producer"] = "central"
    assert not validator(event_type).is_valid(event)


@pytest.mark.parametrize("event_type", EVENT_TYPES)
def test_an_event_id_must_be_a_uuid(event_type: str) -> None:
    event = example(event_type)
    event["event_id"] = "not-a-uuid"
    assert not validator(event_type).is_valid(event)


@pytest.mark.parametrize("event_type", EVENT_TYPES)
def test_a_timestamp_must_be_a_date_time(event_type: str) -> None:
    event = example(event_type)
    event["occurred_at"] = "yesterday"
    assert not validator(event_type).is_valid(event)


# --- every format is checked -----------------------------------------------------------------


def test_every_format_the_schemas_use_is_checked() -> None:
    # jsonschema checks a format only when a checker is registered for it, and passes anything
    # otherwise: `uri` needs rfc3986-validator and `date-time` rfc3339-validator.
    used = set().union(*(formats_in(load(path)) for path in SCHEMAS.glob("*.schema.json")))
    assert used == {"uuid", "date-time", "uri"}
    assert used <= set(Draft202012Validator.FORMAT_CHECKER.checkers)


@pytest.mark.parametrize(
    "url",
    [
        "https://a.example/<x>",
        "https://a.example/a b",
        'https://a.example/"x"',
        "https://a.example/%zz",
    ],
)
def test_a_url_field_that_is_not_a_uri_is_refused(url: str) -> None:
    brand = example("brand_profile.published")
    brand["payload"]["website_url"] = url
    assert "payload.website_url" in contract().problems(brand)
    product = example("product.published")
    product["payload"]["images"][0]["url"] = url
    assert "payload.images.0.url" in contract().problems(product)


@pytest.mark.parametrize(
    "url",
    [
        "https://shop.example@other.example/",
        "https://user:pw@a.example/",
        "https:///x",
        "https://127.0.0.1/",
        "https://localhost/",
        "https://a.example:8443/",
    ],
)
def test_a_website_that_is_not_a_plain_domain_is_refused(url: str) -> None:
    brand = example("brand_profile.published")
    brand["payload"]["website_url"] = url
    assert "payload.website_url" in contract().problems(brand)


def test_the_code_and_the_schema_have_one_rule_for_a_website() -> None:
    schema = load(SCHEMAS / "brand_profile.published.schema.json")
    payload = schema["allOf"][1]["properties"]["payload"]["properties"]
    assert payload["website_url"]["pattern"] == WEBSITE_URL.pattern


def test_the_contract_refuses_to_start_with_a_format_it_cannot_check(tmp_path: Path) -> None:
    (tmp_path / "schemas").mkdir()
    for path in SCHEMAS.glob("*.schema.json"):
        (tmp_path / "schemas" / path.name).write_text(path.read_text(encoding="utf-8"))
    brand = tmp_path / "schemas" / "brand_profile.published.schema.json"
    brand.write_text(brand.read_text(encoding="utf-8").replace('"uri"', '"x-unchecked"'))
    with pytest.raises(RuntimeError, match="x-unchecked"):
        Contract(tmp_path)
    assert Contract(CONTRACT).event_types == EVENT_TYPES


# --- the OpenAPI file agrees with the schemas ---------------------------------------------


def openapi() -> dict[str, Any]:
    document: dict[str, Any] = yaml.safe_load(
        (CONTRACT / "openapi.yaml").read_text(encoding="utf-8")
    )
    return document


def test_openapi_accepts_exactly_the_schemas_event_types() -> None:
    body = openapi()["paths"]["/internal/v1/events"]["post"]["requestBody"]["content"]
    refs = [item["$ref"] for item in body["application/json"]["schema"]["oneOf"]]
    assert sorted(re.sub(r"^.*/(.+)\.schema\.json$", r"\1", ref) for ref in refs) == EVENT_TYPES
    for ref in refs:
        assert (CONTRACT / ref).is_file(), ref


def test_openapi_reconciles_the_same_aggregates_the_envelope_has() -> None:
    parameters = openapi()["paths"]["/internal/v1/versions"]["get"]["parameters"]
    aggregate_type = next(p for p in parameters if p.get("name") == "aggregate_type")
    envelope = load(SCHEMAS / ENVELOPE)
    assert sorted(aggregate_type["schema"]["enum"]) == sorted(
        envelope["properties"]["aggregate"]["properties"]["type"]["enum"]
    )


# --- the signing test vector in the README is reproduced by the signing code --------------

README = (CONTRACT / "README.md").read_text(encoding="utf-8")


def vector() -> tuple[bytes, int, bytes, str]:
    block = README.split("### Worked example (test vector)", 1)[1].split("```", 2)[1]
    secret = re.search(r"^secret:\s+(\S+)$", block, re.MULTILINE)
    timestamp = re.search(r"^timestamp:\s+(\d+)$", block, re.MULTILINE)
    body = re.search(r"^body \((\d+) bytes, exactly\):\n(\{.*\})$", block, re.MULTILINE)
    signature = re.search(r"^signature:\s+(v2=[0-9a-f]{64})$", block, re.MULTILINE)
    assert secret and timestamp and body and signature
    raw = body.group(2).encode()
    assert len(raw) == int(body.group(1))
    return secret.group(1).encode(), int(timestamp.group(1)), raw, signature.group(1)


def test_the_readmes_test_vector_is_reproduced_by_the_signing_code() -> None:
    secret, timestamp, body, signature = vector()
    assert sign_v2(secret, timestamp, "POST", b"/internal/v1/events", body) == signature
    v1 = re.search(r"^signature \(v1\): (v1=[0-9a-f]{64})$", README, re.MULTILINE)
    assert v1 and sign_v1(secret, timestamp, body) == v1.group(1)


def test_the_readmes_get_vector_is_reproduced_by_the_signing_code() -> None:
    secret, timestamp, _, _ = vector()
    found = re.search(
        r"^request:\s+GET (\S+)\nsigning string: .*\nsignature:\s+(v2=[0-9a-f]{64})$",
        README,
        re.MULTILINE,
    )
    assert found
    target, signature = found.group(1).encode(), found.group(2)
    assert sign_v2(secret, timestamp, "GET", target, b"") == signature


def test_the_readmes_test_vector_body_is_a_valid_event() -> None:
    _, _, body, _ = vector()
    event = json.loads(body)
    assert validator(event["type"]).is_valid(event)


def test_the_readme_describes_the_envelope_the_schemas_define() -> None:
    """Both teams read the README: its counts and lists must not fall behind the schemas."""
    numbers = "one|two|three|four|five|six|seven|eight"
    counts = re.findall(rf"\b({numbers}) event types", README, re.I)
    assert {word.lower() for word in counts} == {"six"}
    assert len(EVENT_TYPES) == 6
    section = README.split("## 3. Envelope", 1)[1].split("## 4.", 1)[0]
    row = next(line for line in section.splitlines() if line.startswith("| `aggregate` |"))
    aggregates = load(SCHEMAS / ENVELOPE)["properties"]["aggregate"]["properties"]["type"]["enum"]
    assert [name for name in aggregates if f"`{name}`" not in row] == []


def test_the_commission_rules_never_allow_a_rate_the_contract_refuses() -> None:
    """`commission_rules.max_bps` is capped by a CHECK at COMMISSION_CONTRACT_MAX_BPS (#351): an
    agreed rate above the contract's maximum could not be published."""
    schema = load(SCHEMAS / "vendor.commission_changed.schema.json")
    rate = schema["allOf"][1]["properties"]["payload"]["properties"]["commission_bps"]
    assert (rate["minimum"], rate["maximum"]) == (0, COMMISSION_CONTRACT_MAX_BPS)
