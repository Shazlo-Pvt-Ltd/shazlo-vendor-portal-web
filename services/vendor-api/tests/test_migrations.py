from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from conftest import SERVICE_DIR
from sqlalchemy import Engine, create_engine, inspect, text

from vendor_api.db.session import sync_url

TABLES = {
    "vendors",
    "vendor_status_events",
    "vendor_users",
    "auth_tokens",
    "assets",
    "brand_profiles",
    "products",
    "product_revisions",
    "product_variants",
    "product_revision_variants",
    "product_images",
    "reviews",
    "review_events",
    "outbox_events",
    "outbox_event_log",
}
# The tables that exist before the outbox migration (0008): what a rollback to an earlier
# migration still leaves.
BEFORE_OUTBOX = TABLES - {"outbox_events", "outbox_event_log"}
# Helper functions the schema creates: a downgrade must remove them too.
FUNCTIONS = (
    "vendor_status_events_append_only",
    "is_clean_text_list",
    "enforce_version_increases",
    "enforce_version_never_decreases",
    "require_variant_and_image_on_submit",
    "forbid_update_delete_truncate",
    "protect_brand_profile_history",
    "protect_submitted_product_revision",
    "protect_submitted_revision_content",
    "protect_review_record",
    "protect_outbox_event",
    "require_finished_details_on_submit",
)


def _tables(url: str) -> set[str]:
    engine = create_engine(sync_url(url))
    try:
        return set(inspect(engine).get_table_names())
    finally:
        engine.dispose()


def test_downgrade_base_then_upgrade_head(alembic_config: Config, migrated_db: str) -> None:
    assert _tables(migrated_db) >= TABLES

    # The schema is shared by the whole session, so always leave it at head for later tests.
    try:
        command.downgrade(alembic_config, "base")
        assert not TABLES & _tables(migrated_db)
    finally:
        command.upgrade(alembic_config, "head")
    assert _tables(migrated_db) >= TABLES


def _function_count(engine: Engine) -> int:
    query = text("SELECT count(*) FROM pg_proc WHERE proname = ANY(:names)")
    with engine.connect() as connection:
        return int(connection.scalar(query, {"names": list(FUNCTIONS)}) or 0)


def test_downgrade_removes_the_database_functions(alembic_config: Config, migrated_db: str) -> None:
    engine = create_engine(sync_url(migrated_db))
    try:
        assert _function_count(engine) == len(FUNCTIONS)
        try:
            command.downgrade(alembic_config, "base")
            assert _function_count(engine) == 0
        finally:
            command.upgrade(alembic_config, "head")
        assert _function_count(engine) == len(FUNCTIONS)
    finally:
        engine.dispose()


def _constraint_exists(engine: Engine, name: str) -> bool:
    query = text("SELECT count(*) FROM pg_constraint WHERE conname = :name")
    with engine.connect() as connection:
        return bool(connection.scalar(query, {"name": name}))


# What 0006 adds to earlier tables: triggers, a check constraint and two indexes.
HARDENING_TRIGGERS = {
    "vendor_status_events_no_truncate",
    "brand_profiles_protect_history",
    "product_revisions_protect_submitted",
    "product_revision_variants_protect_submitted",
    "product_images_protect_submitted",
    "reviews_protect_record",
    "reviews_no_truncate",
}
HARDENING_INDEXES = {"ix_reviews_brand_profile_id", "ix_reviews_product_revision_id"}


def _hardening_objects(engine: Engine) -> set[str]:
    query = text(
        "SELECT tgname FROM pg_trigger WHERE tgname = ANY(:triggers) "
        "UNION ALL SELECT indexname FROM pg_indexes WHERE indexname = ANY(:indexes) "
        "UNION ALL SELECT conname FROM pg_constraint "
        "WHERE conname = 'ck_products_pending_review_has_pending'"
    )
    params = {"triggers": list(HARDENING_TRIGGERS), "indexes": list(HARDENING_INDEXES)}
    with engine.connect() as connection:
        return {str(name) for name in connection.scalars(query, params)}


