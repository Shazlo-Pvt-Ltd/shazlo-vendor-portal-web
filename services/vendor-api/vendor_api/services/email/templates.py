import html
import re
import unicodedata
from collections.abc import Mapping
from dataclasses import dataclass
from enum import StrEnum
from urllib.parse import quote


class EmailTemplate(StrEnum):
    VERIFY_EMAIL = "verify_email"
    STAFF_INVITE = "staff_invite"
    PASSWORD_RESET = "password_reset"  # noqa: S105  (a template name, not a password)
    ACCOUNT_EXISTS = "account_exists"
    # Told to the vendor when an admin changes its account status (Phase 3).
    VENDOR_APPROVED = "vendor_approved"
    VENDOR_REJECTED = "vendor_rejected"
    VENDOR_SUSPENDED = "vendor_suspended"
    # An admin asks an applicant a question; the application stays open (#296).
    VENDOR_INFO_REQUESTED = "vendor_info_requested"
    # Told to the vendor's address whenever the payout destination changes (#381).
    PAYOUT_CHANGED = "payout_changed"
    # Told to the seller when Core reports a new order, or one still waiting to be confirmed.
    NEW_ORDER = "new_order"
    CONFIRMATION_OVERDUE = "confirmation_overdue"


class EmailContextError(ValueError):
    """The context does not match the template. The message names keys, never values."""


@dataclass(frozen=True)
class RenderedEmail:
    subject: str
    text: str
    html: str
    # The link the email is about. For token templates it carries the one-time token, so it is
    # a secret: only the dev console backend may print it.
    link: str


# Where the vendor portal handles each link. The token goes in the URL *fragment*: the browser
# never sends it to a server, so it stays out of access logs and `Referer` headers.
_PATHS = {
    EmailTemplate.VERIFY_EMAIL: "/verify-email",
    EmailTemplate.STAFF_INVITE: "/accept-invite",
    EmailTemplate.PASSWORD_RESET: "/reset-password",
    EmailTemplate.ACCOUNT_EXISTS: "/login",
    EmailTemplate.VENDOR_APPROVED: "/login",
    EmailTemplate.VENDOR_REJECTED: "/login",
    EmailTemplate.VENDOR_SUSPENDED: "/login",
    EmailTemplate.VENDOR_INFO_REQUESTED: "/login",
    EmailTemplate.PAYOUT_CHANGED: "/login",
    EmailTemplate.NEW_ORDER: "/login",
    EmailTemplate.CONFIRMATION_OVERDUE: "/login",
}

# The context each template takes: exactly these keys.
_KEYS: dict[EmailTemplate, frozenset[str]] = {
    EmailTemplate.VERIFY_EMAIL: frozenset({"token", "expires_in_minutes"}),
    EmailTemplate.STAFF_INVITE: frozenset({"token", "expires_in_minutes", "vendor_name"}),
    EmailTemplate.PASSWORD_RESET: frozenset({"token", "expires_in_minutes"}),
    EmailTemplate.ACCOUNT_EXISTS: frozenset(),
    EmailTemplate.VENDOR_APPROVED: frozenset({"vendor_name"}),
    EmailTemplate.VENDOR_REJECTED: frozenset({"vendor_name", "reason"}),
    EmailTemplate.VENDOR_SUSPENDED: frozenset({"vendor_name", "reason"}),
    EmailTemplate.VENDOR_INFO_REQUESTED: frozenset({"vendor_name", "message"}),
    # `destination` is already masked (bank, last four digits, IFSC; or a masked UPI ID).
    EmailTemplate.PAYOUT_CHANGED: frozenset({"vendor_name", "destination"}),
    # The order's number only: an email never carries the customer's details.
    EmailTemplate.NEW_ORDER: frozenset({"vendor_name", "order_number"}),
    EmailTemplate.CONFIRMATION_OVERDUE: frozenset({"vendor_name", "order_number"}),
}

MAX_NAME_LENGTH = 100
MAX_REASON_LENGTH = 2000


def _duration(minutes: int) -> str:
    if minutes < 1:
        raise EmailContextError("expires_in_minutes must be at least 1")
    if minutes >= 60 and minutes % 60 == 0:
        hours = minutes // 60
        return f"{hours} hour" + ("" if hours == 1 else "s")
    return f"{minutes} minute" + ("" if minutes == 1 else "s")


