use super::*;
use std::io::Read;

/// A fresh directory, removed when the test ends.
struct Dir(PathBuf);
impl Dir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("vitals-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
    fn file(&self, text: &str) -> PathBuf {
        let path = self.0.join("config.toml");
        fs::write(&path, text).unwrap();
        path
    }
}
impl Drop for Dir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn flags(path: &Path) -> Flags {
    Flags { config: Some(path.into()), ..Default::default() }
}
fn open(flags: Flags) -> Config {
    let (config, ..) = Config::load(flags).unwrap();
    config.allow_editing(true, false);
    config
}
fn change(json: Value) -> Change {
    serde_json::from_value(json).unwrap()
}
fn status(r: Result<(), Refusal>) -> u16 {
    r.err().map_or(200, |(s, _)| s.as_u16())
}
fn read(path: &Path) -> String {
    fs::read_to_string(path).unwrap()
}

#[test]
fn reads_every_option() {
    let p = parse(
        r#"
listen = "[::1]:8080"
allow_hosts = ["vitals.lan", "[fd00::1]"]
page_editing = false
history_minutes = 60
process_seconds = 5
[defaults]
theme = "dark"
size = 14
gridlines = false
procColumns = ["cpu", "command"]
layout = [{ i = "cpu", x = 0, y = 0, w = 12, h = 10 }]
"#,
    )
    .unwrap();
    assert_eq!(p.listen.as_deref(), Some("[::1]:8080"));
    assert_eq!(p.allow_hosts, ["vitals.lan", "[fd00::1]"]);
    assert_eq!(p.page_editing, Some(false));
    assert_eq!((p.shared.history_minutes, p.shared.process_seconds), (Some(60), Some(5)));
    assert_eq!(p.shared.defaults.len(), 5);
    assert_eq!(p.shared.defaults["layout"][0]["w"], 12);
    assert_eq!(parse("# nothing\n").unwrap(), Parsed::default());
}

#[test]
fn mistakes_name_their_line() {
    for (text, line, part) in [
        ("history_minutes = 30\nhistory_minutes = 30", 2, "duplicate"),
        ("listen = ", 1, ""),
        ("\n\nhistroy_minutes = 30", 3, "unknown option histroy_minutes"),
        ("history_minutes = 600", 1, "one of 15, 30, 60"),
        ("history_minutes = -15", 1, "one of"),
        ("history_minutes = 15.0", 1, "one of"),
        ("history_minutes = \"15\"", 1, "one of"),
        ("process_seconds = 0", 1, "one of 2, 3, 5"),
        ("page_editing = \"no\"", 1, "true or false"),
        ("listen = \"127.0.0.1\"", 1, "address and port"),
        ("allow_hosts = [\"a.lan:80\"]", 1, "without ports"),
        ("allow_hosts = [\"*\"]", 1, "without ports"),
        ("defaults = 1", 1, "table"),
        ("[defaults]\ntheme = \"neon\"", 2, "theme must be one of system"),
        ("[defaults]\nsize = 99", 2, "from 11 to 18"),
        ("[defaults]\n\nshell = \"x\"", 3, "unknown setting"),
        ("[defaults]\nprocColumns = [\"cpu\", \"cpu\"]", 2, "different"),
        ("[defaults]\nprocColumns = [\"<b>\"]", 2, "column names"),
        ("[defaults]\nlayout = [{ i = \"cpu\", x = 8, y = 0, w = 5, h = 9 }]", 2, "12 columns"),
        ("[defaults]\nlayout = [{ i = \"cpu\", x = 0, y = 0, w = 5 }]", 2, "12 columns"),
    ] {
        let (at, msg) = parse(text).unwrap_err();
        assert!(at == line && msg.contains(part), "{text:?} gave {at}: {msg}");
    }
    let dir = Dir::new("line");
    let path = dir.file("\nx = 1\n");
    let e = Config::load(flags(&path)).err().unwrap();
    assert_eq!(e, format!("{}:2: unknown option x", path.display()));
}

#[test]
fn default_keys_are_real_preferences() {
    let page = include_str!("../../web/src/prefs.ts");
    for (key, _) in PREFS {
        assert!(page.contains(&format!("{key}: ")), "{key} is not in prefs.ts");
    }
}

