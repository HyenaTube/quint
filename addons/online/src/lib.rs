// SPDX-License-Identifier: GPL-3.0-or-later
//! The online part of the store. The core talks to nobody outside the console; it starts this program for one job,
//! left in online/job.json: read the catalogues, or fetch one addon. It then ends.
//!
//! A catalogue is a JSON file behind https (docs/STORE.md). It names .qnt files, each with a SHA-256, which is checked
//! here. A .qnt file can also come from a USB drive.
//! An addon can do everything on the console, so whose catalogue it came from is kept: only that one may update it.
use ring::digest::{Context, SHA256};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::ffi::{c_char, CStr, CString};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
mod qnt;

/// Quint's own catalogue.
const OWN: &str = "https://raw.githubusercontent.com/HyenaTube/quint-addons/main/catalog.json";
/// The file beside every release of Quint (tools/release.mjs).
const QUINT: &str = "https://github.com/HyenaTube/quint/releases/latest/download/quint.json";
const MOST: u64 = 64 << 20;

type Tell<'a> = &'a dyn Fn(Value);

struct File { url: String, sha256: String, size: u64 }
struct Entry { id: String, about: Value, source: String, own: bool, file: File, icon: Option<File> }

fn agent(plain: bool) -> ureq::Agent {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    ureq::Agent::config_builder().user_agent("quint-store/1").https_only(!plain).timeout_connect(Some(Duration::from_secs(10))).timeout_recv_response(Some(Duration::from_secs(15)))
        .timeout_recv_body(Some(Duration::from_secs(600))).build().into()
}
fn plain(e: &ureq::Error) -> String {
    match e { ureq::Error::StatusCode(404) => "there is nothing at this address".into(), ureq::Error::StatusCode(n) => format!("the server answered {n}"), e => e.to_string().chars().take(200).collect() }
}
fn hex(b: &[u8]) -> String { b.iter().map(|b| format!("{b:02x}")).collect() }
fn read(p: &Path) -> Value { std::fs::read(p).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default() }

/// The same rule as in the core: it becomes the name of a folder.
fn good_id(s: &str) -> bool { !s.is_empty() && s.len() <= 64 && !s.starts_with(['.', '-']) && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-') }
/// What belongs to the addon itself cannot come from outside.
fn good_name(s: &str) -> bool { good_id(&s.replace('_', "-")) && !["addon.json", "addon.log", "settings.json"].contains(&s) }
fn line(v: &Value, most: usize) -> Option<String> { v.as_str().map(|s| s.chars().filter(|c| !c.is_control()).take(most).collect::<String>().trim().to_owned()).filter(|s| !s.is_empty()) }

/// An address in a catalogue may be relative to it.
fn join(base: &str, to: &str) -> Option<String> {
    if !to.bytes().all(|b| b > 0x20 && b < 0x7f && !b"\"'<>\\".contains(&b)) { return None; }
    if to.contains("://") { return Some(to.to_owned()); }
    if to.is_empty() || to.starts_with('/') || to.split('/').any(|p| p == "..") { return None; }
    Some(format!("{}/{to}", base.split(['?', '#']).next()?.rsplit_once('/')?.0))
}

/// What addon.json and a catalogue say about an addon, and nothing else from them.
fn about(v: &Value) -> Option<Value> {
    let id = v["id"].as_str().filter(|s| good_id(s))?.to_owned();
    let version = v["version"].as_str().filter(|s| (1..=30).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b)))?;
    let mut about = json!({"id": id, "name": line(&v["name"], 60)?, "version": version});
    for (k, most) in [("description", 500), ("author", 60)] { about[k] = line(&v[k], most).unwrap_or_default().into(); }
    Some(about)
}

fn file(f: &Value, source: &str) -> Option<File> {
    let sha256 = f["sha256"].as_str().filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))?.to_ascii_lowercase();
    let size = f["size"].as_u64().filter(|n| (1..=MOST).contains(n))?;
    Some(File { url: join(source, f["url"].as_str()?)?, sha256, size })
}

fn entry(v: &Value, source: &str, own: bool) -> Option<Entry> {
    let about = about(v)?;
    Some(Entry { id: about["id"].as_str()?.to_owned(), about, source: source.to_owned(), own, file: file(v, source)?, icon: file(&v["icon"], source) })
}

/// Where the addon with this id on the console came from: None when there is none, "" for one that came with Quint,
/// "file" for a .qnt file that somebody brought.
fn origin(dir: &Path, id: &str) -> Option<String> {
    ["addons", "store"].iter().map(|d| read(&dir.join(d).join(id).join("addon.json"))).find(Value::is_object).map(|j| j["origin"].as_str().unwrap_or("").to_owned())
}

