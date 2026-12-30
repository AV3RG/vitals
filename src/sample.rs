//! Reads system state from /proc and /sys. Nothing here writes or signals.
use crate::battery::{self, Battery};
use crate::gpu_use::{self, GpuUse};
use crate::nvidia::{self, Card, Nvidia, State, States};
use crate::pcie::{Link, Links};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const SECTOR: u64 = 512;
/// Addresses, state and link speed change rarely, so they are not read every tick.
const IFACE_DETAILS: Duration = Duration::from_secs(5);
/// CPU energy readings further apart than this aren't turned into watts.
const ENERGY_GAP: Duration = Duration::from_secs(5);

pub fn read(p: impl AsRef<Path>) -> Option<String> {
    fs::read_to_string(p).ok().map(|s| s.trim_end().to_string())
}
fn num<T: std::str::FromStr>(p: impl AsRef<Path>) -> Option<T> {
    read(p)?.trim().parse().ok()
}
pub fn dirs(p: impl AsRef<Path>) -> Vec<PathBuf> {
    let mut v: Vec<_> = fs::read_dir(p)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .collect();
    v.sort();
    v
}
pub fn base(p: &Path) -> String {
    p.file_name().unwrap_or_default().to_string_lossy().into_owned()
}
/// Reading sensors of a sleeping GPU can wake it, so callers check this first.
pub fn asleep(device: &Path) -> bool {
    matches!(
        read(device.join("power/runtime_status")).as_deref(),
        Some("suspended" | "suspending")
    )
}

/// One history sample; this is what the charts plot.
#[derive(Clone, Serialize, Default)]
pub struct Point {
    pub t: u64,
    pub cpu: f64,
    pub user: f64,
    pub system: f64,
    pub iowait: f64,
    /// Busy percent of each thread, rounded to keep 15 minutes of history small.
    pub threads: Vec<u8>,
    pub load1: f64,
    /// Kernel threads count as processes here, as they do in `Sampler::procs`.
    pub proc_total: Option<u32>,
    pub thread_total: Option<u32>,
    pub mem_used: u64,
    pub swap_used: u64,
    pub swap_in: f64,
    pub swap_out: f64,
    pub disk_read: f64,
    pub disk_write: f64,
    pub disk_wait_ms: f64,
    pub disk_util: f64,
    pub net_rx: f64,
    pub net_tx: f64,
    /// Bytes per second [received, sent] by interface name. Idle ones are left
    /// out to keep history small; `Iface::since` tells idle from not there yet.
    pub net: BTreeMap<String, [u64; 2]>,
    pub cpu_temp: Option<f64>,
    /// All processor packages together. None when it can't be read; see `CpuPower`.
    pub cpu_watts: Option<f64>,
    /// Keyed by sensor id, since sensors come and go as a GPU sleeps and wakes.
    pub temps: BTreeMap<String, f64>,
    pub fans: Vec<u32>,
    /// Keyed by GPU id. A sleeping GPU has no entry, so its graphs show a gap.
    pub gpus: BTreeMap<String, GpuPoint>,
    pub psi_cpu: f64,
    pub psi_mem: f64,
    pub psi_io: f64,
}

#[derive(Clone, Serialize, Default)]
pub struct GpuPoint {
    pub busy: Option<f64>,
    pub vram: Option<u64>,
    pub watts: Option<f64>,
    pub temp: Option<f64>,
}

#[derive(Clone, Serialize, Default)]
pub struct Psi {
    pub some10: f64,
    pub some60: f64,
    pub full60: f64,
}
/// Installed memory in parts that add up to exactly the total.
#[derive(Clone, Serialize, Default, Debug, PartialEq)]
pub struct MemParts {
    pub used: u64,
    pub reclaimable: u64,
    pub free: u64,
}
#[derive(Clone, Serialize)]
pub struct Sensor {
    /// Stable until reboot, unlike chip and label, which can repeat.
    pub id: String,
    pub chip: String,
    pub label: String,
    pub value: f64,
}
#[derive(Clone, Serialize)]
pub struct Mount {
    pub path: String,
    pub device: String,
    pub total: u64,
    pub used: u64,
    /// Kernel name of the device, such as dm-0 for a /dev/mapper one.
    pub block: Option<String>,
    /// For the whole device. None when it can't be measured, which isn't the same as idle.
    pub activity: Option<Activity>,
    /// Other places mounted from the same device, whose activity is counted here too.
    pub shared: Vec<String>,
}
#[derive(Clone, Copy, Serialize, Debug, PartialEq)]
pub struct Activity {
    pub read: f64,
    pub write: f64,
    pub util: f64,
}
/// None means the driver doesn't report it, or the GPU is asleep.
#[derive(Clone, Serialize, Default, Debug, PartialEq)]
pub struct Gpu {
    /// PCI address, which stays the same across reboots.
    pub id: String,
    pub name: String,
    /// Whether the driver reports load, as far as is known while asleep.
    pub supported: bool,
    pub asleep: bool,
    /// Run by NVIDIA's own driver.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub nvidia: bool,
    /// Awake, but not read so that a GPU can fall asleep.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub resting: bool,
    pub busy: Option<f64>,
    pub vram_used: Option<u64>,
    pub vram_total: Option<u64>,
    /// System memory the GPU can borrow.
    pub gtt_used: Option<u64>,
    pub gtt_total: Option<u64>,
    pub watts: Option<f64>,
    /// The limit in force now, which can be below the highest the card allows.
    pub watts_limit: Option<f64>,
    pub core_mhz: Option<f64>,
    pub mem_mhz: Option<f64>,
    pub temp: Option<f64>,
    pub temp_hotspot: Option<f64>,
    pub temp_mem: Option<f64>,
    pub pcie: Option<Link>,
    /// Bytes a second to and from the GPU, measured for a moment every few seconds.
    pub pcie_in: Option<u64>,
    pub pcie_out: Option<u64>,
    /// NVIDIA's P0 (fastest) to P15. amdgpu only has a setting, not a state.
    pub perf_state: Option<u8>,
}
/// Whether the processor's energy counters can be read.
#[derive(Clone, Copy, Serialize, Default, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum CpuPower {
    /// This machine has none, or they don't work.
    #[default]
    Unavailable,
    /// There are some, but only root may read them unless the README's steps are followed.
    Denied,
    Readable,
}
/// Everything about an interface that changes rarely.
#[derive(Clone, Serialize, Default)]
pub struct IfaceDetails {
    /// Real hardware, as opposed to a bridge, veth or VPN tunnel.
    pub physical: bool,
    /// Plain name such as Wi-Fi, when it can be told reliably.
    pub kind: Option<&'static str>,
    pub state: String,
    /// Megabits per second, as the kernel reports it.
    pub speed: Option<u32>,
    pub ipv4: Vec<Ipv4Addr>,
    pub ipv6: Vec<Ipv6Addr>,
    /// When it was first seen, in the same clock as `Point::t`.
    pub since: u64,
}
/// Totals since the interface was created, which is boot for most hardware.
#[derive(Clone, Copy, Serialize, Default, Debug, PartialEq)]
pub struct NetCount {
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub rx_errors: u64,
    pub tx_errors: u64,
    pub rx_drops: u64,
    pub tx_drops: u64,
}
#[derive(Clone, Serialize)]
pub struct Iface {
    pub name: String,
    pub rx: f64,
    pub tx: f64,
    #[serde(flatten)]
    pub count: NetCount,
    #[serde(flatten)]
    pub details: IfaceDetails,
}
#[derive(Clone, Serialize, Default)]
pub struct Snapshot {
    pub host: String,
    pub kernel: String,
    pub cpu_model: String,
    pub uptime: f64,
    pub load: [f64; 3],
    pub cores: Vec<f64>,
    pub core_mhz: Vec<f64>,
    pub max_mhz: f64,
    pub cpu_power: CpuPower,
    pub mem_total: u64,
    pub mem_available: u64,
    pub mem_cached: u64,
    pub memory: MemParts,
    pub swap_total: u64,
    pub psi_cpu: Psi,
    pub psi_mem: Psi,
    pub psi_io: Psi,
    pub temps: Vec<Sensor>,
    pub fans: Vec<Sensor>,
    pub mounts: Vec<Mount>,
    pub gpus: Vec<Gpu>,
    pub battery: Option<Battery>,
    pub ifaces: Vec<Iface>,
    pub power_profile: Option<String>,
    pub governor: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    pub name: String,
    pub cmd: String,
    pub cwd: Option<String>,
    pub user: String,
    pub state: char,
    /// Percent of one hardware thread, as in top: 200 means two threads busy.
    pub cpu: f64,
    pub rss: u64,
    pub swap: u64,
    pub threads: u32,
    pub nice: i32,
    /// None when the kernel won't let us read another user's I/O counters.
    pub read: Option<f64>,
    pub write: Option<f64>,
    /// Bytes since the process started, also None when not readable. The kernel adds
    /// a child's counts to its parent's once the parent has waited for it.
    pub read_total: Option<u64>,
    pub write_total: Option<u64>,
    /// Awake GPUs it uses. None when the kernel won't let us look.
    pub gpus: Option<Vec<GpuUse>>,
    pub age: f64,
    /// Clock ticks after boot. With the PID this identifies a process, as PIDs are reused.
    pub start: u64,
}

