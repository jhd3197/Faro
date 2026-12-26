//! Opening folders on FTP servers that behave like the ones people really
//! have: listing arguments ignored, reply codes with no text, commands refused
//! while the data port stays open, connections dropped while idle. Each used
//! to leave the pane loading for minutes, or showed the wrong folder (#141).
//!
//! Every test has a deadline, because "it answers eventually" is the bug.
use super::*;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::{HandshakeKind, ServerConfig, ServerConnection, StreamOwned};
use std::future::Future;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Far below the 20 s connect and 60 s I/O timeouts, so a test that has to
/// wait for either of them fails.
const DEADLINE: Duration = Duration::from_secs(12);

const HOME: &str = "/home/fixture";

/// What `LIST -a` does.
#[derive(Clone, Copy, Default, PartialEq)]
enum DashA {
    #[default]
    Flag,
    /// Taken as a file name: refused.
    Refused,
    /// Taken as a file name that matches nothing: an empty listing.
    Empty,
}

#[derive(Clone, Copy, PartialEq)]
enum Death {
    Goodbye,
    Silence,
}

/// FTPS servers that refuse a data connection unless it resumes the login's
/// TLS session.
#[derive(Clone, Copy, PartialEq)]
enum Reuse {
    /// Every resumed connection gets new session tickets (vsftpd).
    Renews,
    /// Uploads get none (ProFTPD).
    NoTicketsOnUploads,
}

#[derive(Clone, Default)]
struct Quirks {
    /// Advertise and implement MLSD.
    mlsd: bool,
    /// FTPS (explicit, `AUTH TLS`).
    tls: bool,
    needs_reuse: Option<Reuse>,
    /// No TLS 1.2.
    tls13_only: bool,
    /// The profile asks for active mode.
    active: bool,
    /// Listings always show the working directory, whatever path is given.
    ignores_path: bool,
    dash_a: DashA,
    /// `226\r\n` instead of `226 Transfer complete\r\n`.
    bare_codes: bool,
    /// No `150` before the listing, only the final `226`.
    skips_150: bool,
    /// MLSD is advertised but refused, and the data port is left open.
    refuses_mlsd: bool,
    /// The nth listing (from 1) announces a data port nobody listens on.
    dead_port_on: Option<usize>,
    /// The nth listing cuts the connection halfway through a multi-line reply.
    cut_reply_on: Option<usize>,
    /// `FEAT` answers "none" on one line, as RFC 2389 allows.
    one_line_feat: bool,
    /// After this many listings the connection dies: with a `421`, or in
    /// silence (a router that forgot it), the socket still open.
    dies_after: Option<(usize, Death)>,
    /// `PWD` isn't implemented.
    no_pwd: bool,
}

/// The fixture's tree: `(name, is_dir)` of each folder's children.
fn children(dir: &str) -> Option<&'static [(&'static str, bool)]> {
    Some(match dir {
        "/" => &[("home", true)],
        "/home" => &[("fixture", true)],
        "/home/fixture" => &[("docs", true), ("My [2024] files", true), ("empty", true), ("root.txt", false)],
        "/home/fixture/docs" => &[("inner", true), ("in-docs.txt", false)],
        "/home/fixture/docs/inner" => &[("deep.txt", false)],
        "/home/fixture/My [2024] files" => &[("in-spaces.txt", false)],
        "/home/fixture/empty" => &[],
        _ => return None,
    })
}

fn resolve(cwd: &str, path: &str) -> String {
    let full = if path.starts_with('/') { path.to_string() } else { format!("{cwd}/{path}") };
    let mut out: Vec<&str> = Vec::new();
    for part in full.split('/') {
        match part {
            "" | "." => {}
            ".." => { out.pop(); }
            p => out.push(p),
        }
    }
    format!("/{}", out.join("/"))
}

enum Wire {
    Plain(TcpStream),
    Tls(Box<StreamOwned<ServerConnection, TcpStream>>),
}

