//! Local MCP transport. The browser clipper uses bearer-authenticated HTTP.
//! The native stdio bridge authenticates its peer on the connected socket.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value as Json};
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};

pub const PREFERRED_PORT: u16 = 47816;
pub const IDENTIFIER: &str = "app.noesis.desktop";
const MAX_BODY: usize = 4 * 1024 * 1024;
const MAX_RESPONSE: usize = 16 * 1024 * 1024;
const MAX_HEADERS: usize = 16 * 1024;
const MAX_IN_FLIGHT: usize = 8;
const MAX_SESSIONS: usize = 128;
const SESSION_IDLE: Duration = Duration::from_secs(30 * 60);
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(15);
// The WebView declines unanswered approvals after 170 seconds.
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(175);
const BUSY: &[u8] = b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

#[derive(Serialize, Deserialize, Clone)]
struct Endpoint {
    port: u16,
    pid: u32,
}

pub trait Forwarder: Send + Sync + 'static {
    fn forward(&self, request_id: u64, client: &str, message: &str) -> bool;
}

#[derive(Default)]
pub struct Shared {
    pending: Mutex<HashMap<u64, mpsc::SyncSender<String>>>,
    next: AtomicU64,
}

impl Shared {
    pub fn respond(&self, request_id: u64, body: String) -> bool {
        let tx = self.pending.lock().unwrap().remove(&request_id);
        tx.is_some_and(|tx| tx.send(body).is_ok())
    }

    fn reserve(&self) -> Option<(u64, mpsc::Receiver<String>)> {
        let mut pending = self.pending.lock().unwrap();
        if pending.len() >= MAX_IN_FLIGHT {
            return None;
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = mpsc::sync_channel(1);
        pending.insert(id, tx);
        Some((id, rx))
    }
}

#[derive(Default)]
struct Sessions(Mutex<HashMap<String, (String, Instant)>>);

impl Sessions {
    fn client(&self, msg: &Json, session: Option<&str>, now: Instant) -> (String, Option<String>) {
        let mut sessions = self.0.lock().unwrap();
        sessions.retain(|_, (_, used)| now.duration_since(*used) < SESSION_IDLE);
        if msg["method"] == "initialize" {
            let name = msg.pointer("/params/clientInfo/title").or_else(|| msg.pointer("/params/clientInfo/name"))
                .and_then(Json::as_str).unwrap_or("AI assistant");
            let name: String = name.chars().filter(|c| !c.is_control()).take(60).collect();
            if sessions.len() >= MAX_SESSIONS {
                if let Some(oldest) = sessions.iter().min_by_key(|(_, (_, used))| *used).map(|(id, _)| id.clone()) {
                    sessions.remove(&oldest);
                }
            }
            let id = uuid::Uuid::new_v4().to_string();
            sessions.insert(id.clone(), (name.clone(), now));
            (name, Some(id))
        } else {
            let name = session.and_then(|id| sessions.get_mut(id)).map(|(name, used)| {
                *used = now;
                name.clone()
            });
            (name.unwrap_or_else(|| "AI assistant".into()), None)
        }
    }
}

pub struct Server {
    pub port: u16,
    endpoint_file: PathBuf,
    #[cfg(unix)]
    socket: PathBuf,
    stopped: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Relaxed);
        let _ = std::fs::remove_file(&self.endpoint_file);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        #[cfg(unix)]
        let _ = std::fs::remove_file(&self.socket);
    }
}

trait Connection: Read + Write + Send + 'static {
    fn read_timeout(&self, timeout: Duration) -> io::Result<()>;
    fn write_timeout(&self, timeout: Duration) -> io::Result<()>;
    fn peer_pid(&self) -> Option<u32>;
    fn nonblocking(&self, enabled: bool) -> io::Result<()>;
}

impl Connection for TcpStream {
    fn read_timeout(&self, timeout: Duration) -> io::Result<()> { self.set_read_timeout(Some(timeout)) }
    fn write_timeout(&self, timeout: Duration) -> io::Result<()> { self.set_write_timeout(Some(timeout)) }
    fn nonblocking(&self, enabled: bool) -> io::Result<()> { self.set_nonblocking(enabled) }
    #[cfg(windows)]
    fn peer_pid(&self) -> Option<u32> { peer::tcp_pid(self) }
    #[cfg(not(windows))]
    fn peer_pid(&self) -> Option<u32> { None }
}

#[cfg(unix)]
impl Connection for UnixStream {
    fn read_timeout(&self, timeout: Duration) -> io::Result<()> { self.set_read_timeout(Some(timeout)) }
    fn write_timeout(&self, timeout: Duration) -> io::Result<()> { self.set_write_timeout(Some(timeout)) }
    fn nonblocking(&self, enabled: bool) -> io::Result<()> { self.set_nonblocking(enabled) }
    fn peer_pid(&self) -> Option<u32> { peer::unix_pid(self) }
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline.checked_duration_since(Instant::now()).filter(|d| !d.is_zero())
        .ok_or_else(|| io::Error::from(ErrorKind::TimedOut))
}

struct Deadline<C> {
    conn: C,
    deadline: Instant,
}

impl<C: Connection> Read for Deadline<C> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        self.conn.read_timeout(remaining(self.deadline)?)?;
        self.conn.read(out)
    }
}

impl<C: Connection> Write for Deadline<C> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.conn.write_timeout(remaining(self.deadline)?)?;
        self.conn.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> { self.conn.flush() }
}

// Reads at most limit + 1 bytes, including the delimiter if present. Dropping
// the Take leaves the rest of an overlong line unread.
fn read_line(input: &mut impl BufRead, line: &mut Vec<u8>, limit: usize) -> io::Result<usize> {
    line.clear();
    input.take(limit as u64 + 1).read_until(b'\n', line)
}