pub struct Stat {
    pub name: String,
    pub state: char,
    pub ppid: u32,
    pub ticks: u64,
    pub nice: i32,
    pub threads: u32,
    pub start: u64,
    pub rss_pages: u64,
}
/// The name in /proc/PID/stat may itself contain spaces and parentheses.
pub fn parse_stat(s: &str) -> Option<Stat> {
    let (open, close) = (s.find('(')?, s.rfind(')')?);
    let f: Vec<&str> = s.get(close + 1..)?.split_whitespace().collect();
    let n = |i: usize| f.get(i).and_then(|v| v.parse::<u64>().ok());
    Some(Stat {
        name: s.get(open + 1..close)?.to_string(),
        state: f.first()?.chars().next()?,
        ppid: n(1)? as u32,
        ticks: n(11)? + n(12)?,
        nice: f.get(16)?.parse().ok()?,
        threads: n(17)? as u32,
        start: n(19)?,
        rss_pages: n(21)?,
    })
}
pub fn parse_psi(s: &str) -> Psi {
    let get = |kind: &str, key: &str| {
        s.lines()
            .find(|l| l.starts_with(kind))
            .and_then(|l| l.split_whitespace().find_map(|w| w.strip_prefix(key)))
            .and_then(|v| v.parse().ok())
            .unwrap_or(0.0)
    };
    Psi {
        some10: get("some", "avg10="),
        some60: get("some", "avg60="),
        full60: get("full", "avg60="),
    }
}
/// Fields: user nice system idle iowait irq softirq steal.
fn parse_cpu(s: &str) -> Vec<[u64; 8]> {
    s.lines()
        .take_while(|l| l.starts_with("cpu"))
        .map(|l| {
            let mut a = [0; 8];
            for (slot, v) in a.iter_mut().zip(l.split_whitespace().skip(1)) {
                *slot = v.parse().unwrap_or(0);
            }
            a
        })
        .collect()
}
/// Percentages of (busy, user, system, iowait) between two readings.
pub fn cpu_pct(a: &[u64; 8], b: &[u64; 8]) -> (f64, f64, f64, f64) {
    let d: Vec<f64> = a.iter().zip(b).map(|(x, y)| y.saturating_sub(*x) as f64).collect();
    let total: f64 = d.iter().sum();
    if total == 0.0 {
        return (0.0, 0.0, 0.0, 0.0);
    }
    let p = |v: f64| v / total * 100.0;
    (
        p(total - d[3] - d[4]),
        p(d[0] + d[1]),
        p(d[2] + d[5] + d[6]),
        p(d[4]),
    )
}

/// Only lists the names, so it is cheap enough for every tick, unlike a full scan.
fn count_procs(proc: &Path) -> Option<u32> {
    let pid = |e: &fs::DirEntry| e.file_name().to_str().is_some_and(|n| n.parse::<u32>().is_ok());
    Some(fs::read_dir(proc).ok()?.flatten().filter(pid).count() as u32)
}
/// The fourth field of /proc/loadavg is running/total, and counts threads, not processes.
fn parse_threads(loadavg: &str) -> Option<u32> {
    loadavg.split_whitespace().nth(3)?.split_once('/')?.1.parse().ok()
}

/// One read of /proc/net/dev covers every interface. Loopback is left out.
fn parse_net_dev(s: &str) -> HashMap<String, NetCount> {
    s.lines()
        .filter_map(|l| {
            let (name, rest) = l.split_once(':')?;
            let f: Vec<u64> = rest.split_whitespace().map(|v| v.parse().unwrap_or(0)).collect();
            let name = name.trim();
            if name == "lo" || f.len() < 12 {
                return None;
            }
            let count = NetCount {
                rx_bytes: f[0],
                rx_errors: f[2],
                rx_drops: f[3],
                tx_bytes: f[8],
                tx_errors: f[10],
                tx_drops: f[11],
            };
            Some((name.to_string(), count))
        })
        .collect()
}
/// `devtype` is DEVTYPE from the interface's uevent file, empty when it has none.
fn iface_kind(name: &str, devtype: &str, physical: bool, ethernet: bool) -> Option<&'static str> {
    let docker_id = |id: &str| id.len() == 12 && id.bytes().all(|b| b.is_ascii_hexdigit());
    match devtype {
        "wlan" => Some("Wi-Fi"),
        "wireguard" => Some("WireGuard"),
        "bridge" if name == "docker0" || name.strip_prefix("br-").is_some_and(docker_id) => {
            Some("Docker")
        }
        "" if physical && ethernet => Some("Ethernet"),
        "" if !physical && !ethernet && name.starts_with("tailscale") => Some("Tailscale"),
        _ => None,
    }
}
/// MemAvailable is the kernel's own estimate of free memory plus the cache it can
/// drop. It leaves out Shmem, which is part of Cached but can only be swapped, and
/// the cache it needs to keep, so adding up the cache fields would claim too much.
/// The reserve it holds back can also put it below MemFree; that part is in use.
fn mem_parts(total: u64, available: u64, free: u64) -> MemParts {
    let available = available.min(total);
    let free = free.min(available);
    MemParts { used: total - available, reclaimable: available - free, free }
}
/// Bridge, veth and tunnel traffic also crosses the hardware, so adding it
/// would count it twice.
fn physical_total(ifaces: &[Iface]) -> (f64, f64) {
    ifaces
        .iter()
        .filter(|i| i.details.physical)
        .fold((0.0, 0.0), |(rx, tx), i| (rx + i.rx, tx + i.tx))
}
fn active_rates(ifaces: &[Iface]) -> BTreeMap<String, [u64; 2]> {
    ifaces
        .iter()
        .map(|i| (i.name.clone(), [i.rx.round() as u64, i.tx.round() as u64]))
        .filter(|(_, r)| *r != [0, 0])
        .collect()
}
fn iface_details(name: &str, since: u64) -> IfaceDetails {
    let d = Path::new("/sys/class/net").join(name);
    let physical = d.join("device").exists();
    let uevent = read(d.join("uevent")).unwrap_or_default();
    let devtype = uevent.lines().find_map(|l| l.strip_prefix("DEVTYPE=")).unwrap_or("");
    IfaceDetails {
        physical,
        kind: iface_kind(name, devtype, physical, num(d.join("type")) == Some(1)),
        state: read(d.join("operstate")).unwrap_or_else(|| "unknown".into()),
        // Unknown reads as -1, as an error, or as -1 squeezed into 32 bits.
        speed: num(d.join("speed")).filter(|v| (1..u32::MAX).contains(v)),
        since,
        ..Default::default()
    }
}

/// Read bytes, write bytes and busy time (ms) of one block device.
type BlockCount = [u64; 3];
fn parse_block(s: &str) -> Option<BlockCount> {
    let f: Vec<u64> = s.split_whitespace().map_while(|v| v.parse().ok()).collect();
    Some([f.get(2)? * SECTOR, f.get(6)? * SECTOR, *f.get(9)?])
}
fn block_count(dir: &Path) -> Option<BlockCount> {
    // With accounting off the counters stand still. A partition's queue is its disk's.
    let iostats = read(dir.join("queue/iostats")).or_else(|| read(dir.join("../queue/iostats")));
    if iostats.as_deref() == Some("0") {
        return None;
    }
    parse_block(&read(dir.join("stat"))?)
}
/// /dev/mapper and /dev/disk names are links to the kernel's own name.
fn block_name(device: &str, class: &Path) -> Option<String> {
    let name = base(&fs::canonicalize(device).ok()?);
    class.join(&name).exists().then_some(name)
}
/// A counter that went backwards was reset, so that interval can't be measured.
fn activity(a: &BlockCount, b: &BlockCount, secs: f64) -> Option<Activity> {
    let d = |i: usize| b[i].checked_sub(a[i]).map(|v| v as f64 / secs);
    Some(Activity { read: d(0)?, write: d(1)?, util: (d(2)? / 10.0).min(100.0) })
}

