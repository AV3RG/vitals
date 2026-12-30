//! Finds the temperature sensor of the core that each CPU thread runs on.
//!
//! Only Intel's `coretemp` has one per core. AMD's `Tctl` is for the whole chip, and
//! `Tccd1` and up are for a die of several cores. They are numbered by the die's place
//! in the hardware, which the kernel doesn't relate to CPUs, so they are left out.
use crate::sample::{Sensor, base, read};
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::Path;

/// Package and die. Cores are only numbered uniquely within one.
type Die = (i64, i64);

#[derive(Default)]
pub struct CoreTemps {
    /// CPUs online when the rest was read. It can only change when they do.
    cpus: Vec<usize>,
    /// Die and core of each of `cpus`.
    cores: Vec<Option<(Die, i64)>>,
    /// In the order the kernel numbers them, or empty when that can't be told.
    dies: Vec<Die>,
}

impl CoreTemps {
    /// Sensor ids in the order of `cpus`, or empty when there are none.
    pub fn sensors(&mut self, sys: &Path, cpus: &[usize], temps: &[Sensor]) -> Vec<Option<String>> {
        // The number of each coretemp device, by hwmon name.
        let mut devices = HashMap::new();
        let mut found = HashMap::new();
        for s in temps.iter().filter(|s| s.chip == "coretemp") {
            let Some((hwmon, _)) = s.id.split_once('/') else { continue };
            let device = *devices.entry(hwmon).or_insert_with(|| {
                let link = fs::read_link(sys.join("class/hwmon").join(hwmon).join("device")).ok()?;
                base(&link).strip_prefix("coretemp.")?.parse::<usize>().ok()
            });
            let core = s.label.strip_prefix("Core ").and_then(|n| n.parse::<i64>().ok());
            if let (Some(device), Some(core)) = (device, core) {
                found.insert((device, core), &s.id);
            }
        }
        if found.is_empty() {
            return vec![];
        }
        if self.cpus != cpus {
            self.read_topology(sys, cpus);
        }
        // With a whole package offline, the others can't be counted off.
        let devices: BTreeSet<_> = devices.into_values().flatten().collect();
        if !devices.into_iter().eq(0..self.dies.len()) {
            return vec![];
        }
        let sensor = |(die, core): &(Die, i64)| {
            let device = self.dies.iter().position(|d| d == die)?;
            found.get(&(device, *core)).map(|id| id.to_string())
        };
        let list: Vec<_> = self.cores.iter().map(|c| c.as_ref().and_then(sensor)).collect();
        if list.iter().all(Option::is_none) { vec![] } else { list }
    }

