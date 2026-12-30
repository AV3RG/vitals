//! The battery, and how long until it is empty or charged. Several batteries count as one.
use crate::sample::{base, dirs, read};
use serde::Serialize;
use std::path::Path;
use std::time::Instant;

/// Power jumps from second to second, so an estimate follows about this many seconds of it.
const STEADY: f64 = 60.0;
/// The first readings after plugging in or out are often still the old ones.
const SETTLE: f64 = 10.0;
/// Less than this many watts is taken as no flow at all.
const IDLE: f64 = 0.1;
/// Seconds. Anything outside is a driver's "unknown", or too little power to tell.
const PLAUSIBLE: std::ops::RangeInclusive<f64> = 60.0..=48.0 * 3600.0;

#[derive(Clone, Serialize, Debug, PartialEq)]
pub struct Battery {
    pub percent: f64,
    pub status: String,
    /// Into or out of the battery, never negative.
    pub watts: Option<f64>,
    pub health: Option<f64>,
    /// Percent at which it is set to stop charging, when that is below 100.
    pub limit: Option<f64>,
    /// Seconds until empty, while discharging.
    pub time_left: Option<u64>,
    /// Seconds until `limit`, or until full without one, while charging.
    pub time_to_charge: Option<u64>,
}

/// One battery's files, in watts and watt-hours.
#[derive(Clone, Default)]
struct Cell {
    percent: f64,
    status: String,
    watts: Option<f64>,
    now: Option<f64>,
    full: Option<f64>,
    design: Option<f64>,
    limit: Option<f64>,
    /// The kernel's own figures, in seconds.
    to_empty: Option<f64>,
    to_full: Option<f64>,
}
fn cell(dir: &Path) -> Option<Cell> {
    // The kernel counts in millionths.
    let num = |f: &str| read(dir.join(f))?.parse::<f64>().ok().filter(|v| v.is_finite());
    let micro = |f: &str| num(f).map(|v| v / 1e6);
    let volts = micro("voltage_now").filter(|v| *v > 0.0);
    // Some count watt-hours and others ampere-hours.
    let amount = |what: &str| {
        micro(&format!("energy_{what}"))
            .or_else(|| Some(micro(&format!("charge_{what}"))? * volts?))
            .filter(|v| *v >= 0.0)
    };
    let time = |what: &str| {
        let plausible = |f: String| num(&f).filter(|s| PLAUSIBLE.contains(s));
        plausible(format!("{what}_avg")).or_else(|| plausible(format!("{what}_now")))
    };
    Some(Cell {
        percent: num("capacity")?,
        status: read(dir.join("status")).unwrap_or_default(),
        // Some drivers report discharging as negative.
        watts: micro("power_now").or_else(|| Some(micro("current_now")? * volts?)).map(f64::abs),
        now: amount("now"),
        full: amount("full").filter(|v| *v > 0.0),
        design: amount("full_design").filter(|v| *v > 0.0),
        limit: num("charge_control_end_threshold").filter(|l| (1.0..100.0).contains(l)),
        to_empty: time("time_to_empty"),
        to_full: time("time_to_full"),
    })
}

/// The batteries as one, without times, and what this moment alone says about the time.
fn combine(cells: &[Cell]) -> Option<(Battery, Option<f64>)> {
    let first = cells.first()?;
    // Laptops with two use one at a time, while the other sits idle.
    let status = ["Discharging", "Charging", "Not charging"]
        .into_iter()
        .find(|s| cells.iter().any(|c| c.status == *s))
        .unwrap_or(&first.status);
    let sum = |f: fn(&Cell) -> Option<f64>| cells.iter().map(f).sum::<Option<f64>>();
    let (now, full) = (sum(|c| c.now), sum(|c| c.full));
    let percent = match (now.zip(full), cells) {
        (_, [one]) => one.percent,
        (Some((now, full)), _) => (now / full * 100.0).round().min(100.0),
        _ => (cells.iter().map(|c| c.percent).sum::<f64>() / cells.len() as f64).round(),
    };
    let watts = cells.iter().filter(|c| c.status == status).map(|c| c.watts).sum::<Option<f64>>();
    let limit = first.limit.filter(|_| cells.iter().all(|c| c.limit == first.limit));
    let same_limit = cells.iter().all(|c| c.limit == limit);

    let (kernel, amount) = match status {
        "Discharging" => (first.to_empty, now),
        // The kernel's figure is for a full charge, which a limit prevents.
        "Charging" if same_limit => (
            first.to_full.filter(|_| limit.is_none()),
            cells.iter().map(|c| Some((c.full? * c.limit.unwrap_or(100.0) / 100.0 - c.now?).max(0.0))).sum(),
        ),
        _ => (None, None),
    };
    let derived = || Some(amount.filter(|a| *a > 0.0)? / watts.filter(|w| *w >= IDLE)? * 3600.0);
    let time = kernel.filter(|_| cells.len() == 1).or_else(derived);
    let health = full.zip(sum(|c| c.design)).map(|(f, d)| f / d * 100.0);
    let status = status.to_string();
    Some((Battery { percent, status, watts, health, limit, time_left: None, time_to_charge: None }, time))
}

