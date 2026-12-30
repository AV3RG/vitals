mod config;
mod container;
mod gpu_use;
mod nvidia;
mod sample;

use axum::{
    Router,
    extract::{Query, Request, State},
    http::{HeaderMap, StatusCode, Uri, header},
    middleware::{self, Next},
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::get,
};
use container::{Cgroup, Scope};
use sample::{Point, Reading, Sampler, Snapshot};
use serde::Deserialize;
use std::collections::VecDeque;
use std::convert::Infallible;
use std::rc::Rc;
use std::sync::{Arc, RwLock, mpsc};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tokio_stream::{StreamExt, wrappers::BroadcastStream};

const TICK: Duration = Duration::from_secs(1);
/// Milliseconds between ticks that a viewer can ask for instead of the usual second.
const FAST: [u64; 2] = [250, 500];
// Ten missed ticks: room for a slow read or a resume from suspend, not for a hang.
const STALE: Duration = Duration::from_secs(10);
// EX_CONFIG. vitals.service doesn't restart on it: the file won't fix itself.
const BAD_CONFIG: i32 = 78;
const HELP: &str = "vitals - live system dashboard

  --listen ADDR       address to bind (default 127.0.0.1:40300)
  --allow-host NAME   extra hostname browsers may use to reach it (repeatable)
  --config PATH       config file (default $XDG_CONFIG_HOME/vitals/config.toml,
                      or ~/.config/vitals/config.toml); it need not exist
  --history-minutes N how much history to keep: 15 (default), 30 or 60
  --process-seconds N seconds between process scans: 2 (default), 3 or 5
  --page-editing on|off
                      whether the Settings page may change the config file
  --scope host|container
                      report the whole machine, or only the container Vitals
                      runs in; left out, it is the container if in one

Flags override the config file. Edits made to the file by hand apply after a
restart; what the Settings page saves applies at once.

There is no login. Keep it on localhost or behind something that has one.

Anyone who can open the page, including other users of this machine, can also
change how much history is kept, how often processes are scanned and the default
settings, unless page editing is off. It is on by default only when listening on
a loopback address with no extra hostnames. The address, the hostnames and page
editing itself can never be changed from the page.";

#[derive(rust_embed::Embed)]
#[folder = "web/dist"]
struct Assets;

