//! Readings for the container Vitals runs in, from cgroup v2, as /proc and /sys
//! describe the whole machine there. On a host none of this is used.
use crate::sample::{Gpu, Iface, Point, Psi, Snapshot, base, dirs, mem_parts, parse_psi, read};
use serde::Serialize;
use std::path::{Path, PathBuf};

pub const ROOT: &str = "/sys/fs/cgroup";
/// The kernel gives the first PID namespace, the machine's own, this fixed name.
const HOST_PIDS: &str = "pid:[4026531836]";

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Scope {
    Host,
    Container,
}

/// What the page needs to know to describe the readings.
#[derive(Clone, Serialize, Default, Debug, PartialEq)]
pub struct Container {
    /// How many CPUs it may keep busy, which can be a fraction.
    pub cpus: Option<f64>,
    /// Without a limit of its own, the machine's total is the limit.
    pub cpu_limited: bool,
    pub memory_limited: bool,
    /// Percent of scheduling periods in which it was held back by its quota.
    pub throttled: Option<f64>,
    /// It was started so that it sees the machine's processes or network.
    pub host_processes: bool,
    pub host_network: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Cgroup {
    /// The container's own, then those above it that we can see, whose limits count too.
    dirs: Vec<PathBuf>,
    host_processes: bool,
}
impl Cgroup {
    /// `own` is /proc/self/cgroup. None means the readings are for the whole machine.
    ///
    /// cgroup.type exists in every cgroup except the machine's root. Seeing it at the
    /// top therefore means a container. A systemd service sees the real root there,
    /// whatever limits it has itself.
    pub fn find(root: &Path, own: &str, scope: Option<Scope>) -> Result<Option<Self>, String> {
        let contained = root.join("cgroup.type").exists();
        let dirs = match scope {
            Some(Scope::Host) => return Ok(None),
            None if !contained => return Ok(None),
            _ if contained => vec![root.to_path_buf()],
            _ => {
                let path = own.lines().find_map(|l| l.strip_prefix("0::/")).unwrap_or_default();
                let dir = root.join(path);
                if path.contains("..") || !dir.join("cgroup.type").exists() {
                    return Err("--scope container needs a cgroup v2 other than the root".into());
                }
                dir.ancestors().take_while(|d| *d != root).map(Path::to_path_buf).collect()
            }
        };
        let host_processes = std::fs::read_link("/proc/self/ns/pid")
            .is_ok_and(|p| p.as_os_str() == HOST_PIDS);
        Ok(Some(Self { dirs, host_processes }))
    }

