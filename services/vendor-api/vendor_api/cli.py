import argparse
import asyncio
import base64
import contextlib
import json
import os
import secrets
import sys
import uuid
from dataclasses import asdict
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

from alembic.script import ScriptDirectory
from psycopg import Error as PostgresError
from psycopg import sql
from shazlo_security.keys import KeyConfigError, new_kid, write_new_key
from shazlo_security.passwords import PasswordService
from sqlalchemy import create_engine as create_sync_engine
from sqlalchemy import or_, select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from vendor_api.core.security import password_config
from vendor_api.core.settings import get_settings
from vendor_api.db.models import COMMISSION_CONTRACT_MAX_BPS, Product, Vendor, VendorStatus
from vendor_api.db.roles import APPS, LOGIN_NAME, LOGINS, App, password_problems
from vendor_api.db.session import create_engine, create_sessionmaker, sync_url
from vendor_api.openapi import OPENAPI_PATHS, SURFACES, Surface, build_openapi
from vendor_api.services.commission import RULES_MISSING, Rules
from vendor_api.services.email import EmailTemplate, build_sender
from vendor_api.services.outbox import OutboxWriter
from vendor_api.services.payout_cipher import parse_keys
from vendor_api.services.reconciliation import Reconciler, Report, Scope
from vendor_api.services.seed import (
    DEV_SEED_PASSWORD,
    SEED_OWNER_EMAIL,
    SEED_STAFF_EMAIL,
    CatalogSeed,
    SeededPhoto,
    SeedError,
    WorkSeed,
    seed_demo_catalog,
    seed_demo_vendor,
    seed_photos,
    seed_review_work,
)
from vendor_api.services.team import TeamError, TeamService


class CommandError(Exception):
    """The command cannot run. The message is safe to print."""


def _generate_key(directory: Path, kid: str | None) -> None:
    kid = kid or new_kid()
    try:
        path = write_new_key(directory, kid)
    except FileExistsError as error:
        raise CommandError(f"{directory / (kid + '.pem')} already exists") from error
    except KeyConfigError as error:
        raise CommandError(str(error)) from error
    # Only the file name is printed, never the key.
    print(f"Wrote private key {path}")
    print(f"Set JWT_KEYS_DIR={directory} and JWT_SIGNING_KID={kid} to sign with it.")


async def _invite_owner(vendor: str, email: str | None, status: VendorStatus | None) -> str:
    settings = get_settings()
    engine = create_engine(settings.database_url)
    try:
        async with create_sessionmaker(engine)() as db:
            outgoing = await TeamService(settings).invite_owner_of(db, vendor, email, status)
    finally:
        await engine.dispose()
    # The invite is saved. If sending fails, running the command again sends a new one (and
    # the old link stops working).
    try:
        await build_sender(settings).send(outgoing.to, outgoing.template, outgoing.context)
    except Exception as error:
        raise CommandError(
            f"the invite for {outgoing.to} was saved but could not be sent "
            f"({type(error).__name__}); run the command again to send a new one"
        ) from error
    return outgoing.to


async def _resync(vendor: str | None, product: str | None, everything: bool) -> Report:
    """Writes the current state of a vendor, a product or everything to the outbox."""
    settings = get_settings()
    if not settings.outbox_events_enabled:
        raise CommandError("OUTBOX_EVENTS_ENABLED is off: no event can be written")
    engine = create_engine(settings.database_url)
    try:
        sessions = create_sessionmaker(engine)
        async with sessions() as db:
            scope = await _resync_scope(db, vendor, product, everything)
        # A short pause between chunks, and a wait while the outbox is full: a whole catalog must
        # not flood it, and a second run would only start over from the first aggregates.
        reconciler = Reconciler(
            sessions,
            OutboxWriter(True),
            max_pending=settings.reconcile_max_pending,
            pause=0.2,
            wait_for_backlog=True,
        )
        return await reconciler.resync(scope)
    finally:
        await engine.dispose()


