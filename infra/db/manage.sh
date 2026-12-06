#!/bin/sh
# Runs INSIDE the postgres container (mounted at /db). Use via:
#   docker compose -f infra/docker-compose.yml exec -T postgres sh /db/manage.sh <cmd> [args]
# Commands:
#   template <name> <scale>   build a template database (e.g. social_dev_tpl 0.1, social_bench_tpl 1)
#   reset <db> <template>     drop <db> and copy it from <template> (fast file copy)
set -eu
# The server has statement_timeout=30s for apps; seeding needs no limit.
export PGOPTIONS="-c statement_timeout=0"
PSQL="psql -v ON_ERROR_STOP=1 -q -U social -d postgres"

case "${1:-}" in
  template)
    name=$2; scale=$3
    $PSQL -c "UPDATE pg_database SET datistemplate = false WHERE datname = '$name'"
    $PSQL -c "DROP DATABASE IF EXISTS $name WITH (FORCE)"
    $PSQL -c "CREATE DATABASE $name"
    psql -v ON_ERROR_STOP=1 -q -U social -d "$name" -f /db/01-tables.sql
    psql -v ON_ERROR_STOP=1 -q -U social -d "$name" -v scale="$scale" -f /db/02-seed.sql > /dev/null
    psql -v ON_ERROR_STOP=1 -q -U social -d "$name" -f /db/03-indexes-triggers.sql
    $PSQL -c "ALTER DATABASE $name WITH ALLOW_CONNECTIONS false IS_TEMPLATE true" 2>/dev/null || \
      $PSQL -c "UPDATE pg_database SET datallowconn = false, datistemplate = true WHERE datname = '$name'"
    echo "template $name ready (scale $scale)"
    ;;
  reset)
    db=$2; tpl=$3
    $PSQL -c "DROP DATABASE IF EXISTS $db WITH (FORCE)"
    $PSQL -c "CREATE DATABASE $db TEMPLATE $tpl"
    psql -q -U social -d "$db" -c "ANALYZE" > /dev/null
    echo "database $db reset from $tpl"
    ;;
  *)
    echo "usage: manage.sh template <name> <scale> | reset <db> <template>" >&2
    exit 2
    ;;
esac