#[test]
fn themes_are_the_same_everywhere() {
    let css = include_str!("../../web/src/styles.css");
    let picker = include_str!("../../web/src/Settings.tsx");
    let (_, kind) = PREFS.iter().find(|(k, _)| *k == "theme").unwrap();
    let Text(names) = kind else { panic!("theme isn't text") };
    for name in names.iter().filter(|n| **n != "system") {
        assert!(css.contains(&format!("[data-theme=\"{name}\"] {{ --plane")), "{name} has no colours");
        assert!(picker.contains(&format!("[\"{name}\", ")), "{name} is not in Settings");
    }
    assert_eq!(css.matches("\"] { --plane").count(), names.len() - 1);
}

#[test]
fn flags_override_the_file_and_stay_out_of_it() {
    let dir = Dir::new("flags");
    let text = "listen = \"127.0.0.1:1\"\nallow_hosts = [\"a.lan\"]\nhistory_minutes = 30\n";
    let path = dir.file(text);
    let (config, listen, hosts) = Config::load(flags(&path)).unwrap();
    assert_eq!((listen.as_deref(), config.history_minutes()), (Some("127.0.0.1:1"), 30));
    assert_eq!(hosts, ["a.lan"]);

    let all = Flags {
        listen: Some("127.0.0.1:2".into()),
        allow_hosts: vec!["b.lan".into()],
        history_minutes: Some(60),
        ..flags(&path)
    };
    let (config, listen, hosts) = Config::load(all).unwrap();
    config.allow_editing(true, false);
    assert_eq!((listen.as_deref(), config.history_minutes()), (Some("127.0.0.1:2"), 60));
    assert_eq!(hosts, ["b.lan"]);
    assert_eq!(config.view()["flags"]["history_minutes"], true);
    assert_eq!(status(config.save(&change(json!({ "history_minutes": 15 })))), 409);
    assert_eq!(status(config.save(&change(json!({ "process_seconds": 5 })))), 200);
    assert_eq!(read(&path), format!("{text}process_seconds = 5\n"));
}

#[test]
fn a_missing_file_changes_nothing_until_saved() {
    let dir = Dir::new("missing");
    let path = dir.0.join("new/config.toml");
    let config = open(flags(&path));
    assert_eq!((config.history_minutes(), config.process_seconds()), (15, 2));
    assert_eq!(config.view()["defaults"], json!({}));
    assert!(!path.parent().unwrap().exists());
    assert_eq!(status(config.save(&change(json!({ "defaults": { "theme": "nord" } })))), 200);
    assert_eq!(read(&path), "[defaults]\ntheme = \"nord\"\n");
    let mode = |p: &Path| p.metadata().unwrap().mode() & 0o777;
    assert_eq!((mode(&path), mode(path.parent().unwrap())), (0o600, 0o700));
}

#[test]
fn page_editing_is_off_by_default_beyond_this_machine() {
    let dir = Dir::new("editing");
    let path = dir.0.join("config.toml");
    let editable = |flag, file: &str, loopback, extra| {
        fs::write(&path, file).unwrap();
        let config = Config::load(Flags { page_editing: flag, ..flags(&path) }).unwrap().0;
        config.allow_editing(loopback, extra);
        let on = config.view()["editable"] == true;
        let saved = status(config.save(&change(json!({ "history_minutes": 30 }))));
        assert_eq!(saved, if on { 200 } else { 403 });
        assert_eq!(read(&path) == file, !on);
        on
    };
    assert!(editable(None, "", true, false));
    assert!(!editable(None, "", false, false));
    assert!(!editable(None, "", true, true));
    assert!(!editable(None, "page_editing = false\n", true, false));
    assert!(editable(None, "page_editing = true\n", false, true));
    assert!(!editable(Some(false), "page_editing = true\n", true, false));
    assert!(editable(Some(true), "page_editing = false\n", false, true));
}