    fn read_topology(&mut self, sys: &Path, cpus: &[usize]) {
        self.cpus = cpus.to_vec();
        self.cores = cpus
            .iter()
            .map(|n| {
                let dir = sys.join(format!("devices/system/cpu/cpu{n}/topology"));
                let id = |f: &str| read(dir.join(f))?.parse::<i64>().ok();
                // Kernels before 5.3 have no die_id, and one device per package.
                Some(((id("physical_package_id")?, id("die_id").unwrap_or(0)), id("core_id")?))
            })
            .collect();
        self.dies.clear();
        for (die, _) in self.cores.iter().flatten() {
            if !self.dies.contains(die) {
                self.dies.push(*die);
            }
        }
        // coretemp.N, and its "Package id N", is the kernel's own count of dies and not
        // the package id in sysfs. Since Linux 6.9 it counts by id, before that in the
        // order CPUs started. Where those differ, a guess could swap two packages.
        if !self.dies.is_sorted() {
            self.dies.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;

    /// A fake /sys, removed when dropped.
    struct Sys(PathBuf);
    impl Drop for Sys {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    impl Sys {
        /// `cpus` are (package, die, core), numbered from 0.
        fn new(name: &str, cpus: &[(i64, i64, i64)]) -> Self {
            let root = std::env::temp_dir().join(format!("vitals-core-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            let sys = Self(root);
            for (n, (package, die, core)) in cpus.iter().enumerate() {
                let dir = sys.topology(n);
                fs::create_dir_all(&dir).unwrap();
                for (file, id) in [("physical_package_id", package), ("die_id", die), ("core_id", core)] {
                    fs::write(dir.join(file), format!("{id}\n")).unwrap();
                }
            }
            sys
        }
        fn topology(&self, cpu: usize) -> PathBuf {
            self.0.join(format!("devices/system/cpu/cpu{cpu}/topology"))
        }
        /// Adds a hwmon device and returns its sensors, with ids as in `sample::sensors`.
        fn hwmon(&self, n: usize, chip: &str, device: &str, labels: &[&str]) -> Vec<Sensor> {
            let dir = self.0.join(format!("class/hwmon/hwmon{n}"));
            fs::create_dir_all(&dir).unwrap();
            symlink(format!("../../../{device}"), dir.join("device")).unwrap();
            let sensor = |label: &&str| Sensor {
                id: format!("hwmon{n}/{label}"),
                chip: chip.into(),
                label: label.to_string(),
                value: 50.0,
            };
            labels.iter().map(sensor).collect()
        }
        fn found(&self, cpus: &[usize], temps: &[Sensor]) -> Vec<String> {
            ids(CoreTemps::default().sensors(&self.0, cpus, temps))
        }
    }
    fn ids(list: Vec<Option<String>>) -> Vec<String> {
        list.into_iter().map(|id| id.unwrap_or("none".into())).collect()
    }

    #[test]
    fn threads_of_a_core_share_its_sensor_and_ids_can_have_gaps() {
        let sys = Sys::new("smt", &[(0, 0, 0), (0, 0, 1), (0, 0, 8), (0, 0, 0), (0, 0, 1), (0, 0, 8)]);
        let temps = sys.hwmon(4, "coretemp", "coretemp.0", &["Package id 0", "Core 0", "Core 8"]);
        // Core 1 can't be read, and doesn't get the package's temperature instead.
        let want = ["hwmon4/Core 0", "none", "hwmon4/Core 8"];
        assert_eq!(sys.found(&[0, 1, 2, 3, 4, 5], &temps), [want, want].concat());
    }

    #[test]
    fn hybrid_cores_each_have_their_own() {
        let sys = Sys::new("hybrid", &[(0, 0, 0), (0, 0, 0), (0, 0, 4), (0, 0, 4), (0, 0, 8), (0, 0, 9)]);
        let temps = sys.hwmon(2, "coretemp", "coretemp.0", &["Package id 0", "Core 0", "Core 4", "Core 8", "Core 9"]);
        let want = ["Core 0", "Core 0", "Core 4", "Core 4", "Core 8", "Core 9"];
        assert_eq!(sys.found(&[0, 1, 2, 3, 4, 5], &temps), want.map(|l| format!("hwmon2/{l}")));
    }

    #[test]
    fn packages_are_matched_by_device_and_not_by_hwmon_or_package_number() {
        // The second package is 3 to the hardware and 1 to coretemp.
        let sys = Sys::new("packages", &[(0, 0, 0), (0, 0, 1), (3, 0, 0), (3, 0, 1)]);
        let second = sys.hwmon(1, "coretemp", "coretemp.1", &["Package id 1", "Core 0", "Core 1"]);
        let first = sys.hwmon(2, "coretemp", "coretemp.0", &["Package id 0", "Core 0", "Core 1"]);
        let both = [second.clone(), first].concat();
        let want = ["hwmon2/Core 0", "hwmon2/Core 1", "hwmon1/Core 0", "hwmon1/Core 1"];
        assert_eq!(sys.found(&[0, 1, 2, 3], &both), want);
        // Only the second is online: is it device 0 or 1? Better to show nothing.
        assert!(sys.found(&[2, 3], &second).is_empty());
    }

    #[test]
    fn dies_count_as_packages_do() {
        let sys = Sys::new("dies", &[(0, 0, 0), (0, 1, 0), (1, 0, 0), (1, 1, 0)]);
        let temps: Vec<_> =
            (0..4).flat_map(|n| sys.hwmon(n, "coretemp", &format!("coretemp.{n}"), &["Core 0"])).collect();
        assert_eq!(sys.found(&[0, 1, 2, 3], &temps), [0, 1, 2, 3].map(|n| format!("hwmon{n}/Core 0")));
    }

    #[test]
    fn packages_started_out_of_order_are_left_out() {
        let sys = Sys::new("order", &[(1, 0, 0), (0, 0, 0)]);
        let temps: Vec<_> =
            (0..2).flat_map(|n| sys.hwmon(n, "coretemp", &format!("coretemp.{n}"), &["Core 0"])).collect();
        assert!(sys.found(&[0, 1], &temps).is_empty());
    }

    #[test]
    fn topology_is_read_again_only_when_cpus_come_or_go() {
        let sys = Sys::new("hotplug", &[(0, 0, 0), (0, 0, 1), (0, 0, 2)]);
        let temps = sys.hwmon(0, "coretemp", "coretemp.0", &["Core 0", "Core 1", "Core 2"]);
        let mut cores = CoreTemps::default();
        let mut found = |cpus: &[usize]| ids(cores.sensors(&sys.0, cpus, &temps));
        // CPU 1 is offline, which takes its topology away.
        let one = sys.topology(1);
        fs::rename(&one, one.with_file_name("gone")).unwrap();
        assert_eq!(found(&[0, 2]), ["hwmon0/Core 0", "hwmon0/Core 2"]);
        fs::rename(one.with_file_name("gone"), &one).unwrap();
        assert_eq!(found(&[0, 1, 2]), ["hwmon0/Core 0", "hwmon0/Core 1", "hwmon0/Core 2"]);
        fs::remove_dir_all(sys.0.join("devices")).unwrap();
        assert_eq!(found(&[0, 1, 2]).len(), 3);
        assert!(found(&[0, 1]).is_empty());
    }

    #[test]
    fn amd_chip_and_die_temperatures_are_not_a_cores() {
        let sys = Sys::new("amd", &[(0, 0, 0), (0, 0, 1)]);
        let tctl = sys.hwmon(0, "k10temp", "0000:00:18.3", &["Tctl"]);
        assert!(sys.found(&[0, 1], &tctl).is_empty());
        let tccd = sys.hwmon(1, "k10temp", "0000:00:18.3", &["Tctl", "Tccd1", "Tccd2"]);
        assert!(sys.found(&[0, 1], &tccd).is_empty());
        assert!(sys.found(&[0, 1], &[]).is_empty());
    }
}
