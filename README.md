# Vitals

A live system dashboard for one Linux machine. A Rust collector reads `/proc`
and `/sys` and streams to a React page; both ship in one binary.

![Main screen of Vitals, showing example data](docs/screenshot.png)

Needs Linux with systemd, a recent stable Rust, and Node.js.

    ./install.sh        # build, install and restart the user service
    cargo test          # backend tests (needs web/dist, so build the UI first)
    cd web && npm run dev   # UI with hot reload, using the running service's data

- `src/sample.rs` reads the system; `src/main.rs` serves it; `src/config.rs` has
  the server options.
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
- CPU power in watts comes from the processor's energy counters. Only root may read
  them, so it is off until you [allow it](#cpu-power). In the API it is
  `.point.cpu_watts`, or null with the reason in `.snap.cpu_power`: `denied`, or
  `unavailable` when the machine has no such counters. It is measured once a second.
- NVIDIA cards work with NVIDIA's own driver, version 510 or newer, through its
  NVML library (`libnvidia-ml.so.1`), which is only looked for when there is
  such a card. This has not been tested on real hardware yet. By process, only
  video memory is shown. `nouveau` is not supported.
- The PCIe link of a GPU is the one to the machine, not one inside the card, and
  is left out for integrated GPUs. It slows down when idle to save power. PCIe
  traffic and the performance state (P0 is the fastest) are NVIDIA only; traffic
  is measured for a moment every 5 seconds.
- Reading an NVIDIA card keeps it awake. One that can power down when idle, as in
  many laptops, is therefore left unread for a minute once it has been idle for
  5 seconds, which shows as a gap in the graphs. While one NVIDIA card sleeps,
  the others aren't read either.
- Battery time is the kernel's own figure or, without one, worked out from the
  power over about the last minute, so it takes 10 seconds to appear. With a
  charge limit set it is the time until that limit. Several batteries count as
  one.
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

## CPU power

Linux lets only root read the processor's energy counters because of the PLATYPUS
attack ([CVE-2020-8694](https://nvd.nist.gov/vuln/detail/CVE-2020-8694)): fine-grained
power readings can reveal what other programs are doing, even encryption keys.
Allowing it is your choice, and `install.sh` never does it. It gives access to:

- **every program run by a member of the `vitals-power` group**, not just Vitals. They
  can read the counters directly, as often as they like, which is what the attack
  needs. Add only the user that runs Vitals.
- **anyone who can open the page**, as there is no login. They get the average of
  each second, now and in the history.

[`vitals-cpu-power.rules`](vitals-cpu-power.rules) is a udev rule that lets the group
read the counters of whole processor packages, and nothing else. udev applies it
again at every boot. To set it up, run this here as the user that runs Vitals:

```sh
sudo groupadd --system vitals-power
sudo usermod -aG vitals-power "$USER"
sudo install -m 644 vitals-cpu-power.rules /etc/udev/rules.d/70-vitals-cpu-power.rules
sudo udevadm control --reload
sudo udevadm trigger --settle --subsystem-match=powercap --action=add
```

**Then reboot.** A user service gets its groups from the user manager, which reads
them only when it starts, so restarting Vitals isn't enough. Logging out isn't either
if lingering is on (`loginctl show-user "$USER" -p Linger`). Instead of rebooting,
`sudo systemctl restart "user@$(id -u).service"` works too, but it stops all your
user services and can end your desktop session.

To check, `ls -lL /sys/class/powercap/intel-rapl:0/energy_uj` should show
`-r--r-----` and `vitals-power`. With SELinux, as on Fedora, the rule may be blocked;
`sudo ausearch -m avc -ts boot` shows that.

To undo it, run this and reboot, so that running programs lose the group too:

```sh
sudo rm /etc/udev/rules.d/70-vitals-cpu-power.rules
sudo udevadm control --reload
sudo chmod 400 /sys/class/powercap/intel-rapl:*/energy_uj
sudo chgrp root /sys/class/powercap/intel-rapl:*/energy_uj
sudo gpasswd -d "$USER" vitals-power
sudo groupdel vitals-power
```

## Licence

[MIT](LICENSE)

Theme colours come from [Nord](https://github.com/nordtheme/nord),
[Gruvbox](https://github.com/morhetz/gruvbox),
[Solarized](https://github.com/altercation/solarized),
[Everforest](https://github.com/sainnhe/everforest),
[Catppuccin](https://github.com/catppuccin/palette) (Latte and Mocha) and
[Rosé Pine](https://github.com/rose-pine/palette) (Dawn and Main), all under the
MIT licence. Some are adjusted so that text stays readable.
