#!/bin/sh
set -eu

. /usr/local/lib/ditero/secret-file.sh

load_secret ZERO_UPSTREAM_DB optional

# Compose: a one-shot run before the app migrates. With the bundled database it
# acts as the administrator; with an external one there is nothing for it to do.
if [ "${1:-}" = provision-role ]; then
	if [ -n "${ZERO_UPSTREAM_DB:-}" ]; then
		echo "ditero: DITERO_ZERO_DATABASE_URL is set; not managing the ditero_zero role"
		exit 0
	fi
	if [ -n "${DITERO_EXTERNAL_DATABASE:-}" ] && [ -z "${POSTGRES_PASSWORD:-}${POSTGRES_PASSWORD_FILE:-}" ]; then
		echo "ditero: the database is external; not managing the ditero_zero role"
		exit 0
	fi
	load_secret POSTGRES_PASSWORD required
	load_secret DITERO_ZERO_DB_PASSWORD optional
	load_secret ZERO_CVR_DB optional
	load_secret ZERO_CHANGE_DB optional
	if [ -z "${DITERO_ZERO_DB_PASSWORD:-}" ]; then
		echo "ditero: DITERO_ZERO_DB_PASSWORD (or DITERO_ZERO_DB_PASSWORD_FILE) is required. zero-cache now uses its own ditero_zero login instead of the postgres superuser. Choose a new password, store it with your other deployment secrets and start again; nothing has been changed yet. See docs/runbooks/database-roles.md" >&2
		exit 1
	fi
	DITERO_ADMIN_DB=$(node -e 'process.stdout.write(`postgres://postgres:${encodeURIComponent(process.env.POSTGRES_PASSWORD)}@upstream-db:5432/ditero`)')
	export DITERO_ADMIN_DB DITERO_ZERO_DB_PASSWORD ZERO_CVR_DB ZERO_CHANGE_DB
	exec node /usr/local/lib/ditero/zero-database.mjs role
fi

load_secret ZERO_CVR_DB optional
load_secret ZERO_CHANGE_DB optional
if [ -z "${ZERO_UPSTREAM_DB:-}" ]; then
	load_secret DITERO_ZERO_DB_PASSWORD optional
	if [ -z "${DITERO_ZERO_DB_PASSWORD:-}" ]; then
		echo "ditero: DITERO_ZERO_DB_PASSWORD is required (or set DITERO_ZERO_DB_PASSWORD_FILE). For bundled Compose, also use the docker-compose.yml of this release, which creates the ditero_zero login. See docs/runbooks/database-roles.md" >&2
		exit 1
	fi
	export DITERO_ZERO_DB_PASSWORD
	ZERO_UPSTREAM_DB=$(node -e 'process.stdout.write(`postgres://ditero_zero:${encodeURIComponent(process.env.DITERO_ZERO_DB_PASSWORD)}@upstream-db:5432/ditero`)')
	export ZERO_UPSTREAM_DB
fi
export ZERO_CVR_DB="${ZERO_CVR_DB:-$ZERO_UPSTREAM_DB}"
export ZERO_CHANGE_DB="${ZERO_CHANGE_DB:-$ZERO_UPSTREAM_DB}"
load_secret ZERO_ADMIN_PASSWORD required
export ZERO_AUTH_REQUIRE_SERVER_USER_ID=true
export ZERO_AUTH_REVALIDATE_INTERVAL_SECONDS="${ZERO_AUTH_REVALIDATE_INTERVAL_SECONDS:-30}"

# Do not let Zero's invalid-URL diagnostics print credentials.
node -e '
for (const name of ["ZERO_UPSTREAM_DB", "ZERO_CVR_DB", "ZERO_CHANGE_DB"]) {
  try {
    const url = new URL(process.env[name]);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname) throw new Error();
  } catch {
    console.error(`ditero: invalid ${name}; use a PostgreSQL URL with percent-encoded credentials`);
    process.exit(1);
  }
}'

# Empty Compose defaults must not override Zero's own option defaults.
[ -n "${ZERO_AUTO_RESET:-}" ] || unset ZERO_AUTO_RESET

# Zero's own default publishes every table in public, credentials included.
export ZERO_APP_PUBLICATIONS="${ZERO_APP_PUBLICATIONS:-ditero_sync}"
if [ "${1:-}" = zero-cache ] && [ "$ZERO_APP_PUBLICATIONS" = ditero_sync ]; then
	node /usr/local/lib/ditero/zero-database.mjs prepare
fi

exec "$@"
