//! Server options: the config file, how flags override it, and the endpoint
//! the Settings page saves through.

use crate::{App, sample::Point};
use axum::{
    body::to_bytes,
    extract::{Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::VecDeque;
use std::fs::{self, Metadata, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt, fchown};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use toml_edit::{Document, DocumentMut, Item, Table, TableLike};

/// The first of each is the default.
pub const HISTORY_MINUTES: &[i64] = &[15, 30, 60];
/// Rates restart after 10 s without a scan, so slower than 5 leaves no margin.
pub const PROCESS_SECONDS: &[i64] = &[2, 3, 5];
/// Far below MemoryMax in vitals.service, however many sensors, interfaces and
/// CPU threads there are. Only history beyond the default 15 minutes is cut.
const HISTORY_BYTES: usize = 32 << 20;
const BODY_LIMIT: usize = 16 << 10;
const FILE_LIMIT: u64 = 64 << 10;

enum Kind {
    Bool,
    Text(&'static [&'static str]),
    Number(&'static [i64]),
    Seconds(&'static [f64]),
    Between(i64, i64),
    Columns,
    Paths,
    Layout,
}
use Kind::*;
/// Preferences that can have a server default, with the names and values of web/src/prefs.ts.
const PREFS: &[(&str, Kind)] = &[
    (
        "theme",
        Text(&[
            "system",
            "light",
            "dark",
            "black",
            "nord-light",
            "nord",
            "gruvbox-light",
            "gruvbox",
            "solarized-light",
            "solarized-dark",
            "everforest-light",
            "everforest-dark",
            "catppuccin-light",
            "catppuccin-dark",
            "rose-pine-light",
            "rose-pine-dark",
        ]),
    ),
    ("accent", Text(&["blue", "violet", "green", "orange", "pink", "grey"])),
    ("density", Text(&["comfortable", "compact"])),
    ("font", Text(&["plex", "system", "mono"])),
    ("size", Between(11, 18)),
    ("range", Number(&[1, 5, 15, 30, 60])),
    ("refresh", Seconds(&[0.25, 0.5, 1.0, 2.0, 5.0, 10.0])),
    ("smoothing", Number(&[0, 1, 2, 4])),
    ("animate", Bool),
    ("lines", Text(&["thin", "normal", "bold"])),
    ("fill", Text(&["auto", "always", "never"])),
    ("gridlines", Bool),
    ("animateGraphs", Bool),
    ("chartHeight", Text(&["small", "medium", "large"])),
    ("tempUnit", Text(&["c", "f"])),
    ("memUnit", Text(&["binary", "decimal"])),
    ("netUnit", Text(&["bytes", "bits"])),
    ("clock", Text(&["auto", "12", "24"])),
    ("cpuScale", Text(&["thread", "machine"])),
    ("netVirtual", Bool),
    ("hiddenMounts", Paths),
    ("procGroup", Text(&["none", "tree", "app", "folder"])),
    ("procLevels", Text(&["1", "2", "3", "4", "all"])),
    ("procRows", Number(&[25, 50, 100, 250])),
    ("procKernel", Bool),
    ("procColumns", Columns),
    ("alerts", Bool),
    ("alertTemp", Between(60, 100)),
    ("alertDisk", Between(5, 90)),
    ("alertMemory", Between(5, 90)),
    ("alertStorage", Between(50, 99)),
    ("alertHidden", Bool),
    ("layout", Layout),
];

fn list<T: ToString>(of: &[T]) -> String {
    of.iter().map(T::to_string).collect::<Vec<_>>().join(", ")
}
/// Column and panel names belong to the page, which skips ones it doesn't know.
fn is_id(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        (1..=32).contains(&s.len())
            && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_".contains(&b))
    })
}
/// Without `#`, see `has_comment`.
fn is_path(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.starts_with('/') && s.len() <= 256 && !s.contains(|c: char| c.is_control() || c == '#')
    })
}
fn unique<'a>(ids: impl Iterator<Item = &'a Value>) -> bool {
    let mut seen = Vec::new();
    ids.into_iter().all(|id| {
        !seen.contains(&id) && {
            seen.push(id);
            true
        }
    })
}
fn is_panel(v: &Value) -> bool {
    let Some(o) = v.as_object() else { return false };
    let int = |k: &str, min: i64, max: i64| {
        o.get(k).and_then(Value::as_i64).filter(|n| (min..=max).contains(n))
    };
    o.len() == 5
        && o.get("i").is_some_and(is_id)
        && int("y", 0, 2000).is_some()
        && int("h", 1, 200).is_some()
        && matches!((int("x", 0, 11), int("w", 1, 12)), (Some(x), Some(w)) if x + w <= 12)
}

