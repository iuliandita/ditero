#!/bin/sh
set -eu

. /usr/local/lib/ditero/secret-file.sh

if ! load_secret DITERO_MIGRATION_DB_PASSWORD required ||
	! load_secret DITERO_RUNTIME_DB_PASSWORD required; then
	echo "ditero: database role initialization aborted before creating roles; check container-readable secrets and see docs/runbooks/database-roles.md" >&2
	exit 1
fi
export DITERO_MIGRATION_DB_PASSWORD DITERO_RUNTIME_DB_PASSWORD

# zero-cache keeps its per-shard bookkeeping in a schema it creates on first
# boot, owned by ditero_zero once zero-db-role has run. Both app roles have to
# reach into it:
#
#   - the runtime role, because the push endpoint writes the client's
#     lastMutationID there inside the mutation's own transaction;
#   - the migration role, because a zero-cache with a superuser login installs a
#     DDL event trigger that calls into the schema on every migration, and the
#     trigger runs as the role issuing the DDL.
#
# The schema is created here, before zero-cache exists, so the default
# privileges below can be scoped to it: zero-cache then creates its tables
# inside a schema that already grants both roles DML on whatever appears.
# Granting after the fact is not possible from an init script, and
# database-wide default privileges would also hand out the cdc and cvr
# internals neither role touches.
zero_shard_schema=${DITERO_ZERO_SHARD_SCHEMA:-zero_0}

# The roles' passwords must not reach the server log, whatever it is set to log.
# Same settings as zero-database.mjs, applied before the transaction begins.
private_logging="-c log_statement=none -c log_min_error_statement=panic \
 -c log_min_duration_statement=-1 -c log_min_duration_sample=-1 \
 -c log_statement_sample_rate=0 -c log_transaction_sample_rate=0 \
 -c log_duration=off -c log_parameter_max_length=0 \
 -c log_parameter_max_length_on_error=0 -c log_error_verbosity=terse \
 -c debug_print_parse=off -c debug_print_rewritten=off -c debug_print_plan=off \
 -c log_statement_stats=off -c log_parser_stats=off -c log_planner_stats=off \
 -c log_executor_stats=off"

PGOPTIONS=$private_logging psql --no-psqlrc --set=ON_ERROR_STOP=1 --single-transaction \
	--username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
	--set=database_name="$POSTGRES_DB" \
	--set=zero_shard_schema="$zero_shard_schema" <<'SQL'
\getenv migration_password DITERO_MIGRATION_DB_PASSWORD
\getenv runtime_password DITERO_RUNTIME_DB_PASSWORD
CREATE ROLE ditero_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD :'migration_password';
CREATE ROLE ditero_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD :'runtime_password';
ALTER DATABASE :"database_name" OWNER TO ditero_migrator;
ALTER SCHEMA public OWNER TO ditero_migrator;
CREATE SCHEMA server_private AUTHORIZATION ditero_migrator;
REVOKE ALL ON SCHEMA server_private FROM PUBLIC;
GRANT USAGE ON SCHEMA server_private TO ditero_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE ditero_migrator IN SCHEMA server_private
  GRANT SELECT, INSERT, UPDATE ON TABLES TO ditero_runtime;
GRANT CONNECT ON DATABASE :"database_name" TO ditero_runtime;
GRANT USAGE ON SCHEMA public TO ditero_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE ditero_migrator IN SCHEMA public
	GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ditero_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE ditero_migrator IN SCHEMA public
	GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ditero_runtime;

CREATE SCHEMA :"zero_shard_schema";
GRANT USAGE ON SCHEMA :"zero_shard_schema" TO ditero_runtime, ditero_migrator;
ALTER DEFAULT PRIVILEGES IN SCHEMA :"zero_shard_schema"
	GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ditero_runtime, ditero_migrator;
ALTER DEFAULT PRIVILEGES IN SCHEMA :"zero_shard_schema"
	GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ditero_runtime, ditero_migrator;
SQL
