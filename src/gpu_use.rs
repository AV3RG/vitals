//! How much of each GPU every process uses, from the kernel's "DRM client usage
//! stats" in /proc/PID/fdinfo. A client is one opening of the GPU, and several
//! file descriptors and processes can share it.
use crate::sample::{Stat, asleep, base, dirs, read};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;
use std::time::Instant;

#[derive(Clone, Serialize, Debug, PartialEq)]
pub struct GpuUse {
    /// Same id as `Gpu::id`.
    pub id: String,
    /// Percent of the time the busiest engine worked for this process. None
    /// until there are two readings to compare.
    pub busy: Option<f64>,
    pub vram: Option<u64>,
    /// The driver can't say how busy a process keeps the GPU.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub memory_only: bool,
}

/// Nanoseconds each engine has worked. Ones never used are missing.
type Engines = BTreeMap<String, u64>;

#[derive(Default, Debug, PartialEq)]
struct Stats {
    client: u64,
    engines: Engines,
    vram: Option<u64>,
}
fn parse_fdinfo(s: &str) -> Option<Stats> {
    let (mut out, mut client, mut old_vram) = (Stats::default(), None, None);
    for (k, v) in s.lines().filter_map(|l| l.split_once(':')) {
        let mut words = v.split_whitespace();
        let Some(n) = words.next().and_then(|n| n.parse::<u64>().ok()) else { continue };
        let size = match words.next() {
            Some("KiB") => n << 10,
            Some("MiB") => n << 20,
            _ => n,
        };
        match k {
            "drm-client-id" => client = Some(n),
            "drm-resident-vram" => out.vram = Some(size),
            "drm-memory-vram" => old_vram = Some(size), // name used by older kernels
            _ => {
                if let Some(e) = k.strip_prefix("drm-engine-")
                    && !e.starts_with("capacity-")
                {
                    out.engines.insert(e.into(), n);
                }
            }
        }
    }
    out.client = client?;
    out.vram = out.vram.or(old_vram);
    Some(out)
}

/// GPU id and client id. The kernel never gives a client id out twice.
type Key = (String, u64);
#[derive(Clone, Copy)]
struct Holder {
    pid: u32,
    ppid: u32,
    start: u64,
}
/// A shared client counts once, for one process. A child that inherited it
/// counts with its parent. Otherwise the newest process is the user: older ones
/// are brokers, such as logind or X, that opened the GPU and handed it over.
fn owner(holders: &[Holder]) -> Option<u32> {
    holders
        .iter()
        .filter(|h| !holders.iter().any(|p| p.pid == h.ppid))
        .max_by_key(|h| (h.start, h.pid))
        .map(|h| h.pid)
}

/// Listing every file of every process is the slow part, so a process without
/// GPU files is only looked at again every this many scans, about 10 seconds.
const RECHECK: u32 = 5;
/// What the last scan left for the next one.
#[derive(Default)]
pub struct Before {
    scans: u32,
    times: Option<(Instant, HashMap<Key, Engines>)>,
    /// PID and start time of processes that had no GPU files.
    without: HashMap<u32, u64>,
}

pub struct Scan {
    /// Device files such as renderD128, with the id of the GPU behind them.
    nodes: HashMap<String, String>,
    clients: HashMap<Key, (Stats, Vec<Holder>)>,
    without: HashMap<u32, u64>,
}
impl Scan {
    /// Current kernels answer fdinfo from memory without waking the GPU, but
    /// that isn't promised, so files of a sleeping GPU are not read.
    pub fn new(drm: &Path) -> Self {
        let target = |p: &Path| fs::read_link(p).ok().map(|t| base(&t));
        let nodes = dirs(drm)
            .iter()
            .filter(|p| !base(p).contains('-')) // connectors, such as card0-DP-1
            .filter_map(|p| {
                let d = p.join("device");
                let amd = target(&d.join("driver")).as_deref() == Some("amdgpu");
                (amd && !asleep(&d)).then_some((base(p), target(&d)?))
            })
            .collect();
        Self { nodes, clients: HashMap::new(), without: HashMap::new() }
    }