def test_the_hardening_migration_alone_can_be_undone_and_redone(
    alembic_config: Config, migrated_db: str
) -> None:
    expected = HARDENING_TRIGGERS | HARDENING_INDEXES | {"ck_products_pending_review_has_pending"}
    engine = create_engine(sync_url(migrated_db))
    try:
        assert _hardening_objects(engine) == expected
        try:
            command.downgrade(alembic_config, "0005")
            assert _hardening_objects(engine) == set()
            assert _tables(migrated_db) >= BEFORE_OUTBOX  # only 0006's objects go
        finally:
            command.upgrade(alembic_config, "head")
        assert _hardening_objects(engine) == expected
    finally:
        engine.dispose()


def _event_columns(engine: Engine) -> set[str]:
    return {column["name"] for column in inspect(engine).get_columns("review_events")}


def test_the_outbox_migration_alone_can_be_undone_and_redone(
    alembic_config: Config, migrated_db: str
) -> None:
    engine = create_engine(sync_url(migrated_db))
    try:
        assert "outbox_events" in _tables(migrated_db)
        assert _function_count(engine) == len(FUNCTIONS)
        try:
            command.downgrade(alembic_config, "0007")
            assert "outbox_events" not in _tables(migrated_db)
            # Its trigger function goes with it (and 0020's); everything earlier stays.
            assert _function_count(engine) == len(FUNCTIONS) - 2
            assert _tables(migrated_db) >= BEFORE_OUTBOX
        finally:
            command.upgrade(alembic_config, "head")
        assert "outbox_events" in _tables(migrated_db)
        assert _function_count(engine) == len(FUNCTIONS)
    finally:
        engine.dispose()


def _outbox_columns(engine: Engine) -> set[str]:
    return {column["name"] for column in inspect(engine).get_columns("outbox_events")}


def _outbox_trigger_function(engine: Engine) -> str:
    with engine.connect() as connection:
        source = connection.scalar(
            text("SELECT prosrc FROM pg_proc WHERE proname = 'protect_outbox_event'")
        )
    return str(source)


def test_the_claim_token_migration_alone_can_be_undone_and_redone(
    alembic_config: Config, migrated_db: str
) -> None:
    engine = create_engine(sync_url(migrated_db))
    try:
        assert "claim_token" in _outbox_columns(engine)
        assert "'claim_token'" in _outbox_trigger_function(engine)
        try:
            command.downgrade(alembic_config, "0008")
            assert "claim_token" not in _outbox_columns(engine)
            # The table, its trigger and the function stay, as 0008 made them.
            assert "outbox_events" in _tables(migrated_db)
            assert "claim_token" not in _outbox_trigger_function(engine)
            assert _function_count(engine) == len(FUNCTIONS) - 1  # 0020's went
        finally:
            command.upgrade(alembic_config, "head")
        assert "claim_token" in _outbox_columns(engine)
        assert "'claim_token'" in _outbox_trigger_function(engine)
        assert _function_count(engine) == len(FUNCTIONS)
    finally:
        engine.dispose()


def test_the_outbox_log_migration_alone_can_be_undone_and_redone(
    alembic_config: Config, migrated_db: str
) -> None:
    try:
        assert "outbox_event_log" in _tables(migrated_db)
        command.downgrade(alembic_config, "0009")
        assert "outbox_event_log" not in _tables(migrated_db)
        assert "outbox_events" in _tables(migrated_db)  # the table it belongs to stays
    finally:
        command.upgrade(alembic_config, "head")
    assert "outbox_event_log" in _tables(migrated_db)


def test_there_is_one_migration_head() -> None:
    config = Config(str(SERVICE_DIR / "alembic.ini"))  # reads the files only, no database
    assert len(ScriptDirectory.from_config(config).get_heads()) == 1