/// Microjoules used so far and the highest the counter goes, by package.
type Packages = BTreeMap<String, [u64; 2]>;
/// Only whole packages: a child such as `core` is already part of one, `psys` covers
/// more than the processor, and intel-rapl-mmio shows the same packages again. If one
/// package can't be read there is no total, so none are returned.
fn packages(powercap: &Path) -> (CpuPower, Packages) {
    let (mut found, mut denied, mut failed) = (Packages::new(), false, false);
    for d in dirs(powercap) {
        let zone = base(&d);
        let top = zone
            .strip_prefix("intel-rapl:")
            .is_some_and(|n| n.bytes().all(|b| b.is_ascii_digit()));
        if !top || !read(d.join("name")).is_some_and(|n| n.starts_with("package-")) {
            continue;
        }
        match fs::read_to_string(d.join("energy_uj")).map(|s| s.trim().parse()) {
            Ok(Ok(uj)) => {
                found.insert(zone, [uj, num(d.join("max_energy_range_uj")).unwrap_or(0)]);
            }
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => denied = true,
            _ => failed = true,
        }
    }
    if denied {
        (CpuPower::Denied, Packages::new())
    } else if failed || found.is_empty() {
        (CpuPower::Unavailable, Packages::new())
    } else {
        (CpuPower::Readable, found)
    }
}
struct Energy {
    at: Instant,
    /// Time since boot, which unlike `at` goes on during suspend.
    boot: Duration,
    packages: Packages,
}
impl Energy {
    fn take(powercap: &Path) -> (CpuPower, Self) {
        use nix::time::{ClockId, clock_gettime};
        let at = Instant::now();
        let boot = clock_gettime(ClockId::CLOCK_BOOTTIME).map(Duration::from).unwrap_or_default();
        let (state, packages) = packages(powercap);
        (state, Self { at, boot, packages })
    }
    /// None after a suspend, which can reset the counters and would look like a wrap.
    fn watts_since(&self, old: &Energy) -> Option<f64> {
        let passed = self.at.duration_since(old.at);
        let suspended = self.boot.saturating_sub(old.boot).saturating_sub(passed);
        let same = !self.packages.is_empty() && self.packages.keys().eq(old.packages.keys());
        if !same || passed.is_zero() || passed > ENERGY_GAP || suspended > Duration::from_millis(100) {
            return None;
        }
        let mut used = 0;
        for ([was, _], [now, max]) in old.packages.values().zip(self.packages.values()) {
            // The counter starts again from 0 after its highest value.
            used += now.checked_sub(*was).or_else(|| Some(max.checked_sub(*was)? + now))?;
        }
        Some(used as f64 / 1e6 / passed.as_secs_f64())
    }
}

#[derive(Default)]
struct Counters {
    cpu: Vec<[u64; 8]>,
    swap_in: u64,
    swap_out: u64,
    /// read bytes, write bytes, operations, time in ops (ms), busy time (ms)
    disk: [u64; 5],
    net: HashMap<String, NetCount>,
}
fn counters(page: u64) -> Counters {
    let mut c = Counters {
        cpu: parse_cpu(&read("/proc/stat").unwrap_or_default()),
        ..Default::default()
    };
    for l in read("/proc/vmstat").unwrap_or_default().lines() {
        match l.split_once(' ') {
            Some(("pswpin", v)) => c.swap_in = v.parse().unwrap_or(0) * page,
            Some(("pswpout", v)) => c.swap_out = v.parse().unwrap_or(0) * page,
            _ => {}
        }
    }
    // Entries with a `device` link are real hardware; this skips loop, dm and
    // zram disks, which would count traffic twice.
    for d in dirs("/sys/block").iter().filter(|d| d.join("device").exists()) {
        let s = read(d.join("stat")).unwrap_or_default();
        let f: Vec<u64> = s.split_whitespace().map(|v| v.parse().unwrap_or(0)).collect();
        if f.len() >= 10 {
            let add = [f[2] * SECTOR, f[6] * SECTOR, f[0] + f[4], f[3] + f[7], f[9]];
            c.disk.iter_mut().zip(add).for_each(|(a, b)| *a += b);
        }
    }
    c.net = parse_net_dev(&read("/proc/net/dev").unwrap_or_default());
    c
}

/// The files that are cheap to read and change quickly. Rates come from comparing
/// two readings, so whoever reads at its own speed keeps its own last one.
pub struct Reading {
    at: Instant,
    t: u64,
    counters: Counters,
    mem: HashMap<String, u64>,
}
impl Reading {
    pub fn take(page: u64) -> Self {
        let at = Instant::now();
        let t = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        let counters = counters(page);
        let mem = read("/proc/meminfo")
            .unwrap_or_default()
            .lines()
            .filter_map(|l| {
                let (k, v) = l.split_once(':')?;
                let kb: u64 = v.split_whitespace().next()?.parse().ok()?;
                Some((k.to_string(), kb * 1024))
            })
            .collect();
        Self { at, t, counters, mem }
    }
    pub fn age(&self) -> Duration {
        self.at.elapsed()
    }

    /// Fills in what a reading covers, with rates since `old`, and leaves the rest
    /// of `point` and `snap` alone.
    pub fn apply(&self, old: &Reading, point: &mut Point, snap: &mut Snapshot) {
        let secs = self.at.duration_since(old.at).as_secs_f64().max(0.001);
        let (old, cur) = (&old.counters, &self.counters);
        let rate = |a: u64, b: u64| b.saturating_sub(a) as f64 / secs;
        let m = |k: &str| self.mem.get(k).copied().unwrap_or(0);

        let pct: Vec<_> = old.cpu.iter().zip(&cur.cpu).map(|(a, b)| cpu_pct(a, b)).collect();
        snap.cores = pct.iter().skip(1).map(|p| p.0).collect();
        // One that has just appeared waits for the next full reading.
        snap.ifaces.retain_mut(|i| {
            let Some(count) = cur.net.get(&i.name) else { return false };
            let was = old.net.get(&i.name).unwrap_or(count);
            i.rx = rate(was.rx_bytes, count.rx_bytes);
            i.tx = rate(was.tx_bytes, count.tx_bytes);
            i.count = *count;
            true
        });
        snap.mem_total = m("MemTotal");
        snap.mem_available = m("MemAvailable");
        snap.mem_cached = m("Cached") + m("Buffers") + m("SReclaimable");
        snap.memory = mem_parts(m("MemTotal"), m("MemAvailable"), m("MemFree"));
        snap.swap_total = m("SwapTotal");

        point.t = self.t;
        (point.cpu, point.user, point.system, point.iowait) =
            pct.first().copied().unwrap_or_default();
        point.threads = snap.cores.iter().map(|c| c.round() as u8).collect();
        point.mem_used = snap.memory.used;
        point.swap_used = m("SwapTotal").saturating_sub(m("SwapFree"));
        point.swap_in = rate(old.swap_in, cur.swap_in);
        point.swap_out = rate(old.swap_out, cur.swap_out);
        point.disk_read = rate(old.disk[0], cur.disk[0]);
        point.disk_write = rate(old.disk[1], cur.disk[1]);
        let ops = cur.disk[2].saturating_sub(old.disk[2]);
        point.disk_wait_ms = if ops == 0 {
            0.0
        } else {
            cur.disk[3].saturating_sub(old.disk[3]) as f64 / ops as f64
        };
        point.disk_util = (rate(old.disk[4], cur.disk[4]) / 10.0).min(100.0);
        (point.net_rx, point.net_tx) = physical_total(&snap.ifaces);
        point.net = active_rates(&snap.ifaces);
    }
}
struct Cached {
    start: u64,
    name: String,
    cmd: String,
    cwd: Option<String>,
    scans: u32,
}
#[derive(Clone, Copy)]
struct ProcCount {
    start: u64,
    ticks: u64,
    read: Option<u64>,
    write: Option<u64>,
}

pub struct Sampler {
    prev: Option<Reading>,
    prev_blocks: Option<(Instant, HashMap<String, BlockCount>)>,
    prev_energy: Option<Energy>,
    prev_procs: Option<(Instant, HashMap<u32, ProcCount>)>,
    prev_gpu: gpu_use::Before,
    cache: HashMap<u32, Cached>,
    users: HashMap<u32, String>,
    ifaces: HashMap<String, IfaceDetails>,
    ifaces_read: Option<Instant>,
    pub page: u64,
    hz: f64,
    host: String,
    kernel: String,
    cpu_model: String,
    max_mhz: f64,
    gpu_names: HashMap<String, String>,
    links: Links,
    nvidia: Nvidia,
    nvidia_use: HashMap<u32, Vec<GpuUse>>,
    battery: battery::Estimate,
}