impl Read for Wire {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self { Wire::Plain(s) => s.read(buf), Wire::Tls(s) => s.read(buf) }
    }
}

impl Write for Wire {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self { Wire::Plain(s) => s.write(buf), Wire::Tls(s) => s.write(buf) }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self { Wire::Plain(s) => s.flush(), Wire::Tls(s) => s.flush() }
    }
}

struct Server {
    port: u16,
    commands: Arc<Mutex<Vec<String>>>,
    logins: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = TcpStream::connect(("127.0.0.1", self.port));
    }
}

impl Server {
    fn saw(&self, command: &str) -> bool {
        self.commands.lock().unwrap().iter().any(|c| c == command)
    }
}

fn tls_config(tls13_only: bool) -> Arc<ServerConfig> {
    // Self-signed for 127.0.0.1 and used nowhere else.
    let key = PrivateKeyDer::try_from(&include_bytes!("testdata/ftps-fixture-key.der")[..]).unwrap();
    let chain = vec![CertificateDer::from(&include_bytes!("testdata/ftps-fixture-cert.der")[..])];
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut versions = rustls::ALL_VERSIONS.to_vec();
    versions.retain(|v| !tls13_only || v.version == rustls::ProtocolVersion::TLSv1_3);
    Arc::new(
        ServerConfig::builder_with_provider(provider)
            .with_protocol_versions(&versions)
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(chain, key)
            .unwrap(),
    )
}

fn serve(q: Quirks) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server {
        port,
        commands: Default::default(),
        logins: Default::default(),
        stop: Default::default(),
    };
    let (commands, logins, stop) = (server.commands.clone(), server.logins.clone(), server.stop.clone());
    let listings = Arc::new(AtomicUsize::new(0));
    let tls = q.tls.then(|| tls_config(q.tls13_only));
    std::thread::spawn(move || {
        for control in listener.incoming() {
            if stop.load(Ordering::Acquire) { break; }
            let conn = Conn {
                q: q.clone(),
                tls: tls.clone(),
                commands: commands.clone(),
                logins: logins.clone(),
                listings: listings.clone(),
                stop: stop.clone(),
                cwd: HOME.to_string(),
                passive: None,
                port: None,
            };
            let control = control.unwrap();
            std::thread::spawn(move || conn.run(control));
        }
    });
    server
}

struct Conn {
    q: Quirks,
    tls: Option<Arc<ServerConfig>>,
    commands: Arc<Mutex<Vec<String>>>,
    logins: Arc<AtomicUsize>,
    listings: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    cwd: String,
    passive: Option<TcpListener>,
    port: Option<u16>,
}

impl Conn {
    fn text(&self, code: u16, text: &str) -> String {
        if self.q.bare_codes { format!("{code}\r\n") } else { format!("{code} {text}\r\n") }
    }

    /// Wait for the client's data connection as real servers do: up to a
    /// minute, during which the control connection isn't served. `None` when
    /// none came, or it didn't resume the TLS session it had to.
    fn data(&mut self, upload: bool) -> Option<Wire> {
        let tcp = if let Some(port) = self.port.take() {
            TcpStream::connect(("127.0.0.1", port)).ok()?
        } else {
            let listener = self.passive.take()?;
            listener.set_nonblocking(true).unwrap();
            let start = Instant::now();
            loop {
                match listener.accept() {
                    Ok((s, _)) => break s,
                    Err(_) if start.elapsed() < Duration::from_secs(60) && !self.stop.load(Ordering::Acquire) => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => return None,
                }
            }
        };
        tcp.set_nonblocking(false).unwrap();
        Some(match &self.tls {
            Some(cfg) => {
                let mut cfg = cfg.clone();
                if upload && self.q.needs_reuse == Some(Reuse::NoTicketsOnUploads) {
                    Arc::make_mut(&mut cfg).send_tls13_tickets = 0;
                }
                let mut s = StreamOwned::new(ServerConnection::new(cfg).unwrap(), tcp);
                if self.q.needs_reuse.is_some() {
                    while s.conn.is_handshaking() {
                        s.conn.complete_io(&mut s.sock).ok()?;
                    }
                    if s.conn.handshake_kind() != Some(HandshakeKind::Resumed) {
                        return None;
                    }
                }
                Wire::Tls(Box::new(s))
            }
            None => Wire::Plain(tcp),
        })
    }

