import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const componentsPath = path.join(repoRoot, 'scripts', 'release', 'third-party-components.json');
const noticesPath = path.join(repoRoot, 'THIRD_PARTY_NOTICES.md');
const SHIPPED_PLATFORMS = Object.freeze([['win32', 'x64'], ['linux', 'x64']]);
const LICENSE_FILE_PATTERN = /^(un)?licen[cs]e|^copying|^notice|^copyright/iu;

export const NPM_GROUPS = Object.freeze([
  { id: 'client', label: 'Desktop client (Windows and Linux)', dir: '.' },
  { id: 'server', label: 'Server (self-host Windows and Linux packages, Docker image)', dir: 'mediasoupServer' },
  { id: 'web-mediasoup-client', label: 'Web bundle js/mediasoup/mediasoupclient.js (client and server)', dir: 'mediasoup-bundle', root: 'mediasoup-client' },
  { id: 'web-qrcode', label: 'Web bundle js/auth/vendor/qrcode.js (client and server)', dir: 'qrcode-bundle', root: 'qrcode' }
]);

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function platformAllowed(entry) {
  return SHIPPED_PLATFORMS.some(([os, cpu]) => matchesList(entry.os, os) && matchesList(entry.cpu, cpu))
    && !(Array.isArray(entry.libc) && entry.libc.every((libc) => libc === 'musl'));
}

function matchesList(list, value) {
  if (!Array.isArray(list) || list.length === 0) return true;
  const negated = list.filter((item) => item.startsWith('!')).map((item) => item.slice(1));
  if (negated.includes(value)) return false;
  const positive = list.filter((item) => !item.startsWith('!'));
  return positive.length === 0 || positive.includes(value);
}

function resolveLockDependency(packages, fromKey, name) {
  let base = fromKey;
  for (;;) {
    const candidate = base ? base + '/node_modules/' + name : 'node_modules/' + name;
    if (packages[candidate]) return candidate;
    if (!base) return null;
    const index = base.lastIndexOf('/node_modules/');
    base = index === -1 ? '' : base.slice(0, index);
  }
}

function lockClosure(packages, rootKey) {
  const seen = new Set([rootKey]);
  const queue = [rootKey];
  while (queue.length > 0) {
    const key = queue.shift();
    const entry = packages[key];
    const names = [...Object.keys(entry.dependencies || {}), ...Object.keys(entry.optionalDependencies || {})];
    for (const name of names) {
      const resolved = resolveLockDependency(packages, key, name);
      if (resolved === null) {
        if (Object.hasOwn(entry.optionalDependencies || {}, name)) continue;
        throw new Error('lockfile cannot resolve ' + name + ' from ' + (key || '<root>'));
      }
      if (!seen.has(resolved)) {
        seen.add(resolved);
        queue.push(resolved);
      }
    }
  }
  return seen;
}

export function collectNpmGroup(group) {
  const groupDir = path.join(repoRoot, group.dir);
  const lock = readJson(path.join(groupDir, 'package-lock.json'));
  const packages = lock.packages;
  const keys = group.root
    ? [...lockClosure(packages, 'node_modules/' + group.root)]
    : [...lockClosure(packages, '')].filter((key) => key !== '' && !packages[key].dev);
  return keys
    .filter((key) => !packages[key].link && platformAllowed(packages[key]))
    .map((key) => {
      const entry = packages[key];
      const name = entry.name || key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
      return {
        ecosystem: 'npm',
        name,
        version: entry.version,
        license: entry.license || null,
        source: 'https://www.npmjs.com/package/' + name + '/v/' + entry.version,
        installedDir: path.join(groupDir, key),
        shipsIn: group.id
      };
    });
}