impl Sampler {
    pub fn new() -> Self {
        use nix::unistd::{SysconfVar, sysconf};
        let conf = |v, d| sysconf(v).ok().flatten().unwrap_or(d) as u64;
        let users = read("/etc/passwd")
            .unwrap_or_default()
            .lines()
            .filter_map(|l| {
                let f: Vec<_> = l.split(':').collect();
                Some((f.get(2)?.parse().ok()?, f[0].to_string()))
            })
            .collect();
        let cpu_model = read("/proc/cpuinfo")
            .unwrap_or_default()
            .lines()
            .find(|l| l.starts_with("model name"))
            .and_then(|l| l.split_once(':'))
            .map(|(_, v)| v.trim().to_string())
            .unwrap_or_default();
        Self {
            prev: None,
            prev_blocks: None,
            prev_energy: None,
            prev_procs: None,
            prev_gpu: Default::default(),
            cache: HashMap::new(),
            users,
            ifaces: HashMap::new(),
            ifaces_read: None,
            page: conf(SysconfVar::PAGE_SIZE, 4096),
            hz: conf(SysconfVar::CLK_TCK, 100) as f64,
            host: read("/proc/sys/kernel/hostname").unwrap_or_default(),
            kernel: read("/proc/sys/kernel/osrelease").unwrap_or_default(),
            cpu_model,
            max_mhz: num::<f64>("/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq")
                .unwrap_or(0.0)
                / 1000.0,
            gpu_names: HashMap::new(),
            links: Links::default(),
            nvidia: Nvidia::default(),
            nvidia_use: HashMap::new(),
            battery: Default::default(),
        }
    }

    fn refresh_ifaces(&mut self, net: &HashMap<String, NetCount>, t: u64) {
        let same = net.len() == self.ifaces.len() && net.keys().all(|n| self.ifaces.contains_key(n));
        if same && self.ifaces_read.is_some_and(|r| r.elapsed() < IFACE_DETAILS) {
            return;
        }
        self.ifaces_read = Some(Instant::now());
        self.ifaces = net
            .keys()
            .map(|n| (n.clone(), iface_details(n, self.ifaces.get(n).map_or(t, |i| i.since))))
            .collect();
        for a in nix::ifaddrs::getifaddrs().into_iter().flatten() {
            // Extra IPv4 addresses can carry a label such as eth0:1.
            let name = a.interface_name.split(':').next().unwrap_or_default();
            let (Some(i), Some(addr)) = (self.ifaces.get_mut(name), a.address) else { continue };
            if let Some(v4) = addr.as_sockaddr_in() {
                i.ipv4.push(v4.ip());
            } else if let Some(v6) = addr.as_sockaddr_in6() {
                i.ipv6.push(v6.ip());
            }
        }
    }

    pub fn system(&mut self) -> (Point, Snapshot) {
        let new = Reading::take(self.page);
        self.refresh_ifaces(&new.counters.net, new.t);
        let mut ifaces: Vec<Iface> = new
            .counters
            .net
            .iter()
            .map(|(name, count)| {
                let details = self.ifaces.get(name).cloned().unwrap_or_default();
                Iface { name: name.clone(), rx: 0.0, tx: 0.0, count: *count, details }
            })
            .collect();
        // Hardware first, then the virtual ones we can name, then the rest.
        ifaces.sort_by(|a, b| {
            let key = |i: &Iface| (!i.details.physical, i.details.kind.is_none());
            key(a).cmp(&key(b)).then_with(|| a.name.cmp(&b.name))
        });
        let loadavg = read("/proc/loadavg").unwrap_or_default();
        let mut load = [0.0; 3];
        for (slot, v) in load.iter_mut().zip(loadavg.split_whitespace()) {
            *slot = v.parse().unwrap_or(0.0);
        }
        let psi = |k: &str| parse_psi(&read(format!("/proc/pressure/{k}")).unwrap_or_default());
        let (psi_cpu, psi_mem, psi_io) = (psi("cpu"), psi("memory"), psi("io"));
        let (mut temps, fans) = sensors();
        let cpu_temp = temps
            .iter()
            .find(|s| matches!(s.chip.as_str(), "k10temp" | "zenpower" | "coretemp"))
            .or_else(|| temps.iter().find(|s| s.chip == "acpitz"))
            .map(|s| s.value);
        let (cpu_power, energy) = Energy::take(Path::new("/sys/class/powercap"));
        let cpu_watts = self.prev_energy.as_ref().and_then(|old| energy.watts_since(old));
        self.prev_energy = Some(energy);
        let cards = nvidia::cards(Path::new("/sys/bus/pci/drivers/nvidia"));
        let nvidia = self.nvidia.poll(&cards, self.procs_primed());
        self.nvidia_use = nvidia::by_process(&nvidia);
        let drm = Path::new("/sys/class/drm");
        let mut gpus = gpus(drm, &temps, &mut self.gpu_names, &cards, &nvidia);
        for g in gpus.iter_mut().filter(|g| g.supported && !g.nvidia && !g.asleep) {
            g.pcie = self.links.read(&Path::new("/sys/bus/pci/devices").join(&g.id));
        }
        temps.extend(gpus.iter().filter_map(nvidia_sensor));
        let ncpu = new.counters.cpu.len().saturating_sub(1);

        let mut point = Point {
            load1: load[0],
            proc_total: count_procs(Path::new("/proc")),
            thread_total: parse_threads(&loadavg),
            cpu_temp,
            cpu_watts,
            temps: temps.iter().map(|s| (s.id.clone(), s.value)).collect(),
            fans: fans.iter().map(|f| f.value as u32).collect(),
            gpus: gpus.iter().filter(|g| !g.asleep).map(|g| (g.id.clone(), g.point())).collect(),
            psi_cpu: psi_cpu.some10,
            psi_mem: psi_mem.some10,
            psi_io: psi_io.some10,
            ..Default::default()
        };
        let mut snap = Snapshot {
            host: self.host.clone(),
            kernel: self.kernel.clone(),
            cpu_model: self.cpu_model.clone(),
            uptime: read("/proc/uptime")
                .and_then(|s| s.split(' ').next()?.parse().ok())
                .unwrap_or(0.0),
            load,
            core_mhz: (0..ncpu)
                .map(|i| {
                    num::<f64>(format!(
                        "/sys/devices/system/cpu/cpu{i}/cpufreq/scaling_cur_freq"
                    ))
                    .unwrap_or(0.0)
                        / 1000.0
                })
                .collect(),
            max_mhz: self.max_mhz,
            cpu_power,
            psi_cpu,
            psi_mem,
            psi_io,
            temps,
            fans,
            mounts: self.mounts(),
            gpus,
            battery: self.battery.battery(Path::new("/sys/class/power_supply"), new.at),
            ifaces,
            power_profile: read("/sys/firmware/acpi/platform_profile"),
            governor: read("/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor"),
            ..Default::default()
        };
        new.apply(self.prev.as_ref().unwrap_or(&new), &mut point, &mut snap);
        self.prev = Some(new);
        (point, snap)
    }

    fn mounts(&mut self) -> Vec<Mount> {
        let class = Path::new("/sys/class/block");
        let mut list = mounts(&read("/proc/self/mounts").unwrap_or_default(), class);
        let now = Instant::now();
        let cur: HashMap<_, _> = list
            .iter()
            .filter_map(|m| m.block.clone())
            .filter_map(|b| block_count(&class.join(&b)).map(|c| (b, c)))
            .collect();
        if let Some((t, old)) = &self.prev_blocks {
            let secs = now.duration_since(*t).as_secs_f64().max(0.001);
            for m in &mut list {
                m.activity = m.block.as_ref().and_then(|b| activity(old.get(b)?, cur.get(b)?, secs));
            }
        }
        self.prev_blocks = Some((now, cur));
        list
    }

    /// Whether the last process scan is recent enough to compute rates from.
    pub fn procs_primed(&self) -> bool {
        self.prev_procs.as_ref().is_some_and(|(t, _)| t.elapsed().as_secs() < 10)
    }

