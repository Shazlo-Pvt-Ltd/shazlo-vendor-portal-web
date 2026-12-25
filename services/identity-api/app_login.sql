-- What the production login of identity-api may do: read and write its rows, nothing else.
-- Run it as the owner of the tables, after `alembic upgrade head`. The login must exist already
-- (docs/go-live.md, step 4). Safe to run again. A migration that adds a table, or code that
-- needs another right, adds it here: tests/test_app_login.py runs the API with these rights only.
GRANT USAGE ON SCHEMA public TO identity_app;
GRANT SELECT, INSERT, UPDATE ON admins TO identity_app;
GRANT SELECT ON roles TO identity_app;
GRANT SELECT, INSERT, DELETE ON admin_roles TO identity_app;
