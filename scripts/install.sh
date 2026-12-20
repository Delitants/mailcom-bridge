#!/usr/bin/env bash
set -euo pipefail
umask 077

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$project_dir"
bridge_uid=$(id -u)
bridge_gid=$(id -g)
if (( bridge_uid == 0 )); then
  bridge_uid=65532
  bridge_gid=65532
fi
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  printf 'Docker Engine and the Docker Compose plugin are required. Install them, then run this script again.\n' >&2
  exit 1
fi

if [[ ! -f .env ]]; then
  read -r -p 'Bind address [127.0.0.1; use your LAN IP for other devices]: ' bridge_bind
  bridge_bind=${bridge_bind:-127.0.0.1}
  [[ $bridge_bind =~ ^[0-9.]+$ ]] || { printf 'Use an IPv4 bind address.\n' >&2; exit 1; }
  read -r -p "Certificate host or IP [$bridge_bind]: " bridge_host
  bridge_host=${bridge_host:-$bridge_bind}
  [[ $bridge_host =~ ^[A-Za-z0-9.-]+$ ]] || { printf 'Invalid certificate host.\n' >&2; exit 1; }
  [[ $bridge_host != 0.0.0.0 ]] || { printf 'Use a reachable host or LAN IP for the certificate.\n' >&2; exit 1; }
  read -r -p 'IMAPS port [1993]: ' imap_port
  imap_port=${imap_port:-1993}
  read -r -p 'SMTPS port [1587]: ' smtp_port
  smtp_port=${smtp_port:-1587}
  for port in "$imap_port" "$smtp_port"; do
    [[ $port =~ ^[0-9]{1,5}$ ]] && (( port >= 1 && port <= 65535 )) || { printf 'Invalid port.\n' >&2; exit 1; }
  done
  [[ $imap_port != "$smtp_port" ]] || { printf 'IMAP and SMTP ports must differ.\n' >&2; exit 1; }
  read -r -p 'Apple Mail compatibility: treat IMAP Copy as Move (true Copy To will move) [y/N]: ' copy_answer
  case $copy_answer in
    y|Y|yes|YES|Yes) copy_as_move=1 ;;
    ''|n|N|no|NO|No) copy_as_move=0 ;;
    *) printf 'Answer yes or no.\n' >&2; exit 1 ;;
  esac
  {
    printf 'BRIDGE_BIND=%s\n' "$bridge_bind"
    printf 'BRIDGE_HOST=%s\n' "$bridge_host"
    printf 'IMAP_PORT=%s\n' "$imap_port"
    printf 'SMTP_PORT=%s\n' "$smtp_port"
    printf 'BRIDGE_UID=%s\n' "$bridge_uid"
    printf 'BRIDGE_GID=%s\n' "$bridge_gid"
    printf 'BRIDGE_COPY_AS_MOVE=%s\n' "$copy_as_move"
  } > .env
  chmod 600 .env
fi

mkdir -p data
if (( $(id -u) == 0 )) && [[ ! -f data/config.json ]]; then chown "$bridge_uid:$bridge_gid" data; fi
chmod 700 data
docker compose build bridge
if [[ ! -f data/config.json ]]; then
  docker compose run --rm --no-deps bridge node bin/setup.mjs init
fi
docker compose up -d --no-build
printf 'Bridge is running. Read the Apple Mail settings in README.md.\n'
