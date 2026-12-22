mod db;
mod files;
mod inboxfolder;
mod mcp;
mod mdfolder;
mod net;
mod recovery;
mod syncfolder;

use rusqlite::Connection;
use serde::Serialize;
use serde_json::Value as Json;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{Manager, State};

const KEYRING_SERVICE: &str = "app.noesis.desktop";

struct AppState {
    conn: Mutex<Option<Connection>>,
    startup_error: Mutex<Option<String>>,
    data_dir: PathBuf,
    db_path: PathBuf,
    attachments_dir: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    data_dir: String,
    version: String,
    db_path: String,
    db_bytes: u64,
    attachments_bytes: u64,
    startup_error: Option<String>,
}

#[tauri::command]
fn db_exec(state: State<'_, AppState>, sql: String, params: Vec<Json>) -> Result<db::ExecResult, String> {
    let conn = state.conn.lock().map_err(|_| "database lock poisoned")?;
    db::exec(conn.as_ref().ok_or("Database unavailable; use recovery.")?, &sql, &params)
}

#[tauri::command]
fn db_integrity(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let conn = state.conn.lock().map_err(|_| "database lock poisoned")?;
    let conn = conn.as_ref().ok_or("Database unavailable; use recovery.")?;
    let mut stmt = conn.prepare("PRAGMA integrity_check").map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[cfg(not(target_os = "android"))]
fn entry(key: &str) -> Result<keyring::Entry, String> {
    if !files::valid_secret_key(key) {
        return Err("invalid secret key name".into());
    }
    keyring::Entry::new(KEYRING_SERVICE, key).map_err(|e| e.to_string())
}

// Android has no credential store the keyring crate can reach (it falls back to memory, so the
// sync code would be lost on every restart). Secrets go to the app's own SharedPreferences,
// encrypted with an AES key that the Android Keystore keeps (in the phone's secure hardware where
// it has one): the key never leaves the Keystore, and other apps cannot read either.
#[cfg(target_os = "android")]
mod android_secrets {
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};

    use keyring_core::{CredentialStore, Entry, Error};

    static LOCK: Mutex<bool> = Mutex::new(false);

    /// The plain file that earlier test builds used; read once, moved into the Keystore, then removed.
    fn old_file(dir: &Path) -> PathBuf {
        dir.join("secrets.json")
    }

    fn entry(key: &str) -> Result<Entry, String> {
        Entry::new(crate::KEYRING_SERVICE, key).map_err(|e| format!("credential store error: {e}"))
    }

    /// Opens the Keystore-backed store once (Tauri has already given the crate the app's context),
    /// and moves secrets out of the old plain file while it is still there.
    fn ready(dir: &Path) -> Result<std::sync::MutexGuard<'static, bool>, String> {
        let mut opened = LOCK.lock().map_err(|_| "secret lock poisoned")?;
        if !*opened {
            let store: Arc<CredentialStore> = android_native_keyring_store::Store::new().map_err(|e| format!("Android Keystore unavailable: {e}"))?;
            keyring_core::set_default_store(store);
            *opened = true;
        }
        migrate(dir)?;
        Ok(opened)
    }

    fn migrate(dir: &Path) -> Result<(), String> {
        let path = old_file(dir);
        let Ok(bytes) = std::fs::read(&path) else { return Ok(()) };
        let old: BTreeMap<String, String> = serde_json::from_slice(&bytes).unwrap_or_default();
        for (key, value) in &old {
            if crate::files::valid_secret_key(key) {
                entry(key)?.set_password(value).map_err(|e| format!("credential store error: {e}"))?;
            }
        }
        // Only once every secret is in the Keystore does the plain copy go.
        std::fs::remove_file(&path).map_err(|e| e.to_string())
    }

    pub fn get(dir: &Path, key: &str) -> Result<Option<String>, String> {
        let _g = ready(dir)?;
        match entry(key)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("credential store error: {e}")),
        }
    }

    pub fn set(dir: &Path, key: &str, value: &str) -> Result<(), String> {
        let _g = ready(dir)?;
        entry(key)?.set_password(value).map_err(|e| format!("credential store error: {e}"))
    }

    pub fn delete(dir: &Path, key: &str) -> Result<(), String> {
        let _g = ready(dir)?;
        match entry(key)?.delete_credential() {
            Ok(()) | Err(Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("credential store error: {e}")),
        }
    }
}

