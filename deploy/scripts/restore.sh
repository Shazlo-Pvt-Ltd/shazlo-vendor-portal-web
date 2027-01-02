#!/usr/bin/env bash
# Puts one database back from a dump backup.sh made:
#
#   CONFIRM=<database> restore.sh <database> <dump file>
#
# Stop the apps first. The dump is restored into a new database; only if all of it goes in is that one
# given the name <database>, and the database it replaces is KEPT as <database>_before_<UTC time>
# (drop it yourself once you are sure). A failed restore leaves the database as it was.
#
# The database must exist (db-setup makes it), and so must the roles the dump names: on a new server,
# run db-setup, the migrations and db-logins before this. The new database is given the old one's
# rules on who may connect; run db-setup again afterwards all the same. Settings: PGHOST, PGUSER (a
# superuser) and PGPASSWORD (or PGPASSFILE); PGPORT.
set -euo pipefail

fail() {
  echo "restore: $*" >&2
  exit 1
}

[[ $# -eq 2 ]] || fail "usage: CONFIRM=<database> restore.sh <database> <dump file>"
db=$1
dump=$2
# Short enough that <database>_restore_<time> fits Postgres's 63 characters.
[[ $db =~ ^[a-z][a-z0-9_]{0,38}$ ]] || fail "not a database name: $db"
[[ -n ${PGHOST-} && -n ${PGUSER-} ]] || fail "set PGHOST and PGUSER"
[[ -n ${PGPASSWORD-} || -n ${PGPASSFILE-} ]] || fail "set PGPASSWORD or PGPASSFILE"
[[ ${CONFIRM-} == "$db" ]] || fail "this replaces the database $db: set CONFIRM=$db to go on"
[[ -f $dump ]] || fail "no dump file at $dump"
listing=$(pg_restore --list "$dump") || fail "$dump is not a dump this pg_restore can read"

# The two databases of the stack must not be restored into each other.
source_db=$(sed -n 's/^; *dbname: //p' <<< "$listing")
case "$source_db:$db" in
  identity:vendor | vendor:identity) fail "$dump is a dump of $source_db, not of $db" ;;
esac

query() {
  psql --no-password -X -q -t -A -v ON_ERROR_STOP=1 -d postgres -c "$1"
}

# $db matches the pattern above, so it can be written into the statements.
owner=$(query "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '$db'")
[[ -n $owner ]] || fail "there is no database $db: run db-setup first"
[[ $owner =~ ^[a-z_][a-z0-9_]*$ ]] || fail "unexpected owner of $db"
sessions=$(query "SELECT count(*) FROM pg_stat_activity WHERE datname = '$db' AND pid <> pg_backend_pid()")
[[ $sessions == 0 ]] || fail "$sessions connection(s) to $db are open: stop the apps first"

stamp=$(date -u +%Y%m%d%H%M%S)
new="${db}_restore_$stamp"
old="${db}_before_$stamp"

query "CREATE DATABASE \"$new\" OWNER \"$owner\" TEMPLATE template0"
if ! pg_restore --no-password --exit-on-error --single-transaction --dbname="$new" "$dump"; then
  query "DROP DATABASE \"$new\""
  fail "the dump did not go in; $db is as it was"
fi
# A new database lets every login connect, and a dump says nothing about who may: where the old one
# had its own rules (identity: db-setup), the new one gets them before it takes the name.
grants=$(query "SELECT format('GRANT %s ON DATABASE %I TO %s', a.privilege_type, '$new', CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END) FROM pg_database AS d, aclexplode(d.datacl) AS a WHERE d.datname = '$db'")
if [[ -n $grants ]]; then
  query "BEGIN; REVOKE ALL ON DATABASE \"$new\" FROM PUBLIC; ${grants//$'\n'/; }; COMMIT" ||
    fail "could not copy who may connect; $db is as it was, the restored one is $new"
fi
# Both renames or neither.
query "BEGIN; ALTER DATABASE \"$db\" RENAME TO \"$old\"; ALTER DATABASE \"$new\" RENAME TO \"$db\"; COMMIT" ||
  fail "could not swap the databases: the restored one is $new, $db is as it was"

echo "restore: $db is now the dump $dump."
echo "restore: the database it replaced is kept as $old."
