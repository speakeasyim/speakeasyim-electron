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

Create a Droplet from the snapshot, add an SSH key, and point the domain's A record at its public IPv4. Remove any stale AAAA record or make sure it reaches the same host on port 80. Connect with `ssh root@DROPLET_IPV4` and follow the prompts. DNS must resolve before Certbot can issue the certificate. Standalone HTTP-01 needs inbound port 80 for issuance and every renewal.

For unattended setup, supply this Droplet user data at creation. For automated deployments, point DNS at an address you control before setup runs, or retry after updating DNS. The file accepts literal key/value pairs. A PostgreSQL connection URL with a database name is optional. Use percent-encoding for reserved characters in credentials. Anyone able to retrieve user data or its cloud-init cache can read secrets included there. Enter the URL at the hidden SSH prompt if it should stay out of user data.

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
```

The first-boot service reads this file after cloud-init finishes. Add `DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/DATABASE` to use PostgreSQL. SQLite defaults to `/var/lib/speakeasy-self-host/speakeasy.sqlite`. Omitting the bitrate setting leaves the initial cap disabled. The SSH wizard recommends 8 Mbps. Later changes belong in the admin panel's screen-share settings.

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

Setup assigns one worker per two vCPUs, rounded down, with a minimum of one. For more than 32 vCPUs, the wizard extends UFW through `44443 + worker count`. Extend the Cloud Firewall to the same end port. After resizing a configured Droplet, rerun the native cloud installer to recalculate workers and adjust both firewalls.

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

## Vendor Portal submission

- Confirm the vendor has distribution and trademark rights. Select BYOL and link the shipped license and third-party notices. The source-available license permits up to 50 active users across an organization's production instances in a rolling 30-day window. Larger deployments need a commercial license, subject to the license's grace period. Publishing the image or offering a managed service requires appropriate rights from the licensor. [License](../../../LICENSE) · [Third-party notices](../../../THIRD_PARTY_NOTICES.md)
- Record the snapshot ID, application and OS versions, build date, region and validator output. Review every warning. The submitted snapshot must be the clean Packer output. Keep configured test Droplets separate.
- Launch two fresh Droplets from that snapshot. Test SSH setup on one and user-data setup on the other. Verify distinct host keys and sign-in secrets, a valid HTTPS chain, admin password change, voice and screen sharing across external networks, renewal dry-run, reboot, and persistence through an upgrade. Destroy test Droplets after collecting results.
- In the Vendor Portal select the snapshot and BYOL plan. Supply the product description, logo, supported version and architectures, recommended plan, firewall rules, getting-started instructions, support URL, license URL and changelog. Submit for DigitalOcean review and retain the approved snapshot until its replacement is verified. [Vendor Portal](https://cloud.digitalocean.com/vendorportal) · [DigitalOcean image requirements](https://github.com/digitalocean/marketplace-partners)