#[tauri::command]
fn secret_get(state: State<'_, AppState>, key: String) -> Result<Option<String>, String> {
    #[cfg(target_os = "android")]
    {
        if !files::valid_secret_key(&key) {
            return Err("invalid secret key name".into());
        }
        return android_secrets::get(&state.data_dir, &key);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = &state;
        match entry(&key)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("credential store error: {e}")),
        }
    }
}

#[tauri::command]
fn secret_set(state: State<'_, AppState>, key: String, value: String) -> Result<(), String> {
    if value.len() > 4096 {
        return Err("secret too long".into());
    }
    #[cfg(target_os = "android")]
    {
        if !files::valid_secret_key(&key) {
            return Err("invalid secret key name".into());
        }
        return android_secrets::set(&state.data_dir, &key, &value);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = &state;
        entry(&key)?.set_password(&value).map_err(|e| format!("credential store error: {e}"))
    }
}

#[tauri::command]
fn secret_delete(state: State<'_, AppState>, key: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        if !files::valid_secret_key(&key) {
            return Err("invalid secret key name".into());
        }
        return android_secrets::delete(&state.data_dir, &key);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = &state;
        match entry(&key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("credential store error: {e}")),
        }
    }
}

// File contents cross the IPC bridge as raw bytes, not JSON number arrays (which
// cost ~4x the size and freeze the WebView for large files). A binary message is
// `u32 LE length` + JSON metadata + payload; see `packBinary` in src/lib/platform.ts.
const MAX_IPC_META: usize = 64 * 1024;

fn split_binary<T: serde::de::DeserializeOwned>(body: &[u8]) -> Result<(T, &[u8]), String> {
    let len = body.get(..4).map(|b| u32::from_le_bytes(b.try_into().unwrap()) as usize).ok_or("malformed binary message")?;
    if len > MAX_IPC_META || body.len() < 4 + len {
        return Err("malformed binary message".into());
    }
    let meta = serde_json::from_slice(&body[4..4 + len]).map_err(|e| format!("malformed binary message: {e}"))?;
    Ok((meta, &body[4 + len..]))
}

fn raw_body<'a>(request: &'a tauri::ipc::Request<'_>) -> Result<&'a [u8], String> {
    match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => Ok(b),
        _ => Err("expected a binary message".into()),
    }
}