    fn list(&mut self, control: &mut BufReader<Wire>, command: &str, arg: &str) -> std::io::Result<bool> {
        let nth = self.listings.fetch_add(1, Ordering::AcqRel) + 1;
        let (flag, path) = match arg.strip_prefix("-a") {
            Some(rest) => (true, rest.trim_start()),
            None => (false, arg),
        };
        if flag && self.q.dash_a == DashA::Refused {
            let r = self.text(550, "-a: No such file or directory");
            control.get_mut().write_all(r.as_bytes())?;
            return Ok(true);
        }
        let dir = if self.q.ignores_path { self.cwd.clone() } else { resolve(&self.cwd, path) };
        let Some(mut items) = children(&dir) else {
            let r = self.text(550, "No such directory");
            control.get_mut().write_all(r.as_bytes())?;
            return Ok(true);
        };
        if flag && self.q.dash_a == DashA::Empty { items = &[]; }
        if !self.q.skips_150 {
            let r = self.text(150, "Opening data connection");
            control.get_mut().write_all(r.as_bytes())?;
            control.get_mut().flush()?;
        }
        let Some(mut data) = self.data(false) else {
            let r = self.text(425, "Failed to establish connection");
            control.get_mut().write_all(r.as_bytes())?;
            return Ok(true);
        };
        let mut out = String::new();
        if command == "LIST" && flag && self.q.dash_a == DashA::Flag {
            out += "drwxr-xr-x 2 user group 4096 Jan  1  2024 .\r\ndrwxr-xr-x 2 user group 4096 Jan  1  2024 ..\r\n";
        }
        for (name, dir) in items {
            out += &if command == "MLSD" {
                format!("type={};size=4; {name}\r\n", if *dir { "dir" } else { "file" })
            } else {
                format!("{}rwxr-xr-x 1 user group 4 Jan  1  2024 {name}\r\n", if *dir { "d" } else { "-" })
            };
        }
        data.write_all(out.as_bytes())?;
        if let Wire::Tls(s) = &mut data {
            // An empty listing wrote nothing, so nothing started the handshake.
            while s.conn.is_handshaking() {
                s.conn.complete_io(&mut s.sock)?;
            }
            s.conn.send_close_notify();
        }
        data.flush()?;
        drop(data);
        let r = self.text(226, "Transfer complete");
        control.get_mut().write_all(r.as_bytes())?;
        match self.q.dies_after {
            Some((n, Death::Goodbye)) if n == nth => {
                control.get_mut().write_all(b"421 Idle too long, goodbye\r\n")?;
                return Ok(false);
            }
            Some((n, Death::Silence)) if n == nth => {
                while !self.stop.load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_millis(50));
                }
                return Ok(false);
            }
            _ => {}
        }
        Ok(true)
    }

    fn run(mut self, tcp: TcpStream) {
        let mut control = BufReader::new(Wire::Plain(tcp));
        if control.get_mut().write_all(b"220 Quirky fixture\r\n").is_err() { return; }
        loop {
            if control.get_mut().flush().is_err() { return; }
            let mut line = String::new();
            if !matches!(control.read_line(&mut line), Ok(n) if n > 0) { return; }
            let line = line.trim_end().to_string();
            self.commands.lock().unwrap().push(line.clone());
            let (command, arg) = line.split_once(' ').unwrap_or((&line, ""));
            let reply = match command {
                "AUTH" => {
                    let _ = control.get_mut().write_all(b"234 Proceed\r\n");
                    let Wire::Plain(tcp) = control.into_inner() else { return };
                    let conn = ServerConnection::new(self.tls.clone().unwrap()).unwrap();
                    control = BufReader::new(Wire::Tls(Box::new(StreamOwned::new(conn, tcp))));
                    continue;
                }
                "USER" => self.text(331, "Password required"),
                "PASS" => {
                    self.logins.fetch_add(1, Ordering::AcqRel);
                    if let Wire::Tls(s) = control.get_ref() {
                        let version = s.conn.protocol_version().unwrap();
                        self.commands.lock().unwrap().push(format!("login over {version:?}"));
                    }
                    self.text(230, "Logged in")
                }
                "TYPE" | "OPTS" | "PBSZ" | "PROT" | "NOOP" => self.text(200, "OK"),
                "FEAT" if self.q.mlsd || self.q.refuses_mlsd => {
                    "211-Features\r\n MLST type*;size*;\r\n UTF8\r\n211 End\r\n".into()
                }
                "FEAT" if self.q.one_line_feat => "211 No features\r\n".into(),
                "FEAT" => "211-Features\r\n UTF8\r\n211 End\r\n".into(),
                "PWD" if self.q.no_pwd => self.text(502, "Not implemented"),
                "PWD" => format!("257 \"{}\" is the current directory\r\n", self.cwd),
                "CWD" => {
                    let to = resolve(&self.cwd, arg);
                    if children(&to).is_some() {
                        self.cwd = to;
                        self.text(250, "Directory changed")
                    } else {
                        self.text(550, "No such directory")
                    }
                }
                "PASV" => {
                    let data = TcpListener::bind("127.0.0.1:0").unwrap();
                    let port = data.local_addr().unwrap().port();
                    let next = self.listings.load(Ordering::Acquire) + 1;
                    if self.q.cut_reply_on == Some(next) {
                        self.listings.fetch_add(1, Ordering::AcqRel);
                        let _ = control.get_mut().write_all(b"227-Entering Passive Mode\r\n");
                        return;
                    }
                    if self.q.dead_port_on == Some(next) {
                        // Announce the port, but listen somewhere else.
                        drop(data);
                        self.passive = Some(TcpListener::bind("127.0.0.1:0").unwrap());
                    } else {
                        self.passive = Some(data);
                    }
                    format!("227 Entering Passive Mode (127,0,0,1,{},{})\r\n", port / 256, port % 256)
                }
                "PORT" => {
                    let n: Vec<u16> = arg.split(',').map(|p| p.parse().unwrap()).collect();
                    self.port = Some(n[4] * 256 + n[5]);
                    self.text(200, "PORT OK")
                }
                "MLSD" if self.q.refuses_mlsd => self.text(500, "Unknown command"),
                "MLSD" | "LIST" => match self.list(&mut control, command, arg) {
                    Ok(true) => continue,
                    _ => return,
                },
                "STOR" => {
                    let path = resolve(&self.cwd, arg);
                    let _ = control.get_mut().write_all(b"150 Send it\r\n");
                    let mut body = Vec::new();
                    match self.data(true).map(|mut d| d.read_to_end(&mut body)) {
                        Some(Ok(_)) => {
                            self.commands.lock().unwrap().push(format!("stored {path} {}", body.len()));
                            self.text(226, "Stored")
                        }
                        Some(Err(_)) => self.text(426, "Data connection failed"),
                        None => self.text(425, "Unable to build data connection"),
                    }
                }
                "DELE" => {
                    let path = resolve(&self.cwd, arg);
                    self.commands.lock().unwrap().push(format!("deleted {path}"));
                    self.text(250, "Deleted")
                }
                "QUIT" => return,
                _ => self.text(500, "Unknown command"),
            };
            if control.get_mut().write_all(reply.as_bytes()).is_err() { return; }
        }
    }
}

