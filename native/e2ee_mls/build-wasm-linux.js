#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const scriptDir = __dirname;
const repoRoot = path.resolve(scriptDir, '..', '..');
const outDir = path.join(repoRoot, 'js', 'e2ee', 'wasm');
const serverOutDir = path.join(repoRoot, 'mediasoupServer', 'lib', 'e2ee', 'wasm');
function inheritedRustFlags(env) {
  if (env.CARGO_ENCODED_RUSTFLAGS !== undefined) return env.CARGO_ENCODED_RUSTFLAGS === '' ? [] : env.CARGO_ENCODED_RUSTFLAGS.split('\x1f');
  return (env.RUSTFLAGS ?? '').split(/\s+/u).filter(Boolean);
}
const rust = (args) => require('child_process').execFileSync('rustc', args, {cwd: scriptDir, encoding: 'utf8'}).trim();
const revision = /^commit-hash: (.+)$/m.exec(rust(['-vV']))[1];
const remapPaths = [
  [os.homedir(), 'user'], [repoRoot, '.'],
  [process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'), 'cargo'],
  [rust(['--print', 'sysroot']), 'rust'], ['/rustc/' + revision, 'rust']
].map(([source, target]) => '--remap-path-prefix=' + source + '=' + target);
const childEnv = { ...process.env, 'RUSTUP_AUTO_INSTALL': '0', CARGO_ENCODED_RUSTFLAGS: [...inheritedRustFlags(process.env), ...remapPaths].join('\x1f') };
delete childEnv.RUSTFLAGS;

function usage() {
  console.log('Usage: node native/e2ee_mls/build-wasm-linux.js [check|build]');
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || scriptDir,
    env: options.env || childEnv,
    encoding: options.encoding,
    stdio: options.stdio || 'inherit',
    shell: false
  });

  if (result.error) {
    if (result.error.code === 'ENOENT') {
      throw new Error(`${command} is required on PATH to build E2EE MLS WASM bindings`);
    }
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with exit code ${result.status}`);
  }
  return result;
}

function capture(command, args) {
  return run(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).stdout.trim();
}

function assertPinnedToolchain() {
  const pins = [...fs.readFileSync(path.join(scriptDir, 'rust-toolchain.toml'), 'utf8').matchAll(/^channel = "(\d+\.\d+\.\d+)"$/gm)];
  if (pins.length !== 1) throw new Error('rust-toolchain.toml must pin one exact channel');
  const channel = pins[0][1];
  const release = /^release: (.+)$/m.exec(capture('rustc', ['-vV']))?.[1];
  if (release !== channel) throw new Error(`rustc ${release} does not match rust-toolchain.toml channel ${channel}`);
  const target = path.join(capture('rustc', ['--print', 'sysroot']), 'lib', 'rustlib', 'wasm32-unknown-unknown', 'lib');
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) throw new Error(`wasm32-unknown-unknown is not installed for rustc ${channel}; provision it with: rustup toolchain install ${channel} --profile minimal --target wasm32-unknown-unknown`);
}

function assertWasmBindgen() {
  const versions = [...fs.readFileSync(path.join(scriptDir, 'Cargo.lock'), 'utf8').matchAll(/\[\[package\]\]\nname = "wasm-bindgen"\nversion = "([^"]+)"/g)];
  if (versions.length !== 1) throw new Error('Cargo.lock must contain one wasm-bindgen package');
  const expected = versions[0][1];
  const found = /^wasm-bindgen (\S+)$/.exec(capture('wasm-bindgen', ['--version']))?.[1];
  if (found !== expected) throw new Error(`wasm-bindgen ${found} does not match Cargo.lock wasm-bindgen ${expected}`);
}

function runCargoWasm(subcommand, extraArgs = []) {
  run('cargo', [
    subcommand,
    '--manifest-path',
    path.join(scriptDir, 'Cargo.toml'),
    '--target',
    'wasm32-unknown-unknown',
    '--no-default-features',
    '--features',
    'wasm',
    '--frozen',
    ...extraArgs
  ]);
}

function rewriteServerDateSnippet() {
  const snippetsDir = path.join(serverOutDir, 'snippets');
  if (!fs.existsSync(snippetsDir)) {
    return;
  }

  const stack = [snippetsDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
        continue;
      }
      if (entry.name !== 'inline0.js' || !entryPath.includes(`${path.sep}mls-rs-core-`)) {
        continue;
      }
      const contents = fs.readFileSync(entryPath, 'utf8');
      if (!contents.includes('export function date_now')) {
        continue;
      }
      fs.writeFileSync(entryPath, [
        'function date_now() {',
        '  return Date.now();',
        '}',
        '',
        'module.exports.date_now = date_now;',
        ''
      ].join('\n'));
    }
  }
}

function buildBindgenOutput() {
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(serverOutDir, { recursive: true });

  const wasmInput = path.join(scriptDir, 'target', 'wasm32-unknown-unknown', 'release', 'speakeasy_e2ee_mls.wasm');
  if (!fs.existsSync(wasmInput)) {
    throw new Error(`WASM build output not found: ${wasmInput}`);
  }

  run('wasm-bindgen', [
    wasmInput,
    '--remove-name-section',
    '--remove-producers-section',
    '--target',
    'web',
    '--out-dir',
    outDir,
    '--out-name',
    'speakeasy_e2ee_mls'
  ]);
  run('wasm-bindgen', [
    wasmInput,
    '--remove-name-section',
    '--remove-producers-section',
    '--target',
    'nodejs',
    '--out-dir',
    serverOutDir,
    '--out-name',
    'speakeasy_e2ee_mls'
  ]);

  fs.writeFileSync(path.join(serverOutDir, 'package.json'), '{\n  "type": "commonjs"\n}\n');
  rewriteServerDateSnippet();
  for (const directory of [outDir, serverOutDir]) {
    const filename = path.join(directory, 'speakeasy_e2ee_mls_bg.wasm');
    run('wasm-strip', [filename]);
    // Precompiled standard-library diagnostics have fixed byte lengths in WASM data segments.
    const bytes = fs.readFileSync(filename);
    const text = bytes.toString('latin1');
    const normalized = text.replace(/\/rustc\/[a-f0-9]{40}\//g, value => 'rust/library/'.padEnd(value.length, '/'));
    fs.writeFileSync(filename, Buffer.from(normalized, 'latin1'));
    new WebAssembly.Module(fs.readFileSync(filename));
  }
}

function main() {
  const command = process.argv[2] || 'build';
  if (command === '--help' || command === '-h') {
    usage();
    return;
  }

  if (command === 'check') {
    assertPinnedToolchain();
    runCargoWasm('check');
    return;
  }

  if (command === 'build') {
    assertPinnedToolchain();
    assertWasmBindgen();
    runCargoWasm('build', ['--release']);
    buildBindgenOutput();
    return;
  }

  throw new Error(`Unsupported command: ${command}. Supported commands: check, build`);
}

try {
  main();
} catch (error) {
  console.error(`[e2ee-mls:wasm] ${error.message}`);
  process.exit(1);
}