fn pack_binary(meta: &impl serde::Serialize, payload: &[u8]) -> Vec<u8> {
    let head = serde_json::to_vec(meta).unwrap_or_default();
    let mut out = Vec::with_capacity(4 + head.len() + payload.len());
    out.extend_from_slice(&(head.len() as u32).to_le_bytes());
    out.extend_from_slice(&head);
    out.extend_from_slice(payload);
    out
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentMeta {
    file_name: String,
}

#[tauri::command]
fn attachment_write(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let (meta, bytes) = split_binary::<AttachmentMeta>(raw_body(&request)?)?;
    let file_name = meta.file_name;
    if bytes.len() > files::MAX_ATTACHMENT_BYTES {
        return Err("file exceeds the 200 MB attachment limit".into());
    }
    let key = format!("{}-{}", uuid::Uuid::new_v4(), files::sanitize_file_name(&file_name));
    let path = files::resolve_in(&state.attachments_dir, &key)?;
    files::atomic_write(&path, bytes)?;
    Ok(key)
}

#[tauri::command]
fn attachment_read(state: State<'_, AppState>, key: String) -> Result<tauri::ipc::Response, String> {
    let path = files::resolve_in(&state.attachments_dir, &key)?;
    std::fs::read(path).map(tauri::ipc::Response::new).map_err(|e| format!("attachment unavailable: {e}"))
}

#[tauri::command]
fn attachment_delete(state: State<'_, AppState>, key: String) -> Result<(), String> {
    let path = files::resolve_in(&state.attachments_dir, &key)?;
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[derive(serde::Deserialize)]
struct AutoBackupMeta {
    keep: usize,
    #[serde(default)]
    kind: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoBackups {
    dir: String,
    count: usize,
    name: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupFileInfo {
    name: String,
    kind: String,
    size: u64,
    created_at: u64,
}

const AUTO_BACKUP_PREFIX: &str = "noesis-auto-";
const BEFORE_AI_BACKUP_PREFIX: &str = "noesis-before-ai-";
const BEFORE_UPDATE_BACKUP_PREFIX: &str = "noesis-before-update-";

fn backup_prefix(kind: Option<&str>) -> &'static str {
    match kind {
        Some("before-ai") => BEFORE_AI_BACKUP_PREFIX,
        Some("before-update") => BEFORE_UPDATE_BACKUP_PREFIX,
        _ => AUTO_BACKUP_PREFIX,
    }
}

fn unique_backup_name(dir: &Path, prefix: &str, stamp: &str) -> String {
    let base = format!("{prefix}{stamp}.noesisbak");
    if !dir.join(&base).exists() {
        return base;
    }
    for n in 1..=999 {
        let candidate = format!("{prefix}{stamp}-{n:03}.noesisbak");
        if !dir.join(&candidate).exists() {
            return candidate;
        }
    }
    format!("{prefix}{stamp}-{}.noesisbak", uuid::Uuid::new_v4().simple())
}

/// Writes an automatic or safety backup into `<app data>/backups` and keeps only the newest `keep`
/// for that backup kind (`noesis-auto-` or `noesis-before-ai-`).
/// The folder is fixed on the Rust side: the WebView cannot choose where it goes.
#[tauri::command]
fn backup_auto_save(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> Result<AutoBackups, String> {
    let (AutoBackupMeta { keep, kind }, bytes) = split_binary::<AutoBackupMeta>(raw_body(&request)?)?;
    let dir = state.data_dir.join("backups");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let prefix = backup_prefix(kind.as_deref());
    let name = unique_backup_name(&dir, prefix, &chrono_like_stamp());
    files::atomic_write(&dir.join(&name), bytes)?;
    let count = files::prune_backups(&dir, prefix, keep.clamp(1, 100))?;
    Ok(AutoBackups { dir: dir.to_string_lossy().into_owned(), count, name })
}

/// Lists automatic and "before AI changes" backups stored in `<app data>/backups`, newest first.
#[tauri::command]
fn backup_list(state: State<'_, AppState>) -> Result<Vec<BackupFileInfo>, String> {
    let dir = state.data_dir.join("backups");
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut items = Vec::new();
    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())?.filter_map(Result::ok) {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".noesisbak") {
            continue;
        }
        let kind = if name.starts_with(BEFORE_AI_BACKUP_PREFIX) {
            "before-ai"
        } else if name.starts_with(BEFORE_UPDATE_BACKUP_PREFIX) {
            "before-update"
        } else if name.starts_with(AUTO_BACKUP_PREFIX) {
            "auto"
        } else {
            continue;
        };
        let meta = match entry.metadata() {
            Ok(m) if m.is_file() => m,
            _ => continue,
        };
        let created_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .and_then(|d| u64::try_from(d.as_millis()).ok())
            .unwrap_or(0);
        items.push(BackupFileInfo { name, kind: kind.into(), size: meta.len(), created_at });
    }
    items.sort_by(|a, b| b.name.cmp(&a.name));
    Ok(items)
}

/// Reads one named backup archive from `<app data>/backups` for in-app restore.
#[tauri::command]
fn backup_read(state: State<'_, AppState>, name: String) -> Result<tauri::ipc::Response, String> {
    if !name.ends_with(".noesisbak") {
        return Err("invalid backup name".into());
    }
    let dir = state.data_dir.join("backups");
    let path = files::resolve_in(&dir, &name)?;
    std::fs::read(path).map(tauri::ipc::Response::new).map_err(|e| format!("backup unavailable: {e}"))
}

/// UTC timestamp `YYYYMMDD-HHMMSS` that sorts by time (no chrono dependency needed).
fn chrono_like_stamp() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    // Civil-from-days (Howard Hinnant), valid for all dates after 1970.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}{m:02}{d:02}-{:02}{:02}{:02}", rem / 3600, rem / 60 % 60, rem % 60)
}

#[derive(serde::Deserialize)]
struct SaveFilter {
    name: String,
    extensions: Vec<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveMeta {
    default_name: String,
    #[serde(default)]
    filters: Vec<SaveFilter>,
}

/// Shows the native save dialog and writes the export to the chosen file.
/// The path never comes from the WebView, so page script cannot pick an
/// arbitrary file to overwrite. Returns None when the user cancels.
#[tauri::command]
async fn export_save(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (SaveMeta { default_name, filters }, bytes) = split_binary::<SaveMeta>(raw_body(&request)?)?;
    let mut dialog = app.dialog().file().set_file_name(files::sanitize_file_name(&default_name));
    for f in &filters {
        let exts: Vec<&str> = f.extensions.iter().map(String::as_str).collect();
        dialog = dialog.add_filter(&f.name, &exts);
    }
    let Some(chosen) = dialog.blocking_save_file() else { return Ok(None) };
    let path = chosen.into_path().map_err(|e| e.to_string())?;
    let p = files::validate_user_path(&path.to_string_lossy())?;
    files::atomic_write(&p, bytes)?;
    Ok(Some(p.to_string_lossy().into_owned()))
}

/// Downloads a user-supplied web page for import; local and private networks are refused at every hop.
#[tauri::command]
async fn fetch_public_url(url: String) -> Result<tauri::ipc::Response, String> {
    let page = net::fetch_public(&url).await?;
    Ok(tauri::ipc::Response::new(pack_binary(&page, &page.bytes)))
}

// ------------------------------------------------------------ sync folder

fn sync_root(state: &AppState) -> Result<std::path::PathBuf, String> {
    syncfolder::load_root(&state.data_dir).ok_or_else(|| "No sync folder is chosen.".to_string())
}

/// The native folder dialog. Returns None when the user cancels.
#[cfg(desktop)]
fn pick_folder(app: &tauri::AppHandle) -> Result<Option<std::path::PathBuf>, String> {
    use tauri_plugin_dialog::DialogExt;
    let Some(chosen) = app.dialog().file().blocking_pick_folder() else { return Ok(None) };
    chosen.into_path().map(Some).map_err(|e| e.to_string())
}

/// iOS and Android have no folder picker that gives a lasting path; phone sync will use the
/// cloud provider's API instead (see docs/architecture/sync-design.md).
#[cfg(mobile)]
fn pick_folder(_app: &tauri::AppHandle) -> Result<Option<std::path::PathBuf>, String> {
    Err("Choosing a folder is not available on phones yet.".into())
}

/// Shows the native folder dialog; the chosen folder gets a `Noesis Sync` subfolder that holds
/// everything. The path never comes from the WebView. Returns None when the user cancels.
#[tauri::command]
async fn sync_folder_choose(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Option<String>, String> {
    let Some(base) = pick_folder(&app)? else { return Ok(None) };
    if !base.is_absolute() || !base.is_dir() {
        return Err("the chosen folder is not available".into());
    }
    let root = base.join(syncfolder::SUBFOLDER);
    inboxfolder::check_other(&state.data_dir, &root)?;
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    syncfolder::save_root(&state.data_dir, &root)?;
    Ok(Some(root.to_string_lossy().into_owned()))
}

#[tauri::command]
fn sync_folder_get(state: State<'_, AppState>) -> Option<String> {
    syncfolder::load_root(&state.data_dir).map(|p| p.to_string_lossy().into_owned())
}

/// Forgets the folder on this PC; the files in it stay.
#[tauri::command]
fn sync_folder_forget(state: State<'_, AppState>) -> Result<(), String> {
    syncfolder::clear_root(&state.data_dir)
}

#[tauri::command]
async fn sync_folder_list(state: State<'_, AppState>, dir: String) -> Result<Vec<String>, String> {
    syncfolder::list(&sync_root(&state)?, &dir)
}

#[derive(Serialize)]
struct SyncReadMeta {
    found: bool,
}

#[tauri::command]
async fn sync_folder_read(state: State<'_, AppState>, path: String) -> Result<tauri::ipc::Response, String> {
    let data = syncfolder::read(&sync_root(&state)?, &path)?;
    Ok(tauri::ipc::Response::new(pack_binary(&SyncReadMeta { found: data.is_some() }, data.as_deref().unwrap_or_default())))
}

#[derive(serde::Deserialize)]
struct SyncWriteMeta {
    path: String,
}

#[tauri::command]
async fn sync_folder_write(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let (SyncWriteMeta { path }, bytes) = split_binary::<SyncWriteMeta>(raw_body(&request)?)?;
    syncfolder::write(&sync_root(&state)?, &path, bytes)
}

// ------------------------------------------------------------ Markdown folder (live copy)

fn md_root(state: &AppState) -> Result<std::path::PathBuf, String> {
    mdfolder::load_root(&state.data_dir).ok_or_else(|| "No Markdown folder is chosen.".to_string())
}

/// Shows the native folder dialog; the chosen folder gets a `Noesis Markdown` subfolder that
/// holds the copy. The path never comes from the WebView. Returns None when the user cancels.
#[tauri::command]
async fn md_folder_choose(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Option<String>, String> {
    let Some(base) = pick_folder(&app)? else { return Ok(None) };
    if !base.is_absolute() || !base.is_dir() {
        return Err("the chosen folder is not available".into());
    }
    let root = base.join(mdfolder::SUBFOLDER);
    inboxfolder::check_other(&state.data_dir, &root)?;
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    mdfolder::save_root(&state.data_dir, &root)?;
    Ok(Some(root.to_string_lossy().into_owned()))
}

#[tauri::command]
fn md_folder_get(state: State<'_, AppState>) -> Option<String> {
    mdfolder::load_root(&state.data_dir).map(|p| p.to_string_lossy().into_owned())
}

/// Forgets the folder on this PC; the files in it stay.
#[tauri::command]
fn md_folder_forget(state: State<'_, AppState>) -> Result<(), String> {
    mdfolder::clear_root(&state.data_dir)
}

#[derive(serde::Deserialize)]
struct MdWriteMeta {
    path: String,
}

#[tauri::command]
async fn md_folder_write(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let (MdWriteMeta { path }, bytes) = split_binary::<MdWriteMeta>(raw_body(&request)?)?;
    mdfolder::write(&md_root(&state)?, &path, bytes)
}

/// Deletes one `.md` file the app wrote earlier and prunes the folders that became empty.
#[tauri::command]
async fn md_folder_remove(state: State<'_, AppState>, path: String) -> Result<(), String> {
    mdfolder::remove(&md_root(&state)?, &path)
}

// ------------------------------------------------------------ inbox folder (files become notes)

/// Shows the native folder dialog. The path never comes from the WebView. Returns None when the
/// user cancels.
#[tauri::command]
async fn inbox_folder_choose(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Option<String>, String> {
    let Some(root) = pick_folder(&app)? else { return Ok(None) };
    inboxfolder::check_choice(&state.data_dir, &root)?;
    inboxfolder::save_root(&state.data_dir, &root)?;
    Ok(Some(root.to_string_lossy().into_owned()))
}

#[tauri::command]
fn inbox_folder_get(state: State<'_, AppState>) -> Option<String> {
    inboxfolder::load_root(&state.data_dir).map(|p| p.to_string_lossy().into_owned())
}

/// Forgets the folder on this PC; the files in it stay.
#[tauri::command]
fn inbox_folder_forget(state: State<'_, AppState>) -> Result<(), String> {
    inboxfolder::clear_root(&state.data_dir)
}

#[tauri::command]
async fn inbox_folder_list(state: State<'_, AppState>) -> Result<inboxfolder::Listing, String> {
    inboxfolder::list(&inboxfolder::root(&state.data_dir)?)
}

#[tauri::command]
async fn inbox_folder_read(state: State<'_, AppState>, name: String) -> Result<tauri::ipc::Response, String> {
    let (meta, bytes) = inboxfolder::read(&inboxfolder::root(&state.data_dir)?, &name, &chrono_like_stamp())?;
    Ok(tauri::ipc::Response::new(pack_binary(&meta, &bytes)))
}

/// Moves one imported file into the `Noesis processed` subfolder; never replaces a file.
#[tauri::command]
async fn inbox_folder_move(state: State<'_, AppState>, name: String, target: String, size: u64, modified: u64) -> Result<String, String> {
    inboxfolder::move_to_processed(&inboxfolder::root(&state.data_dir)?, &name, &target, size, modified).map(str::to_string)
}

// ------------------------------------------------------------ AI connections (MCP)

#[derive(Default)]
struct McpState {
    shared: std::sync::Arc<mcp::Shared>,
    server: Mutex<Option<mcp::Server>>,
    clipper_token: std::sync::OnceLock<String>,
}

struct EventForwarder(tauri::AppHandle);

impl mcp::Forwarder for EventForwarder {
    fn forward(&self, request_id: u64, client: &str, message: &str) -> bool {
        use tauri::Emitter;
        self.0.emit("mcp-request", serde_json::json!({ "rid": request_id, "client": client, "message": message })).is_ok()
    }
}

#[derive(Serialize)]
struct McpStatus {
    running: bool,
    port: Option<u16>,
    exe: String,
    /// Shown in Settings so the user can paste it into the web clipper extension.
    token: Option<String>,
}

#[tauri::command]
fn mcp_start(app: tauri::AppHandle, state: State<'_, AppState>, mcp_state: State<'_, McpState>) -> Result<McpStatus, String> {
    let mut server = mcp_state.server.lock().map_err(|_| "lock poisoned")?;
    let token = mcp_state.clipper_token.get_or_init(|| format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple()));
    if server.is_none() {
        *server = Some(mcp::start(&mcp::endpoint_file(&state.data_dir), token.clone(), mcp_state.shared.clone(), std::sync::Arc::new(EventForwarder(app)))?);
    }
    Ok(McpStatus { running: true, port: server.as_ref().map(|s| s.port), exe: exe_path(), token: Some(token.clone()) })
}

#[tauri::command]
fn mcp_stop(state: State<'_, AppState>, mcp_state: State<'_, McpState>) -> Result<(), String> {
    let mut server = mcp_state.server.lock().map_err(|_| "lock poisoned")?;
    server.take();
    mcp::disable(&mcp::endpoint_file(&state.data_dir)).map_err(|e| e.to_string())
}

#[tauri::command]
fn mcp_status(mcp_state: State<'_, McpState>) -> McpStatus {
    let port = mcp_state.server.lock().ok().and_then(|server| server.as_ref().map(|s| s.port));
    let token = port.and_then(|_| mcp_state.clipper_token.get().cloned());
    McpStatus { running: port.is_some(), port, exe: exe_path(), token }
}

#[tauri::command]
fn mcp_respond(mcp_state: State<'_, McpState>, rid: u64, body: String) -> bool {
    mcp_state.shared.respond(rid, body)
}

#[tauri::command]
fn mcp_clients() -> Vec<mcp::ClientTarget> {
    mcp::client_status()
}

#[tauri::command]
fn mcp_connect_client(id: String, connect: bool) -> Result<Vec<String>, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    mcp::set_client(&id, connect, &exe)
}

fn exe_path() -> String {
    std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

/// `noesis --mcp`: stdio bridge used by AI clients (no window is opened).
pub fn run_mcp_bridge() {
    let Some(dir) = mcp::app_data_dir() else {
        eprintln!("Noesis: cannot locate the app data folder");
        return;
    };
    let stdin = std::io::stdin();
    mcp::run_bridge(&dir, stdin.lock(), std::io::stdout().lock(), true);
}

#[tauri::command]
fn app_info(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<AppInfo, String> {
    let db_bytes = std::fs::metadata(&state.db_path).map(|m| m.len()).unwrap_or(0)
        + std::fs::metadata(state.db_path.with_extension("db-wal")).map(|m| m.len()).unwrap_or(0);
    Ok(AppInfo {
        data_dir: state.data_dir.to_string_lossy().into(),
        version: app.package_info().version.to_string(),
        db_path: state.db_path.to_string_lossy().into(),
        db_bytes,
        attachments_bytes: files::dir_size(&state.attachments_dir),
        startup_error: state.startup_error.lock().map_err(|_| "recovery lock poisoned")?.clone(),
    })
}

#[tauri::command]
fn recovery_install(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let (_, bytes) = split_binary::<Json>(raw_body(&request)?)?;
    let mut conn = state.conn.lock().map_err(|_| "database lock poisoned")?;
    recovery::install(&mut conn, &state.db_path, bytes)?;
    *state.startup_error.lock().map_err(|_| "recovery lock poisoned")? = None;
    Ok(())
}

#[tauri::command]
fn recovery_raw(state: State<'_, AppState>) -> Result<tauri::ipc::Response, String> {
    let _guard = state.conn.lock().map_err(|_| "database lock poisoned")?;
    let path = state.db_path.clone();
    let mut entries = Vec::new();
    let mut payload = Vec::new();
    let sidecars = [path.with_extension("db-wal"), path.with_extension("db-shm")];
    for (file, name) in [(path, "noesis.db"), (sidecars[0].clone(), "noesis.db-wal"), (sidecars[1].clone(), "noesis.db-shm")] {
        if file.exists() {
            let bytes = std::fs::read(file).map_err(|e| e.to_string())?;
            entries.push(serde_json::json!({ "name": name, "size": bytes.len() }));
            payload.extend(bytes);
        }
    }
    if entries.is_empty() { return Err("No stored database file is available.".into()); }
    Ok(tauri::ipc::Response::new(pack_binary(&serde_json::json!({ "files": entries }), &payload)))
}

#[tauri::command]
fn recovery_open_backups(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = state.data_dir.join("backups");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    app.opener().open_path(dir.to_string_lossy().into_owned(), None::<String>).map_err(|e| e.to_string())
}

/// A corrupt database stays in place until a validated recovery replaces it.
fn open_database(db_path: &Path) -> Result<Connection, String> {
    let conn = db::open(db_path).map_err(|e| format!("Could not open database: {e}"))?;
    if !db::quick_check(&conn).map_err(|e| e.to_string())? {
        return Err("Database integrity check failed. Restore a backup to continue.".into());
    }
    Ok(conn)
}

/// Brings the main window forward and asks the UI to open the quick-capture box.
/// Brings the main window back: hidden in the tray (close-to-tray), minimized or behind other windows.
#[cfg(desktop)]
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

#[cfg(desktop)]
fn open_quick_capture(app: &tauri::AppHandle) {
    use tauri::Emitter;
    show_main_window(app);
    let _ = app.emit("quick-capture", ());
}

pub const QUICK_CAPTURE_SHORTCUT: &str = "CommandOrControl+Shift+Space";

/// Tray icon (quick note / open / quit) and the system-wide quick-capture shortcut.
#[cfg(desktop)]
fn desktop_extras(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    use tauri::Emitter;
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

    let quick = MenuItem::with_id(app, "quick", "Quick note", true, Some(QUICK_CAPTURE_SHORTCUT))?;
    let open = MenuItem::with_id(app, "open", "Open Noesis", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&quick, &open, &PredefinedMenuItem::separator(app)?, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("Noesis")
        .menu(&menu)
        // Left click opens the window (it may be hidden by close-to-tray); the menu stays on right click.
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main_window(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "quick" => open_quick_capture(app),
            "open" => show_main_window(app),
            "quit" => {
                // The window finishes pending saves and exits itself; exit anyway if it does not answer.
                let _ = app.emit("quit-requested", ());
                let app = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(5));
                    app.exit(0);
                });
            }
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;

    app.handle().plugin(
        tauri_plugin_global_shortcut::Builder::new()
            .with_handler(|app, _shortcut, event| {
                if event.state() == ShortcutState::Pressed {
                    open_quick_capture(app);
                }
            })
            .build(),
    )?;
    // Another app may already own the combination; quick capture then stays available from the tray.
    if let Err(e) = app.global_shortcut().register(QUICK_CAPTURE_SHORTCUT) {
        eprintln!("Noesis: quick-capture shortcut unavailable: {e}");
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        // A second launch (Start menu, file association) must bring the running instance back, even from the tray.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main_window(app)));
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build()).plugin(tauri_plugin_process::init());
    }
    // Phones scan the sync code from a QR code shown on a PC.
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        builder = builder.plugin(tauri_plugin_barcode_scanner::init());
    }
    builder
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let attachments_dir = data_dir.join("attachments");
            let db_path = data_dir.join("noesis.db");
            let storage = std::fs::create_dir_all(&data_dir).and_then(|_| std::fs::create_dir_all(&attachments_dir));
            let opened = storage.map_err(|e| e.to_string()).and_then(|_| open_database(&db_path));
            let (conn, startup_error) = match opened {
                Ok(conn) => (Some(conn), None),
                Err(error) => (None, Some(error)),
            };
            app.manage(McpState::default());
            app.manage(AppState { conn: Mutex::new(conn), startup_error: Mutex::new(startup_error), data_dir, db_path, attachments_dir });
            #[cfg(desktop)]
            desktop_extras(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            db_exec,
            db_integrity,
            secret_get,
            secret_set,
            secret_delete,
            attachment_write,
            attachment_read,
            backup_auto_save,
            backup_list,
            backup_read,
            attachment_delete,
            export_save,
            sync_folder_choose,
            sync_folder_get,
            sync_folder_forget,
            sync_folder_list,
            sync_folder_read,
            sync_folder_write,
            md_folder_choose,
            md_folder_get,
            md_folder_forget,
            md_folder_write,
            md_folder_remove,
            inbox_folder_choose,
            inbox_folder_get,
            inbox_folder_forget,
            inbox_folder_list,
            inbox_folder_read,
            inbox_folder_move,
            fetch_public_url,
            mcp_start,
            mcp_stop,
            mcp_status,
            mcp_respond,
            mcp_clients,
            mcp_connect_client,
            app_info,
            recovery_install,
            recovery_raw,
            recovery_open_backups
        ])
        .build(tauri::generate_context!())
        .expect("error while building Noesis")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                if let Ok(mut server) = app.state::<McpState>().server.lock() {
                    server.take();
                }
            }
        });
}