async def _resync_scope(
    db: AsyncSession, vendor: str | None, product: str | None, everything: bool
) -> Scope:
    if everything:
        if vendor or product:
            raise CommandError("--all stands alone")
        return Scope(everything=True)
    if not vendor and not product:
        raise CommandError("say what to resync: --vendor SLUG, --product SKU or --all")
    vendor_id: uuid.UUID | None = None
    if vendor:
        condition = Vendor.slug == vendor
        with contextlib.suppress(ValueError):
            condition = or_(condition, Vendor.id == uuid.UUID(vendor))
        found = (await db.scalars(select(Vendor.id).where(condition))).first()
        if found is None:
            raise CommandError(f"there is no vendor {vendor!r}")
        vendor_id = found
    if not product:
        return Scope(vendor_id=vendor_id)
    if vendor_id is not None:  # a SKU is only unique inside its vendor
        product_id = (
            await db.scalars(
                select(Product.id).where(
                    Product.vendor_id == vendor_id, Product.sku_key == product.lower()
                )
            )
        ).first()
    else:
        try:
            product_id = (
                await db.scalars(select(Product.id).where(Product.id == uuid.UUID(product)))
            ).first()
        except ValueError:
            raise CommandError(
                "a SKU is only unique inside its vendor: add --vendor, or give the product's id"
            ) from None
    if product_id is None:
        raise CommandError(f"there is no product {product!r}")
    return Scope(product_id=product_id)


def _print_resync(report: Report) -> None:
    kinds = {
        "vendor": "vendor status",
        "brand_profile": "brand page",
        "product": "product",
        "commission": "commission rate",
    }
    detail = ", ".join(
        f"{report.written[k]} {name}" for k, name in kinds.items() if report.written[k]
    )
    print(f"Wrote {report.total} event(s)" + (f" ({detail})." if detail else "."))
    if report.in_flight:
        print(f"{report.in_flight} already had an event waiting to be sent; they were left alone.")
    if report.unbuildable:
        print(f"{report.unbuildable} could not be made into a valid event (see the log).")
    if report.conflicts:
        print(f"{report.conflicts} lost a race with a change; run the command again.")
    if report.stopped_for_backlog:
        print(
            "The outbox is full and did not drain: stopped early. Is the worker running, with "
            "CENTRAL_PUBLISHING_ENABLED=true? Running the command again re-sends everything, "
            "including what this run already wrote."
        )


async def _seed_dev(password: str) -> bool:
    settings = get_settings()
    engine = create_engine(settings.database_url)
    try:
        async with create_sessionmaker(engine)() as db:
            return await seed_demo_vendor(db, PasswordService(password_config(settings)), password)
    finally:
        await engine.dispose()


async def _seed_catalog(password: str) -> CatalogSeed | None:
    settings = get_settings()
    engine = create_engine(settings.database_url)
    try:
        async with create_sessionmaker(engine)() as db:
            return await seed_demo_catalog(
                db,
                PasswordService(password_config(settings)),
                password,
                outbox_events=settings.outbox_events_enabled,
            )
    finally:
        await engine.dispose()


async def _seed_work(password: str, tag: str) -> WorkSeed:
    settings = get_settings()
    engine = create_engine(settings.database_url)
    try:
        async with create_sessionmaker(engine)() as db:
            return await seed_review_work(
                db, PasswordService(password_config(settings)), password, tag
            )
    finally:
        await engine.dispose()


async def _seed_photos(email: str, tag: str) -> list[SeededPhoto]:
    settings = get_settings()
    engine = create_engine(settings.database_url)
    try:
        async with create_sessionmaker(engine)() as db:
            return await seed_photos(db, email, tag)
    finally:
        await engine.dispose()


def _print_catalog(catalog: CatalogSeed) -> None:
    print("Created the demo catalog:")
    for vendor in catalog.vendors:
        print(f"  vendor   {vendor}")
    for product in catalog.products:
        print(f"  product  {product}")
    print(f"  {catalog.pending_reviews} reviews are waiting (GET /v1/admin/reviews).")
    if catalog.outbox_events:
        print(f"  {catalog.outbox_events} central-app events of the seeded approvals are queued.")
    else:
        print("  No central-app events were written (OUTBOX_EVENTS_ENABLED=false).")
    print("  The owners of the pending and the suspended vendor use the seed password too.")
    print("  To review, use a token from identity-api's seeded super_admin (it passes the")
    print("  reviewer check): this service cannot create admins.")


def _export_openapis(check: bool, surface: Surface | None, out: Path | None) -> None:
    """Both documents by default; one with --surface (and --out to write it elsewhere)."""
    if out is not None and surface is None:
        raise CommandError("--out needs --surface (seller or admin)")
    for name in (surface,) if surface else SURFACES:
        _export_openapi(check, name, out or OPENAPI_PATHS[name])