fn check_pref(key: &str, v: &Value) -> Result<(), String> {
    let Some((_, kind)) = PREFS.iter().find(|(k, _)| *k == key) else {
        return Err("unknown setting in defaults".into());
    };
    let items = || v.as_array().filter(|a| a.len() <= 64);
    let (ok, want) = match kind {
        Bool => (v.is_boolean(), "true or false".into()),
        Text(of) => (v.as_str().is_some_and(|s| of.contains(&s)), format!("one of {}", list(of))),
        Number(of) => (v.as_i64().is_some_and(|n| of.contains(&n)), format!("one of {}", list(of))),
        Seconds(of) => {
            (v.as_f64().is_some_and(|n| of.contains(&n)), format!("one of {}", list(of)))
        }
        Between(a, b) => (
            v.as_i64().is_some_and(|n| (*a..=*b).contains(&n)),
            format!("a whole number from {a} to {b}"),
        ),
        Columns => (
            items().is_some_and(|a| a.iter().all(is_id) && unique(a.iter())),
            "a list of different column names".into(),
        ),
        Paths => (
            items().is_some_and(|a| a.iter().all(is_path) && unique(a.iter())),
            "a list of different full paths without a #".into(),
        ),
        Layout => (
            items().is_some_and(|a| {
                a.iter().all(is_panel) && unique(a.iter().filter_map(|p| p.get("i")))
            }),
            "a list of different panels like { i = \"cpu\", x = 0, y = 5, w = 4, h = 12 } \
             in 12 columns"
                .into(),
        ),
    };
    if ok { Ok(()) } else { Err(format!("{key} must be {want}")) }
}

fn check_number(key: &str, v: Option<i64>, of: &[i64]) -> Result<u32, String> {
    v.filter(|n| of.contains(n))
        .map(|n| n as u32)
        .ok_or_else(|| format!("{key} must be one of {}", list(of)))
}
/// For flags, with the same limits as the file.
pub fn number(flag: &str, v: &str, of: &[i64]) -> Result<u32, String> {
    check_number(flag, v.parse().ok(), of)
}

/// What the Settings page may change. None means not in the file.
#[derive(Clone, Default, PartialEq, Debug)]
struct Shared {
    history_minutes: Option<u32>,
    process_seconds: Option<u32>,
    defaults: Map<String, Value>,
}
#[derive(Default, PartialEq, Debug)]
struct Parsed {
    listen: Option<String>,
    allow_hosts: Vec<String>,
    page_editing: Option<bool>,
    shared: Shared,
}

fn plain(v: &toml_edit::Value) -> Value {
    use toml_edit::Value as T;
    match v {
        T::String(s) => s.value().as_str().into(),
        T::Integer(n) => (*n.value()).into(),
        T::Boolean(b) => (*b.value()).into(),
        T::Array(a) => a.iter().map(plain).collect(),
        T::InlineTable(t) => {
            Value::Object(t.iter().map(|(k, v)| (k.to_string(), plain(v))).collect())
        }
        T::Float(n) => (*n.value()).into(), // null, which fails the checks, if not finite
        T::Datetime(_) => Value::Null,      // no option takes one
    }
}
fn host_name_ok(h: &str) -> bool {
    let v6 = h.strip_prefix('[').and_then(|h| h.strip_suffix(']'));
    v6.is_some_and(|a| a.parse::<std::net::Ipv6Addr>().is_ok())
        || ((1..=253).contains(&h.len())
            && h.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b)))
}

