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
apt-get install -y --no-install-recommends "$PACKAGE_FILE" ca-certificates curl ufw unattended-upgrades postgresql-client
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
for rule in 22/tcp 80/tcp 443/tcp 44444:44459/tcp 44444:44459/udp; do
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
ConditionPathExists=!/etc/speakeasy-self-host/configured

[Service]
Type=oneshot
ExecStart=/opt/speakeasy-self-host/bin/do-first-boot-wizard.sh

[Install]
WantedBy=cloud-init.target
UNIT
systemctl enable speakeasy-cloud-setup.service