def test_the_event_detail_migration_alone_can_be_undone_and_redone(
    alembic_config: Config, migrated_db: str
) -> None:
    engine = create_engine(sync_url(migrated_db))
    try:
        assert "detail" in _event_columns(engine)
        try:
            command.downgrade(alembic_config, "0006")
            assert "detail" not in _event_columns(engine)
            assert _tables(migrated_db) >= BEFORE_OUTBOX  # only the column goes
        finally:
            command.upgrade(alembic_config, "head")
        assert "detail" in _event_columns(engine)
        with engine.connect() as connection:
            kind = connection.scalar(
                text(
                    "SELECT data_type FROM information_schema.columns "
                    "WHERE table_name = 'review_events' AND column_name = 'detail'"
                )
            )
        assert kind == "jsonb"
    finally:
        engine.dispose()


def test_the_review_migration_alone_can_be_undone_and_redone(
    alembic_config: Config, migrated_db: str
) -> None:
    engine = create_engine(sync_url(migrated_db))
    try:
        assert _constraint_exists(engine, "uq_brand_profiles_id_vendor_id")
        try:
            command.downgrade(alembic_config, "0004")
            tables = _tables(migrated_db)
            assert {"products", "brand_profiles"} <= tables
            assert not {"reviews", "review_events"} & tables
            # The key it added to an earlier table goes too.
            assert not _constraint_exists(engine, "uq_brand_profiles_id_vendor_id")
        finally:
            command.upgrade(alembic_config, "head")
        assert {"reviews", "review_events"} <= _tables(migrated_db)
        assert _constraint_exists(engine, "uq_brand_profiles_id_vendor_id")
    finally:
        engine.dispose()


def test_the_product_migration_alone_can_be_undone_and_redone(
    alembic_config: Config, migrated_db: str
) -> None:
    product_tables = {
        "products",
        "product_revisions",
        "product_variants",
        "product_revision_variants",
        "product_images",
    }
    try:
        command.downgrade(alembic_config, "0003")
        tables = _tables(migrated_db)
        assert {"assets", "brand_profiles"} <= tables
        assert not product_tables & tables
    finally:
        command.upgrade(alembic_config, "head")
    assert product_tables <= _tables(migrated_db)


def test_the_brand_profile_migration_alone_can_be_undone_and_redone(
    alembic_config: Config, migrated_db: str
) -> None:
    try:
        command.downgrade(alembic_config, "0002")
        tables = _tables(migrated_db)
        assert {"vendors", "vendor_users"} <= tables
        assert not {"assets", "brand_profiles"} & tables
    finally:
        command.upgrade(alembic_config, "head")
    assert {"assets", "brand_profiles"} <= _tables(migrated_db)


SUMMARY_INDEXES = {
    "ix_reviews_decided_at",
    "ix_vendor_status_events_created_at",
    "ix_vendor_change_events_subject_created_at",
    "ix_outbox_events_sent_at",
}


def _existing_indexes(engine: Engine, names: set[str]) -> set[str]:
    query = text("SELECT indexname FROM pg_indexes WHERE indexname = ANY(:names)")
    with engine.connect() as connection:
        return {str(name) for name in connection.scalars(query, {"names": list(names)})}


def test_the_summary_indexes_migration_alone_can_be_undone_and_redone(
    alembic_config: Config, migrated_db: str
) -> None:
    engine = create_engine(sync_url(migrated_db))
    try:
        assert _existing_indexes(engine, SUMMARY_INDEXES) == SUMMARY_INDEXES
        try:
            command.downgrade(alembic_config, "0014")
            assert _existing_indexes(engine, SUMMARY_INDEXES) == set()
        finally:
            command.upgrade(alembic_config, "head")
        assert _existing_indexes(engine, SUMMARY_INDEXES) == SUMMARY_INDEXES
    finally:
        engine.dispose()


# 0017's triggers and the functions behind them.
SELLER_RIGHTS = {
    "reviews_seller_rights",
    "review_events_seller_rights",
    "outbox_events_seller_rights",
    "products_seller_rights",
    "brand_profiles_seller_rights",
    "acting_as_seller",
    "seller_review_rights",
    "seller_review_event_rights",
    "seller_outbox_rights",
    "seller_product_rights",
    "seller_brand_profile_rights",
}


