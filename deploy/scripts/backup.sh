#!/usr/bin/env bash
# Dumps the databases into BACKUP_DIR, one file each: <database>-<UTC time>.dump (pg_dump's custom
# format). A dump is checked before it gets that name, and older dumps of the same database are deleted
# after BACKUP_KEEP_DAYS, only once every new one is written. Restore with restore.sh.
#
# The dumps hold personal data: they are readable by their owner only, and belong encrypted wherever
# they are copied. Copying them off this machine is not done here (docs/go-live.md).
#
# Settings: BACKUP_DIR, PGHOST, PGUSER and PGPASSWORD (or PGPASSFILE); PGPORT; BACKUP_DATABASES
# (default "identity vendor"); BACKUP_KEEP_DAYS (default 14).
set -euo pipefail
umask 077

fail() {
  echo "backup: $*" >&2
  exit 1
}

for name in BACKUP_DIR PGHOST PGUSER; do
  [[ -n ${!name-} ]] || fail "set $name"
done
[[ -n ${PGPASSWORD-} || -n ${PGPASSFILE-} ]] || fail "set PGPASSWORD or PGPASSFILE"
keep=${BACKUP_KEEP_DAYS:-14}
[[ $keep =~ ^[1-9][0-9]{0,3}$ ]] || fail "BACKUP_KEEP_DAYS must be a number of days, 1 to 9999"
[[ -d $BACKUP_DIR ]] || fail "$BACKUP_DIR is not a folder"

read -r -a databases <<< "${BACKUP_DATABASES:-identity vendor}"
[[ ${#databases[@]} -gt 0 ]] || fail "BACKUP_DATABASES names no database"
for db in "${databases[@]}"; do
  [[ $db =~ ^[a-z][a-z0-9_]{0,62}$ ]] || fail "not a database name: $db"
done

stamp=$(date -u +%Y%m%dT%H%M%SZ)
partial=""
trap '[[ -z $partial ]] || rm -f -- "$partial"' EXIT

for db in "${databases[@]}"; do
  target="$BACKUP_DIR/$db-$stamp.dump"
  [[ ! -e $target ]] || fail "$target already exists"
  partial="$target.partial"
  pg_dump --no-password --format=custom --dbname="$db" --file="$partial"
  pg_restore --list "$partial" > /dev/null || fail "the dump of $db cannot be read back"
  mv -- "$partial" "$target"
  partial=""
  echo "backup: wrote $target"
done

for db in "${databases[@]}"; do
  find "$BACKUP_DIR" -maxdepth 1 -type f -name "$db-????????T??????Z.dump" -mtime +"$keep" -print -delete
done
