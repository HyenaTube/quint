// SPDX-License-Identifier: GPL-3.0-or-later
//! .qnt files: an addon in one file. It is a zip file with addon.json, addon.elf, icon.png and whatever else the addon
//! reads, without folders (docs/STORE.md). Everything in here may come from anybody, so nothing is believed.
use crate::{about, good_name, MOST};
use serde_json::Value;

pub struct Addon { pub about: Value, pub files: Vec<(String, Vec<u8>)> }

fn n16(b: &[u8], at: usize) -> Option<usize> { Some(u16::from_le_bytes(b.get(at..at.checked_add(2)?)?.try_into().ok()?) as usize) }
fn n32(b: &[u8], at: usize) -> Option<usize> { Some(u32::from_le_bytes(b.get(at..at.checked_add(4)?)?.try_into().ok()?) as usize) }
fn crc32(b: &[u8]) -> u32 {
    let table: [u32; 256] = std::array::from_fn(|i| (0..8).fold(i as u32, |c, _| if c & 1 == 1 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 }));
    !b.iter().fold(!0, |c, b| table[((c ^ u32::from(*b)) & 255) as usize] ^ (c >> 8))
}

struct Part { name: String, method: usize, flags: usize, crc: u32, packed: usize, size: usize, at: usize }

/// The list at the end of a zip file.
fn parts(b: &[u8]) -> Option<Vec<Part>> {
    let end = (b.len().saturating_sub(22 + 65535)..=b.len().checked_sub(22)?).rev().find(|&i| b[i..].starts_with(b"PK\x05\x06"))?;
    let (count, mut at) = (n16(b, end + 10)?, n32(b, end + 16)?);
    let mut out = Vec::new();
    for _ in 0..count {
        if !b.get(at..)?.starts_with(b"PK\x01\x02") { return None; }
        let (name, more, note) = (n16(b, at + 28)?, n16(b, at + 30)?, n16(b, at + 32)?);
        out.push(Part { name: String::from_utf8(b.get(at + 46..at + 46 + name)?.to_vec()).ok()?, method: n16(b, at + 10)?, flags: n16(b, at + 8)?, crc: n32(b, at + 16)? as u32,
            packed: n32(b, at + 20)?, size: n32(b, at + 24)?, at: n32(b, at + 42)? });
        at += 46 + name + more + note;
    }
    Some(out)
}

fn unpack(b: &[u8], p: &Part) -> Option<Vec<u8>> {
    if p.flags & 1 != 0 || !b.get(p.at..)?.starts_with(b"PK\x03\x04") { return None; }
    let from = p.at + 30 + n16(b, p.at + 26)? + n16(b, p.at + 28)?;
    let packed = b.get(from..from.checked_add(p.packed)?)?;
    let out = match p.method { 0 => packed.to_vec(), 8 => miniz_oxide::inflate::decompress_to_vec_with_limit(packed, p.size).ok()?, _ => return None };
    (out.len() == p.size && crc32(&out) == p.crc).then_some(out)
}

/// `only`: just these files, for a look at an addon before it is installed.
pub fn read(b: &[u8], only: Option<&[&str]>) -> Result<Addon, String> {
    let parts = parts(b).ok_or("this is no .qnt file")?;
    if parts.len() > 20 || parts.iter().map(|p| p.size as u64).sum::<u64>() > MOST { return Err("this .qnt file is too big".into()); }
    let (mut description, mut files) = (Value::Null, Vec::new());
    for p in &parts {
        if p.name != "addon.json" && !good_name(&p.name) { return Err(format!("a file in it has a name that is not allowed: {}", p.name.chars().filter(|c| !c.is_control()).take(60).collect::<String>())); }
        if parts.iter().filter(|q| q.name == p.name).count() > 1 { return Err("a file is in it twice".into()); }
        if p.name != "addon.json" && only.is_some_and(|o| !o.contains(&p.name.as_str())) { continue; }
        let data = unpack(b, p).ok_or("this .qnt file is damaged")?;
        if p.name == "addon.json" { description = serde_json::from_slice(&data).unwrap_or_default(); } else { files.push((p.name.clone(), data)); }
    }
    if !parts.iter().any(|p| p.name == "addon.elf") { return Err("there is no addon.elf in it".into()); }
    let about = about(&description).ok_or("its addon.json is missing or wrong")?;
    if files.iter().any(|(n, d)| n == "addon.elf" && (d.len() < 20 || &d[..5] != b"\x7fELF\x02" || d[18..20] != [62, 0])) { return Err("this is no program for the PS5".into()); }
    Ok(Addon { about, files })
}