def _rights_0017(engine: Engine) -> tuple[set[str], bool, bool]:
    """0017's triggers and functions, and whether the whole-table rights it took away are there."""
    with engine.connect() as connection:
        objects = connection.scalars(
            text(
                "SELECT tgname FROM pg_trigger WHERE tgname = ANY(:names) "
                "UNION ALL SELECT proname FROM pg_proc WHERE proname = ANY(:names)"
            ),
            {"names": list(SELLER_RIGHTS)},
        )
        found = {str(name) for name in objects}
        admin_reads_users = connection.scalar(
            text("SELECT has_table_privilege('vendor_admin', 'vendor_users', 'SELECT')")
        )
        seller_updates_reviews = connection.scalar(
            text("SELECT has_table_privilege('vendor_seller', 'reviews', 'UPDATE')")
        )
    return found, bool(admin_reads_users), bool(seller_updates_reviews)


def test_the_narrower_rights_migration_alone_can_be_undone_and_redone(
    alembic_config: Config, migrated_db: str
) -> None:
    engine = create_engine(sync_url(migrated_db))
    try:
        assert _rights_0017(engine) == (SELLER_RIGHTS, False, False)
        try:
            command.downgrade(alembic_config, "0016")
            assert _rights_0017(engine) == (set(), True, True)
        finally:
            command.upgrade(alembic_config, "head")
        assert _rights_0017(engine) == (SELLER_RIGHTS, False, False)
    finally:
        engine.dispose()


def test_models_match_migrations(alembic_config: Config, migrated_db: str) -> None:
    # Fails if a model changes without a migration.
    command.check(alembic_config)


def test_the_staff_invite_migration_moves_pending_staff_out_of_vendor_users(
    alembic_config: Config, migrated_db: str
) -> None:
    """#378: `invited` staff rows (which reserved their addresses) become pending invites, with
    their unused link; owners and staff who set a password stay users. The downgrade puts them
    back."""
    engine = create_engine(sync_url(migrated_db))
    token_hash = "ab" * 32
    try:
        command.downgrade(alembic_config, "0015")
        with engine.begin() as connection:
            vendor_id = connection.scalar(
                text(
                    "INSERT INTO vendors (name, slug, email, phone, contact_name, product_type, "
                    "price_min_paise, price_max_paise) VALUES ('V', 'mig-v', 'v@mig.test', "
                    "'+911234567890', 'C', 'apparel', 0, 0) RETURNING id"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO vendor_users (vendor_id, email, role, status, password_hash) "
                    "VALUES (:v, 'owner@mig.test', 'owner', 'active', 'x')"
                ),
                {"v": vendor_id},
            )
            invited = connection.scalar(
                text(
                    "INSERT INTO vendor_users (vendor_id, email, role, status) "
                    "VALUES (:v, 'invited@mig.test', 'staff', 'invited') RETURNING id"
                ),
                {"v": vendor_id},
            )
            connection.execute(
                text(
                    "INSERT INTO auth_tokens (vendor_user_id, purpose, token_hash, expires_at) "
                    "VALUES (:u, 'invite', :h, now() + interval '1 day')"
                ),
                {"u": invited, "h": token_hash},
            )
        command.upgrade(alembic_config, "head")
        with engine.connect() as connection:
            invites = connection.execute(
                text("SELECT id, email, token_hash FROM staff_invites")
            ).all()
            emails = {
                row[0] for row in connection.execute(text("SELECT email FROM vendor_users")).all()
            }
        assert [tuple(row) for row in invites] == [(invited, "invited@mig.test", token_hash)]
        assert "invited@mig.test" not in emails
        assert "owner@mig.test" in emails

        # Back down: the invite is an `invited` user again and its link still works.
        command.downgrade(alembic_config, "0015")
        with engine.connect() as connection:
            restored = connection.execute(
                text(
                    "SELECT u.id, u.status, t.token_hash FROM vendor_users u "
                    "JOIN auth_tokens t ON t.vendor_user_id = u.id "
                    "WHERE u.email = 'invited@mig.test' AND t.used_at IS NULL"
                )
            ).all()
        assert [tuple(row) for row in restored] == [(invited, "invited", token_hash)]
    finally:
        command.upgrade(alembic_config, "head")
        with engine.begin() as connection:
            connection.execute(text("DELETE FROM staff_invites"))
            # auth_tokens go with their user (ON DELETE CASCADE).
            connection.execute(text("DELETE FROM vendor_users WHERE email LIKE '%@mig.test'"))
            connection.execute(text("DELETE FROM vendors WHERE slug = 'mig-v'"))
        engine.dispose()


