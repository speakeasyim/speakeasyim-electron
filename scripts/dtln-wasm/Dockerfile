FROM rust@sha256:4727898c104ecd2e22d780925832502faee9fe4e70581b8572af081370b315a0 AS rust

FROM emscripten/emsdk@sha256:27bc6267cb285223b8aebb7627bfebae7cb3ad2aaa0d5923b8aa5321793033e8

COPY --from=rust /usr/local/cargo /usr/local/cargo
COPY --from=rust /usr/local/rustup /usr/local/rustup

ENV CARGO_HOME=/usr/local/cargo
ENV RUSTUP_HOME=/usr/local/rustup
ENV PATH=/usr/local/cargo/bin:${PATH}

RUN rustup target add wasm32-unknown-emscripten && rustup component add rust-src

WORKDIR /workspace