def _export_openapi(check: bool, surface: Surface, path: Path) -> None:
    text = build_openapi(surface)
    if check:
        current = path.read_text(encoding="utf-8").replace("\r\n", "\n") if path.exists() else ""
        if current != text:
            raise CommandError(
                f"{path} is stale. Regenerate it: python -m vendor_api.cli export-openapi"
            )
        print(f"{path} is up to date.")
        return
    path.write_text(text, encoding="utf-8", newline="\n")
    print(f"Wrote {path}.")


def _send_test_email(to: str, template: EmailTemplate) -> None:
    settings = get_settings()
    if settings.env != "dev":
        raise CommandError("send-test-email only runs with ENV=dev")
    sender = build_sender(settings)
    # A made-up token: the link is dead, it only shows what the email looks like.
    contexts: dict[EmailTemplate, dict[str, object]] = {
        EmailTemplate.VERIFY_EMAIL: {"token": secrets.token_urlsafe(16), "expires_in_minutes": 60},
        EmailTemplate.STAFF_INVITE: {
            "token": secrets.token_urlsafe(16),
            "expires_in_minutes": 2880,
            "vendor_name": "Demo Brand",
        },
        EmailTemplate.PASSWORD_RESET: {
            "token": secrets.token_urlsafe(16),
            "expires_in_minutes": 30,
        },
        EmailTemplate.ACCOUNT_EXISTS: {},
        EmailTemplate.VENDOR_APPROVED: {"vendor_name": "Atelier"},
        EmailTemplate.VENDOR_REJECTED: {"vendor_name": "Atelier", "reason": "Test message"},
        EmailTemplate.VENDOR_SUSPENDED: {"vendor_name": "Atelier", "reason": "Test message"},
        EmailTemplate.PAYOUT_CHANGED: {
            "vendor_name": "Atelier",
            "destination": "the bank account ending 4821 (HDFC Bank, IFSC HDFC0001234)",
        },
        EmailTemplate.NEW_ORDER: {"vendor_name": "Atelier", "order_number": "TEST-1"},
        EmailTemplate.CONFIRMATION_OVERDUE: {"vendor_name": "Atelier", "order_number": "TEST-1"},
    }
    context = contexts[template]
    try:
        asyncio.run(sender.send(to, template, context))
    except Exception as error:
        raise CommandError(f"could not send: {type(error).__name__}") from error
    print(f"Sent the {template.value} email to {to} (backend: {settings.email_backend}).")
    if settings.email_backend == "smtp":
        print("In local development it is in the Mailpit inbox: http://localhost:8025")


def _generate_payout_key(kid: str | None) -> None:
    """Prints `{"<kid>": "<base64 key>"}` and the kid. Add the entry to PAYOUT_ENCRYPTION_KEYS
    (keep the old ones while values sealed with them remain) and set PAYOUT_ENCRYPTION_KID."""
    chosen = kid or f"{datetime.now(UTC):%Y-%m}-{secrets.token_hex(3)}"
    entry = json.dumps({chosen: base64.b64encode(secrets.token_bytes(32)).decode()})
    try:
        parse_keys(entry)
    except ValueError as error:
        raise CommandError(str(error)) from None
    print(entry)
    print(f"PAYOUT_ENCRYPTION_KID={chosen}  (store the key in your secret manager, never in git)")


def _owner_database_url() -> str:
    # As in Alembic (migrations/env.py): DATABASE_URL alone is enough, no full settings needed.
    url = os.environ.get("DATABASE_URL")
    return url if url else get_settings().database_url


def _check_migrated(cursor: Any) -> None:
    """The group roles and the grants come from the migrations, so db-logins before `alembic
    upgrade head` would fail on a raw database error (or, worse, make logins with no rights)."""
    head = ScriptDirectory(str(Path(__file__).parent / "migrations")).get_current_head()
    cursor.execute("SELECT to_regclass('alembic_version') IS NOT NULL")
    if cursor.fetchone()[0]:
        cursor.execute("SELECT version_num FROM alembic_version")
        row = cursor.fetchone()
        current = row[0] if row else None
    else:
        current = None
    if current != head:
        where = f"at migration {current}" if current else "not migrated at all"
        raise CommandError(
            f"the database is {where}, the code expects {head}: run `alembic upgrade head` "
            "as the owner first (it creates the group roles the logins join)"
        )