def test_downgrading_0019_keeps_vendors_that_have_no_product_type_or_prices(
    alembic_config: Config, migrated_db: str
) -> None:
    engine = create_engine(sync_url(migrated_db))
    emails = ("bare@downgrade.test", "half@downgrade.test")
    query = text(
        "SELECT email, product_type, price_min_paise, price_max_paise FROM vendors "
        "WHERE email = ANY(:emails) ORDER BY email"
    )
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO vendors (name, slug, email, phone, contact_name, "
                    "price_min_paise, price_max_paise) VALUES "
                    "('Bare', 'bare-downgrade', :bare, '1', 'c', NULL, NULL), "
                    "('Half', 'half-downgrade', :half, '1', 'c', 500, NULL)"
                ),
                {"bare": emails[0], "half": emails[1]},
            )
        try:
            command.downgrade(alembic_config, "0018")
            with engine.connect() as connection:
                rows = [tuple(r) for r in connection.execute(query, {"emails": list(emails)})]
            assert rows == [
                (emails[0], "not given", 0, 0),
                (emails[1], "not given", 500, 500),
            ]
        finally:
            command.upgrade(alembic_config, "head")
    finally:
        with engine.begin() as connection:
            connection.execute(text("SET LOCAL session_replication_role = replica"))
            connection.execute(
                text("DELETE FROM vendors WHERE email = ANY(:emails)"), {"emails": list(emails)}
            )
        engine.dispose()


