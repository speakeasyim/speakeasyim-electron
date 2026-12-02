# Speakeasy IM on DigitalOcean

The image stages the native amd64 server on Ubuntu 24.04. Each Droplet generates its own sign-in secret, administrator credentials, database and TLS key when configured.

## Build a Marketplace candidate

Use an amd64 Linux build host with the Node version in `.nvmrc`, the Linux self-host package build prerequisites, and Packer 1.11 or newer. Build from the repository root. If a release build of this checkout already produced the Debian package in `dist/self-host-linux`, start at `packer init`. [Build prerequisites](../../../docs/BUILD.md)

```bash
export SPEAKEASY_SELFHOST_NODE_ROOT="$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")"
npm run build:self-host:linux -- --skip-docker
image=scripts/self-host/digitalocean
packer init "$image"
packer fmt -check "$image"
read -rsp 'DigitalOcean API token: ' DIGITALOCEAN_TOKEN
echo
export DIGITALOCEAN_TOKEN
packer validate "$image"
packer build "$image"
unset DIGITALOCEAN_TOKEN
```

Use a vendor-team token that can create and delete build Droplets and temporary SSH keys and create snapshots. Packer uploads the package matching `package.json`, provisions a Basic 1 vCPU / 1 GiB Droplet in `nyc3`, runs the pinned DigitalOcean cleanup and image checker, and prints the snapshot ID. To build elsewhere add `-var 'region=fra1'` to both validation and build commands. A target Droplet needs a disk at least as large as the snapshot's minimum disk size. Keep the build output for review. Build Droplet time and snapshot storage are billable.

## Configure a Droplet

Create a Droplet from the snapshot and add an SSH key. Connect with `ssh root@DROPLET_IPV4`. The wizard displays the public IPv4 first. Use one of these DNS setups.

- **DigitalOcean DNS**. Add your zone in Networking → Domains and delegate it to DigitalOcean at your registrar. Supply a one-time token at the hidden SSH prompt. Setup finds the most specific hosted zone, sets the hostname's A record to the Droplet IPv4 with a 300-second TTL, and removes AAAA records at that hostname. If the hostname already has multiple A records, choose a single address record before setup. HTTP-01 uses inbound TCP 80 for issuance and renewal. You can revoke the token after setup.
- **External DNS**. Create an A record pointing to the displayed IPv4 and remove AAAA records for this IPv4-only HTTP-01 setup. Set Cloudflare to **DNS Only (gray cloud)** so clients can connect directly for WebRTC. Press Enter at the wizard's DNS check to retry while the change propagates.
- **Free hostname**. A deSEC account with a free `*.dedyn.io` name can point it at the Droplet. Check registration availability if you need an account. Avoid the shared issuance limits on `nip.io` and `sslip.io`.