#[cfg(test)]
pub mod tests {
    use super::*;
    /// A zip file, written by hand: (name, content, packed).
    pub fn zip(files: &[(&str, &[u8], bool)]) -> Vec<u8> {
        let (mut out, mut list) = (Vec::new(), Vec::new());
        for (name, data, small) in files {
            let body = if *small { miniz_oxide::deflate::compress_to_vec(data, 6) } else { data.to_vec() };
            let mut h = Vec::new();
            for v in [0u16, if *small { 8 } else { 0 }, 0, 0] { h.extend(v.to_le_bytes()); }
            for v in [crc32(data), body.len() as u32, data.len() as u32] { h.extend(v.to_le_bytes()); }
            h.extend((name.len() as u16).to_le_bytes());
            h.extend([0, 0]);
            list.extend(b"PK\x01\x02\x14\0\x14\0");
            list.extend(&h);
            list.extend([0; 10]);
            list.extend((out.len() as u32).to_le_bytes());
            list.extend(name.as_bytes());
            out.extend(b"PK\x03\x04\x14\0");
            out.extend(&h);
            out.extend(name.as_bytes());
            out.extend(body);
        }
        let (at, n) = (out.len() as u32, (files.len() as u16).to_le_bytes());
        out.extend(&list);
        out.extend(b"PK\x05\x06\0\0\0\0");
        out.extend([n, n].concat());
        out.extend((list.len() as u32).to_le_bytes());
        out.extend(at.to_le_bytes());
        out.extend([0, 0]);
        out
    }
    const JSON: &[u8] = br#"{"id":"a","name":"A","version":"1.0","origin":"x"}"#;
    fn elf() -> Vec<u8> { let mut e = b"\x7fELF\x02".to_vec(); e.resize(3000, 7); e[18] = 62; e[19] = 0; e }

    #[test]
    fn packed_and_plain_files_come_out_whole() {
        let e = elf();
        let z = zip(&[("addon.json", JSON, true), ("addon.elf", &e, true), ("icon.png", b"x", false)]);
        let a = read(&z, None).unwrap();
        assert_eq!((a.about["id"].as_str(), a.about.get("origin")), (Some("a"), None), "only the known fields");
        assert_eq!(a.files, [("addon.elf".to_owned(), e), ("icon.png".to_owned(), b"x".to_vec())]);
        assert_eq!(read(&z, Some(&["icon.png"])).unwrap().files.len(), 1);
    }

    #[test]
    fn nonsense_is_refused() {
        let e = elf();
        let no = |f: &[(&str, &[u8], bool)]| read(&zip(f), None).err().unwrap_or_else(|| panic!("{:?}", f[0].0));
        for name in ["../x", "/x", "a/b", ".x", "settings.json", "a\\b", "X"] { assert!(no(&[(name, b"", false), ("addon.json", JSON, false), ("addon.elf", &e, false)]).contains("not allowed"), "{name}"); }
        assert!(no(&[("addon.json", JSON, false), ("addon.elf", &e, false), ("addon.elf", &e, false)]).contains("twice"));
        assert!(no(&[("addon.json", JSON, false)]).contains("no addon.elf"));
        assert!(no(&[("addon.elf", &e, false)]).contains("addon.json"));
        assert!(no(&[("addon.json", JSON, false), ("addon.elf", b"#!/bin/sh", false)]).contains("no program"));
        // Cut off, or with any byte changed: an error or the same files, never a crash.
        let z = zip(&[("addon.json", JSON, true), ("addon.elf", &e, true)]);
        for n in 0..z.len() { assert!(read(&z[..n], None).is_err()); }
        for i in 0..z.len() { for x in [1, 0x80, 0xff] { let mut b = z.clone(); b[i] ^= x; if let Ok(a) = read(&b, None) { assert_eq!(a.files[0].1, e); } } }
        // Says it is small but is not.
        let mut b = z.clone();
        let at = b.windows(4).rposition(|w| w == b"PK\x01\x02").unwrap();
        b[at + 24..at + 28].copy_from_slice(&10u32.to_le_bytes());
        assert!(read(&b, None).is_err());
    }
}