def _one_line(value: object) -> str:
    """A name for a subject line: one line, trimmed, so a name cannot add mail headers."""
    return " ".join(str(value).split())[:MAX_NAME_LENGTH]


# What a vendor-chosen name may not carry into a staff invite (#378). The invite is sent from
# Shazlo's own domain to any address the vendor types, so a name must not smuggle in a link, an
# address or text that reads backwards. Zero-width (non-)joiners stay: Indic scripts need them.
_NAME_REFUSED = frozenset({"Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp"})
_NAME_KEPT = frozenset({"‌", "‍"})
# A word that is a URL or an address: has a scheme, starts with www, contains `@`, is an IPv4
# address, or is a dotted host name (`evil.example`, `evil.example/login`, see `_is_linkish`).
_LINKISH = re.compile(r"://|^www\.|@|\d{1,3}(\.\d{1,3}){3}", re.IGNORECASE)
DEFAULT_INVITER = "a Shazlo vendor"


def _is_linkish(word: str) -> bool:
    """Whether a mail client could make a link of the word. A host name is a dot followed by two
    or more letters, digits or marks, in any script (`\\w` would miss the vowel signs of an Indic
    domain). Joiners are ignored here, as they are by the IDNA mapping."""
    plain = "".join(char for char in word if char not in _NAME_KEPT)
    plain = plain.replace("\u3002", ".")  # browsers read the ideographic full stop as a dot
    if _LINKISH.search(plain):
        return True
    labels = plain.split(".")
    return any(
        left and len(right) >= 2 and all(unicodedata.category(c)[0] in "LMN" for c in right[:2])
        for left, right in zip(labels, labels[1:], strict=False)
    )


def _invite_name(value: object) -> str:
    """A vendor's name as the staff invite's body may show it: plain words only. Format and
    control characters (bidirectional overrides, zero-width spaces) are dropped, full-width forms
    are normalised, and any word that looks like a link or an address is removed."""
    text = unicodedata.normalize("NFKC", str(value))
    text = "".join(
        " " if char.isspace() else char
        for char in text
        if char in _NAME_KEPT or char.isspace() or unicodedata.category(char) not in _NAME_REFUSED
    )
    words = [word for word in text.split() if not _is_linkish(word)]
    return " ".join(words)[:MAX_NAME_LENGTH].strip() or DEFAULT_INVITER


def _reason(value: object) -> str:
    """An admin's reason, as the paragraph of an email: trimmed and bounded. It is plain text in
    the text part and escaped in the HTML part, and never goes into a subject or a header."""
    return str(value).strip()[:MAX_REASON_LENGTH]


def _link(base_url: str, template: EmailTemplate, context: Mapping[str, object]) -> str:
    url = base_url + _PATHS[template]
    token = context.get("token")
    if token is None:
        return url
    return f"{url}#token={quote(str(token), safe='')}"


def _page(heading: str, paragraphs: list[str], link: str, action: str) -> str:
    body = "".join(f"<p>{html.escape(text)}</p>" for text in paragraphs)
    return (
        "<!doctype html><html><body>"
        f"<h2>{html.escape(heading)}</h2>{body}"
        f'<p><a href="{html.escape(link, quote=True)}">{html.escape(action)}</a></p>'
        "<p>If the button does not work, copy this address into your browser:<br>"
        f"{html.escape(link)}</p>"
        "</body></html>"
    )