/// Errors carry the line they are on.
fn parse(text: &str) -> Result<Parsed, (usize, String)> {
    let line = |span: Option<std::ops::Range<usize>>| {
        let upto = span.map_or(0, |s| s.start.min(text.len()));
        text.as_bytes()[..upto].iter().filter(|b| **b == b'\n').count() + 1
    };
    let doc = Document::parse(text).map_err(|e| (line(e.span()), e.message().to_string()))?;
    let mut out = Parsed::default();
    for (key, item) in doc.iter() {
        let at = line(doc.as_table().key(key).and_then(|k| k.span()));
        let fail = |msg: String| (at, msg);
        let value = item.as_value().map_or(Value::Null, plain);
        match key {
            "listen" => {
                let ok = value.as_str().filter(|s| {
                    s.rsplit_once(':')
                        .is_some_and(|(h, p)| !h.is_empty() && p.parse::<u16>().is_ok())
                });
                let ok = ok.ok_or_else(|| {
                    fail("listen must be an address and port, like \"127.0.0.1:40300\"".into())
                })?;
                out.listen = Some(ok.into());
            }
            "allow_hosts" => {
                let hosts = value.as_array().filter(|a| a.len() <= 64).and_then(|a| {
                    a.iter()
                        .map(|h| h.as_str().filter(|h| host_name_ok(h)).map(String::from))
                        .collect::<Option<Vec<_>>>()
                });
                out.allow_hosts = hosts.ok_or_else(|| {
                    fail("allow_hosts must be a list of hostnames without ports".into())
                })?;
            }
            "page_editing" => {
                let on = value.as_bool();
                out.page_editing =
                    Some(on.ok_or_else(|| fail("page_editing must be true or false".into()))?);
            }
            "history_minutes" => {
                let n = check_number(key, value.as_i64(), HISTORY_MINUTES).map_err(fail)?;
                out.shared.history_minutes = Some(n);
            }
            "process_seconds" => {
                let n = check_number(key, value.as_i64(), PROCESS_SECONDS).map_err(fail)?;
                out.shared.process_seconds = Some(n);
            }
            "defaults" => {
                let table =
                    item.as_table_like().ok_or_else(|| fail("defaults must be a table".into()))?;
                for (key, item) in table.iter() {
                    let at = line(table.key(key).and_then(|k| k.span()));
                    let value = item.as_value().map_or(Value::Null, plain);
                    check_pref(key, &value).map_err(|e| (at, e))?;
                    out.shared.defaults.insert(key.into(), value);
                }
            }
            _ => return Err(fail(format!("unknown option {key}"))),
        }
    }
    Ok(out)
}

/// A save from the page: any of these, and nothing else.
#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Change {
    history_minutes: Option<i64>,
    process_seconds: Option<i64>,
    /// Replaces all of them; empty removes them.
    defaults: Option<Map<String, Value>>,
}
impl Change {
    fn check(&self) -> Result<(), String> {
        if let Some(n) = self.history_minutes {
            check_number("history_minutes", Some(n), HISTORY_MINUTES)?;
        }
        if let Some(n) = self.process_seconds {
            check_number("process_seconds", Some(n), PROCESS_SECONDS)?;
        }
        self.defaults.iter().flatten().try_for_each(|(k, v)| check_pref(k, v))
    }
    fn apply(&self, to: &mut Shared) {
        if let Some(n) = self.history_minutes {
            to.history_minutes = Some(n as u32);
        }
        if let Some(n) = self.process_seconds {
            to.process_seconds = Some(n as u32);
        }
        if let Some(d) = &self.defaults {
            to.defaults = d.clone();
        }
    }
    /// Whether an option this changes differs between the two.
    fn conflicts(&self, a: &Shared, b: &Shared) -> bool {
        (self.history_minutes.is_some() && a.history_minutes != b.history_minutes)
            || (self.process_seconds.is_some() && a.process_seconds != b.process_seconds)
            || (self.defaults.is_some() && a.defaults != b.defaults)
    }
}