#[cfg(test)]
mod binary_ipc_tests {
    use super::*;

    #[test]
    fn backup_stamps_sort_by_time() {
        let s = chrono_like_stamp();
        assert_eq!(s.len(), 15);
        assert!(s.starts_with("20"), "{s}");
        assert_eq!(&s[8..9], "-");
    }

    #[test]
    fn backup_prefix_and_unique_names_separate_before_ai_from_auto() {
        assert_eq!(backup_prefix(None), AUTO_BACKUP_PREFIX);
        assert_eq!(backup_prefix(Some("auto")), AUTO_BACKUP_PREFIX);
        assert_eq!(backup_prefix(Some("before-ai")), BEFORE_AI_BACKUP_PREFIX);
        assert_eq!(backup_prefix(Some("before-update")), BEFORE_UPDATE_BACKUP_PREFIX);

        let dir = tempfile::tempdir().unwrap();
        let first = unique_backup_name(dir.path(), BEFORE_AI_BACKUP_PREFIX, "20261122-120000");
        assert_eq!(first, "noesis-before-ai-20261122-120000.noesisbak");
        std::fs::write(dir.path().join(&first), b"1").unwrap();
        let second = unique_backup_name(dir.path(), BEFORE_AI_BACKUP_PREFIX, "20261122-120000");
        assert_eq!(second, "noesis-before-ai-20261122-120000-001.noesisbak");
    }

