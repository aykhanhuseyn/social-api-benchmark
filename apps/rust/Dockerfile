# syntax=docker/dockerfile:1.7
# Base images pinned by digest (reproducible builds); bump tag + digest together.
# ---------------------------------------------------------------- build
FROM rust:1.97.1-slim-bookworm@sha256:2775a09d208ff0d7c1f50490c45b62db929e87ba1dcbc3f2132ac71a704bcdd3 AS build
WORKDIR /app

# 1) Dependencies only (cached layer until Cargo.toml / Cargo.lock change).
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    cargo build --release --locked \
 && rm -rf src target/release/social-rust

# 2) The app. COPY keeps the host mtime, which can be older than the dummy build:
#    touch the sources so cargo always rebuilds the crate.
COPY src ./src
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    find src -name '*.rs' -exec touch {} + \
 && cargo build --release --locked \
 && cp target/release/social-rust /usr/local/bin/social-rust

# ---------------------------------------------------------------- runtime
# distroless "cc": glibc + libgcc_s (needed for unwinding), no shell, no package manager,
# runs as uid 65532 (nonroot). Same Debian 12 glibc as the build image.
FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f
COPY --from=build /usr/local/bin/social-rust /usr/local/bin/social-rust
USER 65532:65532
ENV PORT=8080
EXPOSE 8080
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/social-rust"]