struct WouldLoseComments;
/// No valid value contains a `#`, so one inside a value starts a comment.
fn has_comment(text: &str) -> bool {
    text.contains('#')
}
fn toml_value(key: &str, v: &Value) -> toml_edit::Value {
    let text = match v {
        Value::Array(panels) if key == "layout" && !panels.is_empty() => {
            let row = |p: &Value| {
                let n = |k: &str| &p[k];
                let (i, x, y, w, h) = (n("i"), n("x"), n("y"), n("w"), n("h"));
                format!("  {{ i = {i}, x = {x}, y = {y}, w = {w}, h = {h} }},\n")
            };
            format!("[\n{}]", panels.iter().map(row).collect::<String>())
        }
        // Checked strings, numbers, booleans and lists of names are
        // written the same way in JSON and TOML.
        v => v.to_string(),
    };
    text.parse().expect("checked values are valid TOML")
}
fn put(table: &mut dyn TableLike, key: &str, v: &Value) -> Result<(), WouldLoseComments> {
    let mut new = toml_value(key, v);
    if let Some(old) = table.get_mut(key).and_then(Item::as_value_mut) {
        if plain(old) == *v {
            return Ok(());
        }
        let mut bare = old.clone();
        bare.decor_mut().clear();
        if has_comment(&bare.to_string()) {
            return Err(WouldLoseComments);
        }
        *new.decor_mut() = old.decor().clone(); // a comment after the value
        *old = new;
    } else {
        table.insert(key, Item::Value(new));
    }
    Ok(())
}
/// The file with a change made, and everything else in it as it was.
fn edit(text: &str, change: &Change) -> Result<String, WouldLoseComments> {
    let mut doc: DocumentMut = text.parse().expect("parsed before");
    let only_comments = doc.is_empty();
    for (key, n) in
        [("history_minutes", change.history_minutes), ("process_seconds", change.process_seconds)]
    {
        if let Some(n) = n {
            put(doc.as_table_mut(), key, &n.into())?;
        }
    }
    if let Some(new) = &change.defaults {
        if !new.is_empty() && !doc.contains_key("defaults") {
            let mut table = Table::new();
            table.decor_mut().set_prefix(if doc.is_empty() { "" } else { "\n" });
            doc.insert("defaults", Item::Table(table));
        }
        if let Some(table) = doc.get_mut("defaults").and_then(Item::as_table_like_mut) {
            let gone: Vec<String> =
                table.iter().map(|(k, _)| k.into()).filter(|k| !new.contains_key(k)).collect();
            for key in gone {
                let above = table.key(&key).and_then(|k| k.leaf_decor().prefix()?.as_str());
                let value = table.get(&key).map(Item::to_string).unwrap_or_default();
                if above.is_some_and(has_comment) || has_comment(&value) {
                    return Err(WouldLoseComments);
                }
                table.remove(&key);
            }
            for (key, _) in PREFS {
                if let Some(v) = new.get(*key) {
                    put(table, key, v)?;
                }
            }
        }
    }
    let out = doc.to_string();
    // With nothing but comments in it, new options would land above them.
    if only_comments && !text.trim().is_empty() && !doc.is_empty() {
        doc.set_trailing("");
        return Ok(format!("{}\n\n{}", text.trim_end(), doc.to_string().trim_start()));
    }
    Ok(out)
}

struct Source {
    /// Where the file really is, so that saving keeps a symlink a symlink.
    path: PathBuf,
    text: String,
    meta: Metadata,
}
fn read_source(path: &Path) -> io::Result<Option<Source>> {
    let real = match path.canonicalize() {
        Ok(real) => real,
        Err(e) if e.kind() == ErrorKind::NotFound && path.symlink_metadata().is_err() => {
            return Ok(None);
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return Err(io::Error::other("is a link to a missing file"));
        }
        Err(e) => return Err(e),
    };
    let meta = real.metadata()?;
    if !meta.is_file() || meta.len() > FILE_LIMIT {
        return Err(io::Error::other("is not a regular file of at most 64 KiB"));
    }
    let text = fs::read_to_string(&real)?;
    Ok(Some(Source { path: real, text, meta }))
}