fn catalogue(agent: &ureq::Agent, url: &str, own: bool) -> Result<Vec<Entry>, String> {
    let mut a = agent.get(url).call().map_err(|e| plain(&e))?;
    let bytes = a.body_mut().with_config().limit(1 << 20).read_to_vec().map_err(|e| plain(&e))?;
    let j: Value = serde_json::from_slice(&bytes).map_err(|_| "this is not a catalogue")?;
    if j["format"].as_u64() != Some(1) { return Err(if j["format"].is_u64() { "this catalogue needs a newer Quint" } else { "this is not a catalogue" }.into()); }
    Ok(j["addons"].as_array().map(|l| l.iter().take(200).filter_map(|v| entry(v, url, own)).collect()).unwrap_or_default())
}

/// All catalogues together, and what was wrong with some. The first one to name an id has it, and Quint's comes first.
fn all(agent: &ureq::Agent, dir: &Path, own: &str) -> (Vec<Entry>, Vec<String>) {
    let mut sources = vec![own.to_owned()];
    sources.extend(read(&dir.join("online/sources.json")).as_array().into_iter().flatten().filter_map(Value::as_str).take(10).map(str::to_owned));
    let (mut out, mut wrong, mut seen) = (Vec::new(), Vec::new(), HashSet::new());
    for (i, s) in sources.iter().enumerate() {
        match catalogue(agent, s, i == 0) {
            Ok(l) => out.extend(l.into_iter().filter(|e| origin(dir, &e.id).is_none_or(|o| if e.own { o.is_empty() || o == "file" } else { o == e.source }) && seen.insert(e.id.clone()))),
            Err(e) => wrong.push(if i == 0 { format!("Quint's store: {e}") } else { format!("{s}: {e}") }),
        }
    }
    (out, wrong)
}

/// Fetches and checks one file. `heard` gets the number of bytes so far.
fn fetch(agent: &ureq::Agent, f: &File, to: &Path, heard: &mut dyn FnMut(u64)) -> Result<(), String> {
    let mut a = agent.get(&f.url).call().map_err(|e| plain(&e))?;
    let mut from = a.body_mut().with_config().limit(f.size + 1).reader();
    let mut out = std::fs::File::create(to).map_err(|e| e.to_string())?;
    let (mut sum, mut n, mut b) = (Context::new(&SHA256), 0u64, vec![0u8; 1 << 16]);
    loop {
        let got = from.read(&mut b).map_err(|e| e.to_string())?;
        if got == 0 { break; }
        n += got as u64;
        if n > f.size { break; }
        sum.update(&b[..got]);
        out.write_all(&b[..got]).map_err(|e| format!("cannot write: {e}"))?;
        heard(n);
    }
    out.sync_all().map_err(|e| format!("cannot write: {e}"))?;
    if n != f.size || hex(sum.finish().as_ref()) != f.sha256 { return Err("this is not the file the catalogue promises".into()); }
    Ok(())
}

/// The newest Quint: its version and file. None when nobody answers, which is no problem worth a message.
fn newest(agent: &ureq::Agent, url: &str) -> Option<(String, File)> {
    let bytes = agent.get(url).call().ok()?.body_mut().with_config().limit(1 << 16).read_to_vec().ok()?;
    let j: Value = serde_json::from_slice(&bytes).ok().filter(|j: &Value| j["format"] == 1)?;
    let version = j["version"].as_str().filter(|s| (1..=30).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b)))?;
    Some((version.to_owned(), file(&j, url)?))
}

/// Puts the newest Quint into update/. It takes over at the next start (console/quint/main.c), never by itself.
fn get_quint(agent: &ureq::Agent, dir: &Path, url: &str, tell: Tell) -> Result<(), String> {
    let (version, f) = newest(agent, url).ok_or("the new version cannot be found")?;
    let (to, mut said) = (dir.join("update"), Instant::now());
    let (part, elf, about) = (to.join(".new"), to.join("quint.elf"), to.join("quint.json"));
    std::fs::create_dir_all(&to).map_err(|e| format!("cannot write: {e}"))?;
    let done = fetch(agent, &f, &part, &mut |n| if said.elapsed().as_secs() >= 2 { said = Instant::now(); tell(json!({"state": "working", "message": format!("Downloading Quint {version}: {} %", n * 100 / f.size)})); }).and_then(|()| {
        let mut head = [0u8; 20];
        std::fs::File::open(&part).and_then(|mut p| p.read_exact(&mut head)).map_err(|e| e.to_string())?;
        if &head[..5] != b"\x7fELF\x02" || head[18..20] != [62, 0] { return Err("this is no program for the PS5".into()); }
        // Without quint.json the program does not count, so the two always belong together.
        let _ = std::fs::remove_file(&about);
        let _ = std::fs::remove_file(to.join("tries"));
        std::fs::rename(&part, &elf).and_then(|()| std::fs::write(&about, json!({"version": version, "size": f.size}).to_string())).map_err(|e| format!("cannot write: {e}"))
    });
    let _ = std::fs::remove_file(&part);
    done
}

