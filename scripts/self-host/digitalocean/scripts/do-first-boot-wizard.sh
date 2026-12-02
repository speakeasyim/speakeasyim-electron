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
if [[ -e $config || -L $config ]]; then
  if [[ ! -f $config || -L $config || $(stat -c '%u:%a:%h' "$config") != 0:600:1 ]]; then
    echo "Use a regular root-owned file with mode 0600 for $config." >&2
    exit 1
  fi
fi
if [[ -f $ready ]]; then
  if [[ -f $config ]]; then shred -u -- "$config"; fi
  exit 0
fi
ipv4=$(curl --noproxy '*' --fail --silent --show-error --max-time 5 --retry 3 \
  http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address)
[[ -n $ipv4 ]] || { echo "Droplet metadata returned no public IPv4 address." >&2; exit 1; }

printf 'Droplet public IPv4: %s\n' "$ipv4"
args=(--mode=cloud "--public-ip=$ipv4" --start-service=yes --yes)
if [[ -f $config ]]; then
  args+=("--env-file=$config")
elif [[ ! -s $root/config/server.env ]]; then
  [[ -t 0 ]] || { echo "Supply $config or run setup from a root SSH terminal." >&2; exit 1; }
  echo "DigitalOcean DNS: a one-time token can set the A record and remove stale AAAA records."
  echo "External DNS: create an A record pointing to $ipv4. On Cloudflare select DNS Only (gray cloud)."
  echo "Without a domain, use a free deSEC *.dedyn.io name if available. Avoid nip.io and sslip.io certificate rate limits."
  read -r -p 'Server domain: ' domain
  read -rs -p 'One-time DigitalOcean DNS token (Enter for manual DNS): ' token
  echo
  cd "$root/app"
  node=$root/node/bin/node
  if [[ -n $token ]]; then
    DO_DNS_TOKEN="$token" "$node" --input-type=module - "$domain" "$ipv4" <<'NODE'
import { syncDigitalOceanDnsRecord } from './mediasoupServer/lib/selfHosted/ddns.js';
await syncDigitalOceanDnsRecord({ domain: process.argv[2], ipv4: process.argv[3], token: process.env.DO_DNS_TOKEN, removeStaleAaaa: true });
NODE
    unset token
  fi
  until "$node" --input-type=module - "$domain" "$ipv4" <<'NODE'
import { verifyCloudDns } from './scripts/self-host/bootstrap-self-host-linux.mjs';
try { await verifyCloudDns(process.argv[2], process.argv[3]); }
catch (error) { console.error(error.message); process.exitCode = 1; }
NODE
  do
    read -r -p 'Press Enter to re-check DNS, or Ctrl-C to exit. ' _
  done
  read -r -p 'ACME and first administrator email: ' email
  read -rs -p 'PostgreSQL URL (press Enter for SQLite): ' database
  echo
  echo 'Choose 1–150 Mbps, or 0 for uncapped.'
  while true; do
    read -r -p 'Screen-share limit in Mbps [8]: ' cap
    cap=${cap:-8}
    if [[ $cap =~ ^[0-9]{1,3}$ ]] && (( 10#$cap <= 150 )); then break; fi
    echo 'Enter a whole number from 0 to 150.'
  done
  args+=("--domain=$domain" "--email=$email")
  if (( 10#$cap > 0 )); then args+=("--screen-share-bitrate-cap=$((10#$cap * 1000000))"); fi
  if [[ -n $database ]]; then
    read -r -p 'PostgreSQL CA certificate path (PG_SSLROOTCERT, optional): ' ca
    private_input=$(mktemp /run/speakeasy-cloud.XXXXXXXX)
    trap 'rm -f -- "$private_input"' EXIT
    printf 'DATABASE_URL=%s\n' "$database" > "$private_input"
    if [[ -n $ca ]]; then printf 'PG_SSLROOTCERT=%s\n' "$ca" >> "$private_input"; fi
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
if [[ -f $config ]]; then shred -u -- "$config"; fi
