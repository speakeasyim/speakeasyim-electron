# Development setup

Use a Git checkout on an x86-64 Linux filesystem. On Windows, the native build wrappers run under WSL2 with Windows interop. Use the Node version in .nvmrc and npm bundled with that version. On Ubuntu, install Clang and LLVM 19, cmake, ninja-build, make, pkg-config, Python 3 with pip and venv, git, patch, curl, unzip, xz-utils, libssl-dev, libx11-dev, libudev-dev, libgstreamer1.0-dev and libgstreamer-plugins-base1.0-dev. Electron also needs GTK 3, NSS and ALSA.

```sh
nvm install
nvm use
export CC=clang-19 CXX=clang++-19
npm ci
npm --prefix mediasoupServer ci
npm --prefix mediasoup-bundle ci
npm --prefix qrcode-bundle ci
npm --prefix mediasoup-bundle run build
npm --prefix qrcode-bundle run build
```

The server install builds the patched mediasoup worker and runs its bundled regression checks. To configure a server, copy mediasoupServer/.env.example to mediasoupServer/.env, supply the database settings, public origin, reachable media address and TLS configuration, and generate a fresh BETTER_AUTH_SECRET. Run `npm --prefix mediasoupServer run migrate` and `npm --prefix mediasoupServer start`. Start the desktop client with `npm run dev` after preparing its Electron runtime as described in the [build guide](docs/BUILD.md).

Run `npm run notices -- --check` after installing the four npm projects and fetching the pinned Rust crates. Regenerate the notices with `npm run notices` when a shipped dependency changes.
