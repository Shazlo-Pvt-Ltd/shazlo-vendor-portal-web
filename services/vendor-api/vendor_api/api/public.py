"""Public endpoints: no token. Sign-up uses them before an account exists, so each is limited
per client IP."""

from typing import cast

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel
from shazlo_security.rate_limit import Check

from vendor_api.api.common import Db
from vendor_api.api.deps import ClientIp, Limits
from vendor_api.api.views import CommissionRulesOut, rules_out
from vendor_api.core.errors import ApiError
from vendor_api.core.settings import Settings
from vendor_api.services.commission import read_rules
from vendor_api.services.ifsc_directory import IfscFormatError, lookup_ifsc

router = APIRouter(prefix="/public", tags=["public"])

IFSC_FORMAT = ApiError.kind(422, "ifsc_format", "Enter an IFSC like HDFC0001234.")
IFSC_UNKNOWN = ApiError.kind(404, "ifsc_unknown", "We do not know the bank for this IFSC.")


class IfscBankOut(BaseModel):
    ifsc: str
    bank: str
    # The branch needs RBI's full list, which is not bundled yet: always null for now.
    branch: str | None


@router.get("/ifsc/{code}")
async def ifsc_lookup(
    code: str, request: Request, response: Response, limits: Limits, ip: ClientIp
) -> IfscBankOut:
    """The bank behind an IFSC (from its first four letters). `422 ifsc_format` for a code that
    is not an IFSC; `404 ifsc_unknown` for a well-formed code of a bank we do not list, which a
    payout may still use. Limited per IP; nothing is looked up anywhere else."""
    settings = cast(Settings, request.app.state.settings)
    await limits.check("ifsc_lookup", [Check("ip", ip, settings.rate_limit_ifsc_lookup_ip)])
    if len(code) > 32:  # an IFSC is 11 characters; spaces are allowed, so leave some room
        raise IFSC_FORMAT
    try:
        found = lookup_ifsc(code)
    except IfscFormatError:
        raise IFSC_FORMAT from None
    if found is None:
        raise IFSC_UNKNOWN
    # The directory is static, so a browser may keep an answer for a day.
    response.headers["Cache-Control"] = "public, max-age=86400"
    return IfscBankOut(ifsc=found.ifsc, bank=found.bank, branch=found.branch)


@router.get("/commission-rules")
async def commission_rules(
    request: Request, response: Response, db: Db, limits: Limits, ip: ClientIp
) -> CommissionRulesOut:
    """What a commission rate may be: from 0 to `max_bps` basis points, in steps of
    `step_bps` (1, 10 or 100: two, one or no decimals of a percent). Sign-up's rate field reads it
    before any account exists; signed-in screens get the same rules with each commission answer.
    Business sets them in the database. Limited per IP."""
    settings = cast(Settings, request.app.state.settings)
    await limits.check(
        "commission_rules", [Check("ip", ip, settings.rate_limit_commission_rules_ip)]
    )
    rules = await read_rules(db)
    # The rules change seldom, and a stale answer only changes a hint: the API checks every rate.
    response.headers["Cache-Control"] = "public, max-age=300"
    return rules_out(rules)