def render(
    template: EmailTemplate, context: Mapping[str, object], *, base_url: str
) -> RenderedEmail:
    """Renders an email. `base_url` is the vendor portal's address, without a trailing slash."""
    template = EmailTemplate(template)
    expected = _KEYS[template]
    missing = expected - context.keys()
    unknown = context.keys() - expected
    if missing or unknown:
        raise EmailContextError(
            f"{template.value}: missing {sorted(missing)}, unexpected {sorted(unknown)}"
        )
    link = _link(base_url, template, context)

    if template is EmailTemplate.VERIFY_EMAIL:
        expires = _duration(int(str(context["expires_in_minutes"])))
        subject = "Verify your email address for Shazlo"
        paragraphs = [
            "Confirm this email address to finish creating your Shazlo vendor account.",
            "The page asks for the password you chose when you signed up. "
            f"The link works once and expires in {expires}.",
            "If you did not sign up, ignore this email: the account stays unconfirmed and "
            "nobody can sign in to it.",
        ]
        action = "Verify email address"
    elif template is EmailTemplate.STAFF_INVITE:
        expires = _duration(int(str(context["expires_in_minutes"])))
        vendor = _invite_name(context["vendor_name"])
        # Fixed text: nothing the vendor typed goes into the subject.
        subject = "You have been invited to join a team on Shazlo"
        paragraphs = [
            f"You have been invited to join {vendor} on Shazlo.",
            "Accept the invitation and set your password. "
            f"The link works once and expires in {expires}.",
            "If you were not expecting this, you can ignore this email.",
        ]
        action = "Accept invitation"
    elif template is EmailTemplate.PASSWORD_RESET:
        expires = _duration(int(str(context["expires_in_minutes"])))
        subject = "Reset your Shazlo password"
        paragraphs = [
            "Someone asked to reset the password of this Shazlo vendor account.",
            f"Choose a new password. The link works once and expires in {expires}.",
            "If it was not you, ignore this email: your password stays as it is.",
        ]
        action = "Choose a new password"
    elif template is EmailTemplate.VENDOR_APPROVED:
        vendor = _one_line(context["vendor_name"])
        subject = "Your Shazlo vendor account is approved"
        paragraphs = [
            f"{vendor} has been approved on Shazlo.",
            "You can sign in to the vendor portal and keep working on your brand page "
            "and products.",
        ]
        action = "Sign in"
    elif template is EmailTemplate.VENDOR_REJECTED:
        vendor = _one_line(context["vendor_name"])
        subject = "Your Shazlo vendor application was not approved"
        paragraphs = [
            f"We could not approve {vendor} on Shazlo.",
            f"Reason: {_reason(context['reason'])}",
            "If you think this is a mistake, please contact Shazlo support.",
        ]
        action = "Open the vendor portal"
    elif template is EmailTemplate.VENDOR_SUSPENDED:
        vendor = _one_line(context["vendor_name"])
        subject = "Your Shazlo vendor account is suspended"
        paragraphs = [
            f"{vendor} has been suspended on Shazlo. You cannot sign in or publish "
            "until it is reinstated.",
            f"Reason: {_reason(context['reason'])}",
            "If you think this is a mistake, please contact Shazlo support.",
        ]
        action = "Open the vendor portal"
    elif template is EmailTemplate.VENDOR_INFO_REQUESTED:
        vendor = _one_line(context["vendor_name"])
        subject = "A question about your Shazlo vendor application"
        paragraphs = [
            f"Before we decide on {vendor}'s application, we need to know more.",
            f"Question: {_reason(context['message'])}",
            "Your application stays open. Please contact Shazlo support with your answer.",
        ]
        action = "Open the vendor portal"
    elif template is EmailTemplate.PAYOUT_CHANGED:
        vendor = _one_line(context["vendor_name"])
        subject = "Your Shazlo payout details were changed"
        paragraphs = [
            f"The payout details of {vendor} on Shazlo were changed. "
            f"Shazlo will now pay {_one_line(context['destination'])}.",
            "If you made this change, there is nothing more to do.",
            "If it was not you, sign in, change your password and contact Shazlo support at once.",
        ]
        action = "Sign in"
    elif template is EmailTemplate.NEW_ORDER:
        vendor = _one_line(context["vendor_name"])
        number = _one_line(context["order_number"])
        subject = f"New order {number} on Shazlo"
        paragraphs = [
            f"{vendor} has a new order, {number}.",
            "Sign in to the vendor portal. The order waits for you to confirm it.",
        ]
        action = "Sign in"
    elif template is EmailTemplate.CONFIRMATION_OVERDUE:
        vendor = _one_line(context["vendor_name"])
        number = _one_line(context["order_number"])
        subject = f"Order {number} is waiting to be confirmed"
        paragraphs = [
            f"{vendor} has not confirmed order {number} in time.",
            "Sign in to the vendor portal and confirm it, or tell Shazlo support if you cannot "
            "fulfil it.",
        ]
        action = "Sign in"
    else:
        subject = "You already have a Shazlo account"
        paragraphs = [
            "Someone tried to create a Shazlo vendor account with this email address, "
            "but one already exists.",
            "If it was you, sign in instead. If you forgot your password, use "
            '"Forgot password" on the sign-in page.',
            "If it was not you, you can ignore this email.",
        ]
        action = "Sign in"

    text = "\n\n".join([*paragraphs, f"{action}: {link}"]) + "\n"
    return RenderedEmail(subject, text, _page(subject, paragraphs, link, action), link)
