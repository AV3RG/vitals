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
- `GET /api/now` returns the newest reading once, in the same shape as a `tick`,
  for scripts and status bars. It answers 503 until the first sample. Processes
  are left out: listing them needs a costly scan that only runs for viewers, and
  command lines are sensitive.
  ```sh
  curl -sf http://127.0.0.1:40300/api/now | jq '.point.cpu, .snap.mem_available'
  ```
- `/` is the whole machine on one page; `/cpu`, `/memory`, `/disk`, `/network`,
  `/temperature`, `/gpu` and `/processes` go deeper.
- The main screen is a grid: **Edit layout** moves, resizes, adds and removes
  panels. Layout and settings are kept per browser and can be exported.
- History is in memory and restarts empty. Processes are only scanned while
  someone has the page open, but how many there are is recorded all the time.
  Per-process graphs are collected in the browser, so they start when the page
  opens.
- GPU load, memory, power and clocks come from the `amdgpu` driver, as does GPU
  use by process. A sleeping GPU is left alone and shown as asleep. Other users'
  processes need root to read.
- NVIDIA cards work with NVIDIA's own driver, version 510 or newer, through its
  NVML library (`libnvidia-ml.so.1`), which is only looked for when there is
  such a card. This has not been tested on real hardware yet. By process, only
  video memory is shown. `nouveau` is not supported.
- Reading an NVIDIA card keeps it awake. One that can power down when idle, as in
  many laptops, is therefore left unread for a minute once it has been idle for
  5 seconds, which shows as a gap in the graphs. While one NVIDIA card sleeps,
  the others aren't read either.
- There is no login, and command lines are visible. It listens on localhost
  only and refuses unknown hostnames; see `vitals --help` before changing that.

## Licence

[MIT](LICENSE)
