#!/bin/sh
set -eu

compose_file=deploy/docker/docker-compose.yml
export BETTER_AUTH_SECRET=compose-test-secret
export DITERO_ENCRYPTION_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
export DITERO_MIGRATION_DB_PASSWORD=compose-migration-password
export DITERO_RUNTIME_DB_PASSWORD=compose-runtime-password
export DITERO_ZERO_DB_PASSWORD=compose-zero-password
export POSTGRES_PASSWORD=compose-postgres-password
export ZERO_ADMIN_PASSWORD=compose-test-secret

external_services=$(
  DITERO_DATABASE_URL=postgres://user:pass@db.example.invalid:5432/ditero \
  DITERO_MIGRATION_DATABASE_URL=postgres://owner:pass@db.example.invalid:5432/ditero \
  DITERO_ZERO_DATABASE_URL=postgres://zero:pass@db.example.invalid:5432/ditero \
    docker compose --file "$compose_file" config --services
)
if printf '%s\n' "$external_services" | grep -qx upstream-db; then
  echo "external database mode includes upstream-db" >&2
  exit 1
fi

bundled_services=$(docker compose --file "$compose_file" --profile bundled config --services)
for service in upstream-db zero-db-role app zero-cache; do
  if ! printf '%s\n' "$bundled_services" | grep -qx "$service"; then
    echo "bundled mode is missing $service" >&2
    exit 1
  fi
done

bundled_config=$(docker compose --file "$compose_file" --profile bundled config)
if ! printf '%s\n' "$bundled_config" | grep -q 'DITERO_ATTACHMENT_FS_PATH: /data/attachments'; then
  printf '%s\n' "app is missing the persistent attachment path" >&2
  exit 1
fi
if ! printf '%s\n' "$bundled_config" | grep -q 'source: ditero-attachments'; then
  printf '%s\n' "app is missing the persistent attachment volume" >&2
  exit 1
fi
if ! printf '%s\n' "$bundled_config" | grep -q 'target: /data/attachments'; then
  printf '%s\n' "attachment volume is mounted at the wrong path" >&2
  exit 1
fi

s3_config=$(
  DITERO_ATTACHMENT_STORAGE_DRIVER=s3 \
  DITERO_ATTACHMENT_FS_PATH='' \
    docker compose --file "$compose_file" --profile bundled config
)
if ! printf '%s\n' "$s3_config" | grep -q 'DITERO_ATTACHMENT_FS_PATH: ""'; then
  printf '%s\n' "S3 mode cannot clear the Compose filesystem path" >&2
  exit 1
fi

dry_run=$(
  DITERO_DATABASE_URL=postgres://user:pass@db.example.invalid:5432/ditero \
  DITERO_MIGRATION_DATABASE_URL=postgres://owner:pass@db.example.invalid:5432/ditero \
  DITERO_ZERO_DATABASE_URL=postgres://zero:pass@db.example.invalid:5432/ditero \
    docker compose --file "$compose_file" --dry-run up --no-build app zero-cache 2>&1
)
if printf '%s\n' "$dry_run" | grep -q upstream-db; then
  echo "external database dry-run creates the bundled database" >&2
  exit 1
fi

for pair in '0.0.1-alpha.12 0.0.1-alpha.12-zero' 'nightly-09d16cf nightly-zero-09d16cf'; do
  app_tag=${pair% *}
  zero_tag=${pair#* }
  if [ "$app_tag" = 0.0.1-alpha.12 ]; then
    images=$(DITERO_IMAGE_TAG=$app_tag DITERO_ZERO_IMAGE_TAG='' docker compose --file "$compose_file" config --images)
  else
    images=$(DITERO_IMAGE_TAG=$app_tag DITERO_ZERO_IMAGE_TAG=$zero_tag docker compose --file "$compose_file" config --images)
  fi
  for tag in "$app_tag" "$zero_tag"; do
    if ! printf '%s\n' "$images" | grep -qx "ghcr.io/iuliandita/ditero:$tag"; then
      printf 'missing matching published image: %s\n' "$tag" >&2
      exit 1
    fi
  done
done

private_config=$(DITERO_DISCOVERY=private docker compose --file "$compose_file" --profile bundled config)
if ! printf '%s\n' "$private_config" | grep -q 'DITERO_DISCOVERY: private'; then
  echo "app is missing private discovery" >&2
  exit 1
fi

empty_config=$(DITERO_DISCOVERY='' docker compose --file "$compose_file" --profile bundled config)
if ! printf '%s\n' "$empty_config" | grep -q 'DITERO_DISCOVERY: ""'; then
  echo "app cannot reject an explicitly empty discovery setting" >&2
  exit 1
fi