/// Into the store folder, whole or not at all.
fn put(dir: &Path, a: &qnt::Addon, origin: &str) -> Result<(), String> {
    let id = a.about["id"].as_str().unwrap_or("");
    let (part, to) = (dir.join("store").join(format!(".new-{id}")), dir.join("store").join(id));
    let _ = std::fs::remove_dir_all(&part);
    let done = (|| {
        std::fs::create_dir_all(&part)?;
        for (name, data) in &a.files { std::fs::write(part.join(name), data)?; }
        let mut about = a.about.clone();
        if !origin.is_empty() { about["origin"] = origin.into(); }
        std::fs::write(part.join("addon.json"), about.to_string())?;
        std::fs::create_dir_all(&to)?;
        // addon.json last, so that the store never shows a version whose files are not there.
        for name in a.files.iter().map(|f| f.0.as_str()).chain(["addon.json"]) { std::fs::rename(part.join(name), to.join(name))?; }
        Ok(())
    })();
    let _ = std::fs::remove_dir_all(&part);
    done.map_err(|e: std::io::Error| format!("cannot write: {e}"))
}

fn get(agent: &ureq::Agent, dir: &Path, e: &Entry, tell: Tell) -> Result<(), String> {
    let (to, mut said) = (dir.join("online/.new.qnt"), Instant::now());
    let done = fetch(agent, &e.file, &to, &mut |n| if said.elapsed().as_secs() >= 2 { said = Instant::now(); tell(json!({"state": "working", "message": format!("Downloading {}: {} %", e.about["name"].as_str().unwrap_or(""), n * 100 / e.file.size)})); })
        .and_then(|()| std::fs::read(&to).map_err(|e| e.to_string())).and_then(|b| qnt::read(&b, None))
        .and_then(|a| if a.about["id"] == e.about["id"] && a.about["version"] == e.about["version"] { put(dir, &a, if e.own { "" } else { &e.source }) } else { Err("it holds another addon than the catalogue promises".into()) });
    let _ = std::fs::remove_file(&to);
    done
}

/// The .qnt files on USB drives and in Quint's folder qnt/.
fn brought(dir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = (0..8).map(|i| PathBuf::from(format!("/mnt/usb{i}"))).chain([dir.join("qnt")]).filter_map(|d| std::fs::read_dir(d).ok()).flat_map(|l| l.flatten().map(|f| f.path()).take(2000))
        .filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| !n.starts_with('.') && n.to_ascii_lowercase().ends_with(".qnt")) && std::fs::metadata(p).is_ok_and(|m| m.is_file())).collect();
    out.sort();
    out.truncate(50);
    out
}
fn open(p: &Path, only: Option<&[&str]>) -> Result<qnt::Addon, String> {
    if std::fs::metadata(p).map_err(|e| e.to_string())?.len() > MOST { return Err("this .qnt file is too big".into()); }
    qnt::read(&std::fs::read(p).map_err(|e| e.to_string())?, only)
}
/// What is in them, for the page. Their pictures go where those of the catalogues are.
fn look(dir: &Path, wrong: &mut Vec<String>) -> Vec<Value> {
    let (mut out, icons) = (Vec::new(), dir.join("online/icons"));
    for p in brought(dir) {
        match open(&p, Some(&["icon.png"])) {
            Ok(a) => {
                let mut j = a.about;
                let icon = icons.join(format!("{}.png", j["id"].as_str().unwrap_or("")));
                if let (Some((_, d)), false) = (a.files.first(), icon.exists()) { if d.len() <= 512 << 10 { let _ = std::fs::create_dir_all(&icons).and_then(|()| std::fs::write(icon, d)); } }
                j["path"] = p.to_string_lossy().into();
                out.push(j);
            }
            Err(e) => wrong.push(format!("{}: {e}", p.file_name().unwrap_or_default().to_string_lossy())),
        }
    }
    out
}

/// Small pictures for the page, shown before an addon is installed.
fn pictures(agent: &ureq::Agent, dir: &Path, all: &[Entry]) {
    let to = dir.join("online/icons");
    let _ = std::fs::create_dir_all(&to);
    for e in all.iter().take(100) {
        let Some(f) = e.icon.as_ref().filter(|f| f.size <= 512 << 10) else { continue };
        let (old, new) = (to.join(format!("{}.png", e.id)), to.join(".new"));
        if std::fs::read(&old).is_ok_and(|b| hex(ring::digest::digest(&SHA256, &b).as_ref()) == f.sha256) { continue; }
        if fetch(agent, f, &new, &mut |_| {}).is_ok() { let _ = std::fs::rename(&new, &old); }
    }
    let _ = std::fs::remove_file(to.join(".new"));
}

