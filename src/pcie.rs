//! The PCIe link between an AMD GPU and the machine.
//!
//! - Many cards have a PCIe switch of their own. The GPU's files then describe the
//!   link inside the card, which is always at full width, so the link that counts
//!   is further up.
//! - The kernel reads the current speed from the device, which counts as using it.
//!   Doing that to the GPU every second would keep it from falling asleep, so it is
//!   read from the port at the other end. The GPU itself is asked at most once.
use crate::sample::{asleep, read};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Serialize, Debug, PartialEq)]
pub struct Link {
    /// PCIe generation, which sets the speed of each lane.
    pub r#gen: u32,
    /// Number of lanes.
    pub width: u32,
    /// The most that both the GPU and the machine can do.
    pub max_gen: u32,
    pub max_width: u32,
}
impl Link {
    /// Drivers may give 0 for what they don't know.
    pub fn new(
        g: Option<u32>,
        width: Option<u32>,
        max_gen: Option<u32>,
        max_width: Option<u32>,
    ) -> Option<Self> {
        let known = |v: Option<u32>| v.filter(|v| *v > 0);
        Some(Self {
            r#gen: known(g)?,
            width: known(width)?,
            max_gen: known(max_gen)?,
            max_width: known(max_width)?,
        })
    }
}

/// From text such as "16.0 GT/s PCIe", or "Unknown".
fn generation(speed: &str) -> Option<u32> {
    let speeds = ["2.5", "5.0", "8.0", "16.0", "32.0", "64.0"];
    let speed = speed.strip_suffix(" PCIe").unwrap_or(speed).strip_suffix(" GT/s")?;
    speeds.iter().position(|s| *s == speed).map(|i| i as u32 + 1)
}
/// Generation and width, where `which` is "current" or "max".
fn ends(device: &Path, which: &str) -> Option<(u32, u32)> {
    let speed = generation(&read(device.join(format!("{which}_link_speed")))?)?;
    // The kernel gives 0, 63 or 255 for a width it can't read.
    let width = read(device.join(format!("{which}_link_width")))?.parse().ok()?;
    (1..=32).contains(&width).then_some((speed, width))
}

/// The port of the machine that the card is on, and the card's end of that link.
fn port(gpu: &Path) -> Option<(PathBuf, PathBuf)> {
    let mut card = gpu.canonicalize().ok()?;
    loop {
        let up = card.parent()?.to_path_buf();
        // The vendor of AMD's graphics cards. Its processors and boards have another.
        if read(up.join("vendor"))? != "0x1002" {
            return Some((up, card));
        }
        card = up;
    }
}

struct Port {
    path: PathBuf,
    max: (u32, u32),
}
/// Ports by GPU, or None for one without a link worth showing.
#[derive(Default)]
pub struct Links(HashMap<PathBuf, Option<Port>>);
impl Links {
    pub fn read(&mut self, gpu: &Path) -> Option<Link> {
        // Reading a port can wake it along with the GPU behind it.
        if asleep(gpu) {
            return None;
        }
        if !self.0.contains_key(gpu) {
            // Integrated GPUs report a made-up link, but have no speeds to choose from.
            let levels = read(gpu.join("pp_dpm_pcie"))?;
            let found = port(gpu).filter(|_| !levels.is_empty()).and_then(|(path, card)| {
                let (a, b) = (ends(&path, "max")?, ends(&card, "max")?);
                Some(Port { path, max: (a.0.min(b.0), a.1.min(b.1)) })
            });
            self.0.insert(gpu.into(), found);
        }
        let port = self.0[gpu].as_ref()?;
        let (now, width) = ends(&port.path, "current")?;
        Link::new(Some(now), Some(width), Some(port.max.0), Some(port.max.1))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn speeds_become_generations() {
        assert_eq!(generation("2.5 GT/s PCIe"), Some(1));
        assert_eq!(generation("16.0 GT/s PCIe"), Some(4));
        assert_eq!(generation("8.0 GT/s"), Some(3)); // older kernels
        assert_eq!(generation("Unknown"), None);
        assert_eq!(generation(""), None);
    }
    #[test]
    fn a_link_is_whole_or_missing() {
        assert!(Link::new(Some(1), Some(16), Some(4), Some(16)).is_some());
        assert_eq!(Link::new(Some(0), Some(16), Some(4), Some(16)), None);
        assert_eq!(Link::new(Some(1), None, Some(4), Some(16)), None);
    }
    /// A card with its own switch, one without, and an integrated GPU.
    #[test]
    fn finds_the_link_to_the_machine() {
        let root = std::env::temp_dir().join(format!("vitals-pcie-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let put = |path: &str, file: &str, value: &str| {
            fs::create_dir_all(root.join(path).join("power")).unwrap();
            fs::write(root.join(path).join(file), value).unwrap();
        };
        let device = |path: &str, vendor: &str, now: (&str, &str), max: (&str, &str)| {
            put(path, "vendor", vendor);
            put(path, "current_link_speed", &format!("{} GT/s PCIe\n", now.0));
            put(path, "current_link_width", now.1);
            put(path, "max_link_speed", &format!("{} GT/s PCIe\n", max.0));
            put(path, "max_link_width", max.1);
        };
        let (amd, host) = ("0x1002\n", "0x1022\n");
        let full = ("16.0", "16");
        device("a", host, ("2.5", "8"), ("32.0", "8"));
        device("a/up", amd, ("2.5", "8"), full);
        device("a/up/down", amd, full, full);
        device("a/up/down/gpu", amd, full, full);
        device("b", host, ("8.0", "16"), full);
        device("b/gpu", amd, ("8.0", "16"), ("8.0", "16"));
        device("c", host, full, full);
        device("c/gpu", amd, full, full);
        for gpu in ["a/up/down/gpu", "b/gpu"] {
            put(gpu, "pp_dpm_pcie", "0: 2.5GT/s, x8 \n1: 16.0GT/s, x16 *\n");
        }
        put("c/gpu", "pp_dpm_pcie", "");

        let mut links = Links::default();
        let mut get = |gpu: &str| links.read(&root.join(gpu));
        let link = |g, width, max_gen, max_width| {
            Link::new(Some(g), Some(width), Some(max_gen), Some(max_width))
        };
        put("a/up/down/gpu", "power/runtime_status", "suspended\n");
        assert_eq!(get("a/up/down/gpu"), None);
        put("a/up/down/gpu", "power/runtime_status", "active\n");
        assert_eq!(get("a/up/down/gpu"), link(1, 8, 4, 8));
        assert_eq!(get("b/gpu"), link(3, 16, 3, 16));
        assert_eq!(get("c/gpu"), None);
        assert_eq!(get("missing"), None);
        // Asked again, only the port is read.
        fs::remove_file(root.join("b/gpu/max_link_width")).unwrap();
        put("b", "current_link_speed", "2.5 GT/s PCIe\n");
        assert_eq!(get("b/gpu"), link(1, 16, 3, 16));
        put("b", "current_link_speed", "Unknown\n");
        assert_eq!(get("b/gpu"), None);
        fs::remove_dir_all(&root).unwrap();
    }
}
