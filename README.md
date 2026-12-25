# Vitals

A live system dashboard for one Linux machine. A Rust collector reads `/proc`
and `/sys` and streams to a React page; both ship in one binary.

![Main screen of Vitals, showing example data](docs/screenshot.png)

Needs Linux with systemd, a recent stable Rust, and Node.js.

    ./install.sh        # build, install and restart the user service
    cargo test          # backend tests (needs web/dist, so build the UI first)
    cd web && npm run dev   # UI with hot reload, using the running service's data

- `src/sample.rs` reads the system; `src/main.rs` serves it.
- `GET /api/history` returns the last 15 minutes; `GET /api/stream` is live
  server-sent events (`tick` every second, `procs` about every two).
- `GET /healthz` is for uptime monitors: 200 `ok`, or 503 with a reason when
  there is no sample yet or the last is over 10 seconds old. A monitor that uses
  another hostname needs `--allow-host NAME`.
- `/` is the whole machine on one page; `/cpu`, `/memory`, `/disk`, `/network`,
  `/temperature`, `/gpu` and `/processes` go deeper.
- The main screen is a grid: **Edit layout** moves, resizes, adds and removes
  panels. Layout and settings are kept per browser and can be exported.
- History is in memory and restarts empty. Processes are only scanned while
  someone has the page open. Per-process graphs are collected in the browser,
  so they start when the page opens.
- GPU load, memory, power and clocks come from the `amdgpu` driver. A sleeping
  GPU is left alone and shown as asleep. NVIDIA is not supported.
- There is no login, and command lines are visible. It listens on localhost
  only and refuses unknown hostnames; see `vitals --help` before changing that.

## Licence

[MIT](LICENSE)
