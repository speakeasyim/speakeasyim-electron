#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const manifestPath = path.join(__dirname, 'linux-media-deps.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

const GROUPS = Object.freeze({
  'runtime-required': 'runtimeRequired',
  'runtime-optional-hardware': 'runtimeOptionalHardware',
  'build-required': 'buildRequired',
  'excluded-by-policy': 'excludedByPolicy'
});

function printList(name, values) {
  if (!Array.isArray(values)) {
    throw new Error(`Unknown Linux media dependency list: ${name}`);
  }
  process.stdout.write(`${values.join(', ')}\n`);
}

function readGroupList(groupName, distro) {
  const groupKey = GROUPS[groupName];
  if (!groupKey) {
    throw new Error(`Unknown Linux media dependency group: ${groupName}`);
  }
  const group = manifest[groupKey];
  if (!group || typeof group !== 'object') {
    throw new Error(`Linux media dependency group is missing: ${groupKey}`);
  }
  return group[distro];
}

function printInstallCommand(distro, groupName = 'runtime-required') {
  const packages = readGroupList(groupName, distro);
  if (!Array.isArray(packages)) {
    throw new Error(`Group ${groupName} does not define ${distro} packages`);
  }
  const prefix = distro === 'apt' ? 'sudo apt install' : 'sudo dnf install';
  process.stdout.write(`${prefix} ${packages.join(' ')}\n`);
}

const target = process.argv[2];
if (target === 'apt') {
  printList('runtimeRequired.apt', manifest.runtimeRequired.apt);
} else if (target === 'apt-dev') {
  printList('buildRequired.apt', manifest.buildRequired.apt);
} else if (target === 'rpm') {
  printList('runtimeRequired.rpm', manifest.runtimeRequired.rpm);
} else if (target === 'rpm-dev') {
  printList('buildRequired.rpm', manifest.buildRequired.rpm);
} else if (target === 'apt-install') {
  printInstallCommand('apt', process.argv[3]);
} else if (target === 'rpm-install') {
  printInstallCommand('rpm', process.argv[3]);
} else if (target === 'json') {
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
} else {
  process.stderr.write('Usage: node scripts/linux-media-deps.js <apt|apt-dev|rpm|rpm-dev|apt-install [group]|rpm-install [group]|json>\n');
  process.exit(1);
}