struct AcceptCert;
#[async_trait]
impl crate::session::HostKeyVerifier for AcceptCert {
    async fn decide(&self, _: &str, _: u16, _: &str, _: &str, _: Option<&str>,
        _: crate::session::HostPromptKind) -> std::result::Result<crate::session::HostDecision, russh::Error> {
        Ok(crate::session::HostDecision::Accept)
    }
}

async fn connect(q: &Quirks) -> (Server, FtpFs) {
    let server = serve(q.clone());
    let profile = serde_json::from_value(serde_json::json!({
        "id": "quirk-test", "name": "quirk-test",
        "protocol": if q.tls { "ftps" } else { "ftp" },
        "host": "127.0.0.1", "port": server.port, "username": "fixture",
        "ftpActiveMode": q.active,
        "auth": { "kind": "password", "password": "fixture" }
    })).unwrap();
    let session = crate::session::ftp::ftp_connect(&profile, Arc::new(AcceptCert)).await.unwrap();
    (server, FtpFs::new(Arc::new(session)))
}

/// Run one scenario on its own runtime, with the deadline enforced even when
/// the blocking FTP thread never comes back.
fn within_deadline<F, Fut>(test: F)
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = ()>,
{
    let rt = tokio::runtime::Runtime::new().unwrap();
    let start = Instant::now();
    let done = rt.block_on(async { tokio::time::timeout(DEADLINE, test()).await });
    rt.shutdown_background();
    println!("took {:.1?}", start.elapsed());
    assert!(done.is_ok(), "still loading after {DEADLINE:?}");
}

