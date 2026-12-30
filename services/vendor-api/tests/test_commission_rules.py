"""The commission state machine (#265, spec section 6), without a database.

not_set --propose--> proposed --approve--> agreed
                     proposed --send back--> sent_back --propose--> proposed
any state --set (admin)--> agreed
agreed --propose--> proposed (the agreed rate stays in force until approved)

What a rate may be comes from `commission_rules` (#351); `TODAY` is what migration 0025 seeds.
"""

import pytest

from vendor_api.services.commission import (
    CommissionRuleError,
    Rules,
    Terms,
    approve,
    percent_text,
    propose,
    send_back,
    set_rate,
)

NOT_SET = Terms("not_set", None, None, None)
PROPOSED = Terms("proposed", None, 1000, None)
SENT_BACK = Terms("sent_back", None, 1000, "Our standard rate for kurtas is 12%.")
AGREED = Terms("agreed", 1200, None, None)
NOTE = "Our standard rate for kurtas is 12%."
TODAY = Rules(max_bps=4000, step_bps=1)


@pytest.mark.parametrize("before", [NOT_SET, PROPOSED, SENT_BACK])
def test_a_brand_proposes_from_any_state(before: Terms) -> None:
    assert propose(before, 1500, TODAY) == Terms("proposed", before.agreed_bps, 1500, None)


def test_proposing_again_keeps_the_agreed_rate_in_force() -> None:
    assert propose(AGREED, 1000, TODAY) == Terms("proposed", 1200, 1000, None)


def test_proposing_the_agreed_rate_is_refused() -> None:
    with pytest.raises(CommissionRuleError) as error:
        propose(AGREED, 1200, TODAY)
    assert error.value.code == "same_as_agreed"


@pytest.mark.parametrize("rate", [-1, 4001, 10**9])
def test_rates_are_0_to_40_percent_under_the_seeded_rules(rate: int) -> None:
    with pytest.raises(CommissionRuleError) as error:
        propose(NOT_SET, rate, TODAY)
    assert error.value.code == "rate_range"
    with pytest.raises(CommissionRuleError):
        set_rate(NOT_SET, rate, None, TODAY)


@pytest.mark.parametrize("rate", [0, 1, 1250, 4000])
def test_the_edges_are_allowed(rate: int) -> None:
    assert propose(NOT_SET, rate, TODAY).proposed_bps == rate


def test_approve_takes_the_proposal() -> None:
    assert approve(PROPOSED, 1000, TODAY) == Terms("agreed", 1000, None, None)
    assert approve(propose(AGREED, 1000, TODAY), 1000, TODAY) == Terms("agreed", 1000, None, None)


def test_approve_refuses_a_proposal_that_changed_since_the_reviewer_saw_it() -> None:
    with pytest.raises(CommissionRuleError) as error:
        approve(PROPOSED, 900, TODAY)
    assert error.value.code == "commission_changed"
    assert error.value.status == 409


@pytest.mark.parametrize("before", [NOT_SET, SENT_BACK, AGREED])
def test_only_a_waiting_proposal_can_be_approved_or_sent_back(before: Terms) -> None:
    with pytest.raises(CommissionRuleError) as error:
        approve(before, 1000, TODAY)
    assert error.value.code == "no_proposal"
    assert error.value.status == 409
    with pytest.raises(CommissionRuleError):
        send_back(before, NOTE)


def test_send_back_keeps_the_proposal_and_adds_the_note() -> None:
    assert send_back(PROPOSED, f"  {NOTE}  ") == Terms("sent_back", None, 1000, NOTE)


@pytest.mark.parametrize("note", ["", "   ", "too short", "x" * 601])
def test_send_back_needs_a_note_of_10_to_600_characters(note: str) -> None:
    with pytest.raises(CommissionRuleError) as error:
        send_back(PROPOSED, note)
    assert error.value.code == "note_length"


@pytest.mark.parametrize("before", [NOT_SET, PROPOSED, SENT_BACK, AGREED])
def test_an_admin_sets_a_rate_from_any_state(before: Terms) -> None:
    assert set_rate(before, 1100, None, TODAY) == Terms("agreed", 1100, None, None)
    assert set_rate(before, 1100, f" {NOTE} ", TODAY) == Terms("agreed", 1100, None, NOTE)


def test_a_set_note_is_optional_but_bounded() -> None:
    assert set_rate(NOT_SET, 1100, "   ", TODAY).note is None
    with pytest.raises(CommissionRuleError):
        set_rate(NOT_SET, 1100, "x" * 601, TODAY)


