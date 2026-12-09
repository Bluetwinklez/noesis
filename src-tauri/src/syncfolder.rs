//! File access for the shared sync folder (docs/architecture/sync-design.md, option A).
//!
//! The folder is chosen only in the native folder dialog and remembered in
//! `<app data>/sync-folder.json`; the WebView never passes a path of its own. Inside it,
//! everything lives in a `Noesis Sync` subfolder and the WebView can name only
//! `workspace.json` and `devices/<id>/<file>` entries made of plain characters, so page
//! script cannot read or write anything else on the disk.

use crate::files;
use std::fs;
use std::path::{Path, PathBuf};

pub const SUBFOLDER: &str = "Noesis Sync";
const CONFIG: &str = "sync-folder.json";
/// One batch holds at most 5,000 changes; a page body can be large, so allow room, but bound it.
pub const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(serde::Serialize, serde::Deserialize)]
struct Config {
    root: String,
}

fn segment_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 100 && !s.starts_with('.') && s.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

/// Accepts `""`, `workspace.json`, `devices`, `devices/<id>` and `devices/<id>/<file>`.
pub fn valid_rel(rel: &str) -> bool {
    if rel.is_empty() {
        return true;
    }
    let parts: Vec<&str> = rel.split('/').collect();
    match parts.as_slice() {
        ["workspace.json"] | ["devices"] => true,
        ["devices", id] => segment_ok(id),
        ["devices", id, file] => segment_ok(id) && segment_ok(file),
        _ => false,
    }
}

pub fn resolve(root: &Path, rel: &str) -> Result<PathBuf, String> {
    if !valid_rel(rel) {
        return Err("invalid sync folder path".into());
    }
    let mut p = root.to_path_buf();
    for part in rel.split('/').filter(|s| !s.is_empty()) {
        p.push(part);
    }
    Ok(p)
}

pub fn load_root(data_dir: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(data_dir.join(CONFIG)).ok()?;
    let cfg: Config = serde_json::from_str(&text).ok()?;
    let p = PathBuf::from(cfg.root);
    p.is_absolute().then_some(p)
}

pub fn save_root(data_dir: &Path, root: &Path) -> Result<(), String> {
    let text = serde_json::to_vec(&Config { root: root.to_string_lossy().into_owned() }).map_err(|e| e.to_string())?;
    files::atomic_write(&data_dir.join(CONFIG), &text)
}

pub fn clear_root(data_dir: &Path) -> Result<(), String> {
    match fs::remove_file(data_dir.join(CONFIG)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Names in a folder of the sync tree, skipping temp files (which start with a dot).
pub fn list(root: &Path, rel: &str) -> Result<Vec<String>, String> {
    let dir = resolve(root, rel)?;
    let entries = match fs::read_dir(&dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("sync folder unavailable: {e}")),
    };
    Ok(entries
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| segment_ok(n))
        .collect())
}

/// The file's bytes, or None when it is not there yet. Reading a cloud placeholder makes the
/// cloud client download it first.
pub fn read(root: &Path, rel: &str) -> Result<Option<Vec<u8>>, String> {
    let p = resolve(root, rel)?;
    match fs::metadata(&p) {
        Ok(m) if m.is_file() && m.len() > MAX_FILE_BYTES => Err("sync file too large".into()),
        Ok(m) if m.is_file() => fs::read(&p).map(Some).map_err(|e| format!("sync file unavailable: {e}")),
        Ok(_) => Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("sync file unavailable: {e}")),
    }
}

pub fn write(root: &Path, rel: &str, bytes: &[u8]) -> Result<(), String> {
    if rel.is_empty() || rel == "devices" || rel.split('/').count() == 2 {
        return Err("invalid sync folder path".into());
    }
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("sync file too large".into());
    }
    let p = resolve(root, rel)?;
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    files::atomic_write(&p, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_sync_tree_paths_are_accepted() {
        for ok in ["", "workspace.json", "devices", "devices/abc-1_2", "devices/abc/ops-000000000000-000000000001.bin", "devices/abc/ack.bin"] {
            assert!(valid_rel(ok), "{ok}");
        }
        for bad in [
            "../x",
            "devices/../x",
            "devices/a/../../x",
            "devices/.hidden",
            "devices/a/b/c",
            "other.json",
            "devices\\a",
            "devices/a:b",
            "/devices",
            "devices//x",
            "devices/a/.tmp",
            "C:/x",
        ] {
            assert!(!valid_rel(bad), "{bad}");
        }
    }

    #[test]
    fn writes_reads_and_lists_inside_the_root() {
        let root = std::env::temp_dir().join(format!("noesis-sync-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        assert_eq!(list(&root, "devices").unwrap(), Vec::<String>::new());
        assert_eq!(read(&root, "workspace.json").unwrap(), None);
        write(&root, "workspace.json", b"{}").unwrap();
        write(&root, "devices/pc1/ops-000000000000-000000000003.bin", b"abc").unwrap();
        assert_eq!(read(&root, "devices/pc1/ops-000000000000-000000000003.bin").unwrap().as_deref(), Some(&b"abc"[..]));
        assert_eq!(list(&root, "devices").unwrap(), vec!["pc1".to_string()]);
        assert!(write(&root, "devices/pc1", b"x").is_err());
        assert!(write(&root, "../escape", b"x").is_err());
        assert!(read(&root, "devices/../../etc").is_err());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn remembers_and_forgets_the_folder() {
        let dir = std::env::temp_dir().join(format!("noesis-sync-cfg-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        assert!(load_root(&dir).is_none());
        let root = dir.join(SUBFOLDER);
        save_root(&dir, &root).unwrap();
        assert_eq!(load_root(&dir), Some(root));
        clear_root(&dir).unwrap();
        assert!(load_root(&dir).is_none());
        clear_root(&dir).unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }
}
