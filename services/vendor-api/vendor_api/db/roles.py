"""The database role each app logs in as (ADR 0011, migrations 0012 and 0021).

The seller app, the admin app, the worker and the events app (`receiver`) share one database but
log in as four users, each a
member of one group role that holds only the table rights that app needs. The owner of the tables
(who runs the migrations and the CLI) is none of them.

`db-logins` (cli.py) creates the four users; `power_problems` says what a login can do that an
app's login must not, so a deployment that forgot all this is caught (`/ready` in prod, and the
worker refuses to start).
"""

import re
from dataclasses import dataclass
from typing import Any, Literal, Protocol

App = Literal["seller", "admin", "worker", "receiver"]
APPS: tuple[App, ...] = ("seller", "admin", "worker", "receiver")

# The group roles of migrations 0012 and 0021. Nobody logs in as them.
GROUP_ROLES: dict[App, str] = {
    "seller": "vendor_seller",
    "admin": "vendor_admin",
    "worker": "vendor_worker",
    "receiver": "vendor_receiver",
}

MIN_PASSWORD_LENGTH = 16
LOGIN_NAME = re.compile(r"^[a-z][a-z0-9_]{2,62}$")
# The example passwords in .env.example, which anyone can read: for local work only.
PUBLISHED_PASSWORDS = frozenset(
    {
        "change-me-seller-login",
        "change-me-admin-login",
        "change-me-worker-login",
        "change-me-receiver-login",
    }
)
URL_SAFE_PASSWORD = re.compile(r"^[A-Za-z0-9._~-]+$")


@dataclass(frozen=True)
class Login:
    """One app's login: its user name and where its password comes from."""

    app: App
    user_env: str
    default_user: str
    password_env: str

    @property
    def group(self) -> str:
        return GROUP_ROLES[self.app]


LOGINS: dict[App, Login] = {
    app: Login(
        app=app,
        user_env=f"VENDOR_{app.upper()}_DB_USER",
        default_user=f"vendor_{app}_app",
        password_env=f"VENDOR_{app.upper()}_DB_PASSWORD",
    )
    for app in APPS
}

# What the current login can do beyond reading and writing rows. One row, for the current user.
# Owning a table counts through membership too (a login that is a member of the owner can do
# what the owner can).
POWER_SQL = """
SELECT r.rolsuper AS superuser,
       r.rolcreaterole AS create_role,
       r.rolcreatedb AS create_db,
       r.rolbypassrls AS bypass_rls,
       has_schema_privilege('public', 'CREATE') AS create_in_schema,
       EXISTS (
           SELECT FROM pg_tables t
           WHERE t.schemaname = 'public' AND pg_has_role(current_user, t.tableowner, 'USAGE')
       ) AS owns_tables
FROM pg_roles r
WHERE r.rolname = current_user
"""

_PROBLEMS = {
    "superuser": "is a superuser",
    "create_role": "may create roles",
    "create_db": "may create databases",
    "bypass_rls": "bypasses row security",
    "create_in_schema": "may create tables in schema public",
    "owns_tables": "owns the tables (or is a member of their owner)",
}


class Row(Protocol):
    """A POWER_SQL row: an asyncpg Record or a SQLAlchemy RowMapping."""

    def __getitem__(self, key: str, /) -> Any: ...


def power_problems(row: Row) -> list[str]:
    """What a POWER_SQL row says the login may do and an app's login must not. Empty is right."""
    return [problem for column, problem in _PROBLEMS.items() if row[column]]


# The app group roles the current login is a member of (`pg_auth_members`, direct membership as
# `db-logins` makes it). A deployment must give each app its own group and no other.
GROUPS_SQL = """
SELECT g.rolname AS name
FROM pg_auth_members m
JOIN pg_roles g ON g.oid = m.roleid
JOIN pg_roles u ON u.oid = m.member
WHERE u.rolname = current_user AND g.rolname = ANY($1::text[])
"""


def group_problems(app: App, groups: set[str]) -> list[str]:
    """What is wrong with the app group roles a login belongs to. `app` is the app that logged
    in with it (the admin app on the seller login is the mistake this catches)."""
    own = GROUP_ROLES[app]
    problems = [] if own in groups else [f"is not a member of {own}"]
    problems += [
        f"is a member of {other}, the group of another app" for other in sorted(groups - {own})
    ]
    return problems


def password_problems(env_name: str, password: str, *, local: bool = False) -> list[str]:
    """A login password goes into a `DATABASE_URL`, so it must survive being part of a URL:
    letters, digits and `-._~` only (`openssl rand -hex 24` or `secrets.token_urlsafe(24)`).
    The repository's example passwords are refused unless the database is a `local` one."""
    problems = []
    if len(password) < MIN_PASSWORD_LENGTH:
        problems.append(f"set {env_name} to at least {MIN_PASSWORD_LENGTH} characters")
    elif not URL_SAFE_PASSWORD.match(password):
        problems.append(
            f"{env_name} may only hold letters, digits and - . _ ~ (it goes into a DATABASE_URL, "
            "where characters like @ / : ? # % break the URL)"
        )
    elif password in PUBLISHED_PASSWORDS and not local:
        problems.append(
            f"{env_name} is the example password from .env.example: choose another (`openssl rand "
            "-hex 24`), or set ENV=dev for a local database"
        )
    return problems