def test_0020_can_be_undone_and_redone_over_products_of_the_new_shape(
    alembic_config: Config, migrated_db: str
) -> None:
    """An unfinished draft with 13 photos and a submitted product with an inactive unpriced size
    survive the downgrade in the old shape, and the upgrade leaves photos from before with no slot
    and variants with no stock."""
    engine = create_engine(sync_url(migrated_db))
    try:
        with engine.begin() as connection:

            def make(statement: str, **values: object) -> object:
                return connection.scalar(text(statement + " RETURNING id"), values)

            vendor = make(
                "INSERT INTO vendors (name, slug, email, phone, contact_name, product_type, "
                "price_min_paise, price_max_paise) VALUES ('M', 'mig-0020', 'v@mig20.test', "
                "'1', 'C', 'apparel', 0, 0)"
            )
            user = make(
                "INSERT INTO vendor_users (vendor_id, email, role, status, password_hash) "
                "VALUES (:v, 'o@mig20.test', 'owner', 'active', 'x')",
                v=vendor,
            )
            product = make("INSERT INTO products (vendor_id, sku) VALUES (:v, 'M-1')", v=vendor)
            revision = make(
                "INSERT INTO product_revisions (product_id, vendor_id, version, title, "
                "main_colour, created_by) VALUES (:p, :v, 1, 'Draft', 'Rust', :u)",
                p=product,
                v=vendor,
                u=user,
            )
            variant = make(
                "INSERT INTO product_variants (product_id, vendor_id, sku) "
                "VALUES (:p, :v, 'M-1-M')",
                p=product,
                v=vendor,
            )
            connection.execute(
                text(
                    "INSERT INTO product_revision_variants (revision_id, variant_id, product_id, "
                    "price_paise, stock) VALUES (:r, :n, :p, NULL, 3)"
                ),
                {"r": revision, "n": variant, "p": product},
            )
            for position in range(1, 14):
                asset = make(
                    "INSERT INTO assets (vendor_id, kind, public_id, url, created_by) VALUES "
                    "(:v, 'product_image', :i, 'https://img.test/x.jpg', :u)",
                    v=vendor,
                    i=f"mig20/{position}",
                    u=user,
                )
                connection.execute(
                    text(
                        "INSERT INTO product_images (revision_id, vendor_id, asset_id, position, "
                        "angle) VALUES (:r, :v, :a, :n, 'extra')"
                    ),
                    {"r": revision, "v": vendor, "a": asset, "n": position},
                )
            # A second product, submitted with an inactive size that has no price.
            product = make("INSERT INTO products (vendor_id, sku) VALUES (:v, 'M-2')", v=vendor)
            submitted = make(
                "INSERT INTO product_revisions (product_id, vendor_id, version, title, category, "
                "gender, created_by) VALUES (:p, :v, 1, 'Sent', 'kurtas', 'women', :u)",
                p=product,
                v=vendor,
                u=user,
            )
            for size, price in (("M", 50_000), ("L", None)):
                variant = make(
                    "INSERT INTO product_variants (product_id, vendor_id, sku, size) "
                    "VALUES (:p, :v, 'M-2-' || :s, :s)",
                    p=product,
                    v=vendor,
                    s=size,
                )
                connection.execute(
                    text(
                        "INSERT INTO product_revision_variants (revision_id, variant_id, "
                        "product_id, price_paise, is_active) VALUES (:r, :n, :p, :price, :active)"
                    ),
                    {
                        "r": submitted,
                        "n": variant,
                        "p": product,
                        "price": price,
                        "active": price is not None,
                    },
                )
            connection.execute(
                text(
                    "INSERT INTO product_images (revision_id, vendor_id, asset_id, position) "
                    "VALUES (:r, :v, :a, 1)"
                ),
                {"r": submitted, "v": vendor, "a": asset},
            )
            connection.execute(
                text("UPDATE product_revisions SET submitted_at = now() WHERE id = :r"),
                {"r": submitted},
            )
        try:
            command.downgrade(alembic_config, "0019")
            with engine.connect() as connection:
                mine = {"r": revision}
                assert (
                    connection.scalar(
                        text("SELECT count(*) FROM product_images WHERE revision_id = :r"), mine
                    )
                    == 10
                )
                assert connection.execute(
                    text("SELECT category, gender FROM product_revisions WHERE id = :r"), mine
                ).one() == ("uncategorised", "unisex")
                # The submitted one lost its unpriced size, and is frozen again.
                assert connection.execute(
                    text(
                        "SELECT price_paise, mrp_paise FROM product_revision_variants "
                        "WHERE revision_id = :r"
                    ),
                    {"r": submitted},
                ).all() == [(50_000, 50_000)]
                assert connection.scalars(
                    text(
                        "SELECT tgenabled::text FROM pg_trigger WHERE tgname IN "
                        "('product_images_protect_submitted', "
                        "'product_revision_variants_protect_submitted')"
                    )
                ).all() == ["O", "O"]
        finally:
            command.upgrade(alembic_config, "head")
        with engine.connect() as connection:
            assert connection.execute(
                text("SELECT count(*), count(angle) FROM product_images WHERE revision_id = :r"),
                {"r": revision},
            ).one() == (10, 0)
            assert connection.execute(
                text("SELECT main_colour, other_colours FROM product_revisions WHERE id = :r"),
                {"r": revision},
            ).one() == (None, [])
    finally:
        with engine.begin() as connection:
            connection.execute(text("SET LOCAL session_replication_role = replica"))
            of_vendor = {"v": vendor}
            connection.execute(
                text(
                    "DELETE FROM product_revision_variants WHERE product_id IN "
                    "(SELECT id FROM products WHERE vendor_id = :v)"
                ),
                of_vendor,
            )
            for table in (
                "product_images",
                "product_revisions",
                "product_variants",
                "products",
                "assets",
                "vendor_users",
            ):
                connection.execute(
                    text(f"DELETE FROM {table} WHERE vendor_id = :v"),  # noqa: S608
                    of_vendor,
                )
            connection.execute(text("DELETE FROM vendors WHERE id = :v"), of_vendor)
        engine.dispose()