type Message = (&'static str, Arc<str>);
struct App {
    tx: broadcast::Sender<Message>,
    /// One for each of FAST.
    fast: [broadcast::Sender<Message>; FAST.len()],
    /// Tells `collect_fast` that a viewer has arrived.
    wake: mpsc::Sender<()>,
    history: RwLock<VecDeque<Point>>,
    sampled: RwLock<Option<Instant>>,
    latest: RwLock<Option<(Point, Snapshot)>>,
    hosts: Vec<String>,
    config: config::Config,
}
impl App {
    fn new(hosts: Vec<String>, config: config::Config) -> (Arc<Self>, mpsc::Receiver<()>) {
        let (wake, woken) = mpsc::channel();
        let app = Self {
            tx: broadcast::channel(8).0,
            fast: FAST.map(|_| broadcast::channel(8).0),
            wake,
            history: RwLock::default(),
            sampled: RwLock::new(None),
            latest: RwLock::new(None),
            hosts,
            config,
        };
        (Arc::new(app), woken)
    }
    fn fast_watched(&self) -> bool {
        self.fast.iter().any(|tx| tx.receiver_count() > 0)
    }
    fn send_fast(&self, kind: &'static str, data: &Arc<str>) {
        for tx in &self.fast {
            let _ = tx.send((kind, data.clone()));
        }
    }
}

fn tick_json(point: &Point, snap: &Snapshot) -> String {
    serde_json::json!({ "point": point, "snap": snap }).to_string()
}

fn collect(app: Arc<App>, mut s: Sampler) {
    s.system(); // the first reading only sets the baseline for rates
    let mut next = Instant::now() + TICK;
    let mut n = 0u64;
    loop {
        std::thread::sleep(next.saturating_duration_since(Instant::now()));
        // After a suspend, carry on from now instead of replaying missed ticks.
        next = (next + TICK).max(Instant::now());
        let (point, snap) = s.system();
        *app.sampled.write().unwrap() = Some(Instant::now());
        let (normal, fast) = (app.tx.receiver_count() > 0, app.fast_watched());
        if normal {
            let _ = app.tx.send(("tick", tick_json(&point, &snap).into()));
        }
        // Fast viewers keep whole seconds too, for the part of a graph where faster
        // points would be too many.
        if fast && let Ok(msg) = serde_json::to_string(&point) {
            app.send_fast("second", &msg.into());
        }
        // Kept as values, so nothing is serialised until someone asks.
        *app.latest.write().unwrap() = Some((point.clone(), snap));
        {
            let mut h = app.history.write().unwrap();
            app.config.trim(&mut h);
            h.push_back(point);
        }
        // Scanning every process is the costly part, so only do it for viewers.
        if (normal || fast)
            && (n.is_multiple_of(app.config.process_ticks()) || !s.procs_primed())
        {
            if !s.procs_primed() {
                s.procs();
                std::thread::sleep(Duration::from_millis(300));
            }
            if let Ok(msg) = serde_json::to_string(&s.procs()) {
                let msg: Arc<str> = msg.into();
                app.send_fast("procs", &msg);
                let _ = app.tx.send(("procs", msg));
            }
        }
        n += 1;
    }
}

/// Which of FAST to use: the nearest that isn't faster than asked for, or the
/// fastest there is. None is the usual second.
fn fast_rate(every: Option<u64>) -> Option<usize> {
    FAST.iter().position(|r| *r >= every.unwrap_or(u64::MAX))
}
/// The next multiple of any rate. Ones already missed are skipped.
fn next_due(passed: Duration, rates: impl Iterator<Item = u64>) -> Option<u64> {
    let passed = passed.as_millis() as u64;
    rates.map(|r| (passed / r + 1) * r).min()
}

/// Reads the quick files more often while a viewer asks for it, and sleeps
/// otherwise. This is its own thread because `collect` can be held up for longer
/// than a fast tick, by sensors or statvfs when the disk is busy. The rest of
/// each tick is what `collect` last read.
fn collect_fast(app: Arc<App>, woken: mpsc::Receiver<()>, page: u64, cgroup: Option<Cgroup>) {
    while woken.recv().is_ok() {
        let start = Instant::now();
        let mut last = Rc::new(Reading::take(page, cgroup.as_ref()));
        let mut prev: [Option<Rc<Reading>>; FAST.len()] = Default::default();
        loop {
            let watched = |i: &usize| app.fast[*i].receiver_count() > 0;
            let lanes = (0..FAST.len()).filter(watched);
            let Some(due) = next_due(start.elapsed(), lanes.map(|i| FAST[i])) else { break };
            let at = start + Duration::from_millis(due);
            if woken.recv_timeout(at.saturating_duration_since(Instant::now())).is_ok() {
                continue; // the new viewer may want the next tick sooner
            }
            let new = Rc::new(Reading::take(page, cgroup.as_ref()));
            for i in 0..FAST.len() {
                if !watched(&i) {
                    prev[i] = None;
                    continue;
                }
                // Right after a late tick there is too little to compare.
                let old = prev[i].as_ref().unwrap_or(&last);
                if !due.is_multiple_of(FAST[i]) || old.age() < Duration::from_millis(FAST[i] / 2) {
                    continue;
                }
                // Going quiet lets viewers notice that `collect` hangs.
                let hung = app.sampled.read().unwrap().is_none_or(|t| t.elapsed() > STALE);
                let latest = app.latest.read().unwrap().clone();
                if let Some((mut point, mut snap)) = latest.filter(|_| !hung) {
                    new.apply(old, &mut point, &mut snap);
                    let _ = app.fast[i].send(("tick", tick_json(&point, &snap).into()));
                }
                prev[i] = Some(new.clone());
            }
            last = new;
        }
    }
}

fn health(age: Option<Duration>) -> (StatusCode, &'static str) {
    match age {
        None => (StatusCode::SERVICE_UNAVAILABLE, "no sample yet"),
        Some(age) if age > STALE => (StatusCode::SERVICE_UNAVAILABLE, "last sample is stale"),
        Some(_) => (StatusCode::OK, "ok"),
    }
}
/// The collector can hang (statvfs on a dead mount) while this server still
/// answers, so report on its last sample. Instant ignores clock changes and,
/// on Linux, time spent suspended.
async fn healthz(State(app): State<Arc<App>>) -> Response {
    let age = app.sampled.read().unwrap().map(|t| t.elapsed());
    ([(header::CACHE_CONTROL, "no-store")], health(age)).into_response()
}

async fn history(State(app): State<Arc<App>>) -> Response {
    let body = serde_json::to_string(&*app.history.read().unwrap()).unwrap_or_default();
    ([(header::CONTENT_TYPE, "application/json")], body).into_response()
}

async fn now(State(app): State<Arc<App>>) -> Response {
    let body = app.latest.read().unwrap().as_ref().map(|(point, snap)| tick_json(point, snap));
    let no_store = (header::CACHE_CONTROL, "no-store");
    match body {
        Some(body) => {
            ([(header::CONTENT_TYPE, "application/json"), no_store], body).into_response()
        }
        None => {
            (StatusCode::SERVICE_UNAVAILABLE, [no_store], "No reading yet. Try again in a second.")
                .into_response()
        }
    }
}

#[derive(Deserialize)]
struct StreamQuery {
    /// Milliseconds between ticks.
    every: Option<u64>,
}
async fn stream(State(app): State<Arc<App>>, Query(q): Query<StreamQuery>) -> impl IntoResponse {
    let rx = match fast_rate(q.every) {
        Some(i) => {
            let rx = app.fast[i].subscribe();
            let _ = app.wake.send(());
            rx
        }
        None => app.tx.subscribe(),
    };
    let events = BroadcastStream::new(rx)
        .filter_map(|m| m.ok()) // a slow viewer just misses samples
        .map(|(kind, data)| Ok::<_, Infallible>(Event::default().event(kind).data(&*data)));
    Sse::new(events).keep_alive(KeepAlive::default())
}

async fn asset(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    // Page addresses like /cpu are handled in the browser; real files have a dot.
    let page = !path.contains('.') && !path.starts_with("api/");
    let path = if page { "index.html" } else { path };
    let Some(file) = Assets::get(path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mime = match path.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript",
        Some("css") => "text/css",
        Some("svg") => "image/svg+xml",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        _ => "application/octet-stream",
    };
    let cache = if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    ([(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, cache)], file.data).into_response()
}

fn hostname(host: &str) -> &str {
    match host.rsplit_once(':') {
        Some((name, port)) if port.bytes().all(|b| b.is_ascii_digit()) => name,
        _ => host,
    }
}
/// Refusing unknown Host names stops a malicious website from pointing its own
/// domain at 127.0.0.1 and reading process command lines (DNS rebinding).
fn host_ok(headers: &HeaderMap, allowed: &[String]) -> bool {
    headers
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .is_some_and(|h| allowed.iter().any(|a| a.eq_ignore_ascii_case(hostname(h))))
}
async fn guard(State(app): State<Arc<App>>, req: Request, next: Next) -> Response {
    if !host_ok(req.headers(), &app.hosts) {
        return (StatusCode::FORBIDDEN, "Unknown host. See vitals --help.").into_response();
    }
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'"
            .parse()
            .unwrap(),
    );
    h.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    res
}

fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/api/history", get(history))
        .route("/api/now", get(now))
        .route("/api/stream", get(stream))
        .route("/api/config", get(config::show).patch(config::save))
        .fallback(get(asset))
        .layer(middleware::from_fn_with_state(app.clone(), guard))
        .with_state(app)
}

fn spawn(work: impl FnOnce() + Send + 'static) {
    std::thread::spawn(move || {
        // A dashboard that silently stops updating is worse than a restart.
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work));
        std::process::exit(1);
    });
}

fn die(msg: String) -> ! {
    eprintln!("vitals: {msg}");
    std::process::exit(2)
}

#[tokio::main(worker_threads = 2)]
async fn main() {
    let mut flags = config::Flags::default();
    let mut hosts: Vec<String> = ["localhost", "127.0.0.1", "[::1]"].map(String::from).into();
    let mut scope = None;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let mut value = || args.next().unwrap_or_else(|| die(format!("{a} needs a value")));
        match a.as_str() {
            "--listen" => flags.listen = Some(value()),
            "--allow-host" => flags.allow_hosts.push(value()),
            "--config" => flags.config = Some(value().into()),
            "--history-minutes" => {
                let n = config::number(&a, &value(), config::HISTORY_MINUTES);
                flags.history_minutes = Some(n.unwrap_or_else(|e| die(e)));
            }
            "--process-seconds" => {
                let n = config::number(&a, &value(), config::PROCESS_SECONDS);
                flags.process_seconds = Some(n.unwrap_or_else(|e| die(e)));
            }
            "--page-editing" => match value().as_str() {
                "on" => flags.page_editing = Some(true),
                "off" => flags.page_editing = Some(false),
                _ => die(format!("{a} must be on or off")),
            },
            "--scope" => match value().as_str() {
                "host" => scope = Some(Scope::Host),
                "container" => scope = Some(Scope::Container),
                _ => die(format!("{a} must be host or container")),
            },
            "-h" | "--help" => return println!("{HELP}"),
            _ => die(format!("unknown option {a}")),
        }
    }
    let own = sample::read("/proc/self/cgroup").unwrap_or_default();
    let cgroup =
        Cgroup::find(container::ROOT.as_ref(), &own, scope).unwrap_or_else(|e| die(e));
    let (config, listen, extra) = config::Config::load(flags).unwrap_or_else(|e| {
        eprintln!("vitals: {e}");
        std::process::exit(BAD_CONFIG)
    });
    let listen = listen.unwrap_or_else(|| "127.0.0.1:40300".into());
    let listener = tokio::net::TcpListener::bind(&listen)
        .await
        .unwrap_or_else(|e| die(format!("cannot listen on {listen}: {e}")));
    let loopback = listener.local_addr().is_ok_and(|a| a.ip().to_canonical().is_loopback());
    config.allow_editing(loopback, !extra.is_empty());
    hosts.extend(extra);
    let (app, woken) = App::new(hosts, config);
    let sampler = Sampler::new(cgroup.clone());
    let page = sampler.page;
    let (worker, fast) = (app.clone(), app.clone());
    spawn(move || collect(worker, sampler));
    spawn(move || collect_fast(fast, woken, page, cgroup));
    println!("vitals listening on http://{listen}");
    if let Err(e) = axum::serve(listener, router(app)).await {
        die(e.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_follows_the_last_sample() {
        assert_eq!(health(Some(TICK)), (StatusCode::OK, "ok"));
        assert_eq!(health(Some(STALE)).0, StatusCode::OK);
        let stale = health(Some(STALE + TICK));
        assert_eq!(stale, (StatusCode::SERVICE_UNAVAILABLE, "last sample is stale"));
        assert_eq!(health(None), (StatusCode::SERVICE_UNAVAILABLE, "no sample yet"));
    }

    #[test]
    fn viewers_get_the_nearest_rate_that_is_not_faster() {
        let ms = |every| fast_rate(every).map(|i| FAST[i]);
        assert_eq!([None, Some(501), Some(1000), Some(u64::MAX)].map(ms), [None; 4]);
        assert_eq!([500, 251, 250, 0].map(|e| ms(Some(e)).unwrap()), [500, 500, 250, 250]);
        assert!(FAST.is_sorted());

        let parse = |uri: &str| {
            Query::<StreamQuery>::try_from_uri(&uri.parse().unwrap()).map(|q| q.every).ok()
        };
        assert_eq!(parse("/api/stream"), Some(None));
        assert_eq!(parse("/api/stream?every=250"), Some(Some(250)));
        for bad in ["", "fast", "-1", "0.5", "99999999999999999999"] {
            assert_eq!(parse(&format!("/api/stream?every={bad}")), None);
        }
    }

    #[test]
    fn missed_fast_ticks_are_skipped() {
        let due = |ms, rates: &[u64]| next_due(Duration::from_millis(ms), rates.iter().copied());
        assert_eq!([0, 249, 250, 620].map(|ms| due(ms, &[250]).unwrap()), [250, 250, 500, 750]);
        assert_eq!([0, 250, 500].map(|ms| due(ms, &[250, 500]).unwrap()), [250, 500, 750]);
        assert_eq!(due(1300, &[500]), Some(1500));
        assert_eq!(due(1300, &[]), None);
    }

    /// Runs both real collectors for a few seconds.
    #[test]
    fn a_fast_viewer_changes_nothing_for_the_others() {
        let (app, woken) = App::new(vec![], Default::default());
        let sampler = Sampler::new(None);
        let (page, a, b) = (sampler.page, app.clone(), app.clone());
        let mut slow = app.tx.subscribe();
        std::thread::spawn(move || collect(a, sampler));
        std::thread::spawn(move || collect_fast(b, woken, page, None));
        std::thread::sleep(Duration::from_millis(1200));
        let mut fast = app.fast[0].subscribe();
        app.wake.send(()).unwrap();
        std::thread::sleep(Duration::from_millis(2300));

        let mut all = vec![];
        loop {
            match fast.try_recv() {
                Ok(m) => all.push(m),
                Err(broadcast::error::TryRecvError::Lagged(_)) => {}
                Err(_) => break,
            }
        }
        let slow: Vec<_> = std::iter::from_fn(|| slow.try_recv().ok()).collect();
        let read = |from: &[Message], want: &str| {
            let found = from.iter().filter(|(kind, _)| *kind == want);
            found.map(|(_, data)| serde_json::from_str(data).unwrap()).collect::<Vec<_>>()
        };
        let points: Vec<serde_json::Value> =
            read(&slow, "tick").iter().map(|t: &serde_json::Value| t["point"].clone()).collect();
        // As text and back, like the ticks, so that floats round the same way.
        let history = serde_json::to_string(&*app.history.read().unwrap()).unwrap();
        assert_eq!(serde_json::from_str::<Vec<serde_json::Value>>(&history).unwrap(), points);
        assert!((1..=4).contains(&points.len()), "{} slow ticks", points.len());
        let seconds = read(&all, "second");
        assert!(!seconds.is_empty() && seconds.iter().all(|s| points.contains(s)));
        assert!(read(&all, "tick").len() > seconds.len());
    }

    #[test]
    fn rejects_foreign_hosts() {
        let allowed = ["localhost".to_string(), "[::1]".to_string()];
        let check = |h: &str| {
            let mut m = HeaderMap::new();
            m.insert(header::HOST, h.parse().unwrap());
            host_ok(&m, &allowed)
        };
        assert!(check("localhost:40300") && check("LOCALHOST") && check("[::1]:40300"));
        assert!(!check("evil.example:40300") && !check("localhost.evil.example"));
        assert!(!host_ok(&HeaderMap::new(), &allowed));
    }

    #[tokio::test]
    async fn now_returns_the_latest_reading_once_there_is_one() {
        let (app, _woken) = App::new(vec![], Default::default());
        let res = now(State(app.clone())).await;
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");

        for t in [1, 2] {
            let point = Point { t, ..Default::default() };
            let snap = Snapshot { mem_total: t * 10, ..Default::default() };
            *app.latest.write().unwrap() = Some((point, snap));
            let res = now(State(app.clone())).await;
            assert_eq!(res.status(), StatusCode::OK);
            assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
            assert_eq!(res.headers()[header::CONTENT_TYPE], "application/json");
            let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
            let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(v.as_object().unwrap().len(), 2);
            assert_eq!((&v["point"]["t"], &v["snap"]["mem_total"]), (&t.into(), &(t * 10).into()));
        }
    }
}