/// Replaces the file in one step, so a crash leaves the old one or the new one.
/// Refuses with `AlreadyExists` if it is no longer what `old` says.
fn write_source(path: &Path, old: Option<&Source>, text: &str) -> io::Result<()> {
    let target = old.map_or(path, |o| &o.path);
    let dir = target.parent().ok_or(ErrorKind::InvalidInput)?;
    if old.is_some() {
        // Renaming over a file ignores its read-only mode, so ask first.
        OpenOptions::new().write(true).open(target)?;
    } else {
        fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    }
    let temp = dir.join(format!(".vitals-config-{}.tmp", std::process::id()));
    let _ = fs::remove_file(&temp); // from a crash
    let write = || {
        let mut f = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temp)?;
        f.write_all(text.as_bytes())?;
        if let Some(Source { meta, .. }) = old {
            let new = f.metadata()?;
            if new.uid() != meta.uid() {
                return Err(io::Error::new(ErrorKind::PermissionDenied, "owned by another user"));
            }
            if new.gid() != meta.gid() {
                fchown(&f, None, Some(meta.gid()))?;
            }
            f.set_permissions(fs::Permissions::from_mode(meta.mode() & 0o777))?;
        }
        f.sync_all()?;
        let now = read_source(path)?;
        let same = |o: &Source| now.as_ref().is_some_and(|n| n.path == o.path && n.text == o.text);
        if old.map_or(now.is_some(), |o| !same(o)) {
            return Err(ErrorKind::AlreadyExists.into());
        }
        fs::rename(&temp, target)
    };
    write().inspect_err(|_| {
        let _ = fs::remove_file(&temp);
    })?;
    // The new file is in place either way; this only makes it survive a power cut.
    let _ = fs::File::open(dir).and_then(|d| d.sync_all());
    Ok(())
}

#[derive(Default)]
pub struct Flags {
    pub config: Option<PathBuf>,
    pub listen: Option<String>,
    pub allow_hosts: Vec<String>,
    pub page_editing: Option<bool>,
    pub history_minutes: Option<u32>,
    pub process_seconds: Option<u32>,
}

#[derive(Default)]
pub struct Config {
    path: Option<PathBuf>,
    flags: Flags,
    page_editing: Option<bool>,
    editable: AtomicBool,
    /// As last read from or saved to the file, without flags.
    shared: RwLock<Shared>,
    /// Held while saving. Separate, so a slow disk can't block the collector.
    saving: Mutex<()>,
}

fn default_path() -> Option<PathBuf> {
    let dir = |k| std::env::var_os(k).map(PathBuf::from).filter(|p| p.is_absolute());
    let base = dir("XDG_CONFIG_HOME").or_else(|| Some(dir("HOME")?.join(".config")))?;
    Some(base.join("vitals/config.toml"))
}

type Refusal = (StatusCode, String);
fn refuse<T>(status: StatusCode, msg: &str) -> Result<T, Refusal> {
    Err((status, msg.into()))
}

impl Config {
    /// Also returns the address to listen on and the extra hostnames.
    pub fn load(flags: Flags) -> Result<(Self, Option<String>, Vec<String>), String> {
        let path = flags.config.clone().or_else(default_path);
        let mut file = Parsed::default();
        if let Some(path) = &path {
            let name = path.display();
            match read_source(path).map_err(|e| format!("{name}: {e}"))? {
                Some(s) => {
                    file = parse(&s.text).map_err(|(line, msg)| format!("{name}:{line}: {msg}"))?;
                }
                None if flags.config.is_some() => {
                    eprintln!("vitals: {name} does not exist, using the defaults");
                }
                None => {}
            }
        }
        let listen = flags.listen.clone().or(file.listen);
        let given = !flags.allow_hosts.is_empty();
        let hosts = if given { flags.allow_hosts.clone() } else { file.allow_hosts };
        let page_editing = flags.page_editing.or(file.page_editing);
        let shared = RwLock::new(file.shared);
        Ok((Self { path, flags, page_editing, shared, ..Default::default() }, listen, hosts))
    }