def _pins(engine: Engine) -> dict[str, tuple[str, ...]]:
    """Each of FUNCTIONS with the settings it runs with."""
    query = text("SELECT proname, proconfig FROM pg_proc WHERE proname = ANY(:names)")
    with engine.connect() as connection:
        rows = connection.execute(query, {"names": list(FUNCTIONS)})
        return {name: tuple(config or ()) for name, config in rows}


def _freeze_function(engine: Engine) -> str:
    query = text("SELECT prosrc FROM pg_proc WHERE proname = 'protect_submitted_revision_content'")
    with engine.connect() as connection:
        return str(connection.scalar(query))


def test_0021_can_be_undone_and_redone(alembic_config: Config, migrated_db: str) -> None:
    pinned = ("search_path=pg_catalog, public, pg_temp",)
    engine = create_engine(sync_url(migrated_db))
    try:
        assert set(_pins(engine).values()) == {pinned}
        new = _freeze_function(engine)
        assert "FOR NO KEY UPDATE" in new
        try:
            command.downgrade(alembic_config, "0005")
            command.upgrade(alembic_config, "0006")
            as_0006_made_it = _freeze_function(engine)
            command.upgrade(alembic_config, "head")
            command.downgrade(alembic_config, "0020")
            assert _freeze_function(engine) == as_0006_made_it != new
            # 0020's own function was made with its pin and keeps it.
            assert {name for name, config in _pins(engine).items() if config == pinned} == {
                "require_finished_details_on_submit"
            }
        finally:
            command.upgrade(alembic_config, "head")
        assert _freeze_function(engine) == new
        assert set(_pins(engine).values()) == {pinned}
    finally:
        engine.dispose()


def test_0022_dates_the_agreed_rates_and_can_be_undone_over_commission_events(
    alembic_config: Config, migrated_db: str
) -> None:
    """A rate agreed before the upgrade is in force since its audit entry, not since a later
    proposal touched the row. The downgrade deletes the commission events and their history."""
    engine = create_engine(sync_url(migrated_db))
    slugs = ["mig-0022-audited", "mig-0022-bare"]
    ids = "SELECT id FROM vendors WHERE slug = ANY(:slugs)"
    try:
        command.downgrade(alembic_config, "0021")
        with engine.begin() as connection:
            audited, bare = [
                connection.scalar(
                    text(
                        "INSERT INTO vendors (name, slug, email, phone, contact_name, "
                        "product_type, price_min_paise, price_max_paise) VALUES ('V', :s, "
                        "CAST(:e AS text), '1', 'c', 'apparel', 0, 0) RETURNING id"
                    ),
                    {"s": slug, "e": f"{slug}@mig.test"},
                )
                for slug in slugs
            ]
            for vendor_id in (audited, bare):
                connection.execute(
                    text(
                        "INSERT INTO commissions (vendor_id, state, agreed_bps, proposed_bps, "
                        "updated_at) VALUES (:v, 'proposed', 1200, 900, '2026-06-01Z')"
                    ),
                    {"v": vendor_id},
                )
            for action, before, when in (
                ("set", "null", "2026-01-01Z"),
                ("proposed", "1200", "2026-06-01Z"),
            ):
                connection.execute(
                    text(
                        "INSERT INTO vendor_change_events (vendor_id, subject, action, "
                        "actor_type, detail, created_at) VALUES (:v, 'commission', :a, 'system', "
                        "jsonb_build_object('from', jsonb_build_object('agreed_bps', "
                        "CAST(:before AS jsonb)), 'to', jsonb_build_object('agreed_bps', 1200)), "
                        "CAST(:at AS timestamptz))"
                    ),
                    {"v": audited, "a": action, "before": before, "at": when},
                )
        command.upgrade(alembic_config, "head")
        query = text("SELECT agreed_at::date::text FROM commissions WHERE vendor_id = :v")
        with engine.begin() as connection:
            assert connection.scalar(query, {"v": audited}) == "2026-01-01"
            assert connection.scalar(query, {"v": bare}) == "2026-06-01"
            event_id = connection.scalar(
                text(
                    "INSERT INTO outbox_events (vendor_id, aggregate_type, aggregate_id, "
                    "event_type, version, payload) VALUES (:v, 'commission', :v, "
                    "'vendor.commission_changed', 1, '{}') RETURNING id"
                ),
                {"v": audited},
            )
            connection.execute(
                text(
                    "INSERT INTO outbox_event_log (event_id, kind, outcome) "
                    "VALUES (:e, 'attempt', '200')"
                ),
                {"e": event_id},
            )
        command.downgrade(alembic_config, "0021")
        with engine.connect() as connection:
            left = text("SELECT count(*) FROM outbox_events WHERE aggregate_type = 'commission'")
            assert connection.scalar(left) == 0
        columns = {c["name"] for c in inspect(engine).get_columns("commissions")}
        assert "agreed_at" not in columns
    finally:
        command.upgrade(alembic_config, "head")
        with engine.begin() as connection:
            # The audit trail refuses deletes by trigger.
            connection.execute(text("SET LOCAL session_replication_role = replica"))
            for table in ("outbox_events", "vendor_change_events", "commissions"):
                connection.execute(
                    text(f"DELETE FROM {table} WHERE vendor_id IN ({ids})"),  # noqa: S608
                    {"slugs": slugs},
                )
            connection.execute(
                text("DELETE FROM vendors WHERE slug = ANY(:slugs)"), {"slugs": slugs}
            )
        engine.dispose()