fn read_headers(input: &mut impl BufRead) -> io::Result<(String, Vec<(String, String)>)> {
    let mut remaining = MAX_HEADERS;
    let mut line = Vec::new();
    let mut read = || {
        let n = read_line(input, &mut line, remaining)?;
        if n > remaining || !line.ends_with(b"\r\n") {
            return Err(io::Error::from(ErrorKind::InvalidData));
        }
        remaining -= n;
        std::str::from_utf8(&line[..n - 2]).map(str::to_owned).map_err(|_| ErrorKind::InvalidData.into())
    };
    let start = read()?;
    let mut headers = Vec::new();
    loop {
        let line = read()?;
        if line.is_empty() {
            return Ok((start, headers));
        }
        let (name, value) = line.split_once(':').ok_or(ErrorKind::InvalidData)?;
        // Parse names before authorization or framing decisions.
        if !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^`_|~".contains(&b))
            || name.is_empty() || value.bytes().any(|b| b.is_ascii_control() && b != b'\t')
        {
            return Err(ErrorKind::InvalidData.into());
        }
        headers.push((name.to_ascii_lowercase(), value.trim().to_owned()));
    }
}

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
}

fn read_body(input: &mut impl BufRead, headers: &[(String, String)], limit: usize) -> Result<String, u16> {
    let mut lengths = headers.iter().filter(|(key, _)| key == "content-length");
    let length = lengths.next().map(|(_, value)| value.parse::<usize>()).transpose().map_err(|_| 400u16)?;
    if lengths.next().is_some() {
        return Err(400);
    }
    let mut bytes = Vec::new();
    let mut read_chunk = |input: &mut dyn BufRead, size: usize| -> Result<(), u16> {
        if size > limit - bytes.len() {
            return Err(413);
        }
        let n = input.take(size as u64).read_to_end(&mut bytes).map_err(|_| 408u16)?;
        if n != size { return Err(400); }
        Ok(())
    };
    if let Some(encoding) = header(headers, "transfer-encoding") {
        if length.is_some() || !encoding.eq_ignore_ascii_case("chunked")
            || headers.iter().filter(|(key, _)| key == "transfer-encoding").count() != 1
        {
            return Err(400);
        }
        let mut line = Vec::new();
        loop {
            read_line(input, &mut line, 1024).map_err(|_| 408u16)?;
            let size = line.strip_suffix(b"\r\n").ok_or(400u16)?;
            let size = size.split(|b| *b == b';').next().unwrap_or_default();
            let size = std::str::from_utf8(size).ok().and_then(|s| usize::from_str_radix(s, 16).ok()).ok_or(400u16)?;
            if size == 0 {
                // The connection closes after this response, so trailers cannot affect another request.
                break;
            }
            read_chunk(input, size)?;
            let mut crlf = [0; 2];
            input.read_exact(&mut crlf).map_err(|_| 408u16)?;
            if crlf != *b"\r\n" { return Err(400); }
        }
    } else {
        read_chunk(input, length.unwrap_or(0))?;
    }
    String::from_utf8(bytes).map_err(|_| 400)
}

fn extension_origin(origin: &str) -> bool {
    origin.len() < 200 && origin.bytes().all(|b| b.is_ascii_graphic())
        && ["chrome-extension://", "moz-extension://", "safari-web-extension://"].iter().any(|p| origin.starts_with(p))
}

fn reply<C: Connection>(out: &mut Deadline<C>, status: u16, body: &str, session: Option<&str>, cors: Option<&str>) -> io::Result<()> {
    out.deadline = Instant::now() + IO_TIMEOUT;
    let reason = match status {
        200 => "OK", 202 => "Accepted", 204 => "No Content", 400 => "Bad Request",
        401 => "Unauthorized", 403 => "Forbidden", 404 => "Not Found", 405 => "Method Not Allowed",
        408 => "Request Timeout", 413 => "Content Too Large", 417 => "Expectation Failed",
        431 => "Request Header Fields Too Large", 503 => "Service Unavailable", _ => "Error",
    };
    write!(out, "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n", body.len())?;
    if let Some(origin) = cors {
        write!(out, "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Headers: authorization, content-type, mcp-session-id\r\nAccess-Control-Allow-Methods: POST\r\nAccess-Control-Expose-Headers: Mcp-Session-Id\r\nVary: Origin\r\n")?;
    }
    if !body.is_empty() {
        write!(out, "Content-Type: application/json\r\n")?;
    }
    if let Some(id) = session {
        write!(out, "Mcp-Session-Id: {id}\r\n")?;
    }
    out.write_all(b"\r\n")?;
    out.write_all(body.as_bytes())
}

fn rpc_error(id: &Json, code: i64, message: &str) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }).to_string()
}

fn response_timeout(msg: &Json) -> Duration {
    if msg["method"] == "tools/call" && matches!(msg["params"]["name"].as_str(),
        Some("append_to_page" | "update_page" | "move_page" | "rename_page" | "merge_pages" | "trash_page"))
    {
        APPROVAL_TIMEOUT
    } else {
        RESPONSE_TIMEOUT
    }
}

struct Handler {
    token: String,
    shared: Arc<Shared>,
    sessions: Sessions,
    fwd: Arc<dyn Forwarder>,
    stopped: Arc<AtomicBool>,
}

impl Handler {
    fn handle<C: Connection>(&self, conn: C, deadline: Instant, local_ipc: bool) -> io::Result<()> {
        conn.nonblocking(false)?;
        let mut input = BufReader::new(Deadline { conn, deadline });
        let (start, headers) = match read_headers(&mut input) {
            Ok(head) => head,
            Err(e) if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) => return reply(input.get_mut(), 408, "", None, None),
            Err(_) => return reply(input.get_mut(), 431, "", None, None),
        };
        let mut parts = start.split_ascii_whitespace();
        let (Some(method), Some(path), Some("HTTP/1.0" | "HTTP/1.1"), None) =
            (parts.next(), parts.next(), parts.next(), parts.next()) else {
            return reply(input.get_mut(), 400, "", None, None);
        };
        let origin = header(&headers, "origin");
        let bridge = path == "/mcp/bridge" && (local_ipc || cfg!(windows));
        if !bridge && (path != "/mcp" || local_ipc) {
            return reply(input.get_mut(), 404, "", None, None);
        }
        if origin.is_some_and(|o| bridge || !extension_origin(o)) {
            return reply(input.get_mut(), 403, "", None, None);
        }
        if method == "OPTIONS" && origin.is_some() {
            return reply(input.get_mut(), 204, "", None, origin);
        }
        let authorized = if bridge {
            input.get_ref().conn.peer_pid().is_some_and(peer::is_noesis)
        } else {
            header(&headers, "authorization").and_then(|v| v.strip_prefix("Bearer ")).is_some_and(|value| {
                let a = value.as_bytes();
                let b = self.token.as_bytes();
                a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
            })
        };
        if !authorized {
            return reply(input.get_mut(), 401, "", None, origin);
        }
        if method != "POST" {
            return reply(input.get_mut(), 405, "", None, origin);
        }
        if let Some(expect) = header(&headers, "expect") {
            if !expect.eq_ignore_ascii_case("100-continue") {
                return reply(input.get_mut(), 417, "", None, origin);
            }
            input.get_mut().write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
        }
        let body = match read_body(&mut input, &headers, MAX_BODY) {
            Ok(body) => body,
            Err(status) => return reply(input.get_mut(), status, "", None, origin),
        };
        let msg: Json = match serde_json::from_str(&body) {
            Ok(msg) => msg,
            Err(_) => return reply(input.get_mut(), 400, &rpc_error(&Json::Null, -32700, "Parse error"), None, origin),
        };
        if !msg.is_object() {
            return reply(input.get_mut(), 400, &rpc_error(&Json::Null, -32600, "Batch requests are not supported"), None, origin);
        }
        let Some((rid, rx)) = self.shared.reserve() else {
            return reply(input.get_mut(), 503, "", None, origin);
        };
        let (client, session) = self.sessions.client(&msg, header(&headers, "mcp-session-id"), Instant::now());
        let deadline = Instant::now() + response_timeout(&msg);
        if self.stopped.load(Ordering::Relaxed) || !self.fwd.forward(rid, &client, &body) {
            self.shared.pending.lock().unwrap().remove(&rid);
            return reply(input.get_mut(), 503, "", None, origin);
        }
        // A timed-out WebView call still occupies a slot until it finishes. Retrying
        // cannot enqueue more work behind an unresponsive UI or a pending approval.
        let answer = loop {
            if self.stopped.load(Ordering::Relaxed) { break None; }
            let Ok(time) = remaining(deadline) else { break None };
            match rx.recv_timeout(time.min(Duration::from_millis(100))) {
                Ok(answer) => break Some(answer),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break None,
            }
        };
        match answer {
            Some(answer) if answer.is_empty() => reply(input.get_mut(), 202, "", session.as_deref(), origin),
            Some(answer) if answer.len() <= MAX_RESPONSE => reply(input.get_mut(), 200, &answer, session.as_deref(), origin),
            Some(_) => reply(input.get_mut(), 200, &rpc_error(&msg["id"], -32001, "Noesis response exceeds the transport limit"), None, origin),
            None => reply(input.get_mut(), 200, &rpc_error(&msg["id"], -32001, "Noesis did not answer in time (is the app busy or waiting for approval?)"), None, origin),
        }
    }
}

struct Slot(Arc<AtomicUsize>);

impl Slot {
    fn acquire(active: &Arc<AtomicUsize>) -> Option<Self> {
        active.fetch_update(Ordering::AcqRel, Ordering::Relaxed, |n| (n < MAX_IN_FLIGHT).then_some(n + 1)).ok()?;
        Some(Self(active.clone()))
    }
}

impl Drop for Slot {
    fn drop(&mut self) { self.0.fetch_sub(1, Ordering::Release); }
}

fn dispatch<C: Connection>(mut conn: C, local_ipc: bool, handler: &Arc<Handler>, active: &Arc<AtomicUsize>) {
    let Some(slot) = Slot::acquire(active) else {
        // Best effort, without blocking the listener on an overloaded client.
        if conn.nonblocking(true).is_ok() {
            let _ = conn.write(BUSY);
        }
        return;
    };
    let handler = handler.clone();
    let deadline = Instant::now() + IO_TIMEOUT;
    let _ = std::thread::Builder::new().spawn(move || {
        let _slot = slot;
        let _ = handler.handle(conn, deadline, local_ipc);
    });
}

pub fn start(endpoint_file: &Path, token: String, shared: Arc<Shared>, fwd: Arc<dyn Forwarder>) -> Result<Server, String> {
    start_at(endpoint_file, token, shared, fwd, PREFERRED_PORT).map_err(|e| e.to_string())
}

fn start_at(file: &Path, token: String, shared: Arc<Shared>, fwd: Arc<dyn Forwarder>, preferred: u16) -> io::Result<Server> {
    let tcp = TcpListener::bind(("127.0.0.1", preferred)).or_else(|_| TcpListener::bind(("127.0.0.1", 0)))?;
    tcp.set_nonblocking(true)?;
    let endpoint = Endpoint { port: tcp.local_addr()?.port(), pid: std::process::id() };
    #[cfg(unix)]
    let (unix, socket) = {
        use std::os::unix::fs::PermissionsExt;
        let socket = bridge_socket(file, endpoint.pid);
        match std::fs::remove_file(&socket) {
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        let listener = UnixListener::bind(&socket)?;
        if let Err(e) = std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))
            .and_then(|_| listener.set_nonblocking(true))
        {
            let _ = std::fs::remove_file(&socket);
            return Err(e);
        }
        (listener, socket)
    };
    let stopped = Arc::new(AtomicBool::new(false));
    let mut server = Server {
        port: endpoint.port, endpoint_file: file.to_path_buf(),
        #[cfg(unix)]
        socket,
        stopped: stopped.clone(), worker: None,
    };
    crate::files::atomic_write(file, &serde_json::to_vec(&endpoint)?).map_err(io::Error::other)?;
    crate::files::atomic_write(&enabled_file(file), b"enabled\n").map_err(io::Error::other)?;
    let handler = Arc::new(Handler { token, shared, sessions: Sessions::default(), fwd, stopped });
    server.worker = Some(std::thread::Builder::new().spawn(move || {
        let active = Arc::new(AtomicUsize::new(0));
        while !handler.stopped.load(Ordering::Relaxed) {
            let tcp_work = if let Ok((conn, _)) = tcp.accept() {
                dispatch(conn, false, &handler, &active);
                true
            } else { false };
            #[cfg(unix)]
            let unix_work = if let Ok((conn, _)) = unix.accept() {
                dispatch(conn, true, &handler, &active);
                true
            } else { false };
            #[cfg(not(unix))]
            let unix_work = false;
            if !tcp_work && !unix_work { std::thread::sleep(Duration::from_millis(10)); }
        }
    })?);
    Ok(server)
}

fn enabled_file(file: &Path) -> PathBuf {
    file.with_file_name("mcp-enabled")
}

pub fn disable(file: &Path) -> io::Result<()> {
    for path in [enabled_file(file), file.to_path_buf()] {
        if let Err(e) = std::fs::remove_file(path) {
            if e.kind() != ErrorKind::NotFound { return Err(e); }
        }
    }
    Ok(())
}

#[cfg(unix)]
fn bridge_socket(file: &Path, pid: u32) -> PathBuf {
    file.with_file_name(format!("mcp-{pid}.sock"))
}

#[cfg(windows)]
mod peer {
    use std::ffi::c_void;
    use std::net::{SocketAddr, TcpStream};
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;

    #[link(name = "iphlpapi")]
    unsafe extern "system" {
        fn GetExtendedTcpTable(buffer: *mut c_void, size: *mut u32, sort: i32, family: u32, class: u32, reserved: u32) -> u32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn QueryFullProcessImageNameW(process: *mut c_void, flags: u32, name: *mut u16, size: *mut u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn OpenProcessToken(process: *mut c_void, access: u32, token: *mut *mut c_void) -> i32;
        fn GetTokenInformation(token: *mut c_void, class: u32, data: *mut c_void, size: u32, length: *mut u32) -> i32;
        fn EqualSid(a: *const c_void, b: *const c_void) -> i32;
    }

    fn token_user(process: *mut c_void) -> Option<Vec<usize>> {
        let mut token = std::ptr::null_mut();
        // A TOKEN_USER contains an aligned SID pointer as its first member.
        // This buffer holds the struct and the maximum-length Windows SID.
        let mut user = vec![0usize; 128 / std::mem::size_of::<usize>()];
        let mut len = 0;
        if unsafe { OpenProcessToken(process, 0x0008, &mut token) } == 0 { return None; }
        let ok = unsafe { GetTokenInformation(token, 1, user.as_mut_ptr().cast(), 128, &mut len) } != 0;
        unsafe { CloseHandle(token) };
        ok.then_some(user)
    }

    pub fn tcp_pid(conn: &TcpStream) -> Option<u32> {
        let (SocketAddr::V4(local), SocketAddr::V4(remote)) = (conn.local_addr().ok()?, conn.peer_addr().ok()?) else {
            return None;
        };
        // Read the reverse, ESTABLISHED row for this exact TCP connection.
        // MIB_TCPTABLE_OWNER_PID consists of a count and six DWORDs per row.
        let mut size = 0;
        unsafe { GetExtendedTcpTable(std::ptr::null_mut(), &mut size, 0, 2, 5, 0) };
        for _ in 0..3 {
            if !(4..=16 * 1024 * 1024).contains(&size) { return None; }
            let mut words = vec![0u32; (size as usize).div_ceil(4)];
            match unsafe { GetExtendedTcpTable(words.as_mut_ptr().cast(), &mut size, 0, 2, 5, 0) } {
                0 => return words[1..].chunks_exact(6).take(words[0] as usize).find(|row| {
                    row[0] == 5
                        && row[1].to_ne_bytes() == remote.ip().octets()
                        && u16::from_be(row[2] as u16) == remote.port()
                        && row[3].to_ne_bytes() == local.ip().octets()
                        && u16::from_be(row[4] as u16) == local.port()
                }).map(|row| row[5]),
                122 => continue, // The table grew between the size query and the read.
                _ => return None,
            }
        }
        None
    }

    pub fn is_noesis(pid: u32) -> bool {
        // PROCESS_QUERY_LIMITED_INFORMATION is sufficient to read the image path.
        let process = unsafe { OpenProcess(0x1000, 0, pid) };
        if process.is_null() { return false; }
        let mut name = vec![0u16; 32_768];
        let mut size = name.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(process, 0, name.as_mut_ptr(), &mut size) } != 0;
        let same_user = token_user(process).zip(token_user(unsafe { GetCurrentProcess() }))
            .is_some_and(|(peer, own)| unsafe { EqualSid(peer[0] as *const c_void, own[0] as *const c_void) } != 0);
        unsafe { CloseHandle(process) };
        ok && same_user && same_executable(PathBuf::from(std::ffi::OsString::from_wide(&name[..size as usize])))
    }

    fn same_executable(path: PathBuf) -> bool {
        std::env::current_exe().ok().and_then(|exe| exe.canonicalize().ok())
            .zip(path.canonicalize().ok()).is_some_and(|(exe, path)| exe == path)
    }
}

#[cfg(unix)]
mod peer {
    use std::ffi::c_void;
    use std::os::fd::AsRawFd;
    use std::os::unix::net::UnixStream;

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    unsafe extern "C" {
        fn getsockopt(fd: i32, level: i32, name: i32, value: *mut c_void, size: *mut u32) -> i32;
        fn geteuid() -> u32;
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub fn unix_pid(conn: &UnixStream) -> Option<u32> {
        // Linux SO_PEERCRED returns pid, uid and gid. macOS LOCAL_PEERPID returns a pid.
        #[cfg(target_os = "linux")]
        let (level, name, mut credentials) = (1, 17, [0i32; 3]);
        #[cfg(target_os = "macos")]
        let (level, name, mut credentials) = (0, 2, [0i32; 1]);
        let mut size = std::mem::size_of_val(&credentials) as u32;
        let rc = unsafe { getsockopt(conn.as_raw_fd(), level, name, credentials.as_mut_ptr().cast(), &mut size) };
        #[cfg(target_os = "linux")]
        let uid = credentials[1] as u32;
        #[cfg(target_os = "macos")]
        let uid = {
            unsafe extern "C" {
                fn getpeereid(fd: i32, uid: *mut u32, gid: *mut u32) -> i32;
            }
            let (mut uid, mut gid) = (0, 0);
            if unsafe { getpeereid(conn.as_raw_fd(), &mut uid, &mut gid) } != 0 { return None; }
            uid
        };
        (rc == 0 && size as usize == std::mem::size_of_val(&credentials) && credentials[0] > 0 && uid == unsafe { geteuid() })
            .then_some(credentials[0] as u32)
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    pub fn unix_pid(_: &UnixStream) -> Option<u32> { None }

    #[cfg(target_os = "linux")]
    pub fn is_noesis(pid: u32) -> bool {
        std::env::current_exe().ok().zip(std::fs::read_link(format!("/proc/{pid}/exe")).ok())
            .is_some_and(|(exe, peer)| exe == peer)
    }

    #[cfg(target_os = "macos")]
    pub fn is_noesis(pid: u32) -> bool {
        use std::os::unix::ffi::OsStrExt;
        unsafe extern "C" {
            fn proc_pidpath(pid: i32, buffer: *mut c_void, size: u32) -> i32;
        }
        let mut path = [0u8; 4096];
        let len = unsafe { proc_pidpath(pid as i32, path.as_mut_ptr().cast(), path.len() as u32) };
        len > 0 && std::env::current_exe().is_ok_and(|exe| {
            exe.as_os_str().as_bytes() == path[..len as usize].strip_suffix(&[0]).unwrap_or(&path[..len as usize])
        })
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    pub fn is_noesis(_: u32) -> bool { false }
}


/// Same location Tauri's `app_data_dir()` uses for this app.
pub fn app_data_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    let base = std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support"));
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")));
    base.map(|b| b.join(IDENTIFIER))
}

pub fn endpoint_file(data_dir: &Path) -> PathBuf {
    data_dir.join("mcp.json")
}

// ---------------------------------------------------------------- stdio bridge

#[cfg(windows)]
type BridgeConnection = TcpStream;
#[cfg(unix)]
type BridgeConnection = UnixStream;

fn connect_bridge(file: &Path) -> Option<BridgeConnection> {
    let mut data = Vec::new();
    std::fs::File::open(file).ok()?.take(1025).read_to_end(&mut data).ok()?;
    if data.len() > 1024 { return None; }
    let endpoint: Endpoint = serde_json::from_slice(&data).ok()?;
    if !peer::is_noesis(endpoint.pid) { return None; }
    #[cfg(windows)]
    let conn = TcpStream::connect_timeout(&([127, 0, 0, 1], endpoint.port).into(), Duration::from_millis(300)).ok()?;
    #[cfg(unix)]
    let conn = tauri::async_runtime::block_on(async {
        let socket = bridge_socket(file, endpoint.pid);
        let stream = tokio::time::timeout(Duration::from_millis(300), tokio::net::UnixStream::connect(socket)).await.ok()?.ok()?;
        let stream = stream.into_std().ok()?;
        stream.set_nonblocking(false).ok()?;
        Some(stream)
    })?;
    // Authenticate the connected socket before writing a single byte of the RPC.
    (conn.peer_pid() == Some(endpoint.pid) && peer::is_noesis(endpoint.pid)).then_some(conn)
}

fn post_bridge(conn: BridgeConnection, body: &str, session: Option<&str>) -> io::Result<(u16, Option<String>, String)> {
    let mut out = Deadline { conn, deadline: Instant::now() + IO_TIMEOUT };
    write!(out, "POST /mcp/bridge HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n", body.len())?;
    if let Some(id) = session {
        write!(out, "Mcp-Session-Id: {id}\r\n")?;
    }
    out.write_all(b"\r\n")?;
    out.write_all(body.as_bytes())?;
    out.deadline = Instant::now() + APPROVAL_TIMEOUT + IO_TIMEOUT + IO_TIMEOUT;
    let mut input = BufReader::new(out);
    let (start, headers) = read_headers(&mut input)?;
    let status = start.split_ascii_whitespace().nth(1).and_then(|s| s.parse().ok()).ok_or(ErrorKind::InvalidData)?;
    let session = header(&headers, "mcp-session-id").filter(|id| uuid::Uuid::parse_str(id).is_ok()).map(str::to_owned);
    let body = read_body(&mut input, &headers, MAX_RESPONSE).map_err(|_| ErrorKind::InvalidData)?;
    Ok((status, session, body))
}

/// Starts the Noesis window (same executable, no `--mcp`) and waits for a verified endpoint.
fn launch_app_and_wait(file: &Path) -> Option<BridgeConnection> {
    let exe = std::env::current_exe().ok()?;
    std::process::Command::new(exe).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).spawn().ok()?;
    for _ in 0..60 {
        std::thread::sleep(Duration::from_millis(500));
        if let Some(conn) = connect_bridge(file) {
            return Some(conn);
        }
    }
    None
}

/// `noesis --mcp`: newline-delimited JSON-RPC on stdin/stdout, forwarded to the running app.
pub fn run_bridge(data_dir: &Path, mut input: impl BufRead, mut output: impl Write, allow_launch: bool) {
    let file = endpoint_file(data_dir);
    let mut session: Option<String> = None;
    let mut launched = false;
    let mut bytes = Vec::new();
    // Reserve room for CRLF without charging it against the payload limit.
    while let Ok(n @ 1..) = read_line(&mut input, &mut bytes, MAX_BODY + 2) {
        let framed = bytes.strip_suffix(b"\n");
        let line = framed.map(|line| line.strip_suffix(b"\r").unwrap_or(line)).unwrap_or(&bytes);
        if line.len() > MAX_BODY {
            if framed.is_none() && n > MAX_BODY + 2 && input.skip_until(b'\n').is_err() { break; }
            let error = rpc_error(&Json::Null, -32600, "Request exceeds the stdio frame limit.");
            if writeln!(output, "{error}").and_then(|_| output.flush()).is_err() { break; }
            continue;
        }
        let Ok(line) = std::str::from_utf8(line) else {
            let error = rpc_error(&Json::Null, -32700, "Parse error.");
            if writeln!(output, "{error}").and_then(|_| output.flush()).is_err() { break; }
            continue;
        };
        if line.trim().is_empty() { continue; }
        let id = serde_json::from_str::<Json>(line).ok().and_then(|v| v.get("id").cloned());
        let mut conn = connect_bridge(&file);
        if conn.is_none() && allow_launch && !launched && (enabled_file(&file).exists() || file.exists()) {
            launched = true;
            session = None;
            conn = launch_app_and_wait(&file);
        }
        // A call is never replayed after writing to the app: it may already have performed a write.
        let answer = match conn.map(|conn| post_bridge(conn, line, session.as_deref())) {
            Some(Ok((200, sid, body))) => {
                if sid.is_some() { session = sid; }
                Some(body)
            }
            Some(Ok((202, _, _))) => None,
            Some(Ok((503, _, _))) => id.map(|id| rpc_error(&id, -32001, "Noesis is busy. Try again later.")),
            _ => id.map(|id| rpc_error(&id, -32000, "Noesis is not running or AI connections are turned off. Open Noesis and enable Settings → AI connections.")),
        };
        if let Some(answer) = answer {
            if writeln!(output, "{}", answer.trim()).and_then(|_| output.flush()).is_err() { break; }
        }
    }
}


// ------------------------------------------------------ one-click client setup

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientTarget {
    pub id: &'static str,
    pub name: &'static str,
    pub path: Option<String>,
    pub installed: bool,
    pub connected: bool,
}

fn home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

/// Config files that use the common `{ "mcpServers": { name: { command, args } } }` shape.
// Pushes below are per-platform (cfg), so vec![] cannot express them.
#[allow(clippy::vec_init_then_push)]
fn client_config_paths(id: &str) -> Vec<PathBuf> {
    let Some(home) = home() else { return vec![] };
    match id {
        "claude-desktop" => {
            let mut v = Vec::new();
            #[cfg(windows)]
            {
                // Microsoft Store build keeps its data in a virtualised folder.
                if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                    // Current builds keep settings in %LOCALAPPDATA%\Claude-Data\claude_<package>\.
                    if let Ok(entries) = std::fs::read_dir(PathBuf::from(&local).join("Claude-Data")) {
                        for e in entries.flatten() {
                            if e.file_name().to_string_lossy().starts_with("claude_") && e.path().is_dir() {
                                v.push(e.path().join("claude_desktop_config.json"));
                            }
                        }
                    }
                    if let Ok(entries) = std::fs::read_dir(PathBuf::from(local).join("Packages")) {
                        for e in entries.flatten() {
                            if e.file_name().to_string_lossy().starts_with("Claude_") {
                                v.push(e.path().join("LocalCache").join("Roaming").join("Claude").join("claude_desktop_config.json"));
                            }
                        }
                    }
                }
                // Older builds.
                if let Some(appdata) = std::env::var_os("APPDATA") {
                    v.push(PathBuf::from(appdata).join("Claude").join("claude_desktop_config.json"));
                }
            }
            #[cfg(target_os = "macos")]
            v.push(home.join("Library/Application Support/Claude/claude_desktop_config.json"));
            #[cfg(all(unix, not(target_os = "macos")))]
            v.push(home.join(".config/Claude/claude_desktop_config.json"));
            v
        }
        "cursor" => vec![home.join(".cursor").join("mcp.json")],
        "windsurf" => vec![home.join(".codeium").join("windsurf").join("mcp_config.json")],
        "lm-studio" => vec![home.join(".lmstudio").join("mcp.json")],
        _ => vec![],
    }
}

pub const CLIENTS: [(&str, &str); 4] = [("claude-desktop", "Claude Desktop"), ("cursor", "Cursor"), ("windsurf", "Windsurf"), ("lm-studio", "LM Studio")];

pub fn client_status() -> Vec<ClientTarget> {
    CLIENTS
        .iter()
        .map(|(id, name)| {
            let paths = client_config_paths(id);
            // A client counts as installed when its config folder exists.
            let installed_path = paths.iter().find(|p| p.parent().is_some_and(Path::is_dir)).or(paths.first());
            let connected = paths.iter().any(|p| {
                std::fs::read_to_string(p)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Json>(&s).ok())
                    .is_some_and(|v| v.pointer("/mcpServers/noesis").is_some())
            });
            ClientTarget {
                id,
                name,
                path: installed_path.map(|p| p.to_string_lossy().into_owned()),
                installed: paths.iter().any(|p| p.parent().is_some_and(Path::is_dir)),
                connected,
            }
        })
        .collect()
}

/// Adds (or removes) the Noesis entry in a client's MCP config, keeping every
/// other setting. The previous file is kept as `<name>.noesis-backup`.
pub fn set_client(id: &str, connect: bool, exe: &Path) -> Result<Vec<String>, String> {
    let paths: Vec<PathBuf> = client_config_paths(id).into_iter().filter(|p| p.parent().is_some_and(Path::is_dir)).collect();
    if paths.is_empty() {
        return Err("This app does not seem to be installed for the current user (its settings folder was not found).".into());
    }
    let mut written = Vec::new();
    for path in paths {
        let mut cfg: Json = match std::fs::read_to_string(&path) {
            Ok(s) if !s.trim().is_empty() => serde_json::from_str(&s).map_err(|_| format!("{} is not valid JSON; fix or remove it first.", path.display()))?,
            _ => json!({}),
        };
        if !cfg.is_object() {
            return Err(format!("{} does not contain a JSON object.", path.display()));
        }
        if path.exists() {
            let backup = path.with_extension("json.noesis-backup");
            std::fs::copy(&path, &backup).map_err(|e| e.to_string())?;
        }
        let servers = cfg.as_object_mut().unwrap().entry("mcpServers").or_insert_with(|| json!({}));
        if !servers.is_object() {
            *servers = json!({});
        }
        let servers = servers.as_object_mut().unwrap();
        if connect {
            servers.insert("noesis".into(), json!({ "command": exe.to_string_lossy(), "args": ["--mcp"] }));
        } else {
            servers.remove("noesis");
        }
        let text = serde_json::to_string_pretty(&cfg).unwrap() + "\n";
        crate::files::atomic_write(&path, text.as_bytes())?;
        written.push(path.to_string_lossy().into_owned());
    }
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    const REQUEST: &str = r#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#;

    struct Echo(Arc<Shared>);
    impl Forwarder for Echo {
        fn forward(&self, rid: u64, client: &str, message: &str) -> bool {
            let v: Json = serde_json::from_str(message).unwrap();
            let body = match v.get("id") {
                Some(id) => json!({ "jsonrpc": "2.0", "id": id, "result": { "method": v["method"], "client": client } }).to_string(),
                None => String::new(),
            };
            self.0.respond(rid, body)
        }
    }

    fn server(dir: &Path, key: &str) -> Server {
        let shared = Arc::new(Shared::default());
        start_at(&endpoint_file(dir), key.into(), shared.clone(), Arc::new(Echo(shared)), 0).unwrap()
    }

    fn http(port: u16, headers: &str, body: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_read_timeout(Some(IO_TIMEOUT)).unwrap();
        write!(stream, "POST /mcp HTTP/1.1\r\nHost: localhost\r\n{headers}\r\n{body}").unwrap();
        let mut out = String::new();
        stream.read_to_string(&mut out).unwrap();
        out
    }

    #[test]
    fn endpoint_requires_token_and_refuses_browsers() {
        let dir = tempfile::tempdir().unwrap();
        let key = uuid::Uuid::new_v4().to_string();
        let srv = server(dir.path(), &key);
        let length = format!("Content-Length: {}\r\n", REQUEST.len());
        let bearer = format!("Authorization: Bearer {key}\r\n");
        let web = http(srv.port, &format!("{length}{bearer}Origin: https://example.test\r\n"), REQUEST);
        assert!(web.starts_with("HTTP/1.1 403"));
        let origin = "Origin: chrome-extension://abcdef\r\n";
        let missing = http(srv.port, &format!("{length}{origin}"), REQUEST);
        assert!(missing.starts_with("HTTP/1.1 401"));
        let valid = http(srv.port, &format!("{length}{bearer}{origin}"), REQUEST);
        assert!(valid.starts_with("HTTP/1.1 200"));
        assert!(valid.contains("Access-Control-Allow-Origin: chrome-extension://abcdef"));
        assert!(valid.contains("\"id\":7"));
        let wrong = http(srv.port, &format!("{length}Authorization: Bearer wrong\r\n"), REQUEST);
        assert!(wrong.starts_with("HTTP/1.1 401"));
    }

    #[test]
    fn endpoint_discovery_has_no_credentials_and_is_removed_on_drop() {
        let dir = tempfile::tempdir().unwrap();
        let key = uuid::Uuid::new_v4().to_string();
        let srv = server(dir.path(), &key);
        let file = endpoint_file(dir.path());
        let metadata: Json = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(metadata, json!({ "pid": std::process::id(), "port": srv.port }));
        drop(srv);
        assert!(!file.exists());
        assert!(enabled_file(&file).exists());
        disable(&file).unwrap();
        assert!(!enabled_file(&file).exists());
    }

    #[test]
    fn stale_endpoint_sends_no_rpc_to_the_port_owner() {
        let dir = tempfile::tempdir().unwrap();
        let impostor = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        impostor.set_nonblocking(true).unwrap();
        let file = endpoint_file(dir.path());
        let metadata = json!({ "pid": u32::MAX, "port": impostor.local_addr().unwrap().port() });
        std::fs::write(&file, metadata.to_string()).unwrap();
        let mut out = Vec::new();
        run_bridge(dir.path(), Cursor::new(REQUEST), &mut out, false);
        let response: Json = serde_json::from_slice(&out).unwrap();
        assert_eq!(response["error"]["code"], -32000);
        assert_eq!(impostor.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
    }

    #[test]
    fn connection_slots_reject_overflow_without_forwarding() {
        let dir = tempfile::tempdir().unwrap();
        let key = uuid::Uuid::new_v4().to_string();
        let srv = server(dir.path(), &key);
        let mut connections = Vec::new();
        for _ in 0..MAX_IN_FLIGHT {
            // Leave all workers waiting for headers. Admission precedes the HTTP parser.
            connections.push(TcpStream::connect(("127.0.0.1", srv.port)).unwrap());
        }
        let mut overflow = TcpStream::connect(("127.0.0.1", srv.port)).unwrap();
        overflow.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut response = String::new();
        overflow.read_to_string(&mut response).unwrap();
        assert!(response.starts_with("HTTP/1.1 503"));
    }

    #[test]
    fn pending_ui_calls_remain_bounded_after_the_http_waiter_leaves() {
        let shared = Shared::default();
        let (first, abandoned) = shared.reserve().unwrap();
        drop(abandoned);
        for _ in 1..MAX_IN_FLIGHT {
            shared.reserve().unwrap();
        }
        assert!(shared.reserve().is_none());
        assert!(!shared.respond(first, String::new()));
        assert!(shared.reserve().is_some());
        assert!(response_timeout(&json!({ "method": "ping" })) < APPROVAL_TIMEOUT);
        assert_eq!(response_timeout(&json!({ "method": "tools/call", "params": { "name": "trash_page" } })), APPROVAL_TIMEOUT);
    }

    #[test]
    fn sessions_expire_after_idle_time_and_have_a_fixed_capacity() {
        let sessions = Sessions::default();
        let start = Instant::now();
        let init = json!({ "method": "initialize", "params": { "clientInfo": { "name": "Agent" } } });
        let (_, id) = sessions.client(&init, None, start);
        let later = start + SESSION_IDLE - Duration::from_secs(1);
        assert_eq!(sessions.client(&Json::Null, id.as_deref(), later).0, "Agent");
        assert_eq!(sessions.client(&Json::Null, id.as_deref(), later + SESSION_IDLE).0, "AI assistant");
        for i in 0..=MAX_SESSIONS {
            sessions.client(&init, None, later + SESSION_IDLE + Duration::from_millis(i as u64));
        }
        assert_eq!(sessions.0.lock().unwrap().len(), MAX_SESSIONS);
    }

    #[test]
    fn chunked_http_respects_the_same_body_limit() {
        let headers = vec![("transfer-encoding".into(), "chunked".into())];
        assert_eq!(read_body(&mut Cursor::new(b"3\r\nabc\r\n0\r\n\r\n"), &headers, 3).unwrap(), "abc");
        assert_eq!(read_body(&mut Cursor::new(b"3\r\nabc\r\n1\r\nd\r\n0\r\n\r\n"), &headers, 3), Err(413));
    }

    #[test]
    fn oversized_bridge_frame_is_discarded_before_the_next_request() {
        let dir = tempfile::tempdir().unwrap();
        let _srv = server(dir.path(), "");
        let mut input = vec![b' '; MAX_BODY + 8];
        input.extend_from_slice(b"\r\n");
        input.extend_from_slice(REQUEST.as_bytes());
        let mut out = Vec::new();
        run_bridge(dir.path(), Cursor::new(input), &mut out, false);
        let lines: Vec<Json> = BufReader::new(out.as_slice()).lines()
            .map(|line| serde_json::from_str(&line.unwrap()).unwrap()).collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["error"]["code"], -32600);
        assert_eq!(lines[1]["result"]["method"], "ping");
    }


    #[test]
    fn bridge_forwards_lines_and_tracks_the_client_session() {
        let dir = tempfile::tempdir().unwrap();
        let _srv = server(dir.path(), "");
        let input = concat!(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"claude-ai","title":"Claude"}}}"#, "\n",
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#, "\n",
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#, "\n",
        );
        let mut out = Vec::new();
        run_bridge(dir.path(), Cursor::new(input), &mut out, false);
        let lines: Vec<Json> = String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(lines.len(), 2, "notification produces no output");
        assert_eq!(lines[0]["result"]["method"], "initialize");
        assert_eq!(lines[1]["result"]["method"], "tools/list");
        assert_eq!(lines[1]["result"]["client"], "Claude", "session carries the client name");
    }

    #[test]
    fn bridge_reports_when_the_app_is_not_running() {
        let dir = tempfile::tempdir().unwrap();
        let mut out = Vec::new();
        run_bridge(dir.path(), Cursor::new("{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"tools/list\"}\n"), &mut out, false);
        let v: Json = serde_json::from_str(String::from_utf8(out).unwrap().trim()).unwrap();
        assert_eq!(v["id"], 5);
        assert_eq!(v["error"]["code"], -32000);
    }

    // ------------------------------------------------ separate processes
    //
    // The tests below start this test binary a second time, so the bridge and the
    // app run as two processes of the same executable, as `noesis --mcp` and the
    // Noesis window do. This covers the operating-system peer checks for real.

    const CHILD_ROLE: &str = "NOESIS_MCP_TEST_CHILD";
    const CHILD_DIR: &str = "NOESIS_MCP_TEST_DIR";

    fn child(role: &str, dir: &Path) -> std::process::Command {
        let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
        cmd.args(["mcp::tests::second_process", "--exact", "--nocapture", "--test-threads=1", "--quiet"])
            .env(CHILD_ROLE, role)
            .env(CHILD_DIR, dir);
        cmd
    }

    /// Does nothing in a normal test run. In a second process it plays the role it is given.
    #[test]
    fn second_process() {
        let (Ok(role), Ok(dir)) = (std::env::var(CHILD_ROLE), std::env::var(CHILD_DIR)) else { return };
        let dir = PathBuf::from(dir);
        match role.as_str() {
            "bridge" => {
                let stdin = io::stdin();
                run_bridge(&dir, stdin.lock(), io::stdout().lock(), false);
            }
            "crash" => {
                let shared = Arc::new(Shared::default());
                let srv = start_at(&endpoint_file(&dir), String::new(), shared.clone(), Arc::new(Echo(shared)), 0).unwrap();
                // Exit without dropping the server, like a killed app: mcp.json stays behind.
                std::mem::forget(srv);
                std::process::exit(0);
            }
            other => panic!("unknown role {other}"),
        }
    }

    /// Stands in for the WebView: a tiny page store behind `write_page` and `read_page`.
    struct Notes {
        shared: Arc<Shared>,
        pages: Mutex<HashMap<String, String>>,
        calls: AtomicUsize,
    }

    impl Forwarder for Notes {
        fn forward(&self, rid: u64, client: &str, message: &str) -> bool {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let v: Json = serde_json::from_str(message).unwrap();
            let Some(id) = v.get("id") else { return self.shared.respond(rid, String::new()) };
            let args = &v["params"]["arguments"];
            let title = args["title"].as_str().unwrap_or_default().to_owned();
            let result = match (v["method"].as_str(), v["params"]["name"].as_str()) {
                (Some("tools/call"), Some("write_page")) => {
                    self.pages.lock().unwrap().insert(title, args["text"].as_str().unwrap_or_default().to_owned());
                    json!({ "content": [{ "type": "text", "text": "Saved" }], "client": client })
                }
                (Some("tools/call"), Some("read_page")) => {
                    let text = self.pages.lock().unwrap().get(&title).cloned().unwrap_or_default();
                    json!({ "content": [{ "type": "text", "text": text }], "client": client })
                }
                (method, _) => json!({ "method": method, "client": client }),
            };
            self.shared.respond(rid, json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string())
        }
    }

    /// Runs the stdio bridge in a second process and returns the JSON lines it printed.
    fn bridge_process(dir: &Path, input: &str) -> Vec<Json> {
        let mut process = child("bridge", dir)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        process.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        let out = process.wait_with_output().unwrap();
        assert!(out.status.success(), "bridge process failed");
        // The test harness prints its own lines; the bridge prints only JSON objects.
        String::from_utf8(out.stdout).unwrap().lines()
            .filter(|line| line.starts_with('{'))
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    const READ_SHOPPING: &str = r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"read_page","arguments":{"title":"Shopping"}}}"#;

    #[test]
    fn a_bridge_process_reads_and_writes_through_the_app_and_is_refused_after_it_quits() {
        let dir = tempfile::tempdir().unwrap();
        let shared = Arc::new(Shared::default());
        let notes = Arc::new(Notes { shared: shared.clone(), pages: Mutex::default(), calls: AtomicUsize::new(0) });
        let srv = start_at(&endpoint_file(dir.path()), String::new(), shared, notes.clone(), 0).unwrap();

        let session = [
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"agent","title":"Test agent"}}}"#,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"write_page","arguments":{"title":"Shopping","text":"Milk and bread"}}}"#,
            READ_SHOPPING,
        ].join("\n") + "\n";
        let lines = bridge_process(dir.path(), &session);
        assert_eq!(lines.len(), 4, "one answer per request, none for the notification: {lines:?}");
        assert_eq!(lines[0]["result"]["method"], "initialize");
        assert_eq!(lines[1]["result"]["client"], "Test agent", "the session keeps the client name");
        assert_eq!(lines[2]["id"], 3);
        assert_eq!(lines[2]["result"]["content"][0]["text"], "Saved");
        assert_eq!(lines[3]["id"], 4);
        assert_eq!(lines[3]["result"]["content"][0]["text"], "Milk and bread");
        assert_eq!(notes.pages.lock().unwrap().get("Shopping").map(String::as_str), Some("Milk and bread"));
        let forwarded = notes.calls.load(Ordering::SeqCst);
        assert_eq!(forwarded, 5);

        // Quitting the app removes the endpoint; the next bridge call says so and reaches nothing.
        drop(srv);
        assert!(!endpoint_file(dir.path()).exists());
        let lines = bridge_process(dir.path(), &format!("{READ_SHOPPING}\n"));
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0]["id"], 4);
        assert_eq!(lines[0]["error"]["code"], -32000);
        assert_eq!(notes.calls.load(Ordering::SeqCst), forwarded);
    }

    #[test]
    fn an_endpoint_left_by_a_crashed_app_sends_nothing_to_the_new_port_owner() {
        let dir = tempfile::tempdir().unwrap();
        let status = child("crash", dir.path())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
        let file = endpoint_file(dir.path());
        let left: Json = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        let dead_pid = left["pid"].as_u64().unwrap() as u32;
        assert_ne!(dead_pid, std::process::id());

        // Something else listens on a port now, and the left-over file points to it.
        let impostor = TcpListener::bind(("127.0.0.1", left["port"].as_u64().unwrap() as u16))
            .or_else(|_| TcpListener::bind(("127.0.0.1", 0)))
            .unwrap();
        impostor.set_nonblocking(true).unwrap();
        let port = impostor.local_addr().unwrap().port();
        std::fs::write(&file, json!({ "pid": dead_pid, "port": port }).to_string()).unwrap();
        let lines = bridge_process(dir.path(), &format!("{READ_SHOPPING}\n"));
        assert_eq!(lines[0]["error"]["code"], -32000);
        assert_eq!(impostor.accept().unwrap_err().kind(), ErrorKind::WouldBlock, "the dead app's endpoint was used");

        // The same holds when the recorded PID belongs to a live program that is not Noesis.
        #[cfg(windows)]
        {
            let mut other = std::process::Command::new("ping")
                .args(["-n", "30", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .spawn()
                .unwrap();
            std::fs::write(&file, json!({ "pid": other.id(), "port": port }).to_string()).unwrap();
            let lines = bridge_process(dir.path(), &format!("{READ_SHOPPING}\n"));
            let _ = other.kill();
            assert_eq!(lines[0]["error"]["code"], -32000);
            assert_eq!(impostor.accept().unwrap_err().kind(), ErrorKind::WouldBlock, "a foreign process was trusted");
        }
    }

    #[test]
    fn client_config_is_merged_and_backed_up() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        std::fs::create_dir_all(home.join(".cursor")).unwrap();
        let cfg = home.join(".cursor/mcp.json");
        std::fs::write(&cfg, r#"{"mcpServers":{"other":{"command":"x"}},"theme":"dark"}"#).unwrap();
        std::env::set_var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }, home);
        set_client("cursor", true, Path::new("/opt/noesis/noesis")).unwrap();
        let v: Json = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(v["mcpServers"]["noesis"]["args"][0], "--mcp");
        assert_eq!(v["mcpServers"]["other"]["command"], "x");
        assert_eq!(v["theme"], "dark");
        assert!(home.join(".cursor/mcp.json.noesis-backup").exists());
        assert!(client_status().iter().any(|c| c.id == "cursor" && c.connected));
        set_client("cursor", false, Path::new("/opt/noesis/noesis")).unwrap();
        let v: Json = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
        assert!(v["mcpServers"].get("noesis").is_none());
        assert!(set_client("windsurf", true, Path::new("x")).is_err(), "not installed");
    }
}
