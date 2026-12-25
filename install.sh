#!/usr/bin/env bash
# Builds vitals and (re)installs it as a user service.
set -euo pipefail
cd "$(dirname "$0")"
(cd web && npm ci --no-fund --no-audit && npm run build)
cargo build --release --locked
install -Dm755 target/release/vitals ~/.local/bin/vitals
install -Dm644 vitals.service ~/.config/systemd/user/vitals.service
systemctl --user daemon-reload
systemctl --user enable vitals
systemctl --user restart vitals
echo "Running at http://127.0.0.1:40300"