    /// Unless told otherwise, the page can only change options when nobody on
    /// another machine is expected: an extra hostname suggests a proxy.
    pub fn allow_editing(&self, loopback: bool, extra_hosts: bool) {
        let on = self.path.is_some() && self.page_editing.unwrap_or(loopback && !extra_hosts);
        self.editable.store(on, Ordering::Relaxed);
    }

    fn history_minutes(&self) -> u32 {
        let file = self.shared.read().unwrap().history_minutes;
        self.flags.history_minutes.or(file).unwrap_or(HISTORY_MINUTES[0] as u32)
    }
    fn process_seconds(&self) -> u32 {
        let file = self.shared.read().unwrap().process_seconds;
        self.flags.process_seconds.or(file).unwrap_or(PROCESS_SECONDS[0] as u32)
    }
    pub fn process_ticks(&self) -> u64 {
        self.process_seconds().into()
    }
    /// Makes room for one more point.
    pub fn trim(&self, history: &mut VecDeque<Point>) {
        trim(history, self.history_minutes() as usize * 60, HISTORY_BYTES);
    }

    fn view(&self) -> Value {
        let keys: Vec<_> = PREFS.iter().map(|(k, _)| k).collect();
        json!({
            "editable": self.editable.load(Ordering::Relaxed),
            "history_minutes": self.history_minutes(),
            "process_seconds": self.process_seconds(),
            "flags": {
                "history_minutes": self.flags.history_minutes.is_some(),
                "process_seconds": self.flags.process_seconds.is_some(),
            },
            "defaults": self.shared.read().unwrap().defaults,
            "default_keys": keys,
        })
    }

    fn save(&self, change: &Change) -> Result<(), Refusal> {
        const OFF: &str = "Page editing is off on this server.";
        let _one_at_a_time = self.saving.lock().unwrap();
        let path = match &self.path {
            Some(path) if self.editable.load(Ordering::Relaxed) => path,
            _ => return refuse(StatusCode::FORBIDDEN, OFF),
        };
        change.check().map_err(|e| (StatusCode::BAD_REQUEST, format!("Not saved: {e}.")))?;
        if (change.history_minutes.is_some() && self.flags.history_minutes.is_some())
            || (change.process_seconds.is_some() && self.flags.process_seconds.is_some())
        {
            return refuse(StatusCode::CONFLICT, "Not saved: a flag on the server sets this.");
        }

        // Details name the path, so they go to the log and not to the page.
        let failed = |e: io::Error| {
            eprintln!("vitals: cannot save {}: {e}", path.display());
            let why = match e.kind() {
                ErrorKind::AlreadyExists => {
                    return (
                        StatusCode::CONFLICT,
                        "Not saved: the config file was changed at the same moment. Try again."
                            .into(),
                    );
                }
                ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => {
                    "the server may not write its config file"
                }
                ErrorKind::StorageFull | ErrorKind::QuotaExceeded => "the disk is full",
                _ => "the config file could not be read or written",
            };
            let msg = format!("Not saved: {why}. The server's log has details.");
            (StatusCode::INTERNAL_SERVER_ERROR, msg)
        };
        // Always start from the file as it is now, to keep edits made by hand.
        let old = read_source(path).map_err(failed)?;
        let text = old.as_ref().map_or("", |s| &s.text);
        let file = parse(text).map_err(|(line, msg)| {
            eprintln!("vitals: cannot save, {}:{line}: {msg}", path.display());
            let msg =
                "Not saved: the config file has a mistake in it. The server's log has details.";
            (StatusCode::CONFLICT, msg.to_string())
        })?;
        if file.page_editing == Some(false) && self.flags.page_editing != Some(true) {
            self.editable.store(false, Ordering::Relaxed);
            return refuse(StatusCode::FORBIDDEN, OFF);
        }
        let mut next = file.shared;
        if change.conflicts(&next, &self.shared.read().unwrap()) {
            *self.shared.write().unwrap() = next;
            return refuse(
                StatusCode::CONFLICT,
                "Not saved: this was changed in the config file. The file's value is now in use; \
                 save again to replace it.",
            );
        }
        change.apply(&mut next);
        let lost = "Not saved: that would remove comments from the config file. Edit it there.";
        let new = edit(text, change).map_err(|_| (StatusCode::CONFLICT, lost.to_string()))?;
        // Never put a file in place that the next start would refuse or read differently.
        if new.len() as u64 > FILE_LIMIT || !parse(&new).is_ok_and(|p| p.shared == next) {
            return refuse(
                StatusCode::CONFLICT,
                "Not saved: the config file can't be changed safely. Edit it there.",
            );
        }
        if new != text {
            write_source(path, old.as_ref(), &new).map_err(failed)?;
        }
        *self.shared.write().unwrap() = next;
        Ok(())
    }
}