#[test]
fn saving_keeps_comments_and_everything_else() {
    let dir = Dir::new("comments");
    let before = "# mine\nlisten = '127.0.0.1:1'  # odd  spacing\n\n# keep an hour\n\
                  history_minutes = 60 # why\n\n# look\n[defaults] # d\n# dark\ntheme = \"dark\" # t\nsize = 14\n";
    let path = dir.file(before);
    let config = open(flags(&path));
    assert_eq!(status(config.save(&change(json!({ "history_minutes": 30 })))), 200);
    assert_eq!(read(&path), before.replace("60 # why", "30 # why"));
    let new = json!({ "defaults": { "theme": "nord", "alerts": false } });
    assert_eq!(status(config.save(&change(new))), 200);
    let after = read(&path);
    assert!(
        after.contains("# look\n[defaults] # d\n# dark\ntheme = \"nord\" # t\nalerts = false\n")
    );
    assert!(!after.contains("size"));

    // Removing `theme` would take its comment along.
    assert_eq!(status(config.save(&change(json!({ "defaults": {} })))), 409);
    assert_eq!(read(&path), after);
    assert_eq!(config.view()["defaults"]["theme"], "nord");

    let config = open(flags(&dir.file("[defaults]\nsize = 14 # big\n")));
    assert_eq!(status(config.save(&change(json!({ "defaults": {} })))), 409);

    let list = "[defaults]\nprocColumns = [\n  \"cpu\", # first\n]\n";
    let config = open(flags(&dir.file(list)));
    let new = json!({ "defaults": { "procColumns": ["rss"] } });
    assert_eq!(status(config.save(&change(new))), 409);
    assert_eq!(read(&path), list);

    let config = open(flags(&dir.file("# only this\n")));
    assert_eq!(status(config.save(&change(json!({ "history_minutes": 30 })))), 200);
    assert_eq!(read(&path), "# only this\n\nhistory_minutes = 30\n");
}

#[test]
fn a_layout_survives_a_restart() {
    let dir = Dir::new("layout");
    let path = dir.0.join("config.toml");
    let layout = json!([
        { "i": "cpu", "x": 0, "y": 0, "w": 12, "h": 9 },
        { "i": "top-cpu", "x": 0, "y": 9, "w": 6, "h": 20 },
    ]);
    for file in ["", "defaults = { theme = \"dark\" }\n", "defaults.theme = \"dark\"\n"] {
        fs::write(&path, file).unwrap();
        let config = open(flags(&path));
        let new = json!({ "defaults": { "layout": layout, "procColumns": [], "theme": "nord" } });
        assert_eq!(status(config.save(&change(new.clone()))), 200, "{file}");
        assert_eq!(open(flags(&path)).view()["defaults"], new["defaults"]);
        assert_eq!(status(config.save(&change(json!({ "defaults": {} })))), 200);
        assert_eq!(open(flags(&path)).view()["defaults"], json!({}));
    }
}

#[test]
fn edits_made_by_hand_are_not_lost() {
    let dir = Dir::new("hand");
    let path = dir.file("");
    let config = open(flags(&path));
    // Another option: both are kept.
    fs::write(&path, "history_minutes = 60 # by hand\n").unwrap();
    assert_eq!(status(config.save(&change(json!({ "process_seconds": 3 })))), 200);
    assert_eq!(read(&path), "history_minutes = 60 # by hand\nprocess_seconds = 3\n");
    assert_eq!(config.history_minutes(), 60);
    // The same option: ask first.
    fs::write(&path, "history_minutes = 30\n").unwrap();
    assert_eq!(status(config.save(&change(json!({ "history_minutes": 15 })))), 409);
    assert_eq!((read(&path).as_str(), config.history_minutes()), ("history_minutes = 30\n", 30));
    assert_eq!(status(config.save(&change(json!({ "history_minutes": 15 })))), 200);
    // A mistake, or an option from a newer version: nothing is written or changed.
    for text in ["history_minutes = ", "newer = 1\n"] {
        fs::write(&path, text).unwrap();
        assert_eq!(status(config.save(&change(json!({ "history_minutes": 60 })))), 409);
        assert_eq!((read(&path).as_str(), config.history_minutes()), (text, 15));
    }
    // Turned off by hand: takes effect at once.
    fs::write(&path, "page_editing = false\n").unwrap();
    assert_eq!(status(config.save(&change(json!({ "history_minutes": 60 })))), 403);
    assert_eq!(config.view()["editable"], false);
    // Changed between reading and replacing.
    let old = read_source(&path).unwrap();
    fs::write(&path, "# new\n").unwrap();
    let e = write_source(&path, old.as_ref(), "x").unwrap_err();
    assert_eq!((e.kind(), read(&path).as_str()), (ErrorKind::AlreadyExists, "# new\n"));
    assert_eq!(write_source(&path, None, "x").unwrap_err().kind(), ErrorKind::AlreadyExists);
    assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1, "left a temporary file");
}