async fn names(fs: &FtpFs, dir: &str) -> Vec<String> {
    let listing = fs.browse_dir(dir).await.unwrap_or_else(|e| panic!("open {dir}: {e:#}"));
    listing.entries.into_iter().map(|e| e.name).collect()
}

/// Walk down from the start folder the way a person does, one double-click at
/// a time, following the paths Faro itself handed out.
async fn open_folders(fs: &FtpFs) {
    let top = fs.browse_dir(".").await.unwrap_or_else(|e| panic!("open .: {e:#}")).entries;
    assert_eq!(top.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["docs", "My [2024] files", "empty", "root.txt"]);
    assert_eq!(names(fs, &top[0].path).await, ["inner", "in-docs.txt"]);
    assert_eq!(names(fs, &format!("{}/inner", top[0].path)).await, ["deep.txt"]);
    assert_eq!(names(fs, &top[1].path).await, ["in-spaces.txt"]);
    assert!(names(fs, &top[2].path).await.is_empty());
    // Back up, and by absolute path too.
    assert_eq!(names(fs, ".").await.len(), 4);
    assert_eq!(names(fs, "/home/fixture/docs/inner").await, ["deep.txt"]);
}

fn opens_folders(q: Quirks) {
    within_deadline(|| async {
        let (_server, fs) = connect(&q).await;
        open_folders(&fs).await;
    });
}

#[test]
fn well_behaved_servers() {
    for mlsd in [true, false] {
        for tls in [true, false] {
            opens_folders(Quirks { mlsd, tls, ..Default::default() });
        }
    }
}

#[test]
fn active_mode() {
    opens_folders(Quirks { mlsd: true, active: true, ..Default::default() });
}

/// Opening a folder showed the start folder again, and again, forever.
#[test]
fn server_that_ignores_listing_paths() {
    for mlsd in [true, false] {
        opens_folders(Quirks { mlsd, ignores_path: true, ..Default::default() });
    }
}

#[test]
fn server_that_takes_dash_a_for_a_name() {
    for dash_a in [DashA::Refused, DashA::Empty] {
        opens_folders(Quirks { dash_a, ..Default::default() });
    }
}

#[test]
fn feat_answered_on_one_line() {
    opens_folders(Quirks { one_line_feat: true, ..Default::default() });
}

#[test]
fn reply_codes_without_text() {
    opens_folders(Quirks { mlsd: true, bare_codes: true, ..Default::default() });
}

#[test]
fn listing_without_a_150_reply() {
    for mlsd in [true, false] {
        opens_folders(Quirks { mlsd, skips_150: true, ..Default::default() });
    }
}

