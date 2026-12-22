//! File access for the inbox folder (Settings → Inbox folder): `.md` files the user drops there
//! become new notes and are then moved into a `Noesis processed` subfolder.
//!
//! The folder is chosen only in the native folder dialog and remembered in
//! `<app data>/inbox-folder.json`; the WebView never passes a path of its own, only bare file
//! names of `.md` files at the top level of that folder. Nothing here writes into, overwrites or
//! deletes a file: the only change is the move, and it fails when the target name is taken.
//! Links, junctions and every other reparse point are refused.
//!
//! Errors starting with `inbox-` are codes the UI translates (`src/app/services.ts`).

use crate::{files, mdfolder, syncfolder};
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

pub const PROCESSED: &str = "Noesis processed";
const CONFIG: &str = "inbox-folder.json";
/// One Markdown note; larger files are reported and left alone.
pub const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
/// `.md` files returned by one listing; the rest wait for a later scan.
pub const MAX_LIST: usize = 2_000;
/// Directory entries looked at in one listing.
const MAX_ENTRIES: usize = 50_000;
/// UTF-16 units in one NTFS file name.
const MAX_NAME_UNITS: usize = 255;

#[derive(serde::Serialize, serde::Deserialize)]
struct Config {
    root: String,
}

#[derive(serde::Serialize, Debug, Clone, PartialEq, Eq)]
pub struct InboxFile {
    pub name: String,
    pub size: u64,
    /// Milliseconds since 1970.
    pub modified: u64,
}

#[derive(serde::Serialize, Debug, PartialEq, Eq)]
pub struct SkippedFile {
    pub name: String,
    /// `link`, `size` or `name`.
    pub reason: &'static str,
}

#[derive(serde::Serialize, Debug, Default)]
pub struct Listing {
    pub files: Vec<InboxFile>,
    pub skipped: Vec<SkippedFile>,
    /// True when the folder holds more than one listing returns.
    pub more: bool,
}

#[derive(serde::Serialize, Debug)]
pub struct ReadMeta {
    pub size: u64,
    pub modified: u64,
    /// A name that is free in the processed subfolder; the caller passes it back to the move.
    pub target: String,
}

enum Stat {
    Missing,
    /// A folder or a device.
    Other,
    Link,
    File { size: u64, modified: u64 },
}

// ------------------------------------------------------------ the chosen folder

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
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// The path with links, 8.3 names and mapped drives resolved. A part that does not exist (yet)
/// is kept as written below the nearest folder that does.
fn real_path(p: &Path) -> PathBuf {
    for dir in p.ancestors() {
        if let Ok(real) = dir.canonicalize() {
            return match p.strip_prefix(dir) {
                Ok(rest) if !rest.as_os_str().is_empty() => real.join(rest),
                _ => real,
            };
        }
    }
    p.to_path_buf()
}