#[test]
fn keeps_symlinks_and_permissions() {
    let dir = Dir::new("links");
    let real = dir.file("history_minutes = 30\n");
    fs::set_permissions(&real, fs::Permissions::from_mode(0o640)).unwrap();
    fs::create_dir(dir.0.join("etc")).unwrap();
    let link = dir.0.join("etc/link.toml");
    std::os::unix::fs::symlink("../config.toml", &link).unwrap();
    let config = open(flags(&link));
    assert_eq!(status(config.save(&change(json!({ "history_minutes": 60 })))), 200);
    assert_eq!(read(&real), "history_minutes = 60\n");
    assert!(link.symlink_metadata().unwrap().is_symlink());
    assert_eq!(real.metadata().unwrap().mode() & 0o777, 0o640);

    // Root may write anything, so this can only be seen as a normal user.
    fs::set_permissions(&real, fs::Permissions::from_mode(0o440)).unwrap();
    if OpenOptions::new().write(true).open(&real).is_err() {
        let (code, msg) = config.save(&change(json!({ "history_minutes": 15 }))).unwrap_err();
        assert_eq!(code.as_u16(), 500);
        assert!(!msg.contains(dir.0.to_str().unwrap()), "{msg}");
        assert_eq!(
            (read(&real).as_str(), config.history_minutes()),
            ("history_minutes = 60\n", 60)
        );
    }
    fs::remove_file(&real).unwrap();
    assert!(Config::load(flags(&link)).err().unwrap().contains("missing file"));
    assert!(Config::load(flags(&dir.0)).err().unwrap().contains("not a regular file"));
}

#[test]
fn history_fits_its_limits() {
    let fill = |n: usize| (0..n).map(|t| Point { t: t as u64, ..Default::default() }).collect();
    let mut h: VecDeque<Point> = fill(1000);
    trim(&mut h, 3600, HISTORY_BYTES);
    assert_eq!(h.len(), 1000, "growing keeps what there is");
    trim(&mut h, 900, HISTORY_BYTES);
    assert_eq!((h.len(), h[0].t), (899, 101), "shrinking drops the oldest");
    // A machine with a great many sensors, threads and interfaces.
    let big = Point {
        threads: vec![0; 1024],
        net: (0..200).map(|i| (format!("veth{i}"), [0, 0])).collect(),
        temps: (0..200).map(|i| (format!("sensor{i}"), 0.0)).collect(),
        ..Default::default()
    };
    let mut h: VecDeque<Point> = (0..3599).map(|_| big.clone()).collect();
    trim(&mut h, 3600, HISTORY_BYTES);
    assert!(h.len() >= 899 && h.len() * weight(&big) <= HISTORY_BYTES.max(900 * weight(&big)));
}

async fn send(address: std::net::SocketAddr, request: String) -> (u16, String) {
    let exchange = move || {
        let mut s = std::net::TcpStream::connect(address).unwrap();
        s.write_all(request.as_bytes()).unwrap();
        let mut out = Vec::new();
        let _ = s.read_to_end(&mut out); // a refused body may reset the connection
        String::from_utf8_lossy(&out).into_owned()
    };
    let out = tokio::task::spawn_blocking(exchange).await.unwrap();
    (out.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0), out)
}