#[test]
fn server_without_pwd() {
    opens_folders(Quirks { mlsd: true, no_pwd: true, ..Default::default() });
}

/// The refusal is on the control connection while the data port stays silent;
/// waiting on the data port first (TLS handshake, active accept) never ends.
#[test]
fn refused_listing_falls_back_at_once() {
    for (tls, active) in [(false, false), (true, false), (false, true), (true, true)] {
        opens_folders(Quirks { refuses_mlsd: true, tls, active, ..Default::default() });
    }
}

#[test]
fn missing_folder_is_an_error_and_the_session_survives() {
    for tls in [false, true] {
        for ignores_path in [false, true] {
            within_deadline(|| async {
                let (server, fs) = connect(&Quirks { mlsd: true, tls, ignores_path, ..Default::default() }).await;
                let e = fs.browse_dir("./gone").await.unwrap_err();
                assert!(format!("{e:#}").contains("No such directory"), "{e:#}");
                open_folders(&fs).await;
                assert_eq!(server.logins.load(Ordering::Acquire), 1, "a refusal must not cost a reconnect");
            });
        }
    }
}

/// One bad data port fails that folder quickly, and only that one.
#[test]
fn unreachable_data_port_does_not_poison_the_session() {
    for mlsd in [true, false] {
        within_deadline(|| async {
            let (_server, fs) = connect(&Quirks { mlsd, dead_port_on: Some(2), ..Default::default() }).await;
            assert_eq!(names(&fs, ".").await.len(), 4);
            let e = format!("{:#}", fs.browse_dir("./docs").await.unwrap_err());
            assert!(e.contains("passive ports"), "{e}");
            open_folders(&fs).await;
        });
    }
}

/// A reply cut in half used to spin a CPU core forever.
#[test]
fn connection_lost_inside_a_reply() {
    within_deadline(|| async {
        let (_server, fs) = connect(&Quirks { mlsd: true, cut_reply_on: Some(2), ..Default::default() }).await;
        assert_eq!(names(&fs, ".").await.len(), 4);
        assert!(fs.browse_dir("./docs").await.is_err());
        open_folders(&fs).await;
    });
}

/// Coming back to a window left open: the server hung up long ago, or the
/// router dropped the connection without telling anyone.
#[test]
fn folders_open_after_the_connection_died_idle() {
    for death in [Death::Goodbye, Death::Silence] {
        within_deadline(|| async {
            let q = Quirks { mlsd: true, dies_after: Some((1, death)), ..Default::default() };
            let (server, fs) = connect(&q).await;
            assert_eq!(names(&fs, ".").await.len(), 4);
            fs.session.make_idle();
            open_folders(&fs).await;
            assert_eq!(server.logins.load(Ordering::Acquire), 2);
        });
    }
}

/// Listing changes the working directory; relative paths must not notice.
#[test]
fn relative_paths_still_start_from_the_login_folder() {
    within_deadline(|| async {
        let (server, fs) = connect(&Quirks { mlsd: true, ..Default::default() }).await;
        assert_eq!(names(&fs, "./docs/inner").await, ["deep.txt"]);
        fs.delete("./root.txt", false).await.unwrap();
        assert!(server.saw("deleted /home/fixture/root.txt"));
        assert_eq!(names(&fs, "./docs").await, ["inner", "in-docs.txt"]);
    });
}

/// Nothing is ever written to an empty file's data connection, so nothing but
/// opening it can start the TLS session the server is waiting for.
#[test]
fn empty_and_small_uploads() {
    for (tls, active) in [(false, false), (true, false), (false, true), (true, true)] {
        within_deadline(|| async {
            let (server, fs) = connect(&Quirks { mlsd: true, tls, active, ..Default::default() }).await;
            for len in [0usize, 5, 0] {
                let to = format!("./up-{len}.bin");
                let sent = fs.session
                    .with_transfer_stream(move |s| s.put_from_reader(&to, &mut &vec![7u8; len][..]))
                    .await
                    .unwrap_or_else(|e| panic!("tls {tls} active {active} len {len}: {e:#}"));
                assert_eq!(sent, len as u64);
                assert!(server.saw(&format!("stored /home/fixture/up-{len}.bin {len}")));
            }
        });
    }
}

