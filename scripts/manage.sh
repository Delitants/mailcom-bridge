#!/usr/bin/env bash
set -euo pipefail

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$project_dir"
case ${1:-} in
  add|days|reset-password)
    docker compose run --rm --no-deps bridge node bin/setup.mjs "$@"
    docker compose up -d --no-build --force-recreate bridge
    ;;
  list)
    docker compose run --rm --no-deps bridge node bin/setup.mjs list
    ;;
  *)
    printf 'Usage: %s {add|days <n>|list|reset-password <email>}\n' "$0" >&2
    exit 1
    ;;
esac
