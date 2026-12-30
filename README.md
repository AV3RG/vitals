# Vitals

A live system dashboard for one Linux machine. A Rust collector reads `/proc`
and `/sys` and streams to a React page; both ship in one binary.

![Main screen of Vitals, showing example data](docs/screenshot.png)

Needs Linux with systemd, a recent stable Rust, and Node.js.

    ./install.sh        # build, install and restart the user service
    cargo test          # backend tests (needs web/dist, so build the UI first)
    cd web && npm run dev   # UI with hot reload, using the running service's data

- `src/sample.rs` reads the system; `src/main.rs` serves it; `src/config.rs` has
  the server options; `src/container.rs` reads a container's own limits.
- `GET /api/history` returns the last 15 minutes, or more if configured;
  `GET /api/stream` is live server-sent events (`tick` every second, `procs` about
  every two, `config` when a server option changes).
- `GET /api/stream?every=250` sends a `tick` every 250 ms, and `every=500` every
  500 ms; other values get the nearest of 250, 500 and 1000 that isn't faster.
  CPU, memory, disk and network are measured that often, and the rest stays at
  once a second. A `second` event carries each whole-second point, as in the
  history. The kernel counts CPU time in steps of 10 ms, so at 250 ms the use of
  one thread moves in steps of about 4%.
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
  The copy button beside the hostname copies the reading on screen in this shape.
- `/` is the whole machine on one page; `/cpu`, `/memory`, `/disk`, `/network`,
  `/temperature`, `/gpu` and `/processes` go deeper.
- The main screen is a grid: **Edit layout** moves, resizes, adds and removes
  panels. **Choose disks** on `/disk` hides disks from the storage lists, by where
  they are mounted; new ones appear by default. Layout and settings are kept per
  browser and can be exported. The **Server** section of Settings is the
  exception: it applies to every viewer.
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

## Server options

These go in `$XDG_CONFIG_HOME/vitals/config.toml` (usually
`~/.config/vitals/config.toml`), or the file given with `--config PATH`. The file
is optional, and so is everything in it:

```toml
listen = "127.0.0.1:40300"
allow_hosts = []        # extra hostnames browsers may use, without ports
page_editing = true     # may the Settings page change the options below?

history_minutes = 15    # 15, 30 or 60
process_seconds = 2     # time between process scans: 2, 3 or 5

[defaults]              # for browsers where nothing has been changed yet
theme = "dark"          # names and values as in an exported settings file
```

- Flags override the file: `--listen`, `--allow-host` (replaces the whole list),
  `--page-editing on|off`, `--history-minutes` and `--process-seconds`.
- The Settings page can change `history_minutes`, `process_seconds` and
  `[defaults]`, which apply at once. Everything else, and any edit made by hand,
  needs `systemctl --user restart vitals`. A save also picks up hand edits to
  those three.
- **Anyone who can open the page can change those three**, as there is no login.
  That includes other users of the same machine. `page_editing = false` turns it
  off. Left out, it is on only when listening on a loopback address with no extra
  hostnames. If a proxy makes the page public some other way, turn it off.
- The address, the hostnames and `page_editing` can't be changed from the page.
- Saving keeps comments and symlinks, and refuses when it can't.
- A mistake in the file stops Vitals at startup with the file and line; see
  `journalctl --user -u vitals`. The service then stays down until it is fixed
  and started again.
- History uses at most about 32 MB, so a machine with very many sensors or
  interfaces may keep less than 30 or 60 minutes. Graphs of single processes
  always cover up to 15 minutes.

## In a container

There is no published image; build it here:

```sh
docker build -t vitals .
docker run -d --name vitals --memory 512m --cpus 1.5 -p 127.0.0.1:40300:40300 vitals
```

Then open <http://localhost:40300>.

- **Keep the `127.0.0.1:` in `-p`.** There is no login, and command lines are
  visible. A bare `-p 40300:40300` offers them to your whole network, often past
  the host's firewall.
- Inside the container Vitals listens on every address, or Docker couldn't reach
  it, so other containers on the same Docker network can connect too. Unknown
  hostnames are still refused; add `--allow-host NAME` at the end for another one.
  Page editing is off, as always when not on a loopback address.
- It reports the container's own CPU, memory, swap, pressure, processes and
  network, against the container's limits, and says **Container view** at the top.
  Without a limit, the host's total counts. This needs cgroup v2; with v1 it shows
  the host's figures.
- Memory in use leaves out inactive file cache, as `docker stats` does. CPU is a
  share of what the container may use, so 100% is its whole limit.
- What only the host has is left out: load, disk throughput and storage, use by
  thread, temperatures, fans and battery. Host uptime is labelled as such.
- A container sees only itself. To watch an app, run Vitals in the app's container,
  for example with `COPY --from=vitals /vitals /usr/local/bin/vitals` in its
  Dockerfile (it needs glibc 2.41 or newer).
- `--scope host` reports the whole machine from a container. It is never guessed:
  ```sh
  docker run -d --name vitals --pid host --network host --uts host vitals \
    --listen 127.0.0.1:40300 --scope host
  ```
  Storage then only lists what is mounted in the container. Installing Vitals on
  the host shows more.
- With `--cgroupns host` a container looks like the host; add `--scope container`.
  Limits on the groups above it then count as well.
- GPUs are shown when they are passed in, with figures for the whole card and plainer
  names. Tried with AMD cards (`--device /dev/dri`), but not with NVIDIA ones.
- The image has no health check, as it has nothing to run one with. Use `/healthz`
  from outside.

## Licence

[MIT](LICENSE)