def _password_verifier(raw: Any, user: str, password: str) -> str:
    """The SCRAM verifier Postgres stores for this password. Sent in its place: a statement's text
    can end up in the server's log (any that fails does) or its statistics."""
    verifier: bytes = raw.driver_connection.pgconn.encrypt_password(
        password.encode(), user.encode(), b"scram-sha-256"
    )
    return verifier.decode()


def _set_login(cursor: Any, user: str, statement: sql.Composed) -> None:
    try:
        cursor.execute(statement)
    except PostgresError as error:
        # The server's reason only: never the statement, which holds the verifier.
        reason = error.diag.message_primary or type(error).__name__
        raise CommandError(f"Postgres refused to set up {user}: {reason}") from None


def _db_logins(only: list[App]) -> list[str]:
    """Creates (or updates the password of) each app's login, a member of its app's group role
    only. Run as the owner of the tables, after `alembic upgrade head`. Passwords come from the
    environment, never the command line (which other users of the machine can see)."""
    wanted = [LOGINS[app] for app in only]
    users: dict[str, str] = {}
    problems: list[str] = []
    # Unset counts as production: the go-live command passes no ENV.
    local = os.environ.get("ENV") in ("dev", "test")
    for login in wanted:
        user = os.environ.get(login.user_env) or login.default_user
        password = os.environ.get(login.password_env, "")
        if not LOGIN_NAME.match(user):
            problems.append(f"{login.user_env} must be lowercase letters, digits and _ ({user!r})")
        problems += password_problems(login.password_env, password, local=local)
        users[login.app] = user
    if len(set(users.values())) < len(users):
        problems.append("each app needs its own login name")
    if problems:
        raise CommandError("; ".join(problems))

    done: list[str] = []
    engine = create_sync_engine(sync_url(_owner_database_url()))
    try:
        raw = engine.raw_connection()
        try:
            cursor = raw.cursor()
            cursor.execute("SELECT current_user")
            owner = cursor.fetchone()[0]  # type: ignore[index]
            _check_migrated(cursor)
            if owner in users.values():
                raise CommandError(f"run db-logins as the owner of the tables, not as {owner}")
            for login in wanted:
                user = users[login.app]
                verifier = _password_verifier(raw, user, os.environ[login.password_env])
                cursor.execute(
                    "SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls "
                    "OR rolreplication FROM pg_roles WHERE rolname = %s",
                    (user,),
                )
                found = cursor.fetchone()
                if found is None:
                    _set_login(
                        cursor,
                        user,
                        sql.SQL(
                            "CREATE ROLE {} WITH LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE "
                            "NOREPLICATION NOBYPASSRLS PASSWORD {}"
                        ).format(sql.Identifier(user), sql.Literal(verifier)),
                    )
                    verb = "Created"
                elif found[0]:
                    raise CommandError(
                        f"{user} exists with powers an app's login must not have (superuser, "
                        "create role or database, replication or bypass RLS); fix or drop it first"
                    )
                else:
                    _set_login(
                        cursor,
                        user,
                        sql.SQL("ALTER ROLE {} WITH LOGIN PASSWORD {}").format(
                            sql.Identifier(user), sql.Literal(verifier)
                        ),
                    )
                    verb = "Updated the password of"
                # One group, its own: never the owner's or another app's.
                cursor.execute(
                    "SELECT g.rolname FROM pg_auth_members m "
                    "JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member "
                    "WHERE u.rolname = %s",
                    (user,),
                )
                extra = sorted(group for (group,) in cursor.fetchall() if group != login.group)
                if extra:
                    raise CommandError(
                        f"{user} is also a member of {', '.join(extra)}; revoke that first"
                    )
                cursor.execute(
                    sql.SQL("GRANT {} TO {}").format(
                        sql.Identifier(login.group), sql.Identifier(user)
                    )
                )
                done.append(f"{verb} {user} (member of {login.group}).")
            raw.commit()
        finally:
            raw.close()
    finally:
        engine.dispose()
    return done


STEP_OF_DECIMALS = {2: 1, 1: 10, 0: 100}


