#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
: "${PACKAGE_FILE:?Expected the uploaded Debian package}"
cloud-init status --wait
root=/opt/speakeasy-self-host
config=/etc/speakeasy-self-host
[[ $(dpkg-deb -f "$PACKAGE_FILE" Package) == speakeasy-self-host ]]
[[ $(dpkg-deb -f "$PACKAGE_FILE" Architecture) == amd64 ]]
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get upgrade -y -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confold"
apt-get install -y --no-install-recommends ca-certificates curl gpg
key=$(mktemp)
curl -fsSL --retry 3 https://www.postgresql.org/media/keys/ACCC4CF8.asc -o "$key"
[[ $(gpg --show-keys --with-colons "$key" | awk -F: '$1 == "fpr" { print $10 }') == B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8 ]]
keyring=/usr/share/keyrings/postgresql-archive-keyring.gpg
gpg --batch --yes --dearmor --output "$keyring" "$key"
chmod 0644 "$keyring"
rm -f -- "$key"
echo "deb [signed-by=$keyring] https://apt.postgresql.org/pub/repos/apt noble-pgdg main" > /etc/apt/sources.list.d/pgdg.list
apt-get update
apt-get install -y --no-install-recommends "$PACKAGE_FILE" ufw unattended-upgrades postgresql-client-18
systemctl disable --now certbot.timer || true
systemctl mask certbot.timer || true
worker=$root/app/mediasoupServer/node_modules/mediasoup/worker/out/Release/mediasoup-worker
[[ -x $worker && -s $worker.speakeasy-receipt.json ]]
"$root/node/bin/node" "$root/app/scripts/self-host/bootstrap-self-host-linux.mjs" \
  --mode=cloud --dry-run --domain=chat.example.test --email=admin@example.test
install -d -m 0755 "$root/bin" /var/lib/digitalocean
install -d -m 0700 "$config"
install -m 0755 /var/tmp/do-first-boot-wizard.sh "$root/bin/do-first-boot-wizard.sh"
"$root/node/bin/node" "$root/app/scripts/self-host/apply-linux-sysctl-tuning.mjs"
ufw default deny incoming
ufw default allow outgoing
ufw limit 22/tcp
for rule in 80/tcp 443/tcp 44444:44459/tcp 44444:44459/udp; do
  ufw allow "$rule"
done
ufw --force enable
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'APT'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT
systemctl enable apt-daily.timer apt-daily-upgrade.timer
printf 'application_name="Speakeasy IM"\napplication_version="%s"\n' \
  "$(dpkg-query -W -f='${Version}' speakeasy-self-host)" > /var/lib/digitalocean/application.info

printf 'build_date="%s"\ndistro="Ubuntu"\ndistro_release="24.04"\ndistro_codename="noble"\ndistro_arch="%s"\n' \
  "$(date -u +%F)" "$(uname -m)" >> /var/lib/digitalocean/application.info

cat > /etc/update-motd.d/99-one-click <<'MOTD'
#!/bin/sh
if [ -f /etc/speakeasy-self-host/configured ]; then
  printf 'Speakeasy IM service: '
  systemctl is-active speakeasy-self-host.service || true
else
  echo 'Speakeasy IM setup is pending. Connect over SSH as root with your domain and ACME email ready.'
  echo 'To retry, run /opt/speakeasy-self-host/bin/do-first-boot-wizard.sh'
fi
MOTD
chmod 0755 /etc/update-motd.d/99-one-click
cat >> /root/.bashrc <<'LOGIN'

if [[ $- == *i* && -n ${SSH_TTY:-} && ! -f /etc/speakeasy-self-host/configured ]]; then
  speakeasy_cloud_init_rc=0
  cloud-init status --wait || speakeasy_cloud_init_rc=$?
  if [[ $speakeasy_cloud_init_rc -eq 0 || $speakeasy_cloud_init_rc -eq 2 ]]; then
    /opt/speakeasy-self-host/bin/do-first-boot-wizard.sh
  fi
  unset speakeasy_cloud_init_rc
fi
LOGIN

cat > /etc/systemd/system/speakeasy-cloud-setup.service <<'UNIT'
[Unit]
Description=Configure Speakeasy from Droplet user data
Wants=network-online.target
After=cloud-final.service network-online.target
ConditionPathExists=/etc/speakeasy-self-host/cloud-init.env

[Service]
Type=oneshot
ExecStart=/opt/speakeasy-self-host/bin/do-first-boot-wizard.sh

[Install]
WantedBy=cloud-init.target
UNIT
systemctl enable speakeasy-cloud-setup.service