/// Path parts for comparing folders. Always case-insensitive: on a case-sensitive disk that can
/// only refuse too much, never too little.
fn path_key(p: &Path) -> Vec<String> {
    let text = real_path(p).to_string_lossy().into_owned();
    let plain = match text.strip_prefix(r"\\?\UNC\") {
        Some(share) => share,
        None => text.strip_prefix(r"\\?\").unwrap_or(&text),
    };
    plain.split(std::path::is_separator).filter(|s| !s.is_empty()).map(str::to_lowercase).collect()
}

/// True when the folders are the same or one is inside the other.
pub fn overlaps(a: &Path, b: &Path) -> bool {
    let (a, b) = (path_key(a), path_key(b));
    let n = a.len().min(b.len());
    a[..n] == b[..n]
}

/// The inbox must stay apart from the folders Noesis writes itself: the Markdown copy would
/// otherwise come back as new notes, again and again.
pub fn check_root(data_dir: &Path, root: &Path) -> Result<(), String> {
    if overlaps(root, data_dir) {
        return Err("inbox-overlap-data".into());
    }
    if mdfolder::load_root(data_dir).is_some_and(|p| overlaps(root, &p)) {
        return Err("inbox-overlap-markdown".into());
    }
    if syncfolder::load_root(data_dir).is_some_and(|p| overlaps(root, &p)) {
        return Err("inbox-overlap-sync".into());
    }
    Ok(())
}

/// The other direction: a Markdown or sync folder chosen while an inbox folder is in use.
pub fn check_other(data_dir: &Path, other: &Path) -> Result<(), String> {
    match load_root(data_dir) {
        Some(inbox) if overlaps(&inbox, other) => Err("inbox-overlap-other".into()),
        _ => Ok(()),
    }
}

/// Checks a folder picked in the dialog before it is remembered.
pub fn check_choice(data_dir: &Path, root: &Path) -> Result<(), String> {
    if !root.is_absolute() || !root.is_dir() {
        return Err("inbox-unavailable".into());
    }
    // A link is resolved here; what is still a reparse point is managed by a cloud service, and
    // the files in it would all be refused one by one.
    let real = root.canonicalize().map_err(|_| "inbox-unavailable".to_string())?;
    let meta = fs::symlink_metadata(&real).map_err(|_| "inbox-unavailable".to_string())?;
    if is_reparse_point(&meta) {
        return Err("inbox-cloud".into());
    }
    check_root(data_dir, root)
}

/// The remembered folder, checked again on every use: the other folders may have changed since.
pub fn root(data_dir: &Path) -> Result<PathBuf, String> {
    let root = load_root(data_dir).ok_or("inbox-none")?;
    check_root(data_dir, &root)?;
    Ok(root)
}

// ------------------------------------------------------------ files

#[cfg(windows)]
fn is_reparse_point(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    meta.file_type().is_symlink() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse_point(meta: &fs::Metadata) -> bool {
    meta.file_type().is_symlink()
}

fn is_md(name: &str) -> bool {
    name.to_lowercase().ends_with(".md")
}

/// One bare `.md` file name that is valid on Windows: no separators, `..`, drive or stream.
pub fn valid_name(name: &str) -> bool {
    name.len() > 3 && is_md(name) && name.encode_utf16().count() <= MAX_NAME_UNITS && mdfolder::windows_name_ok(name)
}

fn stat_of(meta: &fs::Metadata) -> Stat {
    if is_reparse_point(meta) {
        return Stat::Link;
    }
    if !meta.is_file() {
        return Stat::Other;
    }
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0);
    Stat::File { size: meta.len(), modified }
}

fn stat(path: &Path) -> Result<Stat, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(stat_of(&meta)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Stat::Missing),
        Err(e) => Err(e.to_string()),
    }
}

/// `.md` files at the top level, oldest first. Hidden files, folders and other file types are
/// ignored; `.md` files that cannot be imported come back in `skipped` with a reason.
pub fn list(root: &Path) -> Result<Listing, String> {
    let entries = fs::read_dir(root).map_err(|_| "inbox-unavailable".to_string())?;
    let mut out = Listing::default();
    for (n, entry) in entries.enumerate() {
        if n >= MAX_ENTRIES {
            out.more = true;
            break;
        }
        let entry = entry.map_err(|_| "inbox-unavailable".to_string())?;
        let file_name = entry.file_name();
        let shown = file_name.to_string_lossy().into_owned();
        if !is_md(&shown) || shown.starts_with('.') {
            continue;
        }
        if out.files.len() >= MAX_LIST || out.skipped.len() >= MAX_LIST {
            out.more = true;
            break;
        }
        // The file may be gone or locked by now; the next scan sees it again.
        let Ok(found) = stat(&entry.path()) else {
            out.more = true;
            continue;
        };
        match found {
            Stat::Missing | Stat::Other => {}
            Stat::Link => out.skipped.push(SkippedFile { name: shown, reason: "link" }),
            Stat::File { size, modified } => {
                if file_name.to_str().is_none() || !valid_name(&shown) {
                    out.skipped.push(SkippedFile { name: shown, reason: "name" });
                } else if size > MAX_FILE_BYTES {
                    out.skipped.push(SkippedFile { name: shown, reason: "size" });
                } else {
                    out.files.push(InboxFile { name: shown, size, modified });
                }
            }
        }
    }
    out.files.sort_by(|a, b| a.modified.cmp(&b.modified).then_with(|| a.name.cmp(&b.name)));
    Ok(out)
}

