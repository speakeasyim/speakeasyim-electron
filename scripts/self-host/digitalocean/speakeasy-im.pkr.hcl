packer {
  required_version = ">= 1.11.0"
  required_plugins {
    digitalocean = {
      source  = "github.com/digitalocean/digitalocean"
      version = "= 1.4.2"
    }
  }
}

variable "region" {
  type    = string
  default = "nyc3"
}

locals {
  root    = abspath("${path.root}/../../..")
  version = jsondecode(file("${local.root}/package.json")).version
  deb     = "speakeasy-self-host_${local.version}_amd64.deb"
}

source "digitalocean" "speakeasy" {
  image         = "ubuntu-24-04-x64"
  region        = var.region
  size          = "s-1vcpu-1gb"
  ssh_username  = "root"
  droplet_agent = false
  snapshot_name = "speakeasy-im-${local.version}-${formatdate("YYYYMMDD-hhmmss", timestamp())}"
}

build {
  sources = ["source.digitalocean.speakeasy"]

  provisioner "file" {
    source      = "${local.root}/dist/self-host-linux/${local.deb}"
    destination = "/var/tmp/${local.deb}"
  }

  provisioner "file" {
    source      = "${path.root}/scripts/do-first-boot-wizard.sh"
    destination = "/var/tmp/do-first-boot-wizard.sh"
  }

  provisioner "shell" {
    environment_vars = ["PACKAGE_FILE=/var/tmp/${local.deb}"]
    script           = "${path.root}/scripts/provision.sh"
  }

  provisioner "shell" {
    script     = "${path.root}/scripts/cleanup.sh"
    skip_clean = true
  }
}