Create the DNS token with the **domain:read** and **domain:update** scopes. DigitalOcean accepts the update scope for creating, updating and deleting individual records. Use a separate token for image builds. [DigitalOcean domain record API](https://docs.digitalocean.com/reference/api/digitalocean/#tag/Domain-Records)

For unattended installation, provide the following Droplet user data. Replace the example hostname, email and token. Omit the token when DNS is already configured. Cloud-init and the metadata service can retain the original user data. Use the SSH prompt for credentials that must stay out of those copies.

```yaml
#cloud-config
write_files:
  - path: /etc/speakeasy-self-host/cloud-init.env
    owner: root:root
    permissions: '0600'
    content: |
      DOMAIN=chat.example.org
      CERTBOT_EMAIL=admin@example.org
      SCREEN_SHARE_MAX_BITRATE_BPS=8000000
      DO_DNS_TOKEN=REPLACE_WITH_SCOPED_TOKEN
```

The first-boot service reads literal key/value pairs after cloud-init finishes. With a token it updates DNS and polls the resolver for up to two minutes before requesting the certificate. If a cached record outlives the wait, retry the wizard after the old TTL expires. The one-time token stays out of `server.env`. The wizard removes `/etc/speakeasy-self-host/cloud-init.env` after writing the configured marker. SQLite defaults to `/var/lib/speakeasy-self-host/speakeasy.sqlite`. The SSH wizard suggests 8 Mbps. Omitting the cloud-init bitrate leaves the cap disabled.

**DNS-01 without inbound port 80**. Add `TLS_CHALLENGE=dns-01` alongside `DO_DNS_TOKEN` in user data. For the native installer, pass `--tls-challenge=dns-01 --dns-provider=digitalocean --do-dns-token-file=/root/do-dns.token` along with the domain, email and public IPv4. Setup saves the scoped token in `/opt/speakeasy-self-host/control/digitalocean-dns.token` with root ownership and mode 0600. Certbot's manual hooks use this file on renewal to publish and remove the matching challenge TXT value. Keep the token valid and remove your input file when finished. With the default HTTP-01, `--do-dns-token-file` only supplies the one-time setup token.

### DigitalOcean Managed PostgreSQL

Place the Droplet and cluster in the same region and VPC. Add the Droplet as a trusted source on the cluster. From the cluster's Connection Details, select **Private network**, copy the URI with its hostname, port and database, and download the cluster CA certificate. The image includes PGDG's PostgreSQL 18 client for migration snapshots. Store the public CA where the service account can read it.

```bash
sudo install -d -m 0755 /usr/local/share/speakeasy
sudo install -m 0644 ca-certificate.crt /usr/local/share/speakeasy/postgres-ca.crt
```

Enter the private URI and CA path at the SSH prompts, or provision the CA before first boot and add the following to the cloud-init environment file. Percent-encode reserved characters in the username and password. TLS verifies the server hostname and chain for both the application and its migration backups.

```dotenv
DATABASE_URL=postgresql://USER:PASSWORD@PRIVATE_CLUSTER_HOST:25060/DATABASE?sslmode=require
PG_SSLROOTCERT=/usr/local/share/speakeasy/postgres-ca.crt
```

Setup verifies HTTPS at `/health`. Open `https://YOUR_DOMAIN` in a browser, sign in with the credentials in `/var/lib/speakeasy-self-host/first-admin.txt`, and change the temporary password before connecting the desktop client. An existing PostgreSQL database retains its administrators. If setup fails, inspect `journalctl -u speakeasy-cloud-setup -u speakeasy-self-host`, correct the reported problem, and run `/opt/speakeasy-self-host/bin/do-first-boot-wizard.sh` as root. Successful setup disarms the login and cloud-init hooks.

For another static-IP Linux host with the native package installed, use `sudo /opt/speakeasy-self-host/install.sh --mode=cloud --domain=YOUR_DOMAIN --email=YOUR_EMAIL --public-ip=YOUR_IPV4 --start-service=yes --yes`. It accepts the same `--env-file=/path/to/file` and optional `--screen-share-bitrate-cap=8000000`. The DNS preflight compares every A answer with the supplied address or the host's interfaces. `--skip-dns-check` skips this local check. The ACME authority still validates the domain.

## Firewall

Apply these inbound rules to both UFW and any DigitalOcean Cloud Firewall attached to the Droplet. Allow outbound traffic for DNS, ACME and security updates.

| Inbound port | Protocol | Sources | Purpose |
| --- | --- | --- | --- |
| 22 | TCP | Operator addresses | SSH setup and maintenance |
| 80 | TCP | Internet | Let's Encrypt standalone challenges |
| 443 | TCP | Clients | HTTPS, WebSocket signaling and admin |
| 44444–44459 | UDP and TCP | Clients | WebRTC media, one port per worker |

Tag the Droplet `speakeasy`. Run this from your workstation with an authenticated `doctl` and enter the public CIDR you use for SSH. For DNS-01, omit the port 80 rule.

```bash
read -rp 'Operator SSH CIDR (your public IPv4/32): ' ssh_cidr
doctl compute firewall create --name speakeasy --tag-names speakeasy \
  --inbound-rules "protocol:tcp,ports:22,address:${ssh_cidr:?} protocol:tcp,ports:80,address:0.0.0.0/0 protocol:tcp,ports:443,address:0.0.0.0/0 protocol:tcp,ports:44444-44459,address:0.0.0.0/0 protocol:udp,ports:44444-44459,address:0.0.0.0/0" \
  --outbound-rules "protocol:tcp,ports:all,address:0.0.0.0/0,address:::/0 protocol:udp,ports:all,address:0.0.0.0/0,address:::/0 protocol:icmp,address:0.0.0.0/0,address:::/0"
```

Setup assigns one worker per two vCPUs, rounded down, with a minimum of one. For more than 32 vCPUs, the wizard extends UFW through `44443 + worker count`. Extend the Cloud Firewall to the same end port. After resizing a configured Droplet, rerun the native cloud installer to recalculate workers and adjust both firewalls.

**Reserved IP and WebRTC**. The wizard uses the Droplet's primary public IPv4 for DNS and the advertised media address. With a Reserved IP, incoming media can reach the reserved address while outgoing UDP uses the primary address. This asymmetric routing can break ICE or produce one-way media even when HTTPS works. Use the primary IPv4, or configure outbound routing for the Reserved IP, supply it as `--public-ip`, and verify two-way media from outside the VPC.

## Sizing and transfer

These Basic Droplet tiers are starting points. Measure CPU, packet loss and outbound transfer with the group's actual codecs and simultaneous viewers. The SFU forwards a copy to each subscriber. A sustained 1 Mbps stream to one viewer uses about 0.45 GB per hour before overhead. Incoming transfer is free. Included outbound transfer accrues with Droplet uptime and is pooled across the team's Droplets. Additional outbound transfer currently costs $0.01 per GiB. [Droplet pricing](https://www.digitalocean.com/pricing/droplets) · [Transfer billing](https://docs.digitalocean.com/products/droplets/details/pricing/)

| Monthly Basic tier | vCPU / RAM | Included outbound per full month | Example use | Initial screen-share cap |
| --- | --- | --- | --- | --- |
| $12 | 1 / 2 GiB | 2,000 GiB | Voice-first group, occasional screen share | 4–8 Mbps |
| $18 | 2 / 2 GiB | 3,000 GiB | Small 1080p60 room | 8–12 Mbps |
| $24 | 2 / 4 GiB | 4,000 GiB | More concurrent viewers, occasional 4K60 | 15–25 Mbps |
| $48 | 4 / 8 GiB | 5,000 GiB | Frequent high-resolution sharing | 25–50 Mbps |

| Stream example | Assumed sender bitrate | Outbound per viewer-hour |
| --- | --- | --- |
| Voice, one active speaker | 64 kbps | 0.029 GB |
| 1080p60 | 8 Mbps | 3.6 GB |
| 4K60 | 25 Mbps | 11.25 GB |
| 4K120 | 50 Mbps | 22.5 GB |

One 4K120 sender with four viewers for two hours each day uses about 5.4 TB in 30 days before overhead. Compare that with the plan allowance and current overage rate. A cap bounds each screen share. Multiple senders, viewers, camera streams and retransmissions all contribute to the bill.

Enable DigitalOcean Monitoring (`do-agent`) on the Droplet. Configure RAM and filesystem usage alerts in Monitoring and send notifications to the operator. Leave enough free disk space for migration snapshots and database growth.

## Certificates, backups and upgrades

- Check `systemctl list-timers speakeasy-cert-renew.timer` and `journalctl -u speakeasy-cert-renew.service`. The timer checks twice daily and catches up after downtime. The deploy hook publishes a matching PEM pair readable by the service group and reloads TLS on the running server. Exercise ACME staging on a test Droplet with the command below.
- Back up `/var/lib/speakeasy-self-host`, `/opt/speakeasy-self-host/config`, `/opt/speakeasy-self-host/control` and `/etc/speakeasy-self-host` together. Stop the app before a filesystem copy of SQLite so the database and its journal are consistent. Include a matching PostgreSQL backup for an external database. Encrypt off-host backups and test a restore on an isolated Droplet. The sign-in secret and instance identity are needed for existing accounts.
- Install a verified newer native package with `sudo apt-get install ./speakeasy-self-host_VERSION_amd64.deb`. The configured package runs its migration preflight and restarts the enabled service. Check `/health`, sign in with an existing account, and verify an existing room and its history. Ubuntu unattended upgrades handle OS security updates. Keep the PostgreSQL client tools compatible with the database server for migration backups. [Migration backups and restore](../../../docs/BUILD.md)

```bash
sudo certbot renew --dry-run \
  --config-dir /opt/speakeasy-self-host/control/certs \
  --work-dir /opt/speakeasy-self-host/control/certbot-work \
  --logs-dir /opt/speakeasy-self-host/control/certbot-logs
```

### Off-Droplet backups to Spaces

Create a private Space and scope a Spaces access key to that bucket. On the Droplet install `restic`, export the Spaces credentials as `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in a root shell, and store the restic password in a root-only file. Keep a separate recovery copy of the password. Substitute the Space name and region below. Run `restic init` once per repository.

```bash
export RESTIC_REPOSITORY=s3:https://nyc3.digitaloceanspaces.com/YOUR_SPACE/speakeasy
export RESTIC_PASSWORD_FILE=/root/restic-password
restic init
(
  set -e
  systemctl stop speakeasy-self-host
  trap 'systemctl start speakeasy-self-host' EXIT
  restic backup /var/lib/speakeasy-self-host /opt/speakeasy-self-host/config \
    /opt/speakeasy-self-host/control /etc/speakeasy-self-host
)
restic check
```

For PostgreSQL, take a matching `pg_dump --format=custom` while the app is stopped and include the dump and cluster CA in the backup. Schedule recurring backups, run `restic snapshots`, and test `restic restore latest --target /srv/restore-test` on an isolated host. An existing `rclone` Spaces remote can also carry an encrypted restic repository using `RESTIC_REPOSITORY=rclone:spaces:YOUR_SPACE/speakeasy`.

## Vendor Portal submission

- Confirm the vendor has distribution and trademark rights. Select BYOL and link the shipped license and third-party notices. The source-available license permits up to 50 active users across an organization's production instances in a rolling 30-day window. Larger deployments need a commercial license, subject to the license's grace period. Publishing the image or offering a managed service requires appropriate rights from the licensor. [License](../../../LICENSE) · [Third-party notices](../../../THIRD_PARTY_NOTICES.md)
- Record the snapshot ID, application and OS versions, build date, region and validator output. Review every warning. The submitted snapshot must be the clean Packer output. Keep configured test Droplets separate.
- Launch two fresh Droplets from that snapshot. Test SSH setup on one and user-data setup on the other. Verify distinct host keys and sign-in secrets, a valid HTTPS chain, admin password change, voice and screen sharing across external networks, renewal dry-run, reboot, and persistence through an upgrade. Destroy test Droplets after collecting results.
- In the Vendor Portal select the snapshot and BYOL plan. Supply the product description, logo, supported version and architectures, recommended plan, firewall rules, getting-started instructions, support URL, license URL and changelog. Submit for DigitalOcean review and retain the approved snapshot until its replacement is verified. [Vendor Portal](https://cloud.digitalocean.com/vendorportal) · [DigitalOcean image requirements](https://github.com/digitalocean/marketplace-partners)

After Marketplace approval, use the published image slug in the 1-Click referral link `https://cloud.digitalocean.com/droplets/new?image=<slug>&refcode=<referral-code>`. Verify that it opens the approved image before publishing it.