def test_0026_can_be_undone_and_redone(alembic_config: Config, migrated_db: str) -> None:
    """The rules go and come back seeded; `commissions` keeps its 0 to 4000 checks throughout
    (0026 never touches them), so the downgrade cannot trip on a stored rate."""
    engine = create_engine(sync_url(migrated_db))
    checks = text(
        "SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint "
        "WHERE conrelid = 'commissions'::regclass AND conname LIKE '%range'"
    )
    try:
        with engine.connect() as connection:
            before: dict[str, str] = dict(connection.execute(checks).all())
        assert all("4000" in definition for definition in before.values()), before
        try:
            command.downgrade(alembic_config, "0025")
            assert "commission_rules" not in _tables(migrated_db)
            with engine.connect() as connection:
                assert dict(connection.execute(checks).all()) == before
                gone = "SELECT count(*) FROM pg_proc WHERE proname = 'date_commission_rules'"
                assert connection.scalar(text(gone)) == 0
        finally:
            command.upgrade(alembic_config, "head")
        with engine.connect() as connection:
            assert dict(connection.execute(checks).all()) == before
            rules = connection.execute(text("SELECT max_bps, step_bps FROM commission_rules"))
            assert rules.all() == [(4000, 1)]
    finally:
        engine.dispose()


def test_0027_can_be_undone_and_redone(alembic_config: Config, migrated_db: str) -> None:
    """The admin's order page: its column rights and the refund's key come and go together."""
    engine = create_engine(sync_url(migrated_db))
    may_read = text("SELECT has_column_privilege('vendor_admin', :table, :column, 'SELECT')")
    key = text(
        "SELECT count(*) FROM information_schema.columns "
        "WHERE table_name = 'vendor_order_actions' AND column_name = 'idempotency_key'"
    )
    granted = (("vendor_order_items", "title"), ("vendor_order_facts", "to_status"))

    def state() -> tuple[list[bool], int]:
        with engine.connect() as connection:
            rights = [
                bool(connection.scalar(may_read, {"table": table, "column": column}))
                for table, column in granted
            ]
            return rights, int(connection.scalar(key) or 0)

    try:
        assert state() == ([True, True], 1)
        try:
            command.downgrade(alembic_config, "0026")
            assert state() == ([False, False], 0)
        finally:
            command.upgrade(alembic_config, "head")
        assert state() == ([True, True], 1)
    finally:
        engine.dispose()