    /// `dir` is /proc/PID. None means the kernel won't let us look.
    pub fn process(&mut self, before: &Before, dir: &Path, pid: u32, st: &Stat) -> Option<()> {
        let turn = pid.wrapping_add(before.scans).is_multiple_of(RECHECK);
        if !turn && before.without.get(&pid) == Some(&st.start) {
            self.without.insert(pid, st.start);
            return Some(());
        }
        let mut found = false;
        // Most processes have no GPU files, and a readlink costs far less than
        // opening fdinfo.
        for fd in fs::read_dir(dir.join("fd")).ok()?.flatten() {
            let Ok(file) = fs::read_link(fd.path()) else { continue };
            let Ok(node) = file.strip_prefix("/dev/dri") else { continue };
            found = true;
            let Some(gpu) = node.to_str().and_then(|n| self.nodes.get(n)) else { continue };
            let info = read(dir.join("fdinfo").join(fd.file_name()));
            let Some(stats) = info.and_then(|s| parse_fdinfo(&s)) else { continue };
            let (_, holders) = self
                .clients
                .entry((gpu.clone(), stats.client))
                .or_insert_with(|| (stats, vec![]));
            if holders.last().is_none_or(|h| h.pid != pid) {
                holders.push(Holder { pid, ppid: st.ppid, start: st.start });
            }
        }
        if !found {
            self.without.insert(pid, st.start);
        }
        Some(())
    }

