#!/usr/bin/env bash
set -euo pipefail
root=/opt/speakeasy-self-host
data=/var/lib/speakeasy-self-host
check=/run/speakeasy-marketplace
upstream=https://raw.githubusercontent.com/digitalocean/marketplace-partners/fb9f872e7ade13b530da5ef2b7a3e7938c0f3774/scripts
install -d -m 0700 "$check"
cd "$check"
for script in 90-cleanup.sh 99-img-check.sh; do
  curl -fsS --retry 3 "$upstream/$script" -o "$script"
done
sha256sum --check <<'SUMS'
5e2fe7ce30892a26ed2731238d9f26c40ae8b1084b070ce095f3b99ab1a2cc81  90-cleanup.sh
91ff2b1880439c97ccdc49554c5ed8901b89ef250c8ac5fffe52811c68abac49  99-img-check.sh
SUMS
for item in "$root/config/server.env" "$root/control" /etc/speakeasy-self-host/{configured,cloud-init.env} /etc/letsencrypt/accounts; do
  [[ ! -e $item ]] || { echo "Unexpected provisioned state at $item" >&2; exit 1; }
done
[[ ! -e /etc/systemd/system/speakeasy-self-host.service ]]
[[ -d $data ]]
[[ -z $(find "$data" -mindepth 1 -print -quit) ]]
[[ $(stat -c '%U:%G:%a' "$root/bin/do-first-boot-wizard.sh") == root:root:755 ]]
[[ $(stat -c '%U:%G:%a' /etc/speakeasy-self-host) == root:root:700 ]]
[[ -s /var/lib/digitalocean/application.info && -x /etc/update-motd.d/99-one-click ]]
systemctl is-enabled speakeasy-cloud-setup.service
[[ -f /etc/sysctl.d/99-webrtc-tuning.conf ]]
rm -f /etc/ssl/private/ssl-cert-snakeoil.key /etc/ssl/certs/ssl-cert-snakeoil.pem
bash ./90-cleanup.sh
cloud-init clean --logs --seed --machine-id --configs network
rm -f /var/lib/systemd/random-seed
find /root /home -type f \( -path '*/.ssh/*' -o -name '.*history' \) -delete
find /tmp /var/tmp -mindepth 1 -delete
bash ./99-img-check.sh | tee "$check/validation.log"
if grep -Fq '[FAIL]' "$check/validation.log"; then exit 1; fi
[[ -z $(find /etc/ssh -name 'ssh_host_*key*' -print -quit) ]]
sync