#[tokio::test]
async fn only_the_page_itself_can_save() {
    let dir = Dir::new("http");
    let path = dir.file("");
    let (app, _woken) = App::new(vec!["localhost".into()], open(flags(&path)));
    let mut fast = app.fast[0].subscribe();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, crate::router(app)).await });

    let ok = r#"{"history_minutes":30}"#;
    let request = |method: &str, host: &str, headers: &str, body: &str| {
        let n = body.len();
        let head =
            format!("{method} /api/config HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n");
        send(address, format!("{head}{headers}Content-Length: {n}\r\n\r\n{body}"))
    };
    const JSON: &str = "Content-Type: application/json\r\n";
    const SAME: &str = "Origin: http://localhost:40300\r\n";
    let host = "localhost:40300";
    for (what, code, host, headers, body) in [
        ("no origin", 403, host, JSON.to_string(), ok),
        ("null origin", 403, host, format!("{JSON}Origin: null\r\n"), ok),
        ("other site", 403, host, format!("{JSON}Origin: http://evil.example\r\n"), ok),
        ("other port", 403, host, format!("{JSON}Origin: http://localhost:3000\r\n"), ok),
        (
            "lookalike",
            403,
            host,
            format!("{JSON}Origin: http://localhost:40300.evil.example\r\n"),
            ok,
        ),
        ("two origins", 403, host, format!("{JSON}{SAME}Origin: http://evil.example\r\n"), ok),
        ("other scheme", 403, host, format!("{JSON}{SAME}Sec-Fetch-Site: cross-site\r\n"), ok),
        ("rebound host", 403, "evil.example", format!("{JSON}Origin: http://evil.example\r\n"), ok),
        ("no type", 415, host, SAME.to_string(), ok),
        ("form type", 415, host, format!("{SAME}Content-Type: text/plain\r\n"), ok),
        ("not json", 400, host, format!("{JSON}{SAME}"), "{"),
        ("too long", 400, host, format!("{JSON}{SAME}"), r#"{"history_minutes":100000}"#),
        ("address", 400, host, format!("{JSON}{SAME}"), r#"{"listen":"0.0.0.0:80"}"#),
        ("hosts", 400, host, format!("{JSON}{SAME}"), r#"{"allow_hosts":["evil.example"]}"#),
        ("editing", 400, host, format!("{JSON}{SAME}"), r#"{"page_editing":true}"#),
        ("mixed", 400, host, format!("{JSON}{SAME}"), r#"{"history_minutes":30,"x":1}"#),
        ("unknown default", 400, host, format!("{JSON}{SAME}"), r#"{"defaults":{"x":1}}"#),
    ] {
        let (got, text) = request("PATCH", host, &headers, body).await;
        assert_eq!(got, code, "{what}: {text}");
        assert_eq!(read(&path), "", "{what}");
    }
    let good = format!("{JSON}{SAME}");
    let long = format!("{{\"history_minutes\":30{}}}", " ".repeat(BODY_LIMIT));
    assert_eq!(request("PATCH", host, &good, &long).await.0, 413);
    let preflight = format!("{SAME}Access-Control-Request-Method: PATCH\r\n");
    let (code, text) = request("OPTIONS", host, &preflight, "").await;
    assert!(code == 405 && !text.to_lowercase().contains("access-control-allow"));
    assert_eq!(request("POST", host, &good, ok).await.0, 405);
    assert_eq!(read(&path), "");
    assert!(fast.try_recv().is_err());

    let (code, text) =
        request("PATCH", host, &format!("{good}Sec-Fetch-Site: same-origin\r\n"), ok).await;
    assert!(code == 200 && text.contains(r#""history_minutes":30"#), "{text}");
    assert_eq!(read(&path), "history_minutes = 30\n");
    assert_eq!(fast.try_recv().unwrap().0, "config"); // viewers at a fast rate hear of it too
    let (code, text) = request("GET", host, "", "").await;
    assert!(code == 200 && !text.contains(dir.0.to_str().unwrap()) && !text.contains(".toml"));
}

#[test]
fn column_names_may_have_underscores() {
    assert_eq!(check_pref("procColumns", &json!(["cpu", "read_total"])), Ok(()));
    assert!(check_pref("procColumns", &json!(["cpu", "Read total"])).is_err());
}

#[test]
fn defaults_take_every_kind_of_setting_and_survive_a_restart() {
    let dir = Dir::new("kinds");
    let path = dir.file("");
    let defaults = json!({
        "refresh": 0.25, "smoothing": 2, "animate": true, "animateGraphs": false, "procLevels": "all",
        "alertHidden": false, "hiddenMounts": ["/", "/mnt/a \"b\" \\c é"],
    });
    let change = Change { defaults: defaults.as_object().cloned(), ..Default::default() };
    open(flags(&path)).save(&change).unwrap();
    assert_eq!(Value::Object(open(flags(&path)).shared.read().unwrap().defaults.clone()), defaults);

    for refresh in [json!(1), json!(0.5)] {
        assert_eq!(check_pref("refresh", &refresh), Ok(()));
    }
    for (key, bad) in [
        ("refresh", json!(0.1)),
        ("refresh", json!(null)),
        ("smoothing", json!(0.5)),
        ("hiddenMounts", json!(["mnt"])),
        ("hiddenMounts", json!(["/a#b"])),
        ("hiddenMounts", json!(["/a\u{7f}b"])),
    ] {
        assert!(check_pref(key, &bad).is_err(), "{key} {bad}");
    }
}