    pub fn procs(&mut self) -> Vec<Proc> {
        let now = Instant::now();
        let uptime: f64 = read("/proc/uptime")
            .and_then(|s| s.split(' ').next()?.parse().ok())
            .unwrap_or(0.0);
        let old = self.prev_procs.take();
        let mut counts = HashMap::new();
        let mut out = Vec::new();
        let mut gpu = gpu_use::Scan::new(Path::new("/sys/class/drm"));
        for entry in fs::read_dir("/proc").into_iter().flatten().flatten() {
            let Some(pid) = entry.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else {
                continue;
            };
            let dir = entry.path();
            // A process can exit at any point during the scan; just skip it.
            let Some(st) = fs::read(dir.join("stat"))
                .ok()
                .and_then(|b| parse_stat(&String::from_utf8_lossy(&b)))
            else {
                continue;
            };
            let uid = entry.metadata().map(|m| m.uid()).unwrap_or(0);
            let io = read(dir.join("io"));
            let iof = |k: &str| {
                io.as_ref()?.lines().find_map(|l| l.strip_prefix(k))?.trim().parse::<u64>().ok()
            };
            let count = ProcCount {
                start: st.start,
                ticks: st.ticks,
                read: iof("read_bytes:"),
                write: iof("write_bytes:"),
            };
            let prev = old.as_ref().and_then(|(t, m)| {
                let p = m.get(&pid).filter(|p| p.start == st.start)?;
                Some((now.duration_since(*t).as_secs_f64().max(0.001), *p))
            });
            let rate = |f: fn(&ProcCount) -> Option<u64>| {
                let v = f(&count)?;
                Some(prev.map_or(0.0, |(s, p)| {
                    v.saturating_sub(f(&p).unwrap_or(v)) as f64 / s
                }))
            };
            let stale = self
                .cache
                .get(&pid)
                .is_none_or(|c| c.start != st.start || c.name != st.name || c.scans >= 10);
            if stale {
                let raw = fs::read(dir.join("cmdline")).unwrap_or_default();
                let cmd: String = String::from_utf8_lossy(&raw)
                    .replace('\0', " ")
                    .trim()
                    .chars()
                    .take(600)
                    .collect();
                self.cache.insert(
                    pid,
                    Cached {
                        start: st.start,
                        name: st.name.clone(),
                        cmd,
                        cwd: fs::read_link(dir.join("cwd"))
                            .ok()
                            .map(|p| p.to_string_lossy().into_owned()),
                        scans: 0,
                    },
                );
            }
            let swap = read(dir.join("status"))
                .and_then(|s| {
                    s.lines()
                        .find_map(|l| l.strip_prefix("VmSwap:"))?
                        .split_whitespace()
                        .next()?
                        .parse::<u64>()
                        .ok()
                })
                .unwrap_or(0)
                * 1024;
            let gpus = gpu.process(&self.prev_gpu, &dir, pid, &st).map(|_| vec![]);
            let c = self.cache.get_mut(&pid).expect("inserted above");
            c.scans += 1;
            out.push(Proc {
                pid,
                ppid: st.ppid,
                name: st.name,
                cmd: c.cmd.clone(),
                cwd: c.cwd.clone(),
                user: self.users.get(&uid).cloned().unwrap_or_else(|| uid.to_string()),
                state: st.state,
                cpu: prev.map_or(0.0, |(s, p)| {
                    st.ticks.saturating_sub(p.ticks) as f64 / self.hz / s * 100.0
                }),
                rss: st.rss_pages * self.page,
                swap,
                threads: st.threads,
                nice: st.nice,
                read: rate(|c| c.read),
                write: rate(|c| c.write),
                read_total: count.read,
                write_total: count.write,
                gpus,
                age: (uptime - st.start as f64 / self.hz).max(0.0),
                start: st.start,
            });
            counts.insert(pid, count);
        }
        // Shared use can only be given to one process once all have been seen.
        let mut used = gpu.finish(now, &mut self.prev_gpu);
        for p in &mut out {
            if let (Some(gpus), Some(found)) = (&mut p.gpus, used.remove(&p.pid)) {
                *gpus = found;
            }
            // NVML lists everyone's processes, also ones we can't look into.
            if let Some(found) = self.nvidia_use.get(&p.pid) {
                p.gpus.get_or_insert_default().extend(found.iter().cloned());
            }
        }
        self.cache.retain(|pid, _| counts.contains_key(pid));
        self.prev_procs = Some((now, counts));
        out.sort_by(|a, b| b.cpu.total_cmp(&a.cpu));
        out
    }
}

fn sensors() -> (Vec<Sensor>, Vec<Sensor>) {
    let (mut temps, mut fans) = (vec![], vec![]);
    for h in dirs("/sys/class/hwmon") {
        if asleep(&h.join("device")) {
            continue;
        }
        let chip = read(h.join("name")).unwrap_or_default();
        for f in dirs(&h) {
            let file = base(&f);
            let Some(id) = file.strip_suffix("_input") else { continue };
            let (list, scale) = if id.starts_with("temp") {
                (&mut temps, 1000.0)
            } else if id.starts_with("fan") {
                (&mut fans, 1.0)
            } else {
                continue;
            };
            if let Some(v) = num::<f64>(&f) {
                let label = read(h.join(format!("{id}_label"))).unwrap_or_else(|| id.to_string());
                list.push(Sensor {
                    id: format!("{}/{id}", base(&h)),
                    chip: chip.clone(),
                    label,
                    value: v / scale,
                });
            }
        }
    }
    (temps, fans)
}

fn mounts(table: &str, class: &Path) -> Vec<Mount> {
    let mut blocks = HashMap::new();
    let all: Vec<(&str, String, Option<String>)> = table
        .lines()
        .filter_map(|l| {
            let mut f = l.split(' ');
            let (device, path) = (f.next()?, f.next()?);
            if !device.starts_with("/dev/") || device.starts_with("/dev/loop") {
                return None;
            }
            let block = blocks.entry(device).or_insert_with(|| block_name(device, class));
            Some((device, path.replace("\\040", " "), block.clone()))
        })
        .collect();
    let mut seen = std::collections::HashSet::new();
    all.iter()
        .filter_map(|(device, path, block)| {
            if !seen.insert(device) {
                return None;
            }
            let s = nix::sys::statvfs::statvfs(path.as_str()).ok()?;
            let frag = s.fragment_size();
            // As df does: blocks reserved for root count as neither used nor free.
            let used = (s.blocks() - s.blocks_free()) * frag;
            let mut shared: Vec<_> = all
                .iter()
                .filter(|(d, p, b)| p != path && (d == device || (b.is_some() && b == block)))
                .map(|(_, p, _)| p.clone())
                .collect();
            shared.sort();
            shared.dedup();
            Some(Mount {
                path: path.clone(),
                device: device.to_string(),
                total: used + s.blocks_available() * frag,
                used,
                block: block.clone(),
                activity: None,
                shared,
            })
        })
        .collect()
}

impl Gpu {
    fn point(&self) -> GpuPoint {
        GpuPoint { busy: self.busy, vram: self.vram_used, watts: self.watts, temp: self.temp }
    }
}

/// Finds a name in libdrm's list, whose lines are "device,\trevision,\tname".
fn marketing_name(list: &str, device: &str, revision: &str) -> Option<String> {
    let hex = |s: &str| u32::from_str_radix(s.trim().trim_start_matches("0x"), 16).ok();
    let want = (hex(device)?, hex(revision)?);
    list.lines().filter(|l| !l.starts_with('#')).find_map(|l| {
        let mut f = l.splitn(3, ',');
        let found = (hex(f.next()?)?, hex(f.next()?)?);
        (found == want).then_some(f.next()?.trim().to_string())
    })
}

/// Only reads ids the kernel keeps in memory, so it is safe on a sleeping GPU.
fn gpu_name(device: &Path) -> String {
    let id = |f: &str| read(device.join(f)).unwrap_or_default();
    let vendor = match id("vendor").as_str() {
        "0x1002" => "AMD",
        "0x10de" => "NVIDIA",
        "0x8086" => "Intel",
        _ => "GPU",
    };
    if vendor == "AMD"
        && let Some(list) = read("/usr/share/libdrm/amdgpu.ids")
        && let Some(name) = marketing_name(&list, &id("device"), &id("revision"))
    {
        return name;
    }
    let kind = if id("boot_vga") == "1" { "primary" } else { "secondary" };
    format!("{vendor} {kind}")
}

/// NVIDIA's driver has no hwmon entry, so its temperature is not in `sensors()`.
fn nvidia_sensor(g: &Gpu) -> Option<Sensor> {
    let value = g.temp.filter(|_| g.nvidia)?;
    Some(Sensor { id: format!("nvidia/{}", g.id), chip: "nvidia".into(), label: "GPU".into(), value })
}