def test_rule_errors_say_what_to_fix() -> None:
    with pytest.raises(CommissionRuleError) as error:
        propose(NOT_SET, 5000, TODAY)
    assert "40%" in error.value.message


# --- Rules from the database (#351) ---------------------------------------------------------------

ONE_DECIMAL_TO_30 = Rules(max_bps=3000, step_bps=10)
WHOLE_TO_25 = Rules(max_bps=2500, step_bps=100)


@pytest.mark.parametrize(
    ("rules", "allowed", "refused"),
    [
        (TODAY, [0, 1, 1225, 4000], [-1, 4001]),
        (ONE_DECIMAL_TO_30, [0, 10, 1250, 3000], [1, 1225, 3010, -10]),
        (WHOLE_TO_25, [0, 100, 1200, 2500], [50, 1250, 2600]),
    ],
)
def test_a_rate_follows_the_rules_in_force(
    rules: Rules, allowed: list[int], refused: list[int]
) -> None:
    for rate in allowed:
        assert propose(NOT_SET, rate, rules).proposed_bps == rate
        assert set_rate(NOT_SET, rate, None, rules).agreed_bps == rate
    for rate in refused:
        with pytest.raises(CommissionRuleError) as error:
            propose(NOT_SET, rate, rules)
        assert error.value.status == 422
        assert error.value.field == "rate_bps"
        with pytest.raises(CommissionRuleError) as error:
            set_rate(NOT_SET, rate, None, rules)
        assert error.value.field == "commission_bps"


def test_out_of_range_and_too_precise_have_their_own_codes() -> None:
    with pytest.raises(CommissionRuleError) as error:
        propose(NOT_SET, 3010, ONE_DECIMAL_TO_30)
    assert error.value.code == "rate_range"
    with pytest.raises(CommissionRuleError) as error:
        propose(NOT_SET, 1225, ONE_DECIMAL_TO_30)
    assert error.value.code == "rate_precision"


@pytest.mark.parametrize(
    ("rules", "message"),
    [
        (TODAY, "Enter a commission from 0% to 40%, with up to 2 decimals."),
        (ONE_DECIMAL_TO_30, "Enter a commission from 0% to 30%, with up to 1 decimal."),
        (WHOLE_TO_25, "Enter a commission from 0% to 25%, in whole numbers."),
        (Rules(3750, 10), "Enter a commission from 0% to 37.5%, with up to 1 decimal."),
    ],
)
def test_the_message_is_built_from_the_rules(rules: Rules, message: str) -> None:
    assert rules.message() == message
    with pytest.raises(CommissionRuleError) as error:
        propose(NOT_SET, rules.max_bps + rules.step_bps, rules)
    assert error.value.message == message


def test_approving_a_proposal_the_rules_no_longer_allow_is_refused() -> None:
    """Proposed at 12.25% under two decimals; the rules then moved to one decimal. Agreeing it
    would store a new rate they forbid, so the reviewer sends it back or sets one instead."""
    before = propose(NOT_SET, 1225, TODAY)
    with pytest.raises(CommissionRuleError) as error:
        approve(before, 1225, ONE_DECIMAL_TO_30)
    assert (error.value.status, error.value.code, error.value.field) == (
        422,
        "rate_precision",
        "proposed_bps",
    )
    assert "from 0% to 30%, with up to 1 decimal" in error.value.message
    # Sending it back and setting a rate both still work.
    assert send_back(before, NOTE).state == "sent_back"
    assert set_rate(before, 1200, None, ONE_DECIMAL_TO_30).agreed_bps == 1200


def test_a_stored_rate_the_rules_no_longer_allow_stays_in_force() -> None:
    """Only new rates are checked: an agreed 35% under a 30% cap is kept while a new proposal
    waits, and sending that proposal back keeps it too."""
    agreed = Terms("agreed", 3500, None, None)
    waiting = propose(agreed, 2000, ONE_DECIMAL_TO_30)
    assert waiting == Terms("proposed", 3500, 2000, None)
    assert send_back(waiting, NOTE).agreed_bps == 3500


@pytest.mark.parametrize(
    ("bps", "text"), [(0, "0%"), (5, "0.05%"), (1200, "12%"), (1250, "12.5%"), (1225, "12.25%")]
)
def test_percent_text_is_exact(bps: int, text: str) -> None:
    assert percent_text(bps) == text


def test_a_bool_is_never_a_rate() -> None:
    assert not TODAY.allows(True)