/// The processed subfolder, or None when it does not exist yet. Anything else with that name
/// (a file, a link to another folder) is refused.
fn processed_dir(root: &Path) -> Result<Option<PathBuf>, String> {
    let dir = root.join(PROCESSED);
    match fs::symlink_metadata(&dir) {
        Ok(meta) if meta.is_dir() && !is_reparse_point(&meta) => Ok(Some(dir)),
        Ok(_) => Err("inbox-processed".into()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// A name that is free in the processed subfolder: the file's own name, else one with a time
/// and a random part, so that names planned for different files can never be the same.
fn free_target(root: &Path, name: &str, stamp: &str) -> Result<String, String> {
    let Some(dir) = processed_dir(root)? else { return Ok(name.to_string()) };
    if matches!(fs::symlink_metadata(dir.join(name)), Err(e) if e.kind() == ErrorKind::NotFound) {
        return Ok(name.to_string());
    }
    let (stem, ext) = name.rsplit_once('.').unwrap_or((name, "md"));
    let mut short = stem.to_string();
    while short.encode_utf16().count() > 200 {
        short.pop();
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    Ok(format!("{short} ({stamp} {}).{ext}", &id[..8]))
}

/// The file's bytes and a free name for the move. Fails with `inbox-file-changed` when the file
/// changed while it was being read.
pub fn read(root: &Path, name: &str, stamp: &str) -> Result<(ReadMeta, Vec<u8>), String> {
    if !valid_name(name) {
        return Err("invalid inbox file name".into());
    }
    let path = root.join(name);
    let (size, modified) = match stat(&path)? {
        Stat::Missing => return Err("inbox-file-missing".into()),
        Stat::Link | Stat::Other => return Err("inbox-file-link".into()),
        Stat::File { size, .. } if size > MAX_FILE_BYTES => return Err("inbox-file-size".into()),
        Stat::File { size, modified } => (size, modified),
    };
    let target = free_target(root, name, stamp)?;
    let mut bytes = Vec::new();
    let file = fs::File::open(&path).map_err(|e| e.to_string())?;
    file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    match stat(&path)? {
        Stat::File { size: s, modified: m } if s == size && m == modified && bytes.len() as u64 == size => {}
        _ => return Err("inbox-file-changed".into()),
    }
    Ok((ReadMeta { size, modified, target }, bytes))
}

/// Moves without ever replacing a file: the operating system refuses when `to` exists.
#[cfg(windows)]
fn rename_new(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }
    /// Return only after the move is on the disk. Without MOVEFILE_REPLACE_EXISTING the call
    /// fails when the target exists.
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    // A canonical folder path has the `\\?\` prefix, so long names work too.
    let wide = |p: &Path| -> std::io::Result<Vec<u16>> {
        let missing = || std::io::Error::from(ErrorKind::InvalidInput);
        let full = p.parent().ok_or_else(missing)?.canonicalize()?.join(p.file_name().ok_or_else(missing)?);
        Ok(full.as_os_str().encode_wide().chain(std::iter::once(0)).collect())
    };
    let (from, to) = (wide(from)?, wide(to)?);
    // SAFETY: both arguments are NUL-terminated UTF-16 strings that live until the call returns.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Elsewhere a hard link does the same job: it cannot replace a file either.
#[cfg(not(windows))]
fn rename_new(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::hard_link(from, to)?;
    fs::remove_file(from)
}

/// Moves one file into the processed subfolder, only when it still has the size and time the
/// caller saw. Returns `moved`, `exists` (the target name is taken; nothing was done), `missing`
/// or `changed`.
pub fn move_to_processed(root: &Path, name: &str, target: &str, size: u64, modified: u64) -> Result<&'static str, String> {
    if !valid_name(name) || !valid_name(target) {
        return Err("invalid inbox file name".into());
    }
    let from = root.join(name);
    match stat(&from)? {
        Stat::Missing => return Ok("missing"),
        Stat::Link | Stat::Other => return Err("inbox-file-link".into()),
        Stat::File { size: s, modified: m } if s != size || m != modified => return Ok("changed"),
        Stat::File { .. } => {}
    }
    let dir = match processed_dir(root)? {
        Some(dir) => dir,
        None => {
            fs::create_dir(root.join(PROCESSED)).map_err(|e| e.to_string())?;
            processed_dir(root)?.ok_or("inbox-processed")?
        }
    };
    let to = dir.join(target);
    if fs::symlink_metadata(&to).is_ok() {
        return Ok("exists");
    }
    match rename_new(&from, &to) {
        Ok(()) => Ok("moved"),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok("exists"),
        // "Not found" can also mean the target folder went away: `missing` only when the file did.
        Err(e) => match stat(&from)? {
            Stat::Missing => Ok("missing"),
            _ => Err(e.to_string()),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STAMP: &str = "20261222-101500";

    fn seen(root: &Path, name: &str) -> InboxFile {
        list(root).unwrap().files.into_iter().find(|f| f.name == name).unwrap()
    }

    #[test]
    fn accepts_only_bare_md_names() {
        for ok in ["Note.md", "Not.MD", "a b (2).md", "Ünïcode ğş.md", "x.y.md"] {
            assert!(valid_name(ok), "{ok}");
        }
        assert!(valid_name(&format!("{}.md", "a".repeat(252))));
        assert!(!valid_name(&format!("{}.md", "a".repeat(253))));
        for bad in [
            "", ".md", "note.txt", "../x.md", "..\\x.md", "a/x.md", "a\\x.md", "C:x.md", "x.md:stream.md", ".hidden.md", " x.md", "x.md ", "x.md.", "CON.md",
            "nul.x.md", "a\u{0}.md", "a*.md",
        ] {
            assert!(!valid_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn lists_only_top_level_md_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.md"), b"# A").unwrap();
        fs::write(root.join("b.txt"), b"x").unwrap();
        fs::write(root.join(".draft.md"), b"x").unwrap();
        fs::create_dir(root.join("folder.md")).unwrap();
        fs::create_dir(root.join("sub")).unwrap();
        fs::write(root.join("sub").join("c.md"), b"x").unwrap();
        fs::write(root.join("big.md"), vec![b'a'; MAX_FILE_BYTES as usize + 1]).unwrap();
        let l = list(root).unwrap();
        assert_eq!(l.files.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["a.md"]);
        assert_eq!(l.files[0].size, 3);
        assert_eq!(l.skipped, [SkippedFile { name: "big.md".into(), reason: "size" }]);
        assert!(!l.more);
        assert_eq!(list(&root.join("gone")).unwrap_err(), "inbox-unavailable");
        assert_eq!(read(root, "big.md", STAMP).unwrap_err(), "inbox-file-size");
        assert_eq!(read(root, "gone.md", STAMP).unwrap_err(), "inbox-file-missing");
        assert_eq!(read(root, "folder.md", STAMP).unwrap_err(), "inbox-file-link");
        assert!(read(root, "sub/c.md", STAMP).is_err());
    }

    #[test]
    fn moves_without_ever_overwriting() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.md"), b"first").unwrap();
        let (meta, bytes) = read(root, "a.md", STAMP).unwrap();
        assert_eq!(bytes, b"first");
        assert_eq!(meta.target, "a.md");
        assert!(!root.join(PROCESSED).exists(), "reading creates nothing");
        assert_eq!(move_to_processed(root, "a.md", &meta.target, meta.size, meta.modified).unwrap(), "moved");
        assert!(!root.join("a.md").exists());
        assert_eq!(move_to_processed(root, "a.md", "a.md", meta.size, meta.modified).unwrap(), "missing");

        // The same name again: the old target is refused, the proposed one is new.
        fs::write(root.join("a.md"), b"second").unwrap();
        let f = seen(root, "a.md");
        assert_eq!(move_to_processed(root, "a.md", "a.md", f.size, f.modified).unwrap(), "exists");
        assert_eq!(fs::read(root.join("a.md")).unwrap(), b"second");
        assert!(rename_new(&root.join("a.md"), &root.join(PROCESSED).join("a.md")).is_err(), "the system call refuses too");
        assert_eq!(fs::read(root.join(PROCESSED).join("a.md")).unwrap(), b"first");
        let (meta, _) = read(root, "a.md", STAMP).unwrap();
        assert!(meta.target.starts_with("a (20261222-101500 ") && meta.target.ends_with(").md"), "{}", meta.target);
        assert_eq!(move_to_processed(root, "a.md", &meta.target, meta.size, meta.modified).unwrap(), "moved");
        assert_eq!(fs::read(root.join(PROCESSED).join("a.md")).unwrap(), b"first");
        assert_eq!(fs::read(root.join(PROCESSED).join(&meta.target)).unwrap(), b"second");
        assert!(list(root).unwrap().files.is_empty(), "processed files are not listed");
    }

    #[test]
    fn refuses_a_changed_file_and_bad_targets() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.md"), b"text").unwrap();
        let f = seen(root, "a.md");
        assert_eq!(move_to_processed(root, "a.md", "a.md", f.size + 1, f.modified).unwrap(), "changed");
        assert_eq!(move_to_processed(root, "a.md", "a.md", f.size, f.modified + 1).unwrap(), "changed");
        for bad in ["../a.md", "sub/a.md", "a.exe", ""] {
            assert!(move_to_processed(root, "a.md", bad, f.size, f.modified).is_err(), "{bad}");
        }
        // A file in the place of the processed subfolder is left alone, and nothing is imported.
        fs::write(root.join(PROCESSED), b"mine").unwrap();
        assert_eq!(read(root, "a.md", STAMP).unwrap_err(), "inbox-processed");
        assert_eq!(move_to_processed(root, "a.md", "a.md", f.size, f.modified).unwrap_err(), "inbox-processed");
        assert_eq!(fs::read(root.join(PROCESSED)).unwrap(), b"mine");
        assert!(root.join("a.md").exists());
    }

    #[test]
    fn long_names_get_a_shorter_unique_target() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join(PROCESSED)).unwrap();
        let long = format!("{}.md", "a".repeat(100));
        fs::write(root.join(PROCESSED).join(&long), b"old").unwrap();
        let a = free_target(root, &long, STAMP).unwrap();
        let b = free_target(root, &long, STAMP).unwrap();
        assert_ne!(a, b);
        assert!(valid_name(&a) && valid_name(&b));
        assert_eq!(free_target(root, "new.md", STAMP).unwrap(), "new.md");
    }

    #[cfg(windows)]
    #[test]
    fn a_junction_as_processed_subfolder_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let (root, outside) = (dir.path().join("inbox"), dir.path().join("outside"));
        fs::create_dir(&root).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(root.join("a.md"), b"text").unwrap();
        let link = root.join(PROCESSED);
        let done = std::process::Command::new("cmd").arg("/C").arg("mklink").arg("/J").arg(&link).arg(&outside).output().unwrap();
        assert!(done.status.success(), "mklink failed");
        let f = seen(&root, "a.md");
        assert_eq!(move_to_processed(&root, "a.md", "a.md", f.size, f.modified).unwrap_err(), "inbox-processed");
        assert!(root.join("a.md").exists());
        assert!(fs::read_dir(&outside).unwrap().next().is_none());
        // A link to another folder does not hide that the two are the same place.
        assert!(overlaps(&link, &outside));
    }

    #[cfg(unix)]
    #[test]
    fn links_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let (root, outside) = (dir.path().join("inbox"), dir.path().join("secret.md"));
        fs::create_dir(&root).unwrap();
        fs::write(&outside, b"secret").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link.md")).unwrap();
        let l = list(&root).unwrap();
        assert!(l.files.is_empty());
        assert_eq!(l.skipped, [SkippedFile { name: "link.md".into(), reason: "link" }]);
        assert_eq!(read(&root, "link.md", STAMP).unwrap_err(), "inbox-file-link");
    }

    #[test]
    fn overlap_is_found_in_both_directions() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        fs::create_dir_all(base.join("Notes").join("Inbox")).unwrap();
        let (notes, inbox) = (base.join("Notes"), base.join("Notes").join("Inbox"));
        assert!(overlaps(&notes, &notes));
        assert!(overlaps(&notes, &inbox));
        assert!(overlaps(&inbox, &notes));
        assert!(overlaps(&notes, &base.join("notes").join("not yet there")), "case and missing folders");
        assert!(!overlaps(&inbox, &notes.join("Inbox 2")), "a shared name prefix is not an overlap");
        assert!(!overlaps(&inbox, &notes.join("Noesis Markdown")));
    }

    #[test]
    fn the_inbox_stays_apart_from_the_folders_noesis_writes() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let docs = dir.path().join("docs");
        let inbox = docs.join("inbox");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&inbox).unwrap();
        assert_eq!(root(&data).unwrap_err(), "inbox-none");
        assert_eq!(check_choice(&data, &data).unwrap_err(), "inbox-overlap-data");
        assert_eq!(check_choice(&data, dir.path()).unwrap_err(), "inbox-overlap-data");
        assert_eq!(check_choice(&data, &docs.join("gone")).unwrap_err(), "inbox-unavailable");
        assert_eq!(check_choice(&data, Path::new("relative")).unwrap_err(), "inbox-unavailable");

        check_choice(&data, &inbox).unwrap();
        save_root(&data, &inbox).unwrap();
        assert_eq!(root(&data).unwrap(), inbox);

        // Folders chosen later.
        check_other(&data, &docs.join(mdfolder::SUBFOLDER)).unwrap();
        assert_eq!(check_other(&data, &inbox.join(mdfolder::SUBFOLDER)).unwrap_err(), "inbox-overlap-other");
        assert_eq!(check_other(&data, &docs).unwrap_err(), "inbox-overlap-other");

        // Even when one got in, the inbox stops being read.
        mdfolder::save_root(&data, &inbox.join(mdfolder::SUBFOLDER)).unwrap();
        assert_eq!(root(&data).unwrap_err(), "inbox-overlap-markdown");
        mdfolder::clear_root(&data).unwrap();
        syncfolder::save_root(&data, &docs).unwrap();
        assert_eq!(root(&data).unwrap_err(), "inbox-overlap-sync");
        syncfolder::clear_root(&data).unwrap();
        root(&data).unwrap();

        clear_root(&data).unwrap();
        clear_root(&data).unwrap();
        assert!(load_root(&data).is_none());
        check_other(&data, &inbox).unwrap();
    }
}