/// Each data connection has to resume the login's TLS session, a TLS 1.3
/// ticket does that once, and ProFTPD gives out no new one for an upload. It
/// used to refuse every third file. No upload may be refused, and a server
/// that does renew its tickets must keep its one login and TLS 1.3.
#[test]
fn many_uploads_where_the_tls_session_must_be_resumed() {
    for (needs_reuse, tls13_only) in [
        (Reuse::Renews, false),
        (Reuse::NoTicketsOnUploads, false),
        (Reuse::NoTicketsOnUploads, true),
    ] {
        within_deadline(|| async {
            let q = Quirks {
                mlsd: true, tls: true, needs_reuse: Some(needs_reuse), tls13_only, ..Default::default()
            };
            let (server, fs) = connect(&q).await;
            for i in 0..9 {
                let len = [0usize, 5, 40_000][i % 3];
                let to = format!("./up-{i}.bin");
                fs.session
                    .with_transfer_stream(move |s| s.put_from_reader(&to, &mut &vec![7u8; len][..]))
                    .await
                    .unwrap_or_else(|e| panic!("upload {i}: {e:#}"));
                assert!(server.saw(&format!("stored /home/fixture/up-{i}.bin {len}")));
            }
            // Saving an edited file goes over the browsing connection.
            for i in 0..5 {
                fs.session
                    .with_stream(move |s| s.put_from_reader("./edited.txt", &mut &b"text"[..]))
                    .await
                    .unwrap_or_else(|e| panic!("save {i}: {e:#}"));
                assert_eq!(names(&fs, ".").await.len(), 4);
            }
            let logins = server.logins.load(Ordering::Acquire);
            match (needs_reuse, tls13_only) {
                (Reuse::Renews, _) => {
                    assert_eq!(logins, 2);
                    assert!(!server.saw("login over TLSv1_2"));
                }
                // Each of the two connections moves to TLS 1.2 once.
                (_, false) => assert_eq!(logins, 4),
                (_, true) => {}
            }
        });
    }
}

/// Hanging up on a server that stopped answering must not hang the app.
#[test]
fn disconnecting_never_waits_for_a_dead_server() {
    within_deadline(|| async {
        let q = Quirks { mlsd: true, dies_after: Some((1, Death::Silence)), ..Default::default() };
        let (_server, fs) = connect(&q).await;
        assert_eq!(names(&fs, ".").await.len(), 4);
        fs.session.close().await;
    });
}