    pub fn finish(self, now: Instant, before: &mut Before) -> HashMap<u32, Vec<GpuUse>> {
        let old = before.times.take();
        let secs = old.as_ref().map_or(1.0, |(t, _)| (now - *t).as_secs_f64().max(0.001));
        let mut times = HashMap::new();
        // Engine time is added up over a process's clients before picking the busiest.
        let mut sums: BTreeMap<(u32, String), (Option<Engines>, Option<u64>)> = BTreeMap::new();
        for (key, (mut stats, holders)) in self.clients {
            let Some(pid) = owner(&holders) else { continue };
            let (engines, vram) = sums.entry((pid, key.0.clone())).or_default();
            if let Some(v) = stats.vram {
                *vram = Some(vram.unwrap_or(0) + v);
            }
            if let Some(was) = old.as_ref().and_then(|(_, m)| m.get(&key)) {
                // A counter may briefly step back. The kernel asks readers to
                // keep the higher value until it catches up.
                for (e, &ns) in was {
                    let v = stats.engines.entry(e.clone()).or_default();
                    *v = ns.max(*v);
                }
                let engines = engines.get_or_insert_default();
                for (e, ns) in &stats.engines {
                    *engines.entry(e.clone()).or_default() += ns - was.get(e).unwrap_or(&0);
                }
            }
            times.insert(key, stats.engines);
        }
        *before = Before {
            scans: before.scans.wrapping_add(1),
            times: Some((now, times)),
            without: self.without,
        };
        let mut out: HashMap<u32, Vec<GpuUse>> = HashMap::new();
        for ((pid, id), (engines, vram)) in sums {
            // Overlapping jobs each count their own time, which can pass 100%.
            let busy = engines.map(|e| {
                (e.into_values().max().unwrap_or(0) as f64 / 1e9 / secs * 100.0).min(100.0)
            });
            out.entry(pid).or_default().push(GpuUse { id, busy, vram, memory_only: false });
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::time::Duration;

    #[test]
    fn fdinfo_fields() {
        let s = parse_fdinfo(
            "pos:\t0\nflags:\t02100002\ndrm-driver:\tamdgpu\ndrm-client-id:\t42\n\
             drm-pdev:\t0000:03:00.0\npasid:\t7\ndrm-total-vram:\t9 MiB\n\
             drm-resident-vram:\t2 MiB\ndrm-memory-vram:\t2048 KiB\n\
             drm-engine-capacity-gfx:\t2\ndrm-engine-gfx:\t1500 ns\ndrm-engine-enc:\t20 ns",
        )
        .unwrap();
        assert_eq!((s.client, s.vram), (42, Some(2 << 20)));
        assert_eq!(s.engines, BTreeMap::from([("gfx".into(), 1500), ("enc".into(), 20)]));
        let old = parse_fdinfo("drm-client-id: 1\ndrm-memory-vram: 3 KiB").unwrap();
        assert_eq!(old.vram, Some(3072));
        assert_eq!(parse_fdinfo("drm-client-id: 1").unwrap().vram, None);
        assert_eq!(parse_fdinfo("pos:\t0\nflags:\t02"), None);
    }
    #[test]
    fn shared_clients_have_one_owner() {
        let h = |pid, ppid, start| Holder { pid, ppid, start };
        assert_eq!(owner(&[h(10, 1, 5)]), Some(10));
        assert_eq!(owner(&[h(10, 1, 5), h(11, 10, 6), h(12, 11, 7)]), Some(10)); // forks
        assert_eq!(owner(&[h(10, 1, 5), h(90, 1, 50)]), Some(90)); // handed over
        assert_eq!(owner(&[]), None);
    }

    /// A fake /sys and /proc: GPU 0 awake, GPU 1 asleep, GPU 2 from another driver.
    #[test]
    fn scans_awake_gpus_and_counts_clients_once() {
        let root = std::env::temp_dir().join(format!("vitals-gpu-use-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let drm = root.join("drm");
        for (i, (status, driver)) in
            [("active", "amdgpu"), ("suspended", "amdgpu"), ("active", "i915")].iter().enumerate()
        {
            let dev = root.join(format!("0000:0{i}:00.0"));
            fs::create_dir_all(dev.join("power")).unwrap();
            fs::write(dev.join("power/runtime_status"), status).unwrap();
            symlink(format!("/drivers/{driver}"), dev.join("driver")).unwrap();
            for node in [format!("card{i}"), format!("renderD{}", 128 + i)] {
                fs::create_dir_all(drm.join(&node)).unwrap();
                symlink(&dev, drm.join(&node).join("device")).unwrap();
            }
        }
        let fd = |pid: u32, fd: u32, target: &str, info: &str| {
            let dir = root.join(pid.to_string());
            fs::create_dir_all(dir.join("fd")).unwrap();
            fs::create_dir_all(dir.join("fdinfo")).unwrap();
            let _ = symlink(target, dir.join(format!("fd/{fd}")));
            fs::write(dir.join(format!("fdinfo/{fd}")), info).unwrap();
        };
        let info = |client: u32, gfx: u64, enc: u64| {
            format!(
                "drm-client-id: {client}\ndrm-resident-vram: 1 MiB\n\
                 drm-engine-gfx: {gfx} ns\ndrm-engine-enc: {enc} ns"
            )
        };
        let start = Instant::now();
        let mut before = Before::default();
        let mut scan = |secs| {
            let mut s = Scan::new(&drm);
            for pid in [10, 11, 12] {
                let st = Stat {
                    name: String::new(),
                    state: 'S',
                    ppid: if pid == 11 { 10 } else { 1 },
                    ticks: 0,
                    nice: 0,
                    threads: 1,
                    start: pid as u64,
                    rss_pages: 0,
                };
                assert!(s.process(&before, &root.join(pid.to_string()), pid, &st).is_some());
                assert!(s.process(&before, &root.join("unreadable"), pid + 100, &st).is_none());
            }
            s.finish(start + Duration::from_secs(secs), &mut before)
        };
        let mb = |n: u64| Some(n << 20);
        let one = |busy, vram| {
            vec![GpuUse { id: "0000:00:00.0".into(), busy, vram, memory_only: false }]
        };

        // Two descriptors and a child share client 1; client 2 is a second opening.
        fd(10, 3, "/dev/dri/renderD128", &info(1, 1_000, 0));
        fd(10, 4, "/dev/dri/card0", &info(1, 1_000, 0));
        fd(10, 5, "/dev/dri/renderD128", &info(2, 0, 0));
        fd(11, 3, "/dev/dri/renderD128", &info(1, 1_000, 0));
        // Asleep, another driver, and not a GPU at all.
        fd(12, 3, "/dev/dri/renderD129", &info(3, 5, 5));
        fd(12, 4, "/dev/dri/renderD130", &info(4, 5, 5));
        fd(12, 5, "/dev/null", &info(5, 5, 5));
        let first = scan(0);
        assert_eq!(first, HashMap::from([(10, one(None, mb(2)))]));

        // Over 2 s: gfx worked 0.5 s for one client and 0.5 s for the other.
        let half = 500_000_000;
        for n in [3, 4] {
            fd(10, n, "/dev/dri/renderD128", &info(1, half + 1_000, 0));
        }
        fd(11, 3, "/dev/dri/renderD128", &info(1, half + 1_000, 0));
        fd(10, 5, "/dev/dri/renderD128", &info(2, half, half));
        assert_eq!(scan(2), HashMap::from([(10, one(Some(50.0), mb(2)))]));

        // A counter that steps back reads as idle, and only counts past its peak.
        fd(10, 5, "/dev/dri/renderD128", &info(2, 0, 0));
        assert_eq!(scan(4)[&10], one(Some(0.0), mb(2)));
        fd(10, 5, "/dev/dri/renderD128", &info(2, 2 * half, 0));
        assert_eq!(scan(6)[&10], one(Some(25.0), mb(2)));
        fd(10, 5, "/dev/dri/renderD128", &info(2, 100 * half, 0));
        assert_eq!(scan(8)[&10], one(Some(100.0), mb(2)));

        // A process that had no GPU files is noticed within RECHECK scans.
        fs::remove_dir_all(root.join("12")).unwrap();
        fd(12, 5, "/dev/null", "");
        (10..10 + RECHECK as u64).for_each(|t| assert!(!scan(t).contains_key(&12)));
        fd(12, 6, "/dev/dri/renderD128", &info(6, 0, 0));
        let seen = (20..20 + RECHECK as u64).filter(|t| scan(*t).contains_key(&12)).count();
        assert!(seen >= 1);
        assert!(scan(30).contains_key(&12) && scan(31).contains_key(&12));
        fs::remove_dir_all(&root).unwrap();
    }
}