/// Steadies the time between readings.
#[derive(Default)]
pub struct Estimate {
    /// Status and limit; another one makes the earlier readings meaningless.
    of: (String, Option<f64>),
    /// Averaged as a rate, one over the seconds, as power is what jumps.
    rate: f64,
    age: f64,
    at: Option<Instant>,
}
impl Estimate {
    pub fn battery(&mut self, class: &Path, at: Instant) -> Option<Battery> {
        let cells: Vec<Cell> = dirs(class)
            .iter()
            .filter(|p| base(p).starts_with("BAT"))
            .filter_map(|p| cell(p))
            .collect();
        let (mut battery, time) = combine(&cells)?;
        let of = (battery.status.clone(), battery.limit);
        if self.of != of {
            *self = Self { of, ..Default::default() };
        }
        let time = time.and_then(|t| self.steady(t, at)).map(|t| t.round() as u64);
        match battery.status.as_str() {
            "Discharging" => battery.time_left = time,
            _ => battery.time_to_charge = time,
        }
        Some(battery)
    }
    /// A plain average at first, which then gradually forgets.
    fn steady(&mut self, time: f64, at: Instant) -> Option<f64> {
        let secs = self.at.map_or(0.0, |old| at.duration_since(old).as_secs_f64());
        self.age += secs;
        let weight = if self.age > 0.0 { (secs / self.age).max(1.0 - (-secs / STEADY).exp()) } else { 1.0 };
        self.rate += (1.0 / time - self.rate) * weight;
        self.at = Some(at);
        Some(1.0 / self.rate).filter(|t| self.age >= SETTLE && PLAUSIBLE.contains(t))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::time::Duration;

    /// A made-up /sys/class/power_supply, removed when dropped.
    struct Class(PathBuf);
    impl Class {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!("vitals-battery-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(&root).unwrap();
            Self(root)
        }
        fn set(&self, battery: &str, files: &[(&str, &str)]) {
            fs::create_dir_all(self.0.join(battery)).unwrap();
            for (f, v) in files {
                fs::write(self.0.join(battery).join(f), format!("{v}\n")).unwrap();
            }
        }
        /// After readings each second for long enough to settle.
        fn settled(&self) -> Battery {
            let (mut e, start) = (Estimate::default(), Instant::now());
            (0..=10).map(|s| e.battery(&self.0, start + Duration::from_secs(s)).unwrap()).last().unwrap()
        }
    }
    impl Drop for Class {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    const ENERGY: [(&str, &str); 7] = [
        ("capacity", "60"),
        ("status", "Discharging"),
        ("energy_now", "30000000"),
        ("energy_full", "50000000"),
        ("energy_full_design", "62500000"),
        ("power_now", "15000000"),
        ("voltage_now", "15000000"),
    ];

    #[test]
    fn energy_and_charge_agree() {
        let c = Class::new("families");
        c.set("BAT0", &ENERGY);
        c.set("AC0", &[("online", "0")]);
        let energy = c.settled();
        assert_eq!((energy.percent, energy.watts, energy.health), (60.0, Some(15.0), Some(80.0)));
        assert_eq!((energy.time_left, energy.time_to_charge, energy.limit), (Some(7200), None, None));

        let c = Class::new("charge");
        c.set("BAT1", &[
            ("capacity", "60"),
            ("status", "Discharging"),
            ("charge_now", "2000000"),
            ("charge_full", "4000000"),
            ("charge_full_design", "5000000"),
            ("current_now", "-1000000"),
            ("voltage_now", "15000000"),
        ]);
        assert_eq!(c.settled(), energy);
    }
    #[test]
    fn charging_stops_at_the_limit() {
        let c = Class::new("limit");
        c.set("BAT0", &ENERGY);
        c.set("BAT0", &[("status", "Charging"), ("time_to_full_now", "5000")]);
        assert_eq!(c.settled().time_to_charge, Some(5000));
        c.set("BAT0", &[("charge_control_end_threshold", "100")]);
        assert_eq!((c.settled().time_to_charge, c.settled().limit), (Some(5000), None));
        // 10 Wh to go at 15 W; the kernel's figure is for a full charge.
        c.set("BAT0", &[("charge_control_end_threshold", "80")]);
        let b = c.settled();
        assert_eq!((b.time_to_charge, b.time_left, b.limit), (Some(2400), None, Some(80.0)));
        c.set("BAT0", &[("energy_now", "45000000")]);
        assert_eq!(c.settled().time_to_charge, None);
        c.set("BAT0", &[("status", "Not charging"), ("power_now", "0")]);
        let b = c.settled();
        assert_eq!((b.time_to_charge, b.time_left, b.watts), (None, None, Some(0.0)));
    }
    #[test]
    fn implausible_kernel_times_are_ignored() {
        let c = Class::new("kernel");
        c.set("BAT0", &ENERGY);
        for (time, left) in [("6000", 6000), ("0", 7200), ("-1", 7200), ("3932100", 7200), ("", 7200)] {
            c.set("BAT0", &[("time_to_empty_now", time)]);
            assert_eq!(c.settled().time_left, Some(left), "{time}");
        }
        // It is enough on its own.
        c.set("BAT0", &[("time_to_empty_now", "6000"), ("energy_now", "?"), ("power_now", "?")]);
        let b = c.settled();
        assert_eq!((b.time_left, b.watts), (Some(6000), None));
    }
    #[test]
    fn no_time_without_good_readings() {
        let c = Class::new("bad");
        for (file, value) in [
            ("power_now", "0"),
            ("power_now", "50000"),  // next to nothing
            ("power_now", "500000"), // 60 hours
            ("power_now", "?"),
            ("energy_now", "0"),
            ("energy_now", "100000"), // 24 seconds
            ("energy_now", "?"),
            ("status", "Unknown"),
        ] {
            c.set("BAT0", &ENERGY);
            c.set("BAT0", &[(file, value)]);
            let b = c.settled();
            assert_eq!((b.time_left, b.time_to_charge), (None, None), "{file} {value}");
        }
        c.set("BAT0", &[("capacity", "?")]);
        assert_eq!(Estimate::default().battery(&c.0, Instant::now()), None);
    }
    #[test]
    fn two_batteries_count_as_one() {
        let c = Class::new("two");
        c.set("BAT0", &ENERGY);
        c.set("BAT0", &[("status", "Not charging"), ("power_now", "0"), ("time_to_empty_now", "60")]);
        c.set("BAT1", &ENERGY);
        c.set("BAT1", &[("energy_now", "15000000"), ("capacity", "30")]);
        let b = c.settled();
        assert_eq!((b.percent, b.status.as_str(), b.watts), (45.0, "Discharging", Some(15.0)));
        assert_eq!((b.time_left, b.health), (Some(3 * 3600), Some(80.0)));

        c.set("BAT1", &[("status", "Charging")]);
        assert_eq!(c.settled().time_to_charge, Some(55 * 240));
        // With different limits there is no single one to name.
        c.set("BAT1", &[("charge_control_end_threshold", "80")]);
        assert_eq!((c.settled().time_to_charge, c.settled().limit), (None, None));
    }
    #[test]
    fn jumpy_power_gives_a_steady_time_until_the_status_changes() {
        let c = Class::new("steady");
        c.set("BAT0", &ENERGY);
        let (mut e, start) = (Estimate::default(), Instant::now());
        let mut at = |s: u64| e.battery(&c.0, start + Duration::from_secs(s)).unwrap();
        assert_eq!(at(0).time_left, None);
        for s in 1..=300 {
            // 10 W and 20 W in turn, so 15 W on average.
            c.set("BAT0", &[("power_now", if s % 2 == 0 { "10000000" } else { "20000000" })]);
            let left = at(s).time_left;
            assert_eq!(left.is_some(), s >= 10);
            assert!(left.is_none_or(|t| t.abs_diff(7200) < 500), "{s} {left:?}");
        }
        c.set("BAT0", &[("power_now", "0")]);
        assert_eq!(at(301).time_left, None);
        c.set("BAT0", &[("power_now", "15000000")]);
        assert!(at(302).time_left.is_some());
        c.set("BAT0", &[("status", "Charging"), ("power_now", "40000000")]);
        assert_eq!(at(303).time_to_charge, None);
        assert_eq!(at(313).time_to_charge, Some(1800));
        c.set("BAT0", &[("status", "Discharging")]);
        assert_eq!(at(314).time_left, None);
    }
}
