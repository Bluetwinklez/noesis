//! File access for the live Markdown copy of the workspace (Settings → Markdown folder).
//!
//! Noesis stays the source of truth; the folder is a one-way, readable mirror. The folder is
//! chosen only in the native folder dialog and remembered in `<app data>/markdown-folder.json`;
//! the WebView never passes a path of its own. Everything lives in a `Noesis Markdown`
//! subfolder, and the WebView can only name relative `.md` paths inside it whose segments are
//! valid Windows file names, so page script cannot read, write or delete anything else.

use crate::files;
use std::fs;
use std::path::{Path, PathBuf};

pub const SUBFOLDER: &str = "Noesis Markdown";
const CONFIG: &str = "markdown-folder.json";
/// A single page as Markdown; generous, but bounded.
pub const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
/// Folders nested deeper than this are refused (the page tree is flattened before that).
pub const MAX_DEPTH: usize = 16;
/// Characters in one file or folder name (NTFS allows 255 UTF-16 units).
pub const MAX_SEGMENT_CHARS: usize = 150;

const RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6",
    "LPT7", "LPT8", "LPT9",
];

#[derive(serde::Serialize, serde::Deserialize)]
struct Config {
    root: String,
}

/// One file or folder name that is valid on Windows and is not hidden, a temp file or `..`.
pub fn segment_ok(s: &str) -> bool {
    s.chars().count() <= MAX_SEGMENT_CHARS && windows_name_ok(s)
}

/// The same check without the length limit; the inbox folder accepts longer names.
pub fn windows_name_ok(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    // Leading dots: hidden files, `.`/`..`, and the temp files `atomic_write` creates.
    if s.starts_with('.') || s.starts_with(' ') || s.ends_with('.') || s.ends_with(' ') {
        return false;
    }
    if s.chars().any(|c| (c as u32) < 0x20 || c == '\u{7f}' || "<>:\"/\\|?*".contains(c)) {
        return false;
    }
    let stem = s.split('.').next().unwrap_or_default().trim_end();
    !RESERVED.iter().any(|r| r.eq_ignore_ascii_case(stem))
}

/// A relative `.md` file path like `Parent/Child.md`: '/'-separated valid segments, at most
/// `MAX_DEPTH` of them.
pub fn valid_rel(rel: &str) -> bool {
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.len() > MAX_DEPTH || !parts.iter().copied().all(segment_ok) {
        return false;
    }
    let Some(last) = parts.last() else { return false };
    last.len() > 3 && last.to_ascii_lowercase().ends_with(".md")
}

pub fn resolve(root: &Path, rel: &str) -> Result<PathBuf, String> {
    if !valid_rel(rel) {
        return Err("invalid Markdown folder path".into());
    }
    let mut p = root.to_path_buf();
    for part in rel.split('/') {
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

pub fn write(root: &Path, rel: &str, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("Markdown file too large".into());
    }
    let p = resolve(root, rel)?;
    if p.is_dir() {
        return Err("a folder has the name of this Markdown file".into());
    }
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    files::atomic_write(&p, bytes)
}

/// Deletes one `.md` file (a missing file is fine), then removes the folders above it that
/// became empty, up to but not including the root. Never deletes a folder with anything in it.
pub fn remove(root: &Path, rel: &str) -> Result<(), String> {
    let p = resolve(root, rel)?;
    match fs::symlink_metadata(&p) {
        Ok(m) if m.is_dir() => return Err("not a Markdown file".into()),
        Ok(_) => fs::remove_file(&p).map_err(|e| e.to_string())?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    let mut dir = p.parent();
    while let Some(d) = dir {
        if d == root || !d.starts_with(root) {
            break;
        }
        // Fails (and stops) when the folder still holds something, e.g. the user's own files.
        if fs::remove_dir(d).is_err() {
            break;
        }
        dir = d.parent();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("noesis-md-{name}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn only_safe_relative_md_paths_are_accepted() {
        for ok in ["Note.md", "Parent/Child.md", "a b (2).md", "Ünïcode ğş/Çay.MD", "CONSOLE.md", "x.y.md", "COM10.md"] {
            assert!(valid_rel(ok), "{ok}");
        }
        let deep = format!("{}x.md", "d/".repeat(MAX_DEPTH - 1));
        assert!(valid_rel(&deep));
        let too_deep = format!("{}x.md", "d/".repeat(MAX_DEPTH));
        assert!(!valid_rel(&too_deep));
        let long = format!("{}.md", "a".repeat(MAX_SEGMENT_CHARS));
        assert!(!valid_rel(&long));
        for bad in [
            "",
            ".md",
            "note.txt",
            "note",
            "../x.md",
            "a/../x.md",
            "./x.md",
            "a//x.md",
            "/x.md",
            "a\\x.md",
            "C:/x.md",
            "C:x.md",
            "a:b.md",
            "a*.md",
            "a?.md",
            "a|b.md",
            "a\"b.md",
            "a<b>.md",
            ".hidden.md",
            "dir./x.md",
            "dir /x.md",
            " x.md",
            "x.md ",
            "x.md.",
            "CON.md",
            "con.md",
            "Nul.md",
            "com1.md",
            "LPT9.md",
            "aux/x.md",
            "con.txt.md",
            "a\u{1}b.md",
            "a\tb.md",
            "a\u{7f}.md",
            "folder/",
        ] {
            assert!(!valid_rel(bad), "{bad:?}");
        }
    }

    #[test]
    fn writes_and_removes_inside_the_root_and_prunes_empty_folders() {
        let base = temp("write");
        let root = base.join(SUBFOLDER);
        fs::create_dir_all(&root).unwrap();
        write(&root, "Parent.md", b"# Parent").unwrap();
        write(&root, "Parent/Child/Grandchild.md", b"# G").unwrap();
        assert_eq!(fs::read(root.join("Parent/Child/Grandchild.md")).unwrap(), b"# G");
        write(&root, "Parent.md", b"# Parent 2").unwrap();
        assert_eq!(fs::read(root.join("Parent.md")).unwrap(), b"# Parent 2");

        assert!(write(&root, "../escape.md", b"x").is_err());
        assert!(write(&root, "escape.exe", b"x").is_err());
        assert!(!base.join("escape.md").exists());
        let big = vec![b'a'; MAX_FILE_BYTES as usize + 1];
        assert!(write(&root, "big.md", &big).is_err());

        // A folder named like a .md file is never removed.
        fs::create_dir_all(root.join("Folder.md")).unwrap();
        assert!(remove(&root, "Folder.md").is_err());
        assert!(root.join("Folder.md").is_dir());
        assert!(write(&root, "Folder.md", b"x").is_err());

        remove(&root, "Parent/Child/Grandchild.md").unwrap();
        assert!(!root.join("Parent").exists(), "empty folders are pruned");
        assert!(root.join("Parent.md").exists());
        assert!(root.exists(), "the root stays");
        remove(&root, "Parent/Child/Grandchild.md").unwrap();

        // A folder holding the user's own file stays.
        write(&root, "Keep/Note.md", b"x").unwrap();
        fs::write(root.join("Keep/mine.txt"), b"user").unwrap();
        remove(&root, "Keep/Note.md").unwrap();
        assert!(root.join("Keep/mine.txt").exists());
        assert!(remove(&root, "Keep/mine.txt").is_err(), "only .md files can be removed");
        assert!(remove(&root, "../outside.md").is_err());
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn remembers_and_forgets_the_folder() {
        let dir = temp("cfg");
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
