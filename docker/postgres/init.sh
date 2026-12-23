#!/usr/bin/env bash
set -euo pipefail

test_db="${POSTGRES_TEST_DB:-}"

if [[ -z "${test_db}" || "${test_db}" == "${POSTGRES_DB}" ]]; then
  echo "init.sh: POSTGRES_TEST_DB unset or equal to POSTGRES_DB, no test database created"
  exit 0
fi

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-SQL
	CREATE DATABASE "${test_db}" OWNER "${POSTGRES_USER}";
SQL