function cargoCrates() {
  const crateDir = path.join(repoRoot, 'native', 'e2ee_mls');
  const metadata = JSON.parse(execFileSync('cargo', [
    'metadata', '--format-version', '1', '--locked', '--offline',
    '--filter-platform', 'wasm32-unknown-unknown', '--no-default-features', '--features', 'wasm'
  ], { cwd: crateDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  const packagesById = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const isProcMacro = (pkg) => pkg.targets.some((target) => target.kind.includes('proc-macro'));
  const seen = new Set([metadata.resolve.root]);
  const queue = [metadata.resolve.root];
  while (queue.length > 0) {
    const id = queue.shift();
    for (const dep of nodes.get(id).deps) {
      if (!dep.dep_kinds.some((kind) => kind.kind === null)) continue;
      if (seen.has(dep.pkg) || isProcMacro(packagesById.get(dep.pkg))) continue;
      seen.add(dep.pkg);
      queue.push(dep.pkg);
    }
  }
  seen.delete(metadata.resolve.root);
  return [...seen].map((id) => packagesById.get(id)).map((pkg) => ({
    ecosystem: 'cargo',
    name: pkg.name,
    version: pkg.version,
    license: pkg.license || null,
    source: pkg.source && pkg.source.startsWith('registry+') ? 'https://crates.io/crates/' + pkg.name + '/' + pkg.version : 'vendored: ' + path.relative(repoRoot, path.dirname(pkg.manifest_path)),
    installedDir: path.dirname(pkg.manifest_path),
    shipsIn: 'e2ee-wasm'
  }));
}

function licenseFilesIn(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && LICENSE_FILE_PATTERN.test(entry.name))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

export function spdxIds(expression) {
  return [...new Set(String(expression).replace(/[()]/gu, ' ').split(/\s+(?:AND|OR|WITH)\s+|\s+|\//u).map((token) => token.trim()).filter((token) => token && !['AND', 'OR', 'WITH'].includes(token)))];
}

function spdxFallbackFiles(component, config) {
  const files = [];
  for (const id of spdxIds(component.license)) {
    const file = config.spdxTexts[id];
    if (!file) throw new Error('no license file for ' + component.ecosystem + ' ' + component.name + '@' + component.version + ' and no SPDX text for ' + id);
    files.push(...[].concat(file).map((entry) => path.join(repoRoot, entry)));
  }
  return files;
}

function normalizeText(text) {
  return text.replace(/\r\n?/gu, '\n').replace(/[ \t]+$/gmu, '').trim() + '\n';
}

function attachTexts(component, config) {
  const override = config.licenseOverrides[component.ecosystem + ':' + component.name + '@' + component.version];
  if (override) {
    return { ...component, license: override.license, licenseFiles: override.files.map((file) => path.join(repoRoot, file)), textOrigin: 'override: ' + override.reason };
  }
  if (!component.license) throw new Error(component.ecosystem + ' ' + component.name + '@' + component.version + ' declares no license and has no override');
  const own = licenseFilesIn(component.installedDir);
  if (own.length > 0) return { ...component, licenseFiles: own, textOrigin: 'package' };
  return { ...component, licenseFiles: spdxFallbackFiles(component, config), textOrigin: 'spdx' };
}

function assertAllowed(component, allowList) {
  const ids = spdxIds(component.license);
  const disallowed = ids.filter((id) => !allowList.includes(id));
  if (disallowed.length > 0) {
    throw new Error(component.name + '@' + component.version + ' license ' + component.license + ' uses ' + disallowed.join(', ') + ', which is not on the allow-list in scripts/release/third-party-components.json');
  }
}

function mergeComponents(components) {
  const merged = new Map();
  for (const component of components) {
    const key = component.ecosystem + ':' + component.name + '@' + component.version;
    const existing = merged.get(key);
    if (existing) {
      existing.shipsIn = [...new Set([...existing.shipsIn, ...component.shipsIn])].sort();
      continue;
    }
    merged.set(key, { ...component, shipsIn: [...component.shipsIn].sort() });
  }
  return [...merged.values()].sort((a, b) => (a.ecosystem + a.name + a.version).localeCompare(b.ecosystem + b.name + b.version));
}

function fence(text) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/gu)].map((match) => match[0].length));
  return '`'.repeat(longest + 1);
}

function escapeCell(value) {
  return String(value).replace(/\|/gu, '\\|').replace(/\n/gu, ' ');
}

function renderNotices(components, config, groups) {
  const textIndex = new Map();
  const texts = [];
  for (const component of components) {
    component.textRefs = component.licenseFiles.map((file) => {
      const text = normalizeText(fs.readFileSync(file, 'utf8'));
      const digest = crypto.createHash('sha256').update(text).digest('hex');
      if (!textIndex.has(digest)) {
        textIndex.set(digest, texts.length + 1);
        texts.push({ text, users: [] });
      }
      const number = textIndex.get(digest);
      texts[number - 1].users.push(component.name + ' ' + component.version);
      return number;
    });
  }
  const lines = [];
  lines.push('# Third-Party Notices', '');
  lines.push('Speakeasy is licensed under the Speakeasy Source-Available License, Version 1.0 (see the LICENSE file). It includes the third-party components listed below, each under its own license. The full text of every license follows the component tables; where a component ships its own license file, that file is reproduced exactly as published.', '');
  lines.push('This file is generated by ' + '`node scripts/release/third-party-notices.mjs`' + ' from the npm lockfiles, Cargo metadata and the curated manifest ' + '`scripts/release/third-party-components.json`' + '. Do not edit it by hand.', '');
  lines.push('Electron and Chromium: the desktop client ships Electron unmodified. Electron\'s license is reproduced below, and the licenses of Chromium and every component Chromium includes (among them FFmpeg, shipped as the replaceable shared library ffmpeg.dll or libffmpeg.so) are in ' + '`LICENSES.chromium.html`' + ', installed next to the Speakeasy executable.', '');
  lines.push('## Where each component ships', '');
  for (const [id, label] of Object.entries(groups)) lines.push('- ' + '`' + id + '`' + ': ' + label);
  lines.push('');
  const sections = [
    ['Native, vendored and bundled components', components.filter((c) => c.ecosystem === 'curated')],
    ['Rust crates compiled into the E2EE WebAssembly module', components.filter((c) => c.ecosystem === 'cargo')],
    ['npm packages', components.filter((c) => c.ecosystem === 'npm')]
  ];
  for (const [title, rows] of sections) {
    lines.push('## ' + title, '');
    lines.push('| Component | Version | License | Ships in | Source | License text |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const c of rows) {
      const name = c.description ? c.name + ' (' + c.description + ')' : c.name;
      lines.push('| ' + [escapeCell(name), escapeCell(c.version), escapeCell(c.license), c.shipsIn.join(', '), escapeCell(c.source), c.textRefs.map((n) => '[' + n + '](#license-text-' + n + ')').join(', ')].join(' | ') + ' |');
    }
    lines.push('');
  }
  lines.push(...renderSourceListing(config.sourceListing));
  lines.push('## License texts', '');
  texts.forEach((entry, index) => {
    const number = index + 1;
    lines.push('<a id="license-text-' + number + '"></a>', '');
    lines.push('### License text ' + number, '');
    lines.push('Used by: ' + [...new Set(entry.users)].join(', '), '');
    const marks = fence(entry.text);
    lines.push(marks + 'text', entry.text.trimEnd(), marks, '');
  });
  return lines.join('\n');
}

function snapshotUrl(source, version) {
  return 'https://snapshot.debian.org/package/' + encodeURIComponent(source) + '/' + encodeURIComponent(version) + '/';
}

function renderSourceListing(sourceListing) {
  if (!sourceListing || !Array.isArray(sourceListing.components) || !Array.isArray(sourceListing.docker?.packages) || !sourceListing.natives || !sourceListing.snap) {
    throw new Error('scripts/release/third-party-components.json sourceListing needs components, natives, docker.packages and snap');
  }
  const lines = ['## Source code for LGPL, GPL and MPL components', ''];
  lines.push('The components below are distributed in object-code form under the GNU Lesser General Public License, the GNU General Public License or the Mozilla Public License. Each is unmodified; the link gives the source of the version we distribute.', '');
  lines.push('### Server and desktop libraries', '');
  lines.push('| Component | Version | License | Distributed in | Source |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const c of sourceListing.components) lines.push('| ' + [c.name, c.version, c.license, c.distributedIn, c.source].map(escapeCell).join(' | ') + ' |');
  lines.push('', '### Speakeasy native binaries', '', sourceListing.natives, '');
  lines.push('### Debian packages in the Docker image', '', sourceListing.docker.summary, '');
  lines.push('| Source package | Version | Licenses found in its copyright file | Binary packages | Source |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const p of sourceListing.docker.packages) lines.push('| ' + [p.source, p.version, p.licenses, p.binaries, snapshotUrl(p.source, p.version)].map(escapeCell).join(' | ') + ' |');
  lines.push('', '### Ubuntu packages in the self-host snap', '', sourceListing.snap, '');
  return lines;
}

function curatedComponents(config) {
  return config.components.map((component) => ({
    ecosystem: 'curated',
    name: component.name,
    description: component.description,
    version: component.version,
    license: component.license,
    source: component.source,
    shipsIn: component.shipsIn,
    licenseFiles: component.licenseFiles.map((file) => resolveCuratedFile(file)),
    textOrigin: 'curated'
  }));
}

function resolveCuratedFile(file) {
  if (file === '$NODE_LICENSE') {
    const nodeRoot = path.dirname(path.dirname(process.execPath));
    const expected = 'v' + fs.readFileSync(path.join(repoRoot, '.nvmrc'), 'utf8').trim().replace(/^v/u, '');
    if (process.version !== expected) throw new Error('run with Node ' + expected + ' so the bundled Node.js LICENSE matches; this is ' + process.version);
    return path.join(nodeRoot, 'LICENSE');
  }
  const resolved = path.join(repoRoot, file);
  if (!fs.existsSync(resolved)) throw new Error('curated license file is missing: ' + file);
  return resolved;
}

export function generateNotices() {
  const config = readJson(componentsPath);
  const groups = { ...config.shipTargets };
  for (const group of NPM_GROUPS) groups[group.id] = group.label;
  const discovered = [...NPM_GROUPS.flatMap(collectNpmGroup), ...cargoCrates()]
    .map((component) => ({ ...component, shipsIn: [component.shipsIn] }));
  const errors = [];
  const components = mergeComponents([...curatedComponents(config), ...discovered]).map((component) => {
    try {
      const withTexts = component.ecosystem === 'curated' ? component : attachTexts(component, config);
      assertAllowed(withTexts, config.allowedLicenses);
      for (const id of withTexts.shipsIn) if (!groups[id]) throw new Error(withTexts.name + ' ships in unknown target ' + id);
      return withTexts;
    } catch (error) {
      errors.push(error.message);
      return null;
    }
  });
  if (errors.length > 0) throw new Error('third-party notices cannot be generated:\n' + errors.join('\n'));
  return renderNotices(components, config, groups);
}

function main() {
  const check = process.argv.includes('--check');
  const notices = generateNotices();
  if (check) {
    const current = fs.existsSync(noticesPath) ? fs.readFileSync(noticesPath, 'utf8') : '';
    if (current !== notices) {
      console.error('THIRD_PARTY_NOTICES.md is stale; run node scripts/release/third-party-notices.mjs');
      process.exit(1);
    }
    console.log('THIRD_PARTY_NOTICES.md is current');
    return;
  }
  fs.writeFileSync(noticesPath, notices);
  console.log('wrote ' + path.relative(repoRoot, noticesPath));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