    fn lowest(&self, file: &str, parse: fn(&str) -> Option<f64>) -> Option<f64> {
        self.dirs.iter().filter_map(|d| parse(&read(d.join(file))?)).reduce(f64::min)
    }
    pub fn read(&self, page: u64) -> Reading {
        let own = |file: &str| read(self.dirs[0].join(file));
        let bytes = |s: &str| s.parse().ok(); // not a number when it is "max"
        let (cpu, memory) = (own("cpu.stat"), own("memory.stat"));
        let cpu = |k: &str| field(cpu.as_ref()?, k);
        let memory = |k: &str| field(memory.as_ref()?, k);
        let current = |file: &str| own(file)?.parse().ok();
        let psi = |k: &str| own(&format!("{k}.pressure")).map(|s| parse_psi(&s));
        Reading {
            cpu: ["usage_usec", "user_usec", "system_usec"].map(cpu),
            periods: ["nr_periods", "nr_throttled"].map(cpu),
            quota: self.lowest("cpu.max", parse_quota),
            cpuset: self.lowest("cpuset.cpus.effective", count_cpus),
            mem: current("memory.current"),
            mem_max: self.lowest("memory.max", bytes).map(|v| v as u64),
            inactive_file: memory("inactive_file"),
            cached: memory("file"),
            swap: current("memory.swap.current"),
            swap_max: self.lowest("memory.swap.max", bytes).map(|v| v as u64),
            swapped: ["pswpin", "pswpout"].map(|k| Some(memory(k)? * page)),
            threads: current("pids.current").map(|n| n as u32),
            psi: ["cpu", "memory", "io"].map(psi),
            host_processes: self.host_processes,
        }
    }
}

fn field(stat: &str, key: &str) -> Option<u64> {
    stat.lines().find_map(|l| l.strip_prefix(key)?.strip_prefix(' ')?.parse().ok())
}
/// "150000 100000" is 1.5 CPUs; "max 100000" is no limit.
fn parse_quota(s: &str) -> Option<f64> {
    let (quota, period) = s.split_once(' ')?;
    let (quota, period): (f64, f64) = (quota.parse().ok()?, period.parse().ok()?);
    (period > 0.0).then_some(quota / period)
}
/// A list such as "0-3,8".
fn count_cpus(s: &str) -> Option<f64> {
    let count = |part: &str| {
        let (a, b) = part.split_once('-').unwrap_or((part, part));
        (b.parse::<u32>().ok()? + 1).checked_sub(a.parse().ok()?)
    };
    s.split(',').map(count).sum::<Option<u32>>().filter(|n| *n > 0).map(f64::from)
}

/// None is not readable, or for a limit, not set.
pub struct Reading {
    /// Microseconds in total, in apps and in the kernel.
    cpu: [Option<u64>; 3],
    periods: [Option<u64>; 2],
    quota: Option<f64>,
    cpuset: Option<f64>,
    mem: Option<u64>,
    mem_max: Option<u64>,
    inactive_file: Option<u64>,
    cached: Option<u64>,
    swap: Option<u64>,
    swap_max: Option<u64>,
    swapped: [Option<u64>; 2],
    threads: Option<u32>,
    psi: [Option<Psi>; 3],
    host_processes: bool,
}
impl Reading {
    /// Replaces the machine's figures with the container's, and removes those that
    /// have no counterpart. `point` and `snap` hold the machine's when this is called.
    pub fn apply(&self, old: &Self, secs: f64, point: &mut Point, snap: &mut Snapshot) {
        let since = |a: Option<u64>, b: Option<u64>| Some(b?.saturating_sub(a?) as f64);
        let info = snap.container.get_or_insert_default();
        info.host_processes = self.host_processes;

        let all = Some(snap.cores.len() as f64).filter(|n| *n > 0.0);
        info.cpus = [self.quota, self.cpuset, all].into_iter().flatten().reduce(f64::min);
        info.cpu_limited = all.is_some_and(|all| info.cpus.is_some_and(|n| n < all));
        let share = |i: usize| Some(since(old.cpu[i], self.cpu[i])? / secs / 1e4 / info.cpus?);
        // A quota can be exceeded for a moment.
        let fit = share(0).map_or(1.0, |busy| 100.0 / busy.max(100.0));
        [point.cpu, point.user, point.system] = [0, 1, 2].map(|i| share(i).map(|v| v * fit));
        let [periods, held] = [0, 1].map(|i| since(old.periods[i], self.periods[i]));
        info.throttled = self.quota.and(held).zip(periods).map(|(h, n)| h / n.max(1.0) * 100.0);

        // As Docker counts it: without the file cache that is first to be dropped.
        let used = self.mem.zip(self.inactive_file).map(|(all, cache)| all.saturating_sub(cache));
        info.memory_limited = self.mem_max.is_some_and(|max| max < snap.mem_total);
        snap.mem_total = self.mem_max.unwrap_or(u64::MAX).min(snap.mem_total);
        let total = snap.mem_total;
        point.mem_used = used;
        // The machine can run out before the container reaches its limit.
        snap.mem_available =
            used.zip(snap.mem_available).map(|(used, host)| total.saturating_sub(used).min(host));
        snap.mem_cached = self.cached;
        // Without a limit, the rest of the memory is not free but anyone's.
        snap.memory = used.zip(self.mem).filter(|_| info.memory_limited).map(|(used, all)| {
            mem_parts(total, total.saturating_sub(used), total.saturating_sub(all))
        });
        point.swap_used = self.swap;
        snap.swap_total = self
            .swap
            .and(snap.swap_total)
            .map(|host| self.swap_max.unwrap_or(u64::MAX).min(host));
        [point.swap_in, point.swap_out] =
            [0, 1].map(|i| Some(since(old.swapped[i], self.swapped[i])? / secs));

        [snap.psi_cpu, snap.psi_mem, snap.psi_io] = self.psi.clone();
        [point.psi_cpu, point.psi_mem, point.psi_io] =
            self.psi.each_ref().map(|p| Some(p.as_ref()?.some10));
        if !self.host_processes {
            point.thread_total = self.threads;
        }

        point.threads.clear();
        point.temps.clear();
        point.fans.clear();
        (point.iowait, point.load1, point.cpu_temp) = (None, None, None);
        (point.disk_read, point.disk_write) = (None, None);
        (point.disk_wait_ms, point.disk_util) = (None, None);
        snap.cores.clear();
        snap.core_mhz.clear();
        snap.temps.clear();
        snap.fans.clear();
        snap.mounts.clear();
        snap.max_mhz = 0.0;
        (snap.load, snap.battery) = (None, None);
        (snap.power_profile, snap.governor) = (None, None);
    }
}

/// A container's own interfaces aren't hardware, but they are the nearest to it that
/// it has, so they are what its traffic is counted on. Returns whether it uses the
/// machine's network instead.
pub fn adopt_ifaces(ifaces: &mut [Iface], class: &Path) -> bool {
    if ifaces.iter().any(|i| i.details.physical) {
        return true;
    }
    for i in ifaces {
        let dir = class.join(&i.name);
        // Not tunnels, bridges and what is attached to those: that would count twice.
        let ethernet = read(dir.join("type")).as_deref() == Some("1");
        i.details.physical =
            ethernet && !dir.join("bridge").exists() && !dir.join("master").exists();
        i.details.speed = None; // made up for virtual ones
    }
    false
}

/// /sys lists every GPU in the machine, /dev only the ones passed in.
pub fn passed_in(gpu: &Gpu) -> bool {
    if gpu.nvidia {
        return Path::new("/dev/nvidiactl").exists();
    }
    let nodes = dirs(Path::new("/sys/bus/pci/devices").join(&gpu.id).join("drm"));
    nodes.iter().any(|n| Path::new("/dev/dri").join(base(n)).exists())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sample::{IfaceDetails, NetCount};
    use std::fs;

    const GB: u64 = 1 << 30;

    struct Tree(PathBuf);
    impl Tree {
        fn new(name: &str, files: &[(&str, &str)]) -> Self {
            let root = std::env::temp_dir().join(format!("vitals-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(&root).unwrap();
            let tree = Self(root);
            files.iter().for_each(|(path, text)| tree.put(path, text));
            tree
        }
        fn put(&self, path: &str, text: &str) {
            let p = self.0.join(path);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        }
        fn find(&self, own: &str, scope: Option<Scope>) -> Option<Cgroup> {
            Cgroup::find(&self.0, own, scope).unwrap()
        }
    }
    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// A machine with 8 CPUs, 16 GB of memory, 10 of it available, and 4 GB of swap.
    fn machine() -> (Point, Snapshot) {
        let point = Point {
            cpu: Some(90.0),
            iowait: Some(1.0),
            load1: Some(9.0),
            mem_used: Some(6 * GB),
            disk_util: Some(50.0),
            thread_total: Some(4000),
            threads: vec![90; 8],
            ..Default::default()
        };
        let snap = Snapshot {
            cores: vec![90.0; 8],
            load: Some([9.0; 3]),
            mem_total: 16 * GB,
            mem_available: Some(10 * GB),
            swap_total: Some(4 * GB),
            governor: Some("powersave".into()),
            ..Default::default()
        };
        (point, snap)
    }
    fn apply(old: &Reading, new: &Reading, secs: f64) -> (Point, Snapshot) {
        let (mut point, mut snap) = machine();
        new.apply(old, secs, &mut point, &mut snap);
        (point, snap)
    }

    const LIMITED: &[(&str, &str)] = &[
        ("cgroup.type", "domain\n"),
        ("cpu.stat", "usage_usec 1000000\nuser_usec 600000\nsystem_usec 400000\nnr_periods 10\nnr_throttled 2\n"),
        ("cpu.max", "150000 100000\n"),
        ("cpuset.cpus.effective", "0-3,6\n"),
        ("memory.current", "1073741824\n"),
        ("memory.max", "2147483648\n"),
        ("memory.stat", "anon 5\nfile 536870912\ninactive_file 268435456\npswpin 10\npswpout 0\n"),
        ("memory.swap.current", "1000\n"),
        ("memory.swap.max", "1073741824\n"),
        ("pids.current", "12\n"),
        ("cpu.pressure", "some avg10=3.00 avg60=2.00 avg300=0.00 total=1\n"),
    ];

    #[test]
    fn a_limited_container_is_measured_against_its_limits() {
        let tree = Tree::new("limited", LIMITED);
        let cgroup = tree.find("0::/\n", None).unwrap();
        let old = cgroup.read(4096);
        // 1.2 seconds of CPU time in 2 seconds, on 1.5 CPUs.
        tree.put("cpu.stat", "usage_usec 2200000\nuser_usec 1500000\nsystem_usec 700000\nnr_periods 30\nnr_throttled 7\n");
        tree.put("memory.stat", "file 536870912\ninactive_file 268435456\npswpin 12\npswpout 0\n");
        let (point, snap) = apply(&old, &cgroup.read(4096), 2.0);

        let info = snap.container.unwrap();
        assert_eq!((info.cpus, info.cpu_limited, info.memory_limited), (Some(1.5), true, true));
        assert_eq!(info.throttled, Some(25.0));
        let near = |v: Option<f64>, want: f64| assert!((v.unwrap() - want).abs() < 1e-9, "{v:?}");
        near(point.cpu, 40.0);
        near(point.user, 30.0);
        near(point.system, 10.0);
        assert_eq!((point.mem_used, snap.mem_total), (Some(3 * GB / 4), 2 * GB));
        assert_eq!((snap.mem_available, snap.mem_cached), (Some(5 * GB / 4), Some(GB / 2)));
        let parts = snap.memory.unwrap();
        assert_eq!((parts.used, parts.reclaimable, parts.free), (3 * GB / 4, GB / 4, GB));
        assert_eq!((point.swap_used, snap.swap_total), (Some(1000), Some(GB)));
        assert_eq!((point.swap_in, point.swap_out), (Some(4096.0), Some(0.0)));
        assert_eq!((point.psi_cpu, snap.psi_cpu.unwrap().some60), (Some(3.0), 2.0));

        // Not readable here, and the machine's figures must not show through.
        assert!(point.psi_mem.is_none() && snap.psi_mem.is_none());
        assert_eq!((point.iowait, point.load1, point.disk_util), (None, None, None));
        assert!(point.threads.is_empty() && snap.cores.is_empty());
        assert!(snap.load.is_none() && snap.governor.is_none());
    }

    #[test]
    fn a_burst_stays_within_full_use() {
        let tree = Tree::new("burst", LIMITED);
        let cgroup = tree.find("0::/\n", None).unwrap();
        let old = cgroup.read(1);
        tree.put("cpu.stat", "usage_usec 5000000\nuser_usec 3600000\nsystem_usec 1400000\n");
        let (point, snap) = apply(&old, &cgroup.read(1), 1.0);
        assert_eq!(point.cpu, Some(100.0));
        assert!((point.user.unwrap() + point.system.unwrap() - 100.0).abs() < 1e-9);
        assert_eq!(snap.container.unwrap().throttled, None);
    }

    #[test]
    fn without_limits_the_machine_is_the_limit() {
        let tree = Tree::new("unlimited", LIMITED);
        for (path, text) in [
            ("cpu.max", "max 100000\n"),
            ("cpuset.cpus.effective", "0-7\n"),
            ("memory.max", "max\n"),
            ("memory.swap.max", "max\n"),
        ] {
            tree.put(path, text);
        }
        let cgroup = tree.find("0::/\n", None).unwrap();
        let old = cgroup.read(4096);
        tree.put("cpu.stat", "usage_usec 3000000\nuser_usec 2600000\nsystem_usec 400000\n");
        let (point, snap) = apply(&old, &cgroup.read(4096), 1.0);
        let info = snap.container.unwrap();
        assert_eq!((info.cpus, info.cpu_limited, info.memory_limited), (Some(8.0), false, false));
        assert_eq!((point.cpu, info.throttled), (Some(25.0), None));
        assert_eq!((point.mem_used, snap.mem_total), (Some(3 * GB / 4), 16 * GB));
        // Others use the machine too: 10 GB are left, not 15.25, and "free" means nothing.
        assert_eq!((snap.mem_available, snap.memory), (Some(10 * GB), None));
        assert_eq!(snap.swap_total, Some(4 * GB));
    }

    #[test]
    fn what_cannot_be_read_is_absent() {
        let tree = Tree::new("bare", &[("cgroup.type", "domain\n")]);
        let cgroup = tree.find("0::/\n", None).unwrap();
        let (point, snap) = apply(&cgroup.read(1), &cgroup.read(1), 1.0);
        assert_eq!((point.cpu, point.user, point.system), (None, None, None));
        assert_eq!((point.mem_used, point.swap_used, point.swap_in), (None, None, None));
        assert_eq!((snap.mem_available, snap.mem_cached, snap.swap_total), (None, None, None));
        assert!(snap.memory.is_none() && point.psi_io.is_none());
        if !cgroup.host_processes {
            assert_eq!(point.thread_total, None);
        }
    }

    /// The service has limits, as in vitals.service, but the root it sees is the machine's.
    #[test]
    fn a_limited_service_still_reports_the_machine() {
        let own = "0::/user.slice/app.slice/vitals.service\n";
        let service = "user.slice/app.slice/vitals.service";
        let tree = Tree::new("service", &[("cgroup.controllers", "cpu memory\n")]);
        for (file, text) in LIMITED {
            tree.put(&format!("{service}/{file}"), text);
        }
        tree.put(&format!("{service}/memory.max"), "268435456\n");
        tree.put("user.slice/app.slice/cgroup.type", "domain\n");
        tree.put("user.slice/app.slice/memory.max", "134217728\n");
        tree.put("user.slice/cpu.max", "50000 100000\n");
        assert_eq!(tree.find(own, None), None);
        assert_eq!(tree.find(own, Some(Scope::Host)), None);

        // Asked for, it is the service, held to the lowest limit above it.
        let cgroup = tree.find(own, Some(Scope::Container)).unwrap();
        let r = cgroup.read(1);
        assert_eq!((r.mem_max, r.quota, r.mem), (Some(128 << 20), Some(0.5), Some(GB)));

        for own in ["0::/\n", "0::/../other\n", "0::/gone\n", "1:cpu:/x\n", ""] {
            assert!(Cgroup::find(&tree.0, own, Some(Scope::Container)).is_err(), "{own}");
        }
    }

    #[test]
    fn a_container_can_be_told_to_report_the_machine() {
        let tree = Tree::new("scope", LIMITED);
        assert!(tree.find("0::/\n", None).is_some());
        assert_eq!(tree.find("0::/\n", Some(Scope::Host)), None);
        // A limit on a service inside the container isn't the container's.
        tree.put("inner/memory.max", "4096\n");
        assert_eq!(tree.find("0::/inner\n", None).unwrap().read(1).mem_max, Some(2 * GB));
    }

    #[test]
    fn limits_parse() {
        assert_eq!(parse_quota("50000 100000"), Some(0.5));
        assert_eq!(["max 100000", "", "1 0", "5"].map(parse_quota), [None; 4]);
        assert_eq!(["0", "0-3", "0-1,4,6-7"].map(count_cpus), [Some(1.0), Some(4.0), Some(5.0)]);
        assert_eq!(["", "3-1", "a", "0,"].map(count_cpus), [None; 4]);
    }

    #[test]
    fn a_containers_own_interfaces_carry_its_traffic() {
        let tree = Tree::new("net", &[]);
        for (name, kind) in [("eth0", "1"), ("docker0", "1"), ("veth1", "1"), ("wg0", "65534")] {
            tree.put(&format!("{name}/type"), kind);
        }
        tree.put("docker0/bridge/x", "");
        tree.put("veth1/master/x", "");
        let iface = |name: &str, physical| Iface {
            name: name.into(),
            rx: 0.0,
            tx: 0.0,
            count: NetCount::default(),
            details: IfaceDetails { physical, speed: Some(10000), ..Default::default() },
        };
        let mut own = ["eth0", "docker0", "veth1", "wg0"].map(|n| iface(n, false));
        assert!(!adopt_ifaces(&mut own, &tree.0));
        assert_eq!(own.each_ref().map(|i| i.details.physical), [true, false, false, false]);
        assert_eq!(own[0].details.speed, None);

        let mut shared = [iface("eth0", false), iface("enp1s0", true)];
        assert!(adopt_ifaces(&mut shared, &tree.0));
        assert_eq!(shared.map(|i| i.details.physical), [false, true]);
    }
}