/// Rough and on the high side: a map's nodes have room for 11 entries.
fn weight(p: &Point) -> usize {
    let map = |len: usize, entry: usize| if len == 0 { 0 } else { (len / 5 + 1) * 12 * entry };
    size_of::<Point>() * 2 // the deque's spare room
        + p.threads.len()
        + p.fans.len() * 4
        + map(p.net.len(), 40 + 32)
        + map(p.temps.len(), 32 + 32)
        + map(p.gpus.len(), 88 + 32)
}
fn trim(history: &mut VecDeque<Point>, keep: usize, bytes: usize) {
    let least = HISTORY_MINUTES[0] as usize * 60;
    let mut total: usize = history.iter().map(weight).sum();
    let before = history.len();
    while history.len() >= keep || (history.len() >= least && total > bytes) {
        total -= history.pop_front().as_ref().map_or(0, weight);
    }
    if before - history.len() > 1 {
        history.shrink_to(keep);
    }
}

pub async fn show(State(app): State<Arc<App>>) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], axum::Json(app.config.view())).into_response()
}

/// There is no login, so another website must not be able to use a visitor's
/// browser to save. Browsers always send Origin with a PATCH; without one it
/// isn't the page, and whoever runs scripts can edit the file instead.
fn same_origin(headers: &HeaderMap) -> bool {
    let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    let origin = text("origin")
        .and_then(|o| o.strip_prefix("http://").or_else(|| o.strip_prefix("https://")));
    // Behind a proxy we can't tell http from https, but the browser can.
    let site = headers.get("sec-fetch-site").is_none_or(|s| s == "same-origin");
    site && headers.get_all("origin").iter().count() == 1
        && matches!((origin, text("host")), (Some(o), Some(h)) if o.eq_ignore_ascii_case(h))
}
fn is_json(headers: &HeaderMap) -> bool {
    let kind = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("");
    kind.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json")
}

async fn try_save(app: &Arc<App>, req: Request) -> Result<(), Refusal> {
    if !same_origin(req.headers()) {
        return refuse(StatusCode::FORBIDDEN, "Only the Vitals page itself can save options.");
    }
    if !is_json(req.headers()) {
        return refuse(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Send application/json.");
    }
    let Ok(body) = to_bytes(req.into_body(), BODY_LIMIT).await else {
        return refuse(StatusCode::PAYLOAD_TOO_LARGE, "Not saved: too much data.");
    };
    let Ok(change) = serde_json::from_slice::<Change>(&body) else {
        return refuse(StatusCode::BAD_REQUEST, "Not saved: unknown or badly formed option.");
    };
    let worker = app.clone();
    tokio::task::spawn_blocking(move || worker.config.save(&change))
        .await
        .unwrap_or_else(|_| refuse(StatusCode::INTERNAL_SERVER_ERROR, "Not saved."))?;
    Ok(())
}
pub async fn save(State(app): State<Arc<App>>, req: Request) -> Response {
    let before = app.config.view();
    let result = try_save(&app, req).await;
    if app.config.view() != before {
        // Open pages fetch it again.
        app.send_fast("config", &"{}".into());
        let _ = app.tx.send(("config", "{}".into()));
    }
    match result {
        Ok(()) => show(State(app)).await,
        Err(refusal) => ([(header::CACHE_CONTROL, "no-store")], refusal).into_response(),
    }
}

#[cfg(test)]
mod tests;
