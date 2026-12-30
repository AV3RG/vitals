FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web ./
RUN npm run build

FROM rust:1.99-slim-trixie@sha256:f6c4a35d21dbb3c89d7a8d056c193e94fc09037f2b58dd858b09c39a47dd02d7 AS build
# Optional: how many jobs cargo may run at once.
ARG CARGO_BUILD_JOBS
WORKDIR /vitals
COPY Cargo.toml Cargo.lock ./
COPY src src
COPY --from=web /web/dist web/dist
RUN cargo build --release --locked

# Only glibc and what Rust needs with it: no shell, and it runs as user 65532.
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd
COPY --from=build /vitals/target/release/vitals /vitals
EXPOSE 40300
# As process 1 it would ignore SIGTERM. There is nothing to save when it stops.
STOPSIGNAL SIGKILL
# Docker can only publish a port that isn't on the container's own localhost. This
# also turns page editing off. Options given to `docker run` are added at the end.
ENTRYPOINT ["/vitals", "--listen", "0.0.0.0:40300"]
