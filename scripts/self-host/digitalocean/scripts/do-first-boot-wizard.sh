#!/usr/bin/env bash
set -euo pipefail
umask 077

root=/opt/speakeasy-self-host
config_dir=/etc/speakeasy-self-host
config=$config_dir/cloud-init.env
ready=$config_dir/configured
if (( EUID != 0 )); then
  echo "Run this setup as root." >&2
  exit 1
fi
exec 9>/run/speakeasy-first-boot.lock
flock 9
[[ ! -f $ready ]] || exit 0
ipv4=$(curl --noproxy '*' --fail --silent --show-error --max-time 5 --retry 3 \
  http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address)
[[ -n $ipv4 ]] || { echo "Droplet metadata returned no public IPv4 address." >&2; exit 1; }

args=(--mode=cloud "--public-ip=$ipv4" --start-service=yes --yes)
if [[ -f $config ]]; then
  if [[ -L $config || $(stat -c '%u:%a' "$config") != 0:600 ]]; then
    echo "Use a regular root-owned file with mode 0600 for $config." >&2
    exit 1
  fi
  args+=("--env-file=$config")
elif [[ ! -s $root/config/server.env ]]; then
  [[ -t 0 ]] || { echo "Supply $config or run setup from a root SSH terminal." >&2; exit 1; }
  echo "Point your domain's DNS A record at $ipv4 before continuing."
  read -r -p 'Server domain: ' domain
  read -r -p 'ACME and first administrator email: ' email
  read -rs -p 'PostgreSQL URL (press Enter for SQLite): ' database
  echo
  read -r -p 'Screen-share limit in bps [8000000], or 0 for uncapped: ' cap
  args+=("--domain=$domain" "--email=$email")
  cap=${cap:-8000000}
  if [[ $cap != 0 ]]; then args+=("--screen-share-bitrate-cap=$cap"); fi
  if [[ -n $database ]]; then
    private_input=$(mktemp /run/speakeasy-cloud.XXXXXXXX)
    trap 'rm -f -- "$private_input"' EXIT
    printf 'DATABASE_URL=%s\n' "$database" > "$private_input"
    args+=("--env-file=$private_input")
  fi
fi

"$root/install.sh" "${args[@]}"
workers=$(sed -n 's/^MEDIASOUP_NUM_WORKERS=//p' "$root/config/server.env")
if (( workers > 16 )); then
  for protocol in tcp udp; do ufw allow "44460:$((44443 + workers))/$protocol"; done
fi
domain=$(sed -n 's/^DOMAIN=//p' "$root/config/server.env")
curl --noproxy '*' --fail --silent --show-error --max-time 15 --output /dev/null \
  --resolve "$domain:443:127.0.0.1" "https://$domain/health"
credentials=/var/lib/speakeasy-self-host/first-admin.txt
printf 'Connect at https://%s\n' "$domain"
if [[ -s $credentials ]]; then
  printf 'One-time administrator credentials: %s\n' "$credentials"
  echo "Sign in with a browser and change the temporary password before connecting a client."
else
  cd "$root/app/mediasoupServer"
  runuser -u speakeasy -- "$root/node/bin/node" "--env-file=$root/config/server.env" --input-type=module <<'NODE'
import { listActiveGlobalAdminAuthorityUserIds } from './scripts/seedData.js';
import { initializeDatabase, getDb } from './lib/kyselyDb.js';
await initializeDatabase();
const db = getDb();
try {
  if (!(await listActiveGlobalAdminAuthorityUserIds(db)).length) {
    throw new Error('Administrator setup is incomplete. Check journalctl -u speakeasy-self-host.service and retry.');
  }
} finally {
  await db.destroy();
}
NODE
  echo "Sign in with the existing administrator account."
fi
install -m 0600 /dev/null "$ready"