/// Temperatures come from `sensors()`, so each one is only read once a second.
/// `cards` and `read_nvidia` are for GPUs run by NVIDIA's driver.
fn gpus(
    drm: &Path,
    temps: &[Sensor],
    names: &mut HashMap<String, String>,
    cards: &[Card],
    read_nvidia: &States,
) -> Vec<Gpu> {
    let target = |p: PathBuf| fs::read_link(p).ok().map(|t| base(&t));
    let mut seen = HashMap::new();
    let mut devices: Vec<(String, PathBuf)> = dirs(drm)
        .iter()
        .filter(|p| {
            base(p).strip_prefix("card").is_some_and(|n| n.bytes().all(|b| b.is_ascii_digit()))
        })
        .map(|p| {
            let d = p.join("device");
            (target(d.clone()).unwrap_or_else(|| base(p)), d)
        })
        .collect();
    for c in cards {
        if !devices.iter().any(|(id, _)| *id == c.id) {
            devices.push((c.id.clone(), c.device.clone()));
        }
    }
    devices
        .into_iter()
        .map(|(id, d)| {
            let driver = target(d.join("driver")).unwrap_or_default();
            let asleep = asleep(&d);
            let nvidia = driver == "nvidia";
            let state = read_nvidia.get(&id).filter(|_| nvidia && !asleep);
            if let Some(State::Read(nvidia::Reading { name: Some(name), .. })) = state {
                names.insert(id.clone(), name.clone());
            }
            let name = names.entry(id.clone()).or_insert_with(|| gpu_name(&d)).clone();
            let n = seen.entry(name.clone()).and_modify(|n| *n += 1).or_insert(1);
            let gpu = Gpu {
                id,
                name: if *n > 1 { format!("{name} {n}") } else { name },
                supported: driver == "amdgpu" || nvidia && state != Some(&State::Failed),
                asleep,
                nvidia,
                resting: state == Some(&State::Resting),
                ..Default::default()
            };
            if gpu.asleep {
                return gpu;
            }
            if nvidia {
                let Some(State::Read(r)) = state else { return gpu };
                return Gpu {
                    busy: r.busy,
                    vram_used: r.vram_used,
                    vram_total: r.vram_total,
                    watts: r.watts,
                    watts_limit: r.watts_limit,
                    core_mhz: r.core_mhz,
                    mem_mhz: r.mem_mhz,
                    temp: r.temp,
                    pcie: r.pcie,
                    pcie_in: r.pcie_in,
                    pcie_out: r.pcie_out,
                    perf_state: r.perf_state,
                    ..gpu
                };
            }
            let hwmon = dirs(d.join("hwmon")).into_iter().next().unwrap_or_default();
            let sensor = |f: &str| num::<f64>(hwmon.join(f));
            let clock = |label: &str| {
                let n = (1..=2).find(|n| {
                    read(hwmon.join(format!("freq{n}_label"))).as_deref() == Some(label)
                })?;
                sensor(&format!("freq{n}_input")).map(|hz| hz / 1e6)
            };
            let chip = format!("{}/", base(&hwmon));
            let temp = |label: &str| {
                temps.iter().find(|s| s.id.starts_with(&chip) && s.label == label).map(|s| s.value)
            };
            Gpu {
                busy: num(d.join("gpu_busy_percent")),
                vram_used: num(d.join("mem_info_vram_used")),
                vram_total: num(d.join("mem_info_vram_total")),
                gtt_used: num(d.join("mem_info_gtt_used")),
                gtt_total: num(d.join("mem_info_gtt_total")),
                watts: sensor("power1_average").or_else(|| sensor("power1_input")).map(|v| v / 1e6),
                // Integrated GPUs often have no limit to read, or report 0.
                watts_limit: sensor("power1_cap").filter(|v| *v > 0.0).map(|v| v / 1e6),
                core_mhz: clock("sclk"),
                mem_mhz: clock("mclk"),
                temp: temp("edge").or_else(|| temp("temp1")), // unlabelled on old cards
                temp_hotspot: temp("junction"),
                temp_mem: temp("mem"),
                ..gpu
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stat_survives_odd_names() {
        let s = "42 (a) b (c)) S 7 1 1 0 -1 0 0 0 0 0 30 12 0 0 20 -5 3 0 999 1000 55 0";
        let p = parse_stat(s).unwrap();
        assert_eq!((p.name.as_str(), p.state, p.ppid), ("a) b (c)", 'S', 7));
        assert_eq!((p.ticks, p.nice, p.threads), (42, -5, 3));
        assert_eq!((p.start, p.rss_pages), (999, 55));
        assert!(parse_stat("garbage").is_none());
        assert!(parse_stat(")(").is_none());
    }
    #[test]
    fn iowait_is_not_busy() {
        let (busy, user, system, iowait) =
            cpu_pct(&[0; 8], &[30, 10, 10, 30, 20, 0, 0, 0]);
        assert_eq!((busy, user, system, iowait), (50.0, 40.0, 10.0, 20.0));
        assert_eq!(cpu_pct(&[5; 8], &[5; 8]).0, 0.0);
    }
    /// Everything happens in the last quarter of a second.
    #[test]
    fn each_reader_gets_rates_since_its_own_last_reading() {
        let start = Instant::now();
        let reading = |ms: u64, busy: u64, bytes: u64| {
            let count = NetCount { rx_bytes: bytes, ..Default::default() };
            Reading {
                at: start + Duration::from_millis(ms),
                t: ms,
                counters: Counters {
                    cpu: vec![[busy, 0, 0, ms / 10 - busy, 0, 0, 0, 0]; 2],
                    disk: [bytes, 0, 0, 0, 0],
                    net: [("eth0".to_string(), count)].into(),
                    ..Default::default()
                },
                mem: [("MemTotal".to_string(), 100)].into(),
            }
        };
        let (first, mid, late) = (reading(0, 0, 0), reading(500, 0, 0), reading(750, 0, 0));
        let last = reading(1000, 20, 1000);
        let rates = |old: &Reading, new: &Reading| {
            let iface = |name: &str| Iface {
                name: name.into(),
                rx: 0.0,
                tx: 0.0,
                count: NetCount::default(),
                details: IfaceDetails { physical: true, ..Default::default() },
            };
            let ifaces = vec![iface("eth0"), iface("gone")];
            let mut snap = Snapshot { uptime: 9.0, ifaces, ..Default::default() };
            let mut point = Point { load1: 1.5, ..Default::default() };
            new.apply(old, &mut point, &mut snap);
            // Only what the reading covers is replaced.
            assert_eq!((point.load1, snap.uptime, snap.ifaces.len()), (1.5, 9.0, 1));
            assert_eq!((point.t, snap.mem_total), (new.t, 100));
            (point.cpu, point.threads[0], point.disk_read, point.net_rx)
        };
        assert_eq!(rates(&mid, &late), (0.0, 0, 0.0, 0.0));
        assert_eq!(rates(&late, &last), (80.0, 80, 4000.0, 4000.0));
        assert_eq!(rates(&first, &last), (20.0, 20, 1000.0, 1000.0));
        assert_eq!(rates(&last, &last), (0.0, 0, 0.0, 0.0));
    }
    #[test]
    fn psi_fields() {
        let p = parse_psi(
            "some avg10=1.50 avg60=2.00 avg300=0 total=1\nfull avg10=0.1 avg60=0.25 avg300=0 total=1",
        );
        assert_eq!((p.some10, p.some60, p.full60), (1.5, 2.0, 0.25));
    }
    #[test]
    fn loadavg_threads() {
        assert_eq!(parse_threads("0.50 0.40 0.30 3/1234 56789"), Some(1234));
        assert_eq!(parse_threads("0.50 0.40 0.30"), None);
        assert_eq!(parse_threads(""), None);
    }
    #[test]
    fn only_numeric_entries_are_processes() {
        let root = std::env::temp_dir().join(format!("vitals-proc-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for name in ["1", "42", "4194304", "self", "sys", "3a"] {
            fs::create_dir_all(root.join(name)).unwrap();
        }
        let found = count_procs(&root);
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(found, Some(3));
        assert_eq!(count_procs(&root), None);
    }
    #[test]
    fn disk_totals_are_known_from_the_first_scan() {
        let written = || {
            let io = read("/proc/self/io").unwrap();
            io.lines().find_map(|l| l.strip_prefix("write_bytes:")).unwrap().trim().parse::<u64>().unwrap()
        };
        let before = written();
        let procs = Sampler::new().procs();
        let me = procs.iter().find(|p| p.pid == std::process::id()).unwrap();
        // Other tests write files meanwhile, so the count can move.
        assert!((before..=written()).contains(&me.write_total.unwrap()));
        assert!(procs.iter().all(|p| p.read.is_none() == p.read_total.is_none()));
        assert!(procs.iter().all(|p| p.write.is_none() == p.write_total.is_none()));
    }
    #[test]
    fn memory_parts_add_up_to_the_total() {
        let parts = |used, reclaimable, free| MemParts { used, reclaimable, free };
        assert_eq!(mem_parts(100, 60, 25), parts(40, 35, 25));
        // Little cache: the kernel's reserve puts available below free.
        assert_eq!(mem_parts(100, 20, 25), parts(80, 0, 20));
        assert_eq!(mem_parts(100, 120, 110), parts(0, 0, 100));
        assert_eq!(mem_parts(0, 0, 0), MemParts::default());
        for (total, available, free) in [(100, 60, 25), (100, 20, 25), (100, 120, 5), (7, 0, 9)] {
            let p = mem_parts(total, available, free);
            assert_eq!(p.used + p.reclaimable + p.free, total);
            assert_eq!(p.used, total.saturating_sub(available));
        }
    }
    #[test]
    fn net_dev_fields() {
        let n = parse_net_dev(
            "Inter-|   Receive                    |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9 9 9 9 0 0 0 0 9 9 9 9 0 0 0 0
  eth0: 1000 10 1 2 0 0 0 0 2000 20 3 4 0 0 0 0
veth0:50 1 0 0 0 0 0 0 60 1 0 0 0 0 0 0
bad: 1 2",
        );
        assert_eq!(n.len(), 2);
        assert_eq!((n["veth0"].rx_bytes, n["veth0"].tx_bytes), (50, 60));
        let e = n["eth0"];
        assert_eq!((e.rx_bytes, e.rx_errors, e.rx_drops), (1000, 1, 2));
        assert_eq!((e.tx_bytes, e.tx_errors, e.tx_drops), (2000, 3, 4));
    }
    #[test]
    fn only_reliable_kinds_are_named() {
        assert_eq!(iface_kind("wlan0", "wlan", true, true), Some("Wi-Fi"));
        assert_eq!(iface_kind("eth0", "", true, true), Some("Ethernet"));
        assert_eq!(iface_kind("wwan0", "wwan", true, true), None);
        assert_eq!(iface_kind("docker0", "bridge", false, true), Some("Docker"));
        assert_eq!(iface_kind("br-0123456789ab", "bridge", false, true), Some("Docker"));
        assert_eq!(iface_kind("br-lan", "bridge", false, true), None);
        assert_eq!(iface_kind("tailscale0", "", false, false), Some("Tailscale"));
        assert_eq!(iface_kind("veth0", "", false, true), None);
    }
    #[test]
    fn virtual_traffic_is_kept_apart() {
        let iface = |name: &str, physical, rx, tx| Iface {
            name: name.into(),
            rx,
            tx,
            count: NetCount::default(),
            details: IfaceDetails { physical, ..Default::default() },
        };
        let all = [
            iface("eth0", true, 100.0, 10.0),
            iface("wlan0", true, 5.0, 0.0),
            iface("docker0", false, 40.4, 0.0),
            iface("veth0", false, 0.2, 0.0),
        ];
        assert_eq!(physical_total(&all), (105.0, 10.0));
        let active = active_rates(&all);
        assert_eq!(active.keys().collect::<Vec<_>>(), ["docker0", "eth0", "wlan0"]);
        assert_eq!(active["docker0"], [40, 0]);
    }
    #[test]
    fn block_activity_is_never_a_made_up_zero() {
        let a = parse_block("9 9 100 9 9 9 200 9 0 1000 9 0 0 0 0 0 0").unwrap();
        assert_eq!(a, [51200, 102400, 1000]);
        assert_eq!(parse_block("1 2 3"), None);
        assert_eq!(parse_block(""), None);
        let b = [a[0] + 4096, a[1], a[2] + 500];
        let got = activity(&a, &b, 2.0);
        assert_eq!(got, Some(Activity { read: 2048.0, write: 0.0, util: 25.0 }));
        assert_eq!(activity(&a, &[a[0], a[1], 9000], 1.0).unwrap().util, 100.0);
        // One counter going back is enough to distrust the rest.
        assert_eq!(activity(&a, &[0, a[1] + 1, a[2]], 1.0), None);
    }
    /// A fake /sys/class/powercap with two packages and everything that isn't one.
    #[test]
    fn only_whole_packages_count_as_cpu_power() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("vitals-power-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let put = |zone: &str, name: &str, energy: &str| {
            let d = root.join(zone);
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("name"), format!("{name}\n")).unwrap();
            fs::write(d.join("max_energy_range_uj"), "1000\n").unwrap();
            fs::write(d.join("energy_uj"), format!("{energy}\n")).unwrap();
        };
        let missing = packages(&root);
        fs::create_dir_all(root.join("intel-rapl")).unwrap();
        put("intel-rapl:0:0", "core", "1");
        put("intel-rapl:2", "psys", "2");
        put("intel-rapl-mmio:0", "package-0", "3");
        let others = packages(&root);
        put("intel-rapl:0", "package-0", "40");
        put("intel-rapl:1", "package-1", "50");
        let both = packages(&root);
        put("intel-rapl:1", "package-1", "garbage");
        let broken = packages(&root);
        let file = root.join("intel-rapl:1/energy_uj");
        fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
        let denied = fs::read(&file).is_err().then(|| packages(&root)); // root may read it anyway
        fs::remove_dir_all(&root).unwrap();

        let none = (CpuPower::Unavailable, Packages::new());
        assert_eq!([&missing, &others, &broken], [&none; 3]);
        let found = [("intel-rapl:0".to_string(), [40, 1000]), ("intel-rapl:1".to_string(), [50, 1000])];
        assert_eq!(both, (CpuPower::Readable, found.into()));
        // The other package alone would look like the total.
        assert!(denied.is_none_or(|d| d == (CpuPower::Denied, Packages::new())));
        assert_eq!(serde_json::to_string(&CpuPower::Denied).unwrap(), "\"denied\"");
    }
    #[test]
    fn cpu_watts_are_never_made_up() {
        let start = Instant::now();
        let max = 65_532_610_987;
        // Milliseconds running and suspended, then microjoules by package.
        let energy = |ms: u64, asleep: u64, uj: &[u64]| Energy {
            at: start + Duration::from_millis(ms),
            boot: Duration::from_millis(ms + asleep),
            packages: uj.iter().enumerate().map(|(i, v)| (i.to_string(), [*v, max])).collect(),
        };
        let first = energy(0, 0, &[5_000_000, max - 1_000_000]);
        let watts = |ms, asleep, uj: &[u64]| energy(ms, asleep, uj).watts_since(&first);
        assert_eq!(watts(2000, 0, &[25_000_000, max]), Some(10.5));
        assert_eq!(watts(500, 0, &[5_000_000, 4_000_000]), Some(10.0)); // the second wrapped
        assert_eq!(watts(1000, 0, &[5_000_000, max - 1_000_000]), Some(0.0));
        assert_eq!(watts(0, 0, &[5_000_000, max]), None);
        assert_eq!(watts(6000, 0, &[25_000_000, max]), None);
        assert_eq!(watts(1000, 3000, &[9, 9]), None);
        assert_eq!(watts(1000, 0, &[25_000_000]), None);
        assert_eq!(watts(1000, 0, &[]), None);
        assert_eq!(energy(1000, 0, &[]).watts_since(&energy(0, 0, &[])), None);
        // Without a known range a wrap can't be measured.
        let mut lost = energy(1000, 0, &[1, max]);
        lost.packages.get_mut("0").unwrap()[1] = 0;
        assert_eq!(lost.watts_since(&first), None);
    }
    /// Fake device links and /sys/class/block. The mount points only need to exist.
    #[test]
    fn mounts_are_matched_to_kernel_devices() {
        let root = std::env::temp_dir().join(format!("vitals-block-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let class = root.join("class");
        for (dir, iostats) in [("dm-0", "1"), ("sda", "0")] {
            fs::create_dir_all(class.join(dir).join("queue")).unwrap();
            fs::write(class.join(dir).join("queue/iostats"), iostats).unwrap();
            fs::write(class.join(dir).join("stat"), "1 0 2 0 1 0 4 0 0 7 0").unwrap();
        }
        fs::write(root.join("dm-0"), "").unwrap();
        fs::write(root.join("unknown"), "").unwrap();
        std::os::unix::fs::symlink("dm-0", root.join("vg-root")).unwrap();
        let name = |f: &str| block_name(root.join(f).to_str().unwrap(), &class);
        let names = [name("vg-root"), name("dm-0"), name("unknown"), name("gone")];
        let counts = [block_count(&class.join("dm-0")), block_count(&class.join("sda"))];
        let list = mounts(
            "tank /tank zfs rw 0 0
/dev/vitals-gone / btrfs rw,subvol=/@ 0 0
/dev/vitals-gone /proc btrfs rw,subvol=/@home 0 0
/dev/vitals-gone /a\\040b btrfs rw 0 0
/dev/vitals-other /sys ext4 rw 0 0
/dev/loop0 /dev squashfs ro 0 0",
            &class,
        );
        fs::remove_dir_all(&root).unwrap();

        let dm = Some("dm-0".to_string());
        assert_eq!(names, [dm.clone(), dm, None, None]);
        assert_eq!(counts, [Some([1024, 2048, 7]), None]);
        assert_eq!(list.len(), 2);
        assert_eq!((list[0].path.as_str(), &list[0].block), ("/", &None));
        assert_eq!(list[0].shared, ["/a b", "/proc"]);
        // Two devices that can't be matched aren't the same device.
        assert!(list[1].shared.is_empty() && list[1].activity.is_none());
    }
    #[test]
    fn gpu_names_match_device_and_revision() {
        let list = "# List of IDs\n\n1.0.0\n1681,\tC7,\tCard A\n1681,\tC8,\tCard B, big\n";
        assert_eq!(marketing_name(list, "0x1681", "0xc8").as_deref(), Some("Card B, big"));
        assert_eq!(marketing_name(list, "0x1681", "0x01"), None);
        assert_eq!(marketing_name(list, "", ""), None);
    }
    /// A fake /sys with one awake GPU, one asleep, one with nothing to read and
    /// one whose power limit is 0.
    #[test]
    fn gpu_readings_are_optional_and_skipped_while_asleep() {
        use std::os::unix::fs::symlink;
        let root = std::env::temp_dir().join(format!("vitals-gpu-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let put = |path: &str, value: &str| {
            let p = root.join(path);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, value).unwrap();
        };
        for (i, status) in ["active", "suspended", "unsupported", "active"].iter().enumerate() {
            put(&format!("0000:0{i}:00.0/power/runtime_status"), status);
            put(&format!("drm/card{i}/dev"), "");
            symlink(root.join(format!("0000:0{i}:00.0")), root.join(format!("drm/card{i}/device")))
                .unwrap();
        }
        put("drm/card0-HDMI-A-1/status", "connected");
        for dev in ["0000:00:00.0", "0000:01:00.0"] {
            put(&format!("{dev}/gpu_busy_percent"), "7\n");
            put(&format!("{dev}/mem_info_vram_used"), "1024\n");
            put(&format!("{dev}/hwmon/hwmon3/power1_input"), "26382000\n");
            put(&format!("{dev}/hwmon/hwmon3/power1_cap"), "130000000\n");
            put(&format!("{dev}/hwmon/hwmon3/power1_cap_max"), "150000000\n");
            put(&format!("{dev}/hwmon/hwmon3/freq1_label"), "sclk\n");
            put(&format!("{dev}/hwmon/hwmon3/freq1_input"), "2200000000\n");
        }
        put("0000:03:00.0/hwmon/hwmon4/power1_input", "9000000\n");
        put("0000:03:00.0/hwmon/hwmon4/power1_cap", "0\n");
        let edge = |id: &str, value| Sensor {
            id: id.into(),
            chip: "amdgpu".into(),
            label: "edge".into(),
            value,
        };
        let temps = [edge("hwmon30/temp1", 99.0), edge("hwmon3/temp1", 68.0)];
        let found = gpus(&root.join("drm"), &temps, &mut HashMap::new(), &[], &States::new());
        let none = gpus(&root.join("missing"), &temps, &mut HashMap::new(), &[], &States::new());
        fs::remove_dir_all(&root).unwrap();

        assert!(none.is_empty());
        assert_eq!(found.len(), 4);
        let g = &found[0];
        assert_eq!((g.id.as_str(), g.busy, g.vram_used), ("0000:00:00.0", Some(7.0), Some(1024)));
        assert_eq!((g.watts, g.core_mhz, g.temp), (Some(26.382), Some(2200.0), Some(68.0)));
        assert_eq!(g.watts_limit, Some(130.0));
        assert_eq!((found[3].watts, found[3].watts_limit), (Some(9.0), None));
        assert_eq!((g.vram_total, g.mem_mhz, g.temp_hotspot), (None, None, None));
        for (g, asleep) in [(&found[1], true), (&found[2], false)] {
            let (id, name) = (g.id.clone(), g.name.clone());
            assert_eq!(*g, Gpu { id, name, asleep, ..Default::default() });
        }
    }
    /// Cards 0 to 3 run by NVIDIA's driver: read, asleep, failed and resting. Card
    /// 4 has no DRM entry, card 5 has nouveau.
    #[test]
    fn nvidia_readings_go_to_the_right_card() {
        use std::os::unix::fs::symlink;
        let root = std::env::temp_dir().join(format!("vitals-nvidia-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let (drm, driver) = (root.join("drm"), root.join("drivers/nvidia"));
        fs::create_dir_all(&driver).unwrap();
        fs::write(driver.join("bind"), "").unwrap();
        let id = |i: usize| format!("0000:0{i}:00.0");
        for i in 0..6 {
            let dev = root.join(id(i));
            fs::create_dir_all(dev.join("power")).unwrap();
            let status = if i == 1 { "suspended" } else { "active" };
            fs::write(dev.join("power/runtime_status"), status).unwrap();
            fs::write(dev.join("vendor"), "0x10de").unwrap();
            if i == 5 {
                symlink("/drivers/nouveau", dev.join("driver")).unwrap();
            } else {
                symlink(&driver, dev.join("driver")).unwrap();
                symlink(&dev, driver.join(id(i))).unwrap();
            }
            if i != 4 {
                fs::create_dir_all(drm.join(format!("card{i}"))).unwrap();
                symlink(&dev, drm.join(format!("card{i}/device"))).unwrap();
            }
        }
        let reading = |temp| {
            State::Read(nvidia::Reading {
                name: Some("Card".into()),
                vram_used: Some(5),
                perf_state: Some(8),
                temp,
                procs: [(7, Some(3))].into(),
                ..Default::default()
            })
        };
        // The second one is from just before it fell asleep.
        let states = [reading(Some(50.0)), reading(Some(60.0)), State::Failed, State::Resting];
        let states: States =
            states.into_iter().enumerate().map(|(i, s)| (id(i), s)).chain([(id(4), reading(None))]).collect();
        let cards = nvidia::cards(&driver);
        let mut names = HashMap::new();
        let found = gpus(&drm, &[], &mut names, &cards, &states);
        let pending = gpus(&drm, &[], &mut names, &cards, &States::new());
        fs::remove_dir_all(&root).unwrap();

        assert_eq!(cards.len(), 5);
        let ids = |l: &[Gpu]| l.iter().map(|g| g.id.clone()).collect::<Vec<_>>();
        assert_eq!(ids(&found), [0, 1, 2, 3, 5, 4].map(id));
        assert_eq!(ids(&pending), ids(&found));
        let supported = |l: &[Gpu]| l.iter().map(|g| g.supported).collect::<Vec<_>>();
        assert_eq!(supported(&found), [true, true, false, true, false, true]);
        assert_eq!(supported(&pending), [true, true, true, true, false, true]);
        assert_eq!((found[0].name.as_str(), found[5].name.as_str()), ("Card", "Card 2"));
        assert_eq!((found[0].vram_used, found[0].busy, found[0].temp_mem), (Some(5), None, None));
        assert!(found[1].asleep && !found[1].resting && found[1].vram_used.is_none());
        assert!(found[3].resting && found[3].vram_used.is_none());
        assert_eq!([0, 1, 3].map(|i| found[i].perf_state), [Some(8), None, None]);
        assert!(!found[4].nvidia);
        let sensors: Vec<_> = found.iter().filter_map(nvidia_sensor).collect();
        assert_eq!(sensors.len(), 1);
        assert_eq!((sensors[0].id.as_str(), sensors[0].value), ("nvidia/0000:00:00.0", 50.0));

        let used = &nvidia::by_process(&states)[&7];
        assert_eq!(used.len(), 3);
        assert!(used.iter().all(|u| u.busy.is_none() && u.vram == Some(3) && u.memory_only));
        // GPUs of other drivers must look the same to scripts as before.
        let json = serde_json::to_string(&found[4]).unwrap();
        assert!(!json.contains("nvidia") && !json.contains("resting"));
    }
}