fn run(dir: &Path, own: &str, quint: &str, http: bool, tell: Tell) {
    let job = read(&dir.join("online/job.json"));
    if job["do"] == "file" {
        // Only what is really there, whatever the job says.
        let result = brought(dir).into_iter().find(|p| Some(&*p.to_string_lossy()) == job["path"].as_str()).ok_or("this file is not there any more".to_owned()).and_then(|p| open(&p, None)).and_then(|a| put(dir, &a, "file").map(|()| a.about["id"].clone()));
        return tell(match result { Ok(id) => json!({"state": "idle", "message": "", "downloaded": id}), Err(e) => json!({"state": "idle", "message": format!("Not installed: {e}")}) });
    }
    let agent = agent(http);
    if job["do"] == "quint" {
        let message = get_quint(&agent, dir, quint, tell).map_or_else(|e| format!("Quint was not updated: {e}"), |()| String::new());
        return tell(json!({"state": "idle", "message": message}));
    }
    let (list, mut wrong) = all(&agent, dir, own);
    let shown = |l: &[Entry]| l.iter().map(|e| { let mut j = e.about.clone(); j["source"] = e.source.clone().into(); j["own"] = e.own.into(); j }).collect::<Vec<_>>();
    if job["do"] == "get" {
        let result = match list.iter().find(|e| Some(e.id.as_str()) == job["id"].as_str()) {
            // What the person agreed to is what is fetched, not what another catalogue put in its place meanwhile.
            Some(e) if Some(e.source.as_str()) == job["source"].as_str() => get(&agent, dir, e, tell).map(|()| json!({"state": "idle", "message": "", "downloaded": e.id})),
            _ => Err(wrong.first().cloned().unwrap_or_else(|| "this addon is not offered any more".into())),
        };
        return tell(result.unwrap_or_else(|e| json!({"state": "idle", "message": format!("Not installed: {e}")})));
    }
    pictures(&agent, dir, &list);
    let files = look(dir, &mut wrong);
    let message = wrong.join(". ").chars().take(900).collect::<String>();
    let mut report = json!({"state": "idle", "message": message, "addons": shown(&list), "files": files});
    if let Some((version, _)) = newest(&agent, quint) { report["quint"] = version.into(); }
    tell(report);
}

/// Does the job. `tell` gets each report for the core.
///
/// # Safety
/// `dir` is a C string.
#[no_mangle]
pub unsafe extern "C" fn quint_online_run(dir: *const c_char, tell: extern "C" fn(*const c_char)) {
    let dir = PathBuf::from(unsafe { CStr::from_ptr(dir) }.to_string_lossy().into_owned());
    // Tests on the PC bring their own server, without a certificate.
    #[cfg(target_os = "linux")]
    let test = std::env::var("QUINT_TEST_STORE").ok();
    #[cfg(not(target_os = "linux"))]
    let test: Option<String> = None;
    let quint = test.as_deref().and_then(|t| join(t, "quint.json"));
    run(&dir, test.as_deref().unwrap_or(OWN), quint.as_deref().unwrap_or(QUINT), test.is_some(), &|v| if let Ok(s) = CString::new(v.to_string()) { tell(s.as_ptr()) });
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Value { json!({"id": "a.b-1", "name": "A", "version": "1.2", "url": "a/a.qnt", "sha256": "0".repeat(64), "size": 5}) }
    fn with(at: &str, v: Value) -> Option<Entry> { let mut s = sample(); *s.pointer_mut(at).unwrap() = v; entry(&s, "https://x.y/z/catalog.json?1", false) }

    #[test]
    fn entries_are_checked() {
        let e = entry(&sample(), "https://x.y/z/catalog.json?1", false).unwrap();
        assert_eq!((e.file.url.as_str(), e.icon.is_none()), ("https://x.y/z/a/a.qnt", true));
        for id in ["", "../x", ".x", "A", "a/b", "a b"] { assert!(with("/id", id.into()).is_none(), "{id}"); }
        for v in [json!(""), json!(1), json!("1 2"), json!("<b>")] { assert!(with("/version", v).is_none()); }
        for (k, v) in [("url", json!("../x")), ("url", json!("/x")), ("url", json!("a b")), ("sha256", json!("0")), ("size", json!(0)), ("size", json!(1u64 << 40))] { assert!(with(&format!("/{k}"), v).is_none(), "{k}"); }
    }
}