def _commission_rules(max_percent: str, decimals: int) -> Rules:
    """The rules from what was typed, checked as the database checks them (exactly: "37.5" is 3750
    basis points, never a float)."""
    step = STEP_OF_DECIMALS[decimals]
    try:
        bps = Decimal(max_percent.strip().rstrip("%")) * 100
    except InvalidOperation:
        raise CommandError(
            f"--max-percent must be a percentage, like 40 ({max_percent!r})"
        ) from None
    if bps != bps.to_integral_value() or not 0 < bps <= COMMISSION_CONTRACT_MAX_BPS:
        raise CommandError(
            f"--max-percent must be above 0 and at most {COMMISSION_CONTRACT_MAX_BPS // 100}, "
            "with up to 2 decimals (the publishing contract takes rates up to 40%)"
        )
    if int(bps) % step:
        raise CommandError(f"--max-percent must itself have at most {decimals} decimals")
    return Rules(int(bps), step)


def _set_commission_rules(rules: Rules) -> list[str]:
    """Changes the one row of `commission_rules`, as the owner of the tables (the apps may only
    read it). Stored rates are left alone: only new ones are checked against the rules."""
    engine = create_sync_engine(sync_url(_owner_database_url()))
    try:
        with engine.begin() as connection:
            changed = connection.execute(
                text("UPDATE commission_rules SET max_bps = :max, step_bps = :step"),
                {"max": rules.max_bps, "step": rules.step_bps},
            )
            if changed.rowcount != 1:
                raise CommandError(RULES_MISSING)
            breaking = connection.scalar(
                text(
                    "SELECT count(*) FROM commissions WHERE agreed_bps > :max "
                    "OR agreed_bps % :step <> 0 OR proposed_bps > :max OR proposed_bps % :step <> 0"
                ),
                {"max": rules.max_bps, "step": rules.step_bps},
            )
    except DBAPIError as error:
        # The server's reason only (for example: permission denied for an app's login).
        reason = getattr(getattr(error.orig, "diag", None), "message_primary", None)
        raise CommandError(f"Postgres refused: {reason or type(error.orig).__name__}") from None
    finally:
        engine.dispose()
    lines = [f"Commission rates may now be {rules.describe()}."]
    if breaking:
        lines.append(
            f"{breaking} brand(s) have an agreed or proposed rate these rules do not allow: it "
            "stays as it is; a proposal must be sent back or replaced by a rate you set."
        )
    return lines


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="vendor_api.cli")
    commands = parser.add_subparsers(dest="command", required=True)
    keygen = commands.add_parser("generate-key", help="create an RS256 signing key for local dev")
    keygen.add_argument("--dir", type=Path, default=Path(".keys"), help="default: ./.keys")
    keygen.add_argument("--kid", help="key ID; default is the date plus a random suffix")
    payout_key = commands.add_parser(
        "generate-payout-key",
        help="print a new AES-256 key as a PAYOUT_ENCRYPTION_KEYS entry (nothing is written)",
    )
    payout_key.add_argument("--kid", help="key ID; default is the month plus a random suffix")
    mail = commands.add_parser(
        "send-test-email", help="send an example email through the configured backend (ENV=dev)"
    )
    mail.add_argument("--to", default="vendor@shazlo.test")
    mail.add_argument(
        "--template",
        type=EmailTemplate,
        choices=list(EmailTemplate),
        default=EmailTemplate.VERIFY_EMAIL,
    )
    invite = commands.add_parser(
        "invite-owner",
        help="create or re-invite a vendor's owner and email the invite (the Phase 8 migration)",
    )
    invite.add_argument("--vendor", required=True, help="the vendor's slug or id")
    invite.add_argument("--email", help="the owner's address; default is the vendor's")
    invite.add_argument(
        "--status",
        type=VendorStatus,
        choices=list(VendorStatus),
        help="set the vendor's status too (with an audit event); default: keep it",
    )
    seed = commands.add_parser(
        "seed-dev",
        help="create a demo vendor with a verified owner and a staff user (ENV=dev only)",
    )
    seed.add_argument(
        "--password",
        default=os.environ.get("SEED_VENDOR_PASSWORD"),
        help="the password of both users; default: SEED_VENDOR_PASSWORD, else a documented "
        "local-only default",
    )
    seed.add_argument(
        "--work",
        action="store_true",
        help="instead: make a new batch of undecided reviews, applications, a commission "
        "proposal and a failed event, and print its ids as one line of JSON (the browser tests)",
    )
    seed.add_argument(
        "--photos",
        metavar="EMAIL",
        help="instead: make ready photos for this seller's brand and print them as one line of "
        "JSON (the portal's browser tests, which cannot upload to Cloudinary)",
    )
    resync = commands.add_parser(
        "resync",
        help="write the current state of a vendor, a product or everything to the outbox, again "
        "(also the first sync of a catalog published before the outbox existed)",
    )
    resync.add_argument("--vendor", help="a vendor's slug or id: its page, status and products")
    resync.add_argument(
        "--product", help="a product's id, or its SKU together with --vendor (SKUs repeat)"
    )
    resync.add_argument("--all", action="store_true", help="every vendor, page and product")
    logins = commands.add_parser(
        "db-logins",
        help="create the seller app's, the admin app's and the worker's database logins (run as "
        "the owner of the tables, after migrating); passwords from VENDOR_<APP>_DB_PASSWORD",
    )
    logins.add_argument(
        "--app", choices=APPS, action="append", help="only this app's login (repeatable)"
    )
    rules = commands.add_parser(
        "set-commission-rules",
        help="set the highest commission rate and its decimals (run as the owner of the tables); "
        "stored rates are left as they are",
    )
    rules.add_argument(
        "--max-percent", required=True, help="the highest rate, in percent (above 0, at most 40)"
    )
    rules.add_argument(
        "--decimals",
        type=int,
        choices=sorted(STEP_OF_DECIMALS),
        required=True,
        help="how many decimals a rate may have as a percentage",
    )
    export = commands.add_parser(
        "export-openapi",
        help="write openapi.json (seller app) and openapi.admin.json (admin app); with --check,"
        " fail if either is stale",
    )
    export.add_argument("--check", action="store_true", help="do not write; fail if stale")
    export.add_argument("--surface", choices=SURFACES, help="only this app's document")
    export.add_argument("--out", type=Path, help="with --surface: write or check this path")
    args = parser.parse_args(argv)
    try:
        if args.command == "export-openapi":
            _export_openapis(args.check, args.surface, args.out)
        elif args.command == "seed-dev":
            settings = get_settings()
            if settings.env != "dev":
                raise CommandError("seed-dev only runs with ENV=dev")
            chosen = args.password or DEV_SEED_PASSWORD
            if len(chosen) < settings.password_min_length:
                raise CommandError(
                    f"the password must have at least {settings.password_min_length} characters"
                )
            if args.photos:
                try:
                    photos = asyncio.run(_seed_photos(args.photos, secrets.token_hex(4)))
                except SeedError as error:
                    raise CommandError(str(error)) from error
                print(json.dumps({"photos": [asdict(photo) for photo in photos]}))
                return 0
            if args.work:
                batch = asyncio.run(_seed_work(chosen, secrets.token_hex(4)))
                print(json.dumps(asdict(batch)))
                return 0
            if asyncio.run(_seed_dev(chosen)):
                print("Created the demo vendor (approved) with two users:")
                print(f"  owner  {SEED_OWNER_EMAIL}")
                print(f"  staff  {SEED_STAFF_EMAIL}")
                # Never echoed: it is SEED_VENDOR_PASSWORD, --password or the default in the README.
                print("  both use the seed password (local use only).")
            else:
                print("The demo vendor already exists; it was left as it is.")
            catalog = asyncio.run(_seed_catalog(chosen))
            if catalog is not None:
                _print_catalog(catalog)
            else:
                print("The demo catalog exists already (or has no demo vendor); nothing changed.")
        elif args.command == "invite-owner":
            try:
                to = asyncio.run(_invite_owner(args.vendor, args.email, args.status))
            except TeamError as error:
                raise CommandError(str(error)) from error
            print(f"Invited the owner of {args.vendor} at {to}.")
        elif args.command == "resync":
            _print_resync(asyncio.run(_resync(args.vendor, args.product, args.all)))
        elif args.command == "db-logins":
            for line in _db_logins(args.app or list(APPS)):
                print(line)
            print("Give each app its own login in DATABASE_URL; keep the owner for migrations.")
        elif args.command == "set-commission-rules":
            for line in _set_commission_rules(_commission_rules(args.max_percent, args.decimals)):
                print(line)
        elif args.command == "send-test-email":
            _send_test_email(args.to, args.template)
        elif args.command == "generate-payout-key":
            _generate_payout_key(args.kid)
        else:
            _generate_key(args.dir, args.kid)
    except CommandError as error:
        print(f"{args.command} failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