/// The same walk against a real server, over FTP and FTPS, with transfers in
/// between that share the data channel code. Point it at an account
/// that can write to its login folder:
/// `FARO_LIVE_FTP=127.0.0.1:2121:faro:farotest cargo test -p faro --lib live_real_server -- --ignored`
#[tokio::test]
#[ignore = "needs a real server: set FARO_LIVE_FTP"]
async fn live_real_server_opens_folders() {
    for protocol in ["ftp", "ftps"] {
        let session = live_session(protocol).await;
        let fs = FtpFs::new(session.clone());
        let top = format!("./faro test [{protocol}]");
        let _ = fs.delete(&top, true).await;
        for dir in ["", "/a b", "/a b/[x] é", "/empty"] {
            fs.create_dir(&format!("{top}{dir}")).await.unwrap();
        }
        let body: Vec<u8> = (0..200_000u32).map(|n| n as u8).collect();
        let file = format!("{top}/a b/[x] é/.data.bin");
        let (to, data) = (file.clone(), body.clone());
        session.with_transfer_stream(move |s| s.put_from_reader(&to, &mut &data[..])).await.unwrap();
        let to = format!("{top}/a b/[x] é/.empty");
        session.with_transfer_stream(move |s| s.put_from_reader(&to, &mut std::io::empty())).await.unwrap();
        let start = Instant::now();
        for round in 0..5 {
            assert!(names(&fs, ".").await.contains(&format!("faro test [{protocol}]")));
            let mut top_names = names(&fs, &top).await;
            top_names.sort();
            assert_eq!(top_names, ["a b", "empty"]);
            assert_eq!(names(&fs, &format!("{top}/a b")).await, ["[x] é"]);
            let mut files = names(&fs, &format!("{top}/a b/[x] é")).await;
            files.sort();
            assert_eq!(files, [".data.bin", ".empty"]);
            assert!(names(&fs, &format!("{top}/empty")).await.is_empty());
            let missing = fs.browse_dir(&format!("{top}/gone")).await.unwrap_err();
            assert!(is_refusal(&missing), "{missing:#}");
            // On the control connection, while it sits in another folder.
            let from = file.clone();
            let got = session.with_stream(move |s| {
                let mut out = Vec::new();
                s.retr_to_writer(&from, &mut out)?;
                Ok(out)
            }).await.unwrap();
            assert!(got == body, "round {round}: download differs");
            let from = format!("{file}.missing");
            assert!(session.with_stream(move |s| s.retr_to_writer(&from, std::io::sink())).await.is_err());
        }
        println!("{protocol}: 5 rounds in {:.1?}", start.elapsed());
        fs.delete(&top, true).await.unwrap();
        assert!(fs.browse_dir(&top).await.is_err());
        session.close().await;
    }
}

async fn live_session(protocol: &str) -> Arc<crate::session::ftp::FtpSession> {
    let live = std::env::var("FARO_LIVE_FTP").expect("FARO_LIVE_FTP=host:port:user:password");
    let v: Vec<&str> = live.split(':').collect();
    let profile = serde_json::from_value(serde_json::json!({
        "id": "live", "name": "live", "protocol": protocol,
        "host": v[0], "port": v[1].parse::<u16>().unwrap(), "username": v[2],
        "auth": { "kind": "password", "password": v[3] }
    })).unwrap();
    Arc::new(crate::session::ftp::ftp_connect(&profile, Arc::new(AcceptCert)).await.unwrap())
}

/// More FTPS uploads in a row than a login has TLS session tickets, none of
/// them retried. Meant for servers that require session reuse, above all
/// ProFTPD (without `NoSessionReuseRequired`) and vsftpd
/// (`require_ssl_reuse=YES`).
#[tokio::test]
#[ignore = "needs a real server: set FARO_LIVE_FTP"]
async fn live_real_server_takes_uploads_in_a_row() {
    let session = live_session("ftps").await;
    let mut refused = Vec::new();
    let start = Instant::now();
    for i in 0..30usize {
        let body: Vec<u8> = (0..[0, 5, 200_000][i % 3]).map(|n: usize| (n * 7 + i) as u8).collect();
        let (to, data) = ("./faro-row.bin", body.clone());
        let put = move |s: &mut crate::session::ftp::FtpStreamKind| s.put_from_reader(to, &mut &data[..]);
        // Transfers have their own connection; saving an edited file doesn't.
        let sent = if i < 24 { session.with_transfer_stream(put).await } else { session.with_stream(put).await };
        if let Err(e) = sent {
            refused.push(format!("upload {}: {e:#}", i + 1));
            continue;
        }
        let got = session.with_stream(move |s| {
            let mut out = Vec::new();
            s.retr_to_writer(to, &mut out)?;
            Ok(out)
        }).await;
        match got {
            Ok(got) => assert!(got == body, "upload {}: stored file differs", i + 1),
            Err(e) => refused.push(format!("reading back upload {}: {e:#}", i + 1)),
        }
    }
    println!("30 uploads in {:.1?}, {} refused", start.elapsed(), refused.len());
    let _ = session.with_stream(move |s| s.rm("./faro-row.bin")).await;
    session.close().await;
    assert!(refused.is_empty(), "{refused:#?}");
}