    #[test]
    fn binary_messages_round_trip_and_reject_garbage() {
        let msg = pack_binary(&serde_json::json!({ "fileName": "a b.png" }), &[1, 2, 3]);
        let (meta, payload) = split_binary::<AttachmentMeta>(&msg).unwrap();
        assert_eq!(meta.file_name, "a b.png");
        assert_eq!(payload, &[1, 2, 3]);
        assert!(split_binary::<AttachmentMeta>(&[1, 0]).is_err());
        assert!(split_binary::<AttachmentMeta>(&[200, 0, 0, 0, b'{']).is_err(), "length beyond the body");
        assert!(split_binary::<AttachmentMeta>(&[255, 255, 255, 255]).is_err(), "oversized metadata");
        let mut bad = pack_binary(&serde_json::json!({ "other": 1 }), &[]);
        assert!(split_binary::<AttachmentMeta>(&bad).is_err(), "missing field");
        bad.truncate(3);
        assert!(split_binary::<AttachmentMeta>(&bad).is_err());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corrupt_database_stays_available_for_recovery_after_repeated_starts() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("noesis.db");
        std::fs::write(&p, b"this is definitely not a sqlite database file, just garbage bytes.......").unwrap();
        let original = std::fs::read(&p).unwrap();
        assert!(open_database(&p).is_err());
        assert!(open_database(&p).is_err());
        assert_eq!(std::fs::read(&p).unwrap(), original);
    }

    #[test]
    fn healthy_database_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("noesis.db");
        {
            let c = open_database(&p).unwrap();
            c.execute_batch("CREATE TABLE keep (x); INSERT INTO keep VALUES (1);").unwrap();
        }
        let c = open_database(&p).unwrap();
        let n: i64 = c.query_row("SELECT COUNT(*) FROM keep", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
    }
}
