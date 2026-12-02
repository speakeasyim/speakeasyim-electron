#!/usr/bin/env bash
set -euo pipefail

source_dir=${RENEWED_LINEAGE:?Certbot lineage is required}
target=${SPEAKEASY_TLS_DIRECTORY:?Serving certificate directory is required}
install -d -o root -g speakeasy -m 0750 "$target"
exec 9>"$target/.deploy.lock"
flock 9

if ! cmp -s "$source_dir/fullchain.pem" "$target/current/fullchain.pem" ||
   ! cmp -s "$source_dir/privkey.pem" "$target/current/privkey.pem"; then
  stage=$(mktemp -d "$target/pair.XXXXXXXX")
  discard_unpublished_pair() {
    if [[ ! $target/current -ef $stage ]]; then rm -rf -- "$stage"; fi
  }
  trap discard_unpublished_pair EXIT
  install -o root -g speakeasy -m 0640 "$source_dir/fullchain.pem" "$source_dir/privkey.pem" "$stage/"
  cert_key=$(openssl x509 -in "$stage/fullchain.pem" -pubkey -noout)
  private_key_public=$(openssl pkey -in "$stage/privkey.pem" -pubout)
  if [[ "$cert_key" != "$private_key_public" ]]; then
    echo "Renewed certificate and private key do not match." >&2
    exit 1
  fi
  chgrp speakeasy "$stage"
  chmod 0750 "$stage"
  previous=$(readlink "$target/current" || true)
  touch "$target/reload-pending"
  ln -s -- "${stage##*/}" "$stage/next"
  mv -Tf -- "$stage/next" "$target/current"
  trap - EXIT
  if [[ "$previous" =~ ^pair\.[a-zA-Z0-9]{8}$ ]]; then
    rm -rf -- "${target:?}/$previous"
  fi
fi

if [[ ${1:-} != --install && -f $target/reload-pending ]]; then
  systemctl try-reload-or-restart speakeasy-self-host.service
  rm -- "$target/reload-pending"
fi
