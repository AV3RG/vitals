//! Readings of NVIDIA cards, from the NVML library that comes with NVIDIA's
//! driver. It is looked for at runtime, and only once such a card is found.
//!
//! NVML can take seconds to start and can hang with a broken card, so it has its
//! own thread. The collector takes whatever that thread read last.
//!
//! NVML must also not cost a laptop its battery:
//! - Starting it, reading and even stopping it can wake a sleeping card. It may
//!   touch cards nobody asked about, so nothing is called while any is asleep.
//! - The driver only lets a card sleep after several quiet seconds, or in one
//!   mode once no program has it open, so reading every second keeps it awake.
//!   A card that may sleep is let go of soon after it goes idle.
use crate::gpu_use::GpuUse;
use crate::pcie::Link;
use crate::sample::{asleep, base, dirs, read};
use nvml_wrapper::Nvml;
use nvml_wrapper::enum_wrappers::device::{
    Clock, PcieUtilCounter, PerformanceState, TemperatureSensor,
};
use nvml_wrapper::enums::device::UsedGpuMemory;
use nvml_wrapper::error::NvmlError;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

/// How long a card that may sleep has to be idle before it is let go of.
const IDLE: Duration = Duration::from_secs(5);
/// How long it is then left alone. Cards have been seen to take over 40 seconds
/// to fall asleep after a reading.
const REST: Duration = Duration::from_secs(60);
/// Wait after a failure: no library, one that doesn't match the driver, a lost card.
const RETRY: Duration = Duration::from_secs(60);
/// An answer older than this means the thread is stuck.
const STUCK: Duration = Duration::from_secs(10);
/// NVML measures PCIe traffic for 20 ms in each direction, and the call takes as
/// long, so that is done less often than the rest.
const TRAFFIC: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, PartialEq)]
pub struct Card {
    /// PCI address as the kernel writes it. NVML writes a longer domain, but
    /// accepts this one, so its format never gets into our ids.
    pub id: String,
    pub device: PathBuf,
}
/// Every card NVIDIA's driver runs. Without nvidia-drm, as on some servers, these
/// have no entry in /sys/class/drm.
pub fn cards(driver: &Path) -> Vec<Card> {
    dirs(driver)
        .into_iter()
        .filter(|p| base(p).contains(':')) // the rest are files such as "bind"
        .map(|p| Card { id: base(&p), device: p })
        .collect()
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Reading {
    pub name: Option<String>,
    pub busy: Option<f64>,
    pub vram_used: Option<u64>,
    pub vram_total: Option<u64>,
    pub watts: Option<f64>,
    pub watts_limit: Option<f64>,
    pub core_mhz: Option<f64>,
    pub mem_mhz: Option<f64>,
    pub temp: Option<f64>,
    pub pcie: Option<Link>,
    /// Bytes a second to and from the card.
    pub pcie_in: Option<u64>,
    pub pcie_out: Option<u64>,
    /// 0 is the fastest, 15 the slowest.
    pub perf_state: Option<u8>,
    /// Video memory by PID.
    pub procs: BTreeMap<u32, Option<u64>>,
}
#[derive(Clone, Debug, PartialEq)]
#[allow(clippy::large_enum_variant)] // there is one for each card
pub enum State {
    Read(Reading),
    /// Awake, but not read so that a card can sleep.
    Resting,
    Failed,
}
pub type States = BTreeMap<String, State>;

/// NVML's figures for how busy each process keeps the card are left out: with
/// some drivers they miss graphics programs.
pub fn by_process(states: &States) -> HashMap<u32, Vec<GpuUse>> {
    let mut out: HashMap<u32, Vec<GpuUse>> = HashMap::new();
    for (id, state) in states {
        let State::Read(r) = state else { continue };
        for (&pid, &vram) in &r.procs {
            let used = GpuUse { id: id.clone(), busy: None, vram, memory_only: true };
            out.entry(pid).or_default().push(used);
        }
    }
    out
}

/// What is needed of NVML, so that tests can do without it.
trait Api {
    fn open(&mut self) -> Result<(), String>;
    fn close(&mut self);
    /// None means the card can't be reached, not that a reading is missing.
    fn read(&mut self, id: &str, procs: bool) -> Option<Reading>;
}

/// To and from the card.
type Traffic = (Option<u64>, Option<u64>);
#[derive(Default)]
struct Library {
    nvml: Option<Nvml>,
    /// By card, with when it was measured.
    traffic: HashMap<String, (Instant, Traffic)>,
}
impl Api for Library {
    fn open(&mut self) -> Result<(), String> {
        self.nvml = Some(Nvml::init().map_err(|e| e.to_string())?);
        Ok(())
    }
    fn close(&mut self) {
        self.nvml = None;
        self.traffic.clear();
    }
    fn read(&mut self, id: &str, procs: bool) -> Option<Reading> {
        let gpu = self.nvml.as_ref()?.device_by_pci_bus_id(id).ok()?;
        let lost = &mut false;
        let milli = |v: u32| v as f64 / 1000.0;
        let pcie = Link::new(
            known(gpu.current_pcie_link_gen(), lost),
            known(gpu.current_pcie_link_width(), lost),
            known(gpu.max_pcie_link_gen(), lost),
            known(gpu.max_pcie_link_width(), lost),
        );
        let memory = known(gpu.memory_info(), lost).filter(|m| m.total > 0);
        let mut r = Reading {
            name: known(gpu.name(), lost),
            busy: known(gpu.utilization_rates(), lost).map(|u| u.gpu as f64).filter(|v| *v <= 100.0),
            vram_used: memory.as_ref().map(|m| m.used),
            vram_total: memory.as_ref().map(|m| m.total),
            watts: known(gpu.power_usage(), lost).map(milli),
            watts_limit: known(gpu.enforced_power_limit(), lost).filter(|v| *v > 0).map(milli),
            core_mhz: known(gpu.clock_info(Clock::Graphics), lost).map(f64::from),
            mem_mhz: known(gpu.clock_info(Clock::Memory), lost).map(f64::from),
            temp: known(gpu.temperature(TemperatureSensor::Gpu), lost).map(f64::from),
            pcie,
            perf_state: known(gpu.performance_state(), lost).and_then(p_state),
            ..Default::default()
        };
        if *lost || r == Reading::default() {
            return None;
        }
        if self.traffic.get(id).is_none_or(|(at, _)| at.elapsed() >= TRAFFIC) {
            let mut measure = |c| known(gpu.pcie_throughput(c), lost).map(|kb| kb as u64 * 1000);
            let new = (measure(PcieUtilCounter::Receive), measure(PcieUtilCounter::Send));
            self.traffic.insert(id.into(), (Instant::now(), new));
        }
        (r.pcie_in, r.pcie_out) = self.traffic[id].1;
        if procs {
            // A process that both draws and computes is in both lists, each time
            // with all of its memory.
            let lists = [gpu.running_graphics_processes(), gpu.running_compute_processes()];
            for p in lists.into_iter().flatten().flatten() {
                let used = match p.used_gpu_memory {
                    UsedGpuMemory::Used(v) => Some(v),
                    UsedGpuMemory::Unavailable => None,
                };
                let most = r.procs.entry(p.pid).or_default();
                *most = used.max(*most);
            }
        }
        Some(r)
    }
}
fn p_state(p: PerformanceState) -> Option<u8> {
    (p != PerformanceState::Unknown).then_some(p as u8)
}
/// Most errors only mean that the card doesn't have this reading.
fn known<T>(result: Result<T, NvmlError>, lost: &mut bool) -> Option<T> {
    use NvmlError::*;
    *lost |= matches!(result, Err(GpuLost | ResetRequired | DriverNotLoaded | Uninitialized));
    result.ok()
}

struct Reader<A> {
    api: A,
    /// Holds a folder for each card with what the driver says about it.
    proc: PathBuf,
    open: bool,
    /// Cards that failed, and when to try them again.
    failed: HashMap<String, Instant>,
    /// Last time a card that may sleep was seen working.
    busy_at: Instant,
    rest_until: Option<Instant>,
    /// Last problem that was logged, so that each is logged once.
    logged: String,
}
impl<A: Api> Reader<A> {
    fn new(api: A, proc: PathBuf, now: Instant) -> Self {
        let (failed, logged) = Default::default();
        Self { api, proc, open: false, failed, busy_at: now, rest_until: None, logged }
    }
    fn close(&mut self) {
        if std::mem::take(&mut self.open) {
            self.api.close();
        }
    }
    /// Only for awake cards. The driver knows once NVML is started; before that,
    /// or if it doesn't say, assume the card may sleep.
    fn may_sleep(&self, c: &Card) -> bool {
        read(c.device.join("power/control")).as_deref() == Some("auto")
            && read(self.proc.join(&c.id).join("power"))
                .and_then(|s| {
                    let status = s.lines().find_map(|l| l.strip_prefix("Runtime D3 status:"))?;
                    Some(!["Disabled", "Not "].iter().any(|no| status.trim().starts_with(no)))
                })
                .unwrap_or(true)
    }

    fn step(&mut self, cards: &[Card], procs: bool, now: Instant) -> States {
        let all = |s: State| cards.iter().map(|c| (c.id.clone(), s.clone())).collect();
        if cards.iter().any(|c| asleep(&c.device)) {
            // Even closing could wake it, so NVML stays as it is until later.
            self.rest_until = None;
            self.busy_at = now; // whatever wakes it may need a moment to start
            return all(State::Resting);
        }
        if self.rest_until.is_some_and(|t| now < t) {
            return all(State::Resting);
        }
        self.rest_until = None;
        self.failed.retain(|id, t| now < *t && cards.iter().any(|c| c.id == *id));
        if cards.iter().all(|c| self.failed.contains_key(&c.id)) {
            self.close();
            return all(State::Failed);
        }
        if !self.open {
            if let Err(e) = self.api.open() {
                if self.logged != e {
                    eprintln!("vitals: no NVIDIA readings: {e}");
                    self.logged = e;
                }
                self.failed.extend(cards.iter().map(|c| (c.id.clone(), now + RETRY)));
                return all(State::Failed);
            }
            self.open = true;
            self.busy_at = now;
            self.logged.clear();
        }
        let mut out = States::new();
        for c in cards {
            let reading = match self.failed.contains_key(&c.id) {
                true => None,
                false => self.api.read(&c.id, procs),
            };
            if reading.is_none() {
                self.failed.entry(c.id.clone()).or_insert(now + RETRY);
            }
            out.insert(c.id.clone(), reading.map_or(State::Failed, State::Read));
        }
        let sleepers: Vec<_> = cards.iter().filter(|c| self.may_sleep(c)).collect();
        let works = |c: &&Card| {
            matches!(&out[&c.id], State::Read(r) if r.busy.is_some_and(|b| b > 0.0))
        };
        if sleepers.is_empty() || sleepers.iter().any(works) {
            self.busy_at = now;
        } else if now.duration_since(self.busy_at) >= IDLE {
            self.close();
            self.rest_until = Some(now + REST);
        }
        out
    }
}

type Request = (Vec<Card>, bool);
struct Worker {
    ask: SyncSender<Request>,
    latest: Arc<Mutex<(Instant, States)>>,
}
/// Starts no thread and loads nothing until there is a card.
#[derive(Default)]
pub struct Nvidia(Option<Worker>);
impl Nvidia {
    /// Asks for new readings and returns the ones before, without waiting. A card
    /// that has not been tried yet is missing.
    pub fn poll(&mut self, cards: &[Card], procs: bool) -> States {
        if cards.is_empty() && self.0.is_none() {
            return States::new();
        }
        let w = self.0.get_or_insert_with(|| {
            let proc = "/proc/driver/nvidia/gpus".into();
            start(|| Reader::new(Library::default(), proc, Instant::now()))
        });
        w.poll(cards, procs, Instant::now())
    }
}
impl Worker {
    fn poll(&self, cards: &[Card], procs: bool, now: Instant) -> States {
        // Fails while the thread is still busy, and then there's no need to ask.
        let _ = self.ask.try_send((cards.to_vec(), procs));
        let (at, states) = &*self.latest.lock().unwrap_or_else(PoisonError::into_inner);
        if now.saturating_duration_since(*at) > STUCK {
            return cards.iter().map(|c| (c.id.clone(), State::Failed)).collect();
        }
        states.clone()
    }
}
fn start<A: Api>(reader: impl FnOnce() -> Reader<A> + Send + 'static) -> Worker {
    let (ask, asked): (_, Receiver<Request>) = sync_channel(1);
    let latest = Arc::new(Mutex::new((Instant::now(), States::new())));
    let out = latest.clone();
    std::thread::spawn(move || {
        let mut reader = reader();
        for (cards, procs) in asked {
            let states = reader.step(&cards, procs, Instant::now());
            *out.lock().unwrap_or_else(PoisonError::into_inner) = (Instant::now(), states);
        }
    });
    Worker { ask, latest }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[derive(Default)]
    struct Fake {
        /// Every call, as "open", "close" or "read ID".
        calls: Vec<String>,
        broken: bool,
        lost: Vec<String>,
        busy: f64,
    }
    impl Api for Fake {
        fn open(&mut self) -> Result<(), String> {
            self.calls.push("open".into());
            if self.broken { Err("driver/library version mismatch".into()) } else { Ok(()) }
        }
        fn close(&mut self) {
            self.calls.push("close".into());
        }
        fn read(&mut self, id: &str, _: bool) -> Option<Reading> {
            self.calls.push(format!("read {id}"));
            let r = Reading { busy: Some(self.busy), ..Default::default() };
            (!self.lost.iter().any(|l| l == id)).then_some(r)
        }
    }
    /// Fake cards A and B, and a reader whose clock is seconds from the start.
    struct Bench {
        root: PathBuf,
        cards: Vec<Card>,
        reader: Reader<Fake>,
        start: Instant,
    }
    impl Bench {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!("vitals-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            let start = Instant::now();
            let card = |id: &str| Card { id: id.into(), device: root.join(id) };
            let cards = vec![card("A"), card("B")];
            for c in &cards {
                fs::create_dir_all(c.device.join("power")).unwrap();
                fs::create_dir_all(root.join("proc").join(&c.id)).unwrap();
            }
            let reader = Reader::new(Fake::default(), root.join("proc"), start);
            Self { root, cards, reader, start }
        }
        fn put(&self, path: &str, value: &str) {
            fs::write(self.root.join(path), value).unwrap();
        }
        /// The states of A and B, and the calls it took.
        fn step(&mut self, secs: u64) -> ([State; 2], String) {
            let now = self.start + Duration::from_secs(secs);
            let s = self.reader.step(&self.cards, false, now);
            let calls = std::mem::take(&mut self.reader.api.calls).join(", ");
            ([s["A"].clone(), s["B"].clone()], calls)
        }
    }
    impl Drop for Bench {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
    fn at(busy: f64) -> State {
        State::Read(Reading { busy: Some(busy), ..Default::default() })
    }
    const FAILED: [State; 2] = [State::Failed, State::Failed];
    const RESTING: [State; 2] = [State::Resting, State::Resting];

    #[test]
    fn a_card_that_stays_awake_is_read_every_time() {
        let mut b = Bench::new("awake");
        b.put("A/power/control", "on");
        // Allowed by the kernel, but the driver doesn't do it.
        b.put("B/power/control", "auto");
        b.put("proc/B/power", "Runtime D3 status:          Not supported\nVideo Memory: Active");
        assert_eq!(b.step(0), ([at(0.0), at(0.0)], "open, read A, read B".into()));
        for t in 1..100 {
            assert_eq!(b.step(t).1, "read A, read B");
        }
        b.put("proc/B/power", "Runtime D3 status:          Disabled by default");
        assert_eq!(b.step(200).1, "read A, read B");
        b.reader.step(&[], false, b.start);
        assert_eq!(b.reader.api.calls, ["close"]); // the driver let go of them
    }
    #[test]
    fn nothing_is_called_while_any_card_sleeps() {
        let mut b = Bench::new("asleep");
        b.put("A/power/control", "auto");
        b.put("A/power/runtime_status", "suspended");
        assert_eq!(b.step(0), (RESTING, String::new()));
        b.put("A/power/runtime_status", "active");
        b.step(1);
        // Asleep with NVML open: not even closed, however long it takes.
        b.put("A/power/runtime_status", "suspended");
        for t in [2, 100, 1000] {
            assert_eq!(b.step(t), (RESTING, String::new()));
        }
        b.put("A/power/runtime_status", "active");
        assert_eq!(b.step(1001).1, "read A, read B");
        assert_eq!(b.step(1005).1, "read A, read B, close");
    }
    #[test]
    fn an_idle_card_that_may_sleep_is_left_alone() {
        let mut b = Bench::new("idle");
        b.put("A/power/control", "auto");
        b.put("proc/A/power", "Runtime D3 status:          Enabled (fine-grained)");
        b.reader.api.busy = 9.0;
        b.step(0);
        assert_eq!(b.step(50), ([at(9.0), at(9.0)], "read A, read B".into()));
        b.reader.api.busy = 0.0;
        assert_eq!(b.step(51).1, "read A, read B");
        assert_eq!(b.step(55).1, "read A, read B, close");
        for t in [56, 80, 114] {
            assert_eq!(b.step(t), (RESTING, String::new()));
        }
        assert_eq!(b.step(115).1, "open, read A, read B");
        // Having slept, it is read as soon as it wakes.
        assert_eq!(b.step(120).1, "read A, read B, close");
        b.put("A/power/runtime_status", "suspended");
        assert_eq!(b.step(121), (RESTING, String::new()));
        b.put("A/power/runtime_status", "active");
        assert_eq!(b.step(125).1, "open, read A, read B");
    }
    #[test]
    fn a_driver_that_says_nothing_may_let_the_card_sleep() {
        let b = Bench::new("unsaid");
        b.put("A/power/control", "auto");
        assert!(b.reader.may_sleep(&b.cards[0]));
        b.put("proc/A/power", "Runtime D3 status:          ?");
        assert!(b.reader.may_sleep(&b.cards[0]));
        assert!(!b.reader.may_sleep(&b.cards[1]));
    }
    #[test]
    fn failures_are_not_retried_every_time() {
        let mut b = Bench::new("failed");
        b.reader.api.broken = true;
        assert_eq!(b.step(0), (FAILED, "open".into()));
        assert_eq!(b.step(59), (FAILED, String::new()));
        assert_eq!(b.step(60), (FAILED, "open".into()));
        b.reader.api.broken = false;
        assert_eq!(b.step(120).1, "open, read A, read B");

        // Losing one card doesn't cost the other its readings.
        b.reader.api.lost = vec!["A".into()];
        assert_eq!(b.step(121), ([State::Failed, at(0.0)], "read A, read B".into()));
        assert_eq!(b.step(122), ([State::Failed, at(0.0)], "read B".into()));
        b.reader.api.lost = vec!["A".into(), "B".into()];
        assert_eq!(b.step(123), (FAILED, "read B".into()));
        assert_eq!(b.step(124), (FAILED, "close".into()));
        assert_eq!(b.step(125), (FAILED, String::new()));
        b.reader.api.lost.clear();
        assert_eq!(b.step(181), ([at(0.0), State::Failed], "open, read A".into()));
        assert_eq!(b.step(183).1, "read A, read B");
    }
    #[test]
    fn a_stuck_or_crashed_library_never_holds_up_the_caller() {
        struct Hangs(bool);
        impl Api for Hangs {
            fn open(&mut self) -> Result<(), String> {
                if self.0 {
                    panic!("made up by a test");
                }
                std::thread::sleep(Duration::from_secs(3600));
                Ok(())
            }
            fn close(&mut self) {}
            fn read(&mut self, _: &str, _: bool) -> Option<Reading> {
                None
            }
        }
        let card = Card { id: "A".into(), device: "/nonexistent".into() };
        for panics in [false, true] {
            let w = start(move || Reader::new(Hangs(panics), PathBuf::new(), Instant::now()));
            let t = Instant::now();
            for _ in 0..5 {
                assert!(w.poll(std::slice::from_ref(&card), false, t).is_empty());
            }
            assert!(t.elapsed() < Duration::from_secs(1));
            let later = w.poll(std::slice::from_ref(&card), false, t + STUCK * 2);
            assert_eq!(later["A"], State::Failed);
        }
    }
    #[test]
    fn performance_states_are_numbered_and_may_be_unknown() {
        use PerformanceState::*;
        assert_eq!([Zero, Eight, Fifteen, Unknown].map(p_state), [Some(0), Some(8), Some(15), None]);
    }
    #[test]
    fn only_a_lost_card_is_a_failure() {
        let lost = &mut false;
        assert_eq!(known(Ok(1), lost), Some(1));
        assert_eq!(known::<u32>(Err(NvmlError::NotSupported), lost), None);
        assert!(!*lost);
        assert_eq!(known::<u32>(Err(NvmlError::GpuLost), lost), None);
        assert_eq!(known(Ok(1), lost), Some(1));
        assert!(*lost);
    }
}
