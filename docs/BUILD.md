# Building from source

Use the toolchain and dependency installs in [CONTRIBUTING.md](../CONTRIBUTING.md). Run the commands below from the repository root.

## Desktop client for Linux x64

Install rustup, then install the version in native/e2ee_mls/rust-toolchain.toml with its wasm32-unknown-unknown target. Use wasm-bindgen-cli 0.2.100 and WABT (wasm-strip).

```sh
rustup toolchain install 1.98.0 --profile minimal --target wasm32-unknown-unknown
cargo install --locked --version 0.2.100 wasm-bindgen-cli
cargo +1.98.0 fetch --locked --manifest-path native/e2ee_mls/Cargo.toml
npm run native:e2ee-wasm:linux
./scripts/prepare-electron.sh linux
npm --prefix native/linux_media ci
npm --prefix native/linux_ptt ci
npm --prefix native/mediasoup_sender ci
```

The Linux sender builds against the included x86-64 WebRTC, libmediasoupclient and libsdptransform libraries and C++ headers. The build checks their hashes in native/native-dependency-manifest.json. Their upstream revisions are in native/mediasoup_sender/workspace/workspace-pins.json.

```sh
export CC=clang-19 CXX=clang++-19
export CLIENT_BUNDLED_NODE_ROOT="$(dirname "$(dirname "$(command -v node)")")"
npm run build
```

The local client build produces an AppImage, a Debian package and an RPM with an independent installation identity and updates disabled. Install rpm and the GStreamer runtime packages printed by `npm run linux-media:deps:apt` or `npm run linux-media:deps:rpm`. A release build uses `npm run build:client:linux` and requires an update origin, signing key and matching update trust configured by the distributor. Release credentials belong outside the checkout.

## Windows client and self-host packages

Install the supported Windows SDK, Visual Studio C++ build tools and the pinned Windows Node runtime. Prepare the Windows Electron archive with `./scripts/prepare-electron.sh win32`. Set CLIENT_BUNDLED_NODE_ROOT to the unpacked Windows Node directory and WINDOWS_NODE_EXE to the Windows path to node.exe. The native sender workspace bootstrap accepts its workspace location as an argument. Use `npm run native:capture:win` and `npm run native:sender:win` before `npm run build:client:win`. The capture build compiles the HLSL shaders with fxc.

For server distribution, run `npm run build:self-host:linux -- --node-root=/path/to/node --out-dir=/path/to/output` with the official Linux x64 Node distribution. Select a local image tag with `--docker-image=name:tag`. The builder uses Docker for the server image and snap tooling for the snap package. Use `node scripts/self-host/build-self-host-windows-installer.mjs --help` for the required Windows server payload, Node runtime and Inno Setup compiler inputs. A compiled Windows installer is staged with its release manifest and SHA256SUMS under dist/public-release/downloads/self-host/windows/. Guided Linux installation is implemented in installer/self-host/linux/install.sh. To build, validate, and submit the DigitalOcean Marketplace 1-Click Droplet snapshot from the Linux Debian package, follow the [DigitalOcean 1-Click build guide](../scripts/self-host/digitalocean/README.md).

## Audio processing

The client includes the DTLN WASM module. Rebuild it with Docker, WABT and network access to the pinned upstream source archives using `npm run build:dtln-wasm`. The recipe checks the downloaded archives and compares independent builds before installation.

## Self-host server updates

Release builds embed the public Ed25519 trust document and exact package identity (`packageKind` and `packageVersion`) in each self-host server payload. Set `SPEAKEASY_UPDATE_TRUST_FILE`, `SPEAKEASY_UPDATE_SIGNING_PRIVATE_KEY_FILE`, and `SPEAKEASY_SERVER_RELEASE_NOTES_URL` when signing a server release. Both `SPEAKEASY_SERVER_RELEASE_NOTES_URL` and `SPEAKEASY_SERVER_UPDATE_FEED_URL` must use HTTPS on a trusted origin (defaulting to `https://speakeasy.im/downloads/self-host/server-release-manifest.json`). For required Windows Authenticode publisher verification, supply the full publisher DN, PFX path, and password through `WINDOWS_UPDATE_PUBLISHER_DN`, `WINDOWS_CERTIFICATE_FILE`, and `WINDOWS_CERTIFICATE_PASSWORD`.

The Admin Panel surfaces verified server update status on the dashboard and in **Settings -> Server & Network**. A settings administrator can download and cryptographically verify a native server update, then run the displayed host command to apply it. The installed `scripts/self-host/update-self-host-server.mjs` CLI also supports `--check`, `--stage`, `--apply`, `--apply-staged`, and `--dry-run`. A staged update can be verified and applied offline. Snap and Docker installations verify the signed manifest and display the exact host upgrade commands.
