use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{atomic::Ordering, Arc, Mutex},
};

mod sftp;
mod sync;
mod update;

use russh::{
    client::{self, Handler},
    keys::{self, PrivateKeyWithHashAlg, PublicKeyOrCertificate},
    ChannelMsg,
};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    Emitter, Manager, State,
};

type Writer = Arc<russh::ChannelWriteHalf<client::Msg>>;

/// Blocco d'uscita verso xterm: mentre ne elabora uno il terminale non ridisegna e non legge i tasti, quindi non va ingrandito.
const OUT_CHUNK: usize = 64 * 1024;
/// Byte consegnati e non ancora elaborati: oltre questa soglia si smette di leggere e il server rallenta da solo.
const OUT_MAX: usize = 256 * 1024;

/// Contropressione di una sessione: quanto output è in viaggio verso il terminale.
#[derive(Default)]
struct Flow {
    pending: std::sync::atomic::AtomicUsize,
    closed: std::sync::atomic::AtomicBool,
    wake: tokio::sync::Notify,
}

struct AppState {
    db: Mutex<Connection>,
    dir: PathBuf,
    sessions: Arc<tokio::sync::Mutex<HashMap<u64, Writer>>>,
    /// Coda d'ingresso per sessione: ogni tasto è un comando separato, quindi il byte-order passa da qui.
    inputs: Arc<std::sync::Mutex<HashMap<u64, tokio::sync::mpsc::UnboundedSender<Vec<u8>>>>>,
    /// Contropressione per sessione, aggiornata dagli ack di xterm.
    flows: Arc<Mutex<HashMap<u64, Arc<Flow>>>>,
    /// Handle della connessione: serve ad aprire canali exec (statistiche) senza toccare la shell.
    handles: Arc<tokio::sync::Mutex<HashMap<u64, Arc<client::Handle<Client>>>>>,
    /// Sveglia il task di sync remoto (modifica locale, config salvata).
    kick: tokio::sync::Notify,
    sync_cfg: Mutex<Option<sync::Cfg>>,
    pin_tries: std::sync::atomic::AtomicU8,
    recovery: Mutex<Option<(String, std::time::Instant)>>,
    hostkey_waiters: Arc<Mutex<HashMap<u64, tokio::sync::oneshot::Sender<bool>>>>,
    sftp: sftp::Store,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
struct Host {
    id: Option<i64>,
    name: String,
    host: String,
    port: u16,
    /// Ignorati se `profile_id` è impostato.
    user: String,
    group: String,
    tags: String,
    /// Vuoto = login con password.
    key_path: String,
    profile_id: Option<i64>,
    #[serde(default)]
    jump_host_id: Option<i64>,
    #[serde(default)]
    agent_forward: bool,
    /// Fissato: in cima alla griglia e a Recenti.
    #[serde(default)]
    pinned: bool,
    /// Niente controllo di raggiungibilità (pallino grigio).
    #[serde(default)]
    no_ping: bool,
    /// Escluso dalla sincronizzazione: non viene caricato né applicato dagli altri dispositivi.
    #[serde(default)]
    local_only: bool,
    /// Ogni tab usa una sessione tmux con nome proprio: alla riconnessione si riattacca.
    #[serde(default)]
    tmux: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct Profile {
    id: Option<i64>,
    name: String,
    user: String,
    /// Vuoto = login con password.
    key_path: String,
    /// Comando inviato alla shell dopo il login (es. `sudo su`). Vuoto = nessuno.
    #[serde(default)]
    command: String,
    /// Escluso dalla sincronizzazione (come per gli host).
    #[serde(default)]
    local_only: bool,
}

/// Cartella vuota o con host: il nome è il campo `group` degli host. Esiste come riga solo per le vuote e per il flag Sync.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct Folder {
    name: String,
    local_only: bool,
}

fn init_db(c: &Connection) -> rusqlite::Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS hosts (
            id INTEGER PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL,
            port INTEGER NOT NULL, user TEXT NOT NULL, grp TEXT NOT NULL,
            tags TEXT NOT NULL, key_path TEXT NOT NULL, profile_id INTEGER);
         CREATE TABLE IF NOT EXISTS profiles (
            id INTEGER PRIMARY KEY, name TEXT NOT NULL, user TEXT NOT NULL, key_path TEXT NOT NULL, command TEXT NOT NULL DEFAULT '');
         CREATE TABLE IF NOT EXISTS motd (host_id INTEGER PRIMARY KEY, ver TEXT NOT NULL, at INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS folders (id INTEGER PRIMARY KEY, name TEXT NOT NULL, local_only INTEGER NOT NULL DEFAULT 0);",
    )?;
    // Migrazione dai DB creati prima dei profili: fallisce se la colonna c'è già, ed è ok.
    let _ = c.execute("ALTER TABLE hosts ADD COLUMN profile_id INTEGER", []);
    let _ = c.execute("ALTER TABLE hosts ADD COLUMN jump_host_id INTEGER", []);
    let _ = c.execute("ALTER TABLE hosts ADD COLUMN agent_forward INTEGER NOT NULL DEFAULT 0", []);
    let _ = c.execute("ALTER TABLE hosts ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0", []);
    let _ = c.execute("ALTER TABLE hosts ADD COLUMN no_ping INTEGER NOT NULL DEFAULT 0", []);
    let _ = c.execute("ALTER TABLE hosts ADD COLUMN local_only INTEGER NOT NULL DEFAULT 0", []);
    let _ = c.execute("ALTER TABLE hosts ADD COLUMN tmux INTEGER NOT NULL DEFAULT 0", []);
    let _ = c.execute("ALTER TABLE profiles ADD COLUMN command TEXT NOT NULL DEFAULT ''", []);
    let _ = c.execute("ALTER TABLE profiles ADD COLUMN local_only INTEGER NOT NULL DEFAULT 0", []);
    // Sync: uid globale (gli id sono locali), `updated` in ms e cancellazione logica (tombstone).
    for t in ["hosts", "profiles", "folders"] {
        let _ = c.execute(&format!("ALTER TABLE {t} ADD COLUMN uid TEXT"), []);
        let _ = c.execute(&format!("ALTER TABLE {t} ADD COLUMN updated INTEGER NOT NULL DEFAULT 0"), []);
        let _ = c.execute(&format!("ALTER TABLE {t} ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0"), []);
        c.execute(&format!("UPDATE {t} SET uid=lower(hex(randomblob(16))), updated={NOW} WHERE uid IS NULL"), [])?;
        c.execute(&format!("CREATE UNIQUE INDEX IF NOT EXISTS {t}_uid ON {t}(uid)"), [])?;
    }
    Ok(())
}

/// Millisecondi unix, in SQL.
const NOW: &str = "CAST(unixepoch('subsec')*1000 AS INTEGER)";

fn db_list(c: &Connection) -> rusqlite::Result<Vec<Host>> {
    c.prepare("SELECT id,name,host,port,user,grp,tags,key_path,profile_id,jump_host_id,agent_forward,pinned,no_ping,local_only,tmux FROM hosts WHERE deleted=0 ORDER BY grp,name")?
        .query_map([], |r| {
            Ok(Host {
                id: r.get(0)?,
                name: r.get(1)?,
                host: r.get(2)?,
                port: r.get(3)?,
                user: r.get(4)?,
                group: r.get(5)?,
                tags: r.get(6)?,
                key_path: r.get(7)?,
                profile_id: r.get(8)?,
                jump_host_id: r.get(9)?,
                agent_forward: r.get::<_, i64>(10)? != 0,
                pinned: r.get::<_, i64>(11)? != 0,
                no_ping: r.get::<_, i64>(12)? != 0,
                local_only: r.get::<_, i64>(13)? != 0,
                tmux: r.get::<_, i64>(14)? != 0,
            })
        })?
        .collect()
}

fn db_save(c: &Connection, h: &Host) -> rusqlite::Result<i64> {
    // Upsert (non REPLACE): preserva uid e non rimette a zero le colonne di sync.
    c.execute(
        &format!("INSERT INTO hosts (id,name,host,port,user,grp,tags,key_path,profile_id,jump_host_id,agent_forward,pinned,no_ping,local_only,tmux,uid,updated,deleted)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,lower(hex(randomblob(16))),{NOW},0)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name,host=excluded.host,port=excluded.port,user=excluded.user,grp=excluded.grp,
           tags=excluded.tags,key_path=excluded.key_path,profile_id=excluded.profile_id,jump_host_id=excluded.jump_host_id,
           agent_forward=excluded.agent_forward,pinned=excluded.pinned,no_ping=excluded.no_ping,local_only=excluded.local_only,
           tmux=excluded.tmux,updated=excluded.updated,deleted=0"),
        params![h.id, h.name, h.host, h.port, h.user, h.group, h.tags, h.key_path, h.profile_id, h.jump_host_id, h.agent_forward as i64,
            h.pinned as i64, h.no_ping as i64, h.local_only as i64, h.tmux as i64],
    )?;
    Ok(h.id.unwrap_or_else(|| c.last_insert_rowid()))
}

fn db_profiles(c: &Connection) -> rusqlite::Result<Vec<Profile>> {
    c.prepare("SELECT id,name,user,key_path,command,local_only FROM profiles WHERE deleted=0 ORDER BY name")?
        .query_map([], |r| Ok(Profile { id: r.get(0)?, name: r.get(1)?, user: r.get(2)?, key_path: r.get(3)?, command: r.get(4)?, local_only: r.get::<_, i64>(5)? != 0 }))?
        .collect()
}

fn db_save_profile(c: &Connection, p: &Profile) -> rusqlite::Result<i64> {
    c.execute(
        &format!("INSERT INTO profiles (id,name,user,key_path,command,local_only,uid,updated,deleted)
         VALUES (?1,?2,?3,?4,?5,?6,lower(hex(randomblob(16))),{NOW},0)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name,user=excluded.user,key_path=excluded.key_path,command=excluded.command,
           local_only=excluded.local_only,updated=excluded.updated,deleted=0"),
        params![p.id, p.name, p.user, p.key_path, p.command, p.local_only as i64],
    )?;
    let id = p.id.unwrap_or_else(|| c.last_insert_rowid());
    // Gli host che lo usano si rispediscono: il loro record cambia se il profilo passa da/a locale.
    c.execute(&format!("UPDATE hosts SET updated={NOW} WHERE profile_id=?1 AND deleted=0"), [id])?;
    Ok(id)
}

fn db_folders(c: &Connection) -> rusqlite::Result<Vec<Folder>> {
    c.prepare("SELECT name,local_only FROM folders WHERE deleted=0 ORDER BY name")?
        .query_map([], |r| Ok(Folder { name: r.get(0)?, local_only: r.get::<_, i64>(1)? != 0 }))?
        .collect()
}

/// Crea la cartella o ne cambia il flag Sync. Il nome «Senza gruppo» non è una riga: è il gruppo vuoto.
fn db_save_folder(c: &Connection, f: &Folder) -> Result<(), String> {
    let name = f.name.trim();
    if name.is_empty() || name == "Senza gruppo" {
        return Err("Nome cartella non valido".into());
    }
    let n = c.execute(&format!("UPDATE folders SET local_only=?2, updated={NOW}, deleted=0 WHERE name=?1 AND deleted=0"), params![name, f.local_only as i64])
        .map_err(|e| e.to_string())?;
    if n == 0 {
        c.execute(&format!("INSERT INTO folders (name,local_only,uid,updated,deleted) VALUES (?1,?2,lower(hex(randomblob(16))),{NOW},0)"), params![name, f.local_only as i64])
            .map_err(|e| e.to_string())?;
    }
    // Host dentro la cartella: nuovo `updated` così, riattivando Sync, vincono sul tombstone remoto.
    c.execute(&format!("UPDATE hosts SET updated={NOW} WHERE grp=?1 AND deleted=0"), [name]).map_err(|e| e.to_string())?;
    Ok(())
}

/// Nomi degli host che usano il profilo.
fn db_profile_users(c: &Connection, id: i64) -> rusqlite::Result<Vec<String>> {
    c.prepare("SELECT name FROM hosts WHERE profile_id=?1 AND deleted=0")?
        .query_map([id], |r| r.get(0))?
        .collect()
}

// Le password vivono solo nel keychain del sistema, mai in SQLite.
fn secret_get(account: &str) -> Option<String> {
    keyring::Entry::new("RudeTermi", account).ok()?.get_password().ok()
}

fn secret_set(account: &str, value: &str) -> Result<(), String> {
    let e = keyring::Entry::new("RudeTermi", account).map_err(|e| e.to_string())?;
    if value.is_empty() { Ok(drop(e.delete_credential())) } else { e.set_password(value).map_err(|e| e.to_string()) }
}

// Scarto (secondi) tra orologio locale e server NTP, via SNTP (UDP 123). Non cambia l'orologio di sistema.
// DNS e risposta possono richiedere secondi: su un thread a parte, altrimenti finestra e terminali si bloccano.
#[tauri::command]
async fn ntp_offset(server: String) -> Result<f64, String> {
    tauri::async_runtime::spawn_blocking(move || ntp_query(&server)).await.map_err(|e| e.to_string())?
}

fn ntp_query(server: &str) -> Result<f64, String> {
    let now = || std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0);
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").map_err(|e| e.to_string())?;
    sock.set_read_timeout(Some(std::time::Duration::from_secs(4))).map_err(|e| e.to_string())?;
    sock.connect((server.trim(), 123)).map_err(|e| format!("server NTP non raggiungibile: {e}"))?;
    let mut req = [0u8; 48];
    req[0] = 0x1b; // LI=0, VN=3, mode=3 (client)
    let t0 = now();
    sock.send(&req).map_err(|e| e.to_string())?;
    let mut buf = [0u8; 48];
    let n = sock.recv(&mut buf).map_err(|e| format!("nessuna risposta NTP: {e}"))?;
    let t3 = now();
    if n < 48 { return Err("risposta NTP troppo corta".into()); }
    let ts = |o: usize| u32::from_be_bytes([buf[o], buf[o + 1], buf[o + 2], buf[o + 3]]) as f64 - 2208988800.0
        + u32::from_be_bytes([buf[o + 4], buf[o + 5], buf[o + 6], buf[o + 7]]) as f64 / 4294967296.0;
    let (t1, t2) = (ts(32), ts(40)); // ricezione e trasmissione lato server
    Ok(((t1 - t0) + (t2 - t3)) / 2.0)
}

#[tauri::command]
fn list_hosts(s: State<AppState>) -> Result<Vec<Host>, String> {
    db_list(&s.db.lock().unwrap()).map_err(|e| e.to_string())
}

/// `secret`: None = lascia com'è, "" = cancella, altro = salva. Vale solo per host senza profilo.
#[tauri::command]
fn save_host(s: State<AppState>, host: Host, secret: Option<String>) -> Result<Host, String> {
    let id = db_save(&s.db.lock().unwrap(), &host).map_err(|e| e.to_string())?;
    if let Some(sec) = secret {
        secret_set(&format!("host:{id}"), &sec)?;
    }
    s.kick.notify_one();
    Ok(Host { id: Some(id), ..host })
}

#[tauri::command]
fn delete_host(s: State<AppState>, id: i64) -> Result<(), String> {
    // Cancellazione logica: il tombstone serve a propagarla agli altri dispositivi.
    s.db.lock().unwrap().execute(&format!("UPDATE hosts SET deleted=1, updated={NOW} WHERE id=?1"), [id]).map_err(|e| e.to_string())?;
    s.kick.notify_one();
    secret_set(&format!("host:{id}"), "")
}

#[tauri::command]
fn list_profiles(s: State<AppState>) -> Result<Vec<Profile>, String> {
    db_profiles(&s.db.lock().unwrap()).map_err(|e| e.to_string())
}

#[tauri::command]
fn save_profile(s: State<AppState>, profile: Profile, secret: Option<String>) -> Result<i64, String> {
    let id = db_save_profile(&s.db.lock().unwrap(), &profile).map_err(|e| e.to_string())?;
    if let Some(sec) = secret {
        secret_set(&format!("profile:{id}"), &sec)?;
    }
    s.kick.notify_one();
    Ok(id)
}

#[tauri::command]
fn delete_profile(s: State<AppState>, id: i64) -> Result<(), String> {
    let c = s.db.lock().unwrap();
    let used = db_profile_users(&c, id).map_err(|e| e.to_string())?;
    if !used.is_empty() {
        return Err(format!("Profilo in uso da: {}", used.join(", ")));
    }
    c.execute(&format!("UPDATE profiles SET deleted=1, updated={NOW} WHERE id=?1"), [id]).map_err(|e| e.to_string())?;
    s.kick.notify_one();
    secret_set(&format!("profile:{id}"), "")
}

#[tauri::command]
fn list_folders(s: State<AppState>) -> Result<Vec<Folder>, String> {
    db_folders(&s.db.lock().unwrap()).map_err(|e| e.to_string())
}

#[tauri::command]
fn save_folder(s: State<AppState>, folder: Folder) -> Result<(), String> {
    db_save_folder(&s.db.lock().unwrap(), &folder)?;
    s.kick.notify_one();
    Ok(())
}

/// Toglie la riga della cartella (le cartelle con host restano nel loro campo `group`).
#[tauri::command]
fn delete_folder_row(s: State<AppState>, name: String) -> Result<(), String> {
    s.db.lock().unwrap().execute(&format!("UPDATE folders SET deleted=1, updated={NOW} WHERE name=?1 AND deleted=0"), [name]).map_err(|e| e.to_string())?;
    s.kick.notify_one();
    Ok(())
}

static NEXT_HK: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

struct Client {
    host: String,
    port: u16,
    known_hosts: PathBuf,
    app: tauri::AppHandle,
    waiters: Arc<Mutex<HashMap<u64, tokio::sync::oneshot::Sender<bool>>>>,
    /// Host BOR: host key accettata sempre, senza verifica né conferma.
    bor: bool,
}

impl Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            return Ok(false);
        };
        if self.bor {
            return Ok(true);
        }
        let res =keys::known_hosts::check_known_hosts_path(&self.host, self.port, key, &self.known_hosts);
        if matches!(res, Ok(true)) {
            return Ok(true);
        }
        let changed = res.is_err();
        let id = NEXT_HK.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.waiters.lock().unwrap().insert(id, tx);
        let _ = self.app.emit("hostkey-ask", serde_json::json!({
            "id": id, "host": self.host, "port": self.port,
            "alg": key.algorithm().as_str(),
            "fp": key.fingerprint(keys::HashAlg::Sha256).to_string(),
            "changed": changed,
        }));
        let accept = tokio::time::timeout(std::time::Duration::from_secs(120), rx)
            .await.ok().and_then(|r| r.ok()).unwrap_or(false);
        self.waiters.lock().unwrap().remove(&id);
        if !accept {
            return Ok(false);
        }
        if changed && let Ok(txt) = std::fs::read_to_string(&self.known_hosts) {
            let pat = if self.port == 22 { self.host.clone() } else { format!("[{}]:{}", self.host, self.port) };
            let kept: Vec<&str> = txt.lines().filter(|l| !l.split_whitespace().next().unwrap_or("").split(',').any(|h| h == pat)).collect();
            let _ = std::fs::write(&self.known_hosts, kept.join("\n") + "\n");
        }
        Ok(keys::known_hosts::learn_known_hosts_path(&self.host, self.port, key, &self.known_hosts).is_ok())
    }
}

#[tauri::command]
fn hostkey_reply(s: State<AppState>, id: u64, accept: bool) {
    if let Some(tx) = s.hostkey_waiters.lock().unwrap().remove(&id) {
        let _ = tx.send(accept);
    }
}

fn resolve_creds(s: &AppState, host: &Host, secret: Option<String>) -> Result<(String, String, Option<String>, String, Option<String>), String> {
    let (user, key_path, account, command) = match host.profile_id {
        Some(pid) => {
            let c = s.db.lock().unwrap();
            let p = db_profiles(&c).map_err(|e| e.to_string())?.into_iter().find(|p| p.id == Some(pid));
            let p = p.ok_or("Profilo non trovato")?;
            (p.user, p.key_path, Some(format!("profile:{pid}")), p.command)
        }
        None => (host.user.clone(), host.key_path.clone(), host.id.map(|i| format!("host:{i}")), String::new()),
    };
    let used = secret.or_else(|| account.as_deref().and_then(secret_get));
    if key_path.is_empty() && used.is_none() {
        return Err("NEEDSECRET".into());
    }
    Ok((user, key_path, account, command, used))
}

fn connect_session<'a>(
    app: &'a tauri::AppHandle,
    s: &'a AppState,
    h: &'a Host,
    user: &'a str,
    key_path: &'a str,
    secret: Option<String>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<client::Handle<Client>, String>> + Send + 'a>> {
    Box::pin(async move {
        let e = |e: &dyn std::fmt::Display| e.to_string();
        let handler = Client {
            host: h.host.clone(), port: h.port, known_hosts: s.dir.join("known_hosts"),
            app: app.clone(), waiters: s.hostkey_waiters.clone(), bor: is_bor(h),
        };
        let cfg = Arc::new(client::Config {
            keepalive_interval: Some(std::time::Duration::from_secs(5)),
            // Senza, Nagle trattiene un tasto finché il server non conferma quello prima (fino a un RTT in più, si sente in VPN).
            nodelay: true,
            // Pacchetti (max 32 KB) in coda prima di fermare la lettura dal socket: meno coda = Ctrl+C più pronto.
            channel_buffer_size: 32,
            ..Default::default()
        });
        let map_err = |x: russh::Error| match x {
            russh::Error::UnknownKey => "HOSTKEY:Host key rifiutata: connessione bloccata".to_string(),
            x => format!("Connessione fallita: {x}"),
        };
        let mut session = if let Some(jid) = h.jump_host_id {
            let jh = db_list(&s.db.lock().unwrap()).map_err(|e| e.to_string())?
                .into_iter().find(|x| x.id == Some(jid)).ok_or("Bastion (ProxyJump) non trovato")?;
            let (ju, jk, _, _, jsec) = resolve_creds(s, &jh, None)?;
            let js = connect_session(app, s, &jh, &ju, &jk, jsec).await?;
            let ch = js.channel_open_direct_tcpip(&h.host, h.port as u32, "127.0.0.1", 0)
                .await.map_err(|x| format!("ProxyJump fallito: {x}"))?;
            client::connect_stream(cfg, ch.into_stream(), handler).await.map_err(map_err)?
        } else {
            client::connect(cfg, (h.host.as_str(), h.port), handler).await.map_err(map_err)?
        };
        let ok = if key_path.is_empty() {
            session.authenticate_password(user, secret.unwrap_or_default()).await.map_err(|x| e(&x))?
        } else {
            let key = keys::load_secret_key(key_path, secret.as_deref())
                .map_err(|x| format!("AUTH:Chiave o passphrase non valida: {x}"))?;
            let hash = session.best_supported_rsa_hash().await.map_err(|x| e(&x))?.flatten();
            session.authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash)).await.map_err(|x| e(&x))?
        };
        if !ok.success() {
            return Err("AUTH:Autenticazione fallita".into());
        }
        Ok(session)
    })
}

async fn open(
    app: &tauri::AppHandle,
    s: &AppState,
    h: &Host,
    user: &str,
    key_path: &str,
    secret: Option<String>,
    cols: u32,
    rows: u32,
) -> Result<(client::Handle<Client>, russh::Channel<client::Msg>), String> {
    let e = |e: &dyn std::fmt::Display| e.to_string();
    let session = connect_session(app, s, h, user, key_path, secret).await?;
    let ch = session.channel_open_session().await.map_err(|x| e(&x))?;
    if h.agent_forward {
        let _ = ch.agent_forward(true).await;
    }
    ch.request_pty(false, "xterm-256color", cols, rows, 0, 0, &[])
        .await
        .map_err(|x| e(&x))?;
    ch.request_shell(true).await.map_err(|x| e(&x))?;
    Ok((session, ch))
}

#[tauri::command]
async fn connect(
    app: tauri::AppHandle,
    s: State<'_, AppState>,
    sid: u64,
    host: Host,
    secret: Option<String>,
    remember: bool,
    cols: u32,
    rows: u32,
    tmux: Option<String>,
    out: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    if tmux.as_deref().is_some_and(|n| !tmux_name_ok(n)) {
        return Err("Nome sessione tmux non valido".into());
    }
    let (user, key_path, account, command, used) = resolve_creds(&s, &host, secret.clone())?;
    let (session, ch) = open(&app, &s, &host, &user, &key_path, used, cols, rows).await?;
    if let (true, Some(a), Some(sec)) = (remember, &account, &secret) {
        secret_set(a, sec)?;
        // La password fa parte del record sincronizzato: ne aggiorna la versione.
        if let Some((t, id)) = a.split_once(':') {
            let t = if t == "host" { "hosts" } else { "profiles" };
            let _ = s.db.lock().unwrap().execute(&format!("UPDATE {t} SET updated={NOW} WHERE id=?1"), [id]);
            s.kick.notify_one();
        }
    }
    let session = Arc::new(session);
    s.handles.lock().await.insert(sid, session.clone());
    if let (true, Some(id)) = (is_bor(&host), host.id) {
        let (m, a) = (session.clone(), app.clone());
        tauri::async_runtime::spawn(async move {
            if let Some(v) = read_motd(&m).await {
                save_motd(&a, id, v);
            }
        });
    }
    let (mut reader, writer) = ch.split();
    let writer = Arc::new(writer);
    s.sessions.lock().await.insert(sid, writer.clone());
    // Un solo task scrive sul canale, nell'ordine in cui arrivano i byte.
    let (input_tx, mut input_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
    s.inputs.lock().unwrap().insert(sid, input_tx.clone());
    let w = writer.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(b) = input_rx.recv().await {
            if w.data_bytes(b).await.is_err() { break; }
        }
    });
    // Comando post-login e sessione tmux partono solo dopo il prompt (o dopo 5 s): prima la shell li mescola al banner.
    let mut queued: Vec<Vec<u8>> = Vec::new();
    if !command.trim().is_empty() {
        queued.push(format!("{}\n", command.trim()).into_bytes());
    }
    // Riattacca la sessione tmux della tab (la crea se manca). Senza tmux resta la shell normale.
    if let Some(n) = tmux.filter(|n| !n.is_empty()) {
        queued.push(format!("command -v tmux >/dev/null 2>&1 && tmux new-session -A -s {n} || echo 'tmux non installato: shell normale'\n").into_bytes());
    }

    let flow = Arc::new(Flow::default());
    s.flows.lock().unwrap().insert(sid, flow.clone());

    let sessions = s.sessions.clone();
    let handles = s.handles.clone();
    let inputs = s.inputs.clone();
    let flows = s.flows.clone();
    tauri::async_runtime::spawn(async move {
        let _keep_alive = session; // chiuso quando il task termina
        // Uscita pulita (Ctrl+D, exit) = exit-status o EOF prima della chiusura; caduta di rete = canale che finisce senza.
        let mut clean = false;
        let mut seen: Vec<u8> = Vec::new();
        let mut buf: Vec<u8> = Vec::new();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            // Terminale libero: i byte partono subito (eco dei tasti). Terminale occupato: si accumulano e partono insieme al suo ack.
            let sent = flow.pending.load(Ordering::Acquire);
            if flow.closed.load(Ordering::Acquire) {
                buf.clear(); // scheda chiusa: si legge solo per arrivare alla chiusura del canale
            } else if !buf.is_empty() && (sent == 0 || (buf.len() >= OUT_CHUNK && sent < OUT_MAX)) {
                let b = std::mem::take(&mut buf);
                flow.pending.fetch_add(b.len(), Ordering::AcqRel);
                let _ = out.send(InvokeResponseBody::Raw(b));
            }
            let msg = tokio::select! {
                m = reader.wait(), if buf.len() < OUT_CHUNK => m,
                _ = flow.wake.notified() => continue,
                _ = tokio::time::sleep_until(deadline), if !queued.is_empty() => {
                    for l in queued.drain(..) { let _ = input_tx.send(l); }
                    continue;
                }
            };
            let Some(msg) = msg else { break };
            match msg {
                ChannelMsg::ExitStatus { .. } | ChannelMsg::Eof => clean = true,
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    buf.extend_from_slice(&data);
                    if !queued.is_empty() {
                        seen.extend_from_slice(&data);
                        if prompt_ready(&seen) {
                            for l in queued.drain(..) { let _ = input_tx.send(l); }
                        }
                    }
                }
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        sessions.lock().await.remove(&sid);
        inputs.lock().unwrap().remove(&sid);
        handles.lock().await.remove(&sid);
        flows.lock().unwrap().remove(&sid);
        // Stesso canale dei dati: la chiusura arriva sempre dopo l'ultimo output.
        if !buf.is_empty() {
            let _ = out.send(InvokeResponseBody::Raw(buf));
        }
        let _ = out.send(InvokeResponseBody::Json(format!("{{\"clean\":{clean}}}")));
    });
    Ok(())
}

/// Prompt pronto: l'ultima riga parziale dell'output (dopo l'ultimo a capo) finisce con `$` o `#`.
fn prompt_ready(buf: &[u8]) -> bool {
    let last = buf.rsplit(|&b| b == b'\n').next().unwrap_or(buf);
    String::from_utf8_lossy(last).trim_end().ends_with(['$', '#'])
}

#[derive(Serialize, Clone)]
struct Motd { id: i64, ver: String, at: i64 }

/// Versione BOROS: /home/pi/vers contiene solo il numero, es. «5.4.3B».
fn parse_motd(txt: &str) -> Option<String> {
    let v = txt.split_whitespace().next()?;
    (v.starts_with(|c: char| c.is_ascii_digit()) && v.contains('.') && v.chars().all(|c| c.is_ascii_alphanumeric() || c == '.')).then(|| v.to_string())
}

/// Legge /home/pi/vers su un canale exec della stessa connessione: la shell non viene toccata.
async fn read_motd(h: &client::Handle<Client>) -> Option<String> {
    let mut ch = h.channel_open_session().await.ok()?;
    ch.exec(true, "cat /home/pi/vers").await.ok()?;
    let mut out = Vec::new();
    let read = async {
        while let Some(m) = ch.wait().await {
            match m {
                ChannelMsg::Data { data } => out.extend_from_slice(&data),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), read).await.ok()?;
    parse_motd(&String::from_utf8_lossy(&out))
}

/// Salva la versione (locale, non sincronizzata) e avvisa la griglia.
fn save_motd(app: &tauri::AppHandle, id: i64, ver: String) {
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let s = app.state::<AppState>();
    let _ = s.db.lock().unwrap().execute("INSERT OR REPLACE INTO motd (host_id,ver,at) VALUES (?1,?2,?3)", params![id, ver, at]);
    let _ = app.emit("motd", Motd { id, ver, at });
}

fn is_bor(h: &Host) -> bool {
    h.group.trim().eq_ignore_ascii_case("BOR")
}

/// All'avvio: aggiorna la versione degli host BOR con una connessione breve, senza shell. Errori e password mancanti: silenziosi.
async fn motd_startup(app: tauri::AppHandle) {
    let hosts = {
        let s = app.state::<AppState>();
        let c = s.db.lock().unwrap();
        db_list(&c).unwrap_or_default()
    };
    for h in hosts.into_iter().filter(is_bor) {
        let Some(id) = h.id else { continue };
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let s = app.state::<AppState>();
            let Ok((user, key_path, _, _, used)) = resolve_creds(&s, &h, None) else { return };
            let r = tokio::time::timeout(std::time::Duration::from_secs(15), async {
                let session = connect_session(&app, &s, &h, &user, &key_path, used).await.ok()?;
                read_motd(&session).await
            })
            .await;
            if let Ok(Some(v)) = r {
                save_motd(&app, id, v);
            }
        });
    }
}

#[tauri::command]
fn motd_list(s: State<AppState>) -> Result<Vec<Motd>, String> {
    let c = s.db.lock().unwrap();
    let mut st = c.prepare("SELECT host_id,ver,at FROM motd").map_err(|e| e.to_string())?;
    let rows = st
        .query_map([], |r| Ok(Motd { id: r.get(0)?, ver: r.get(1)?, at: r.get(2)? }))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

/// Nome di sessione tmux sicuro da scrivere nella shell (niente spazi né metacaratteri).
fn tmux_name_ok(n: &str) -> bool {
    !n.is_empty() && n.len() <= 64 && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// Chiusura voluta della tab: termina la sessione tmux sull'host. Non è usata alla riconnessione.
#[tauri::command]
async fn tmux_kill(s: State<'_, AppState>, sid: u64, name: String) -> Result<(), String> {
    if !tmux_name_ok(&name) {
        return Err("Nome sessione tmux non valido".into());
    }
    let h = s.handles.lock().await.get(&sid).cloned().ok_or("Sessione chiusa")?;
    let mut ch = h.channel_open_session().await.map_err(|x| x.to_string())?;
    ch.exec(true, format!("tmux kill-session -t {name}")).await.map_err(|x| x.to_string())?;
    while let Some(m) = ch.wait().await {
        if matches!(m, ChannelMsg::Close | ChannelMsg::Eof) { break; }
    }
    Ok(())
}

#[cfg(test)]
mod motd_tests {
    #[test]
    fn versione_motd() {
        assert_eq!(super::parse_motd("5.4.3B"), Some("5.4.3B".into()));
        assert_eq!(super::parse_motd("5.4.3B\n"), Some("5.4.3B".into()));
        assert_eq!(super::parse_motd(""), None);
        assert_eq!(super::parse_motd("errore: No such file"), None);
        assert!(super::prompt_ready(b"Banner\r\npi@Bor_Security:~$ "));
        assert!(super::prompt_ready(b"root@Bor_Security:/home/pi# "));
        assert!(!super::prompt_ready(b"Banner\n#### riga\n"));
        assert!(!super::prompt_ready(b"Benvenuto, sistema pronto"));
    }
}

#[cfg(test)]
mod tmux_tests {
    #[test]
    fn nomi_tmux() {
        assert!(super::tmux_name_ok("rt-3-lx9a2b"));
        assert!(!super::tmux_name_ok(""));
        assert!(!super::tmux_name_ok("a; rm -rf /"));
        assert!(!super::tmux_name_ok("a b"));
    }
}

async fn writer(s: &AppState, sid: u64) -> Result<Writer, String> {
    s.sessions.lock().await.get(&sid).cloned().ok_or_else(|| "Sessione chiusa".to_string())
}

// Sync: i comandi sincroni arrivano nell'ordine di invio; un async perderebbe l'ordine dei tasti.
#[tauri::command]
fn ssh_write(s: State<'_, AppState>, sid: u64, data: String) -> Result<(), String> {
    let map = s.inputs.lock().unwrap();
    let tx = map.get(&sid).ok_or_else(|| "Sessione chiusa".to_string())?;
    tx.send(data.into_bytes()).map_err(|_| "Sessione chiusa".to_string())
}

/// xterm ha elaborato `n` byte: il task di lettura può mandare quelli accumulati nel frattempo.
#[tauri::command]
fn ssh_ack(s: State<'_, AppState>, sid: u64, n: usize) {
    if let Some(f) = s.flows.lock().unwrap().get(&sid) {
        let _ = f.pending.fetch_update(Ordering::AcqRel, Ordering::Acquire, |p| Some(p.saturating_sub(n)));
        f.wake.notify_one();
    }
}

#[tauri::command]
async fn ssh_resize(s: State<'_, AppState>, sid: u64, cols: u32, rows: u32) -> Result<(), String> {
    writer(&s, sid).await?.window_change(cols, rows, 0, 0).await.map_err(|e| e.to_string())
}

/// Latenza TCP verso la porta SSH, in ms (non ICMP: serve il permesso di rete e dice se SSH risponde davvero).
#[tauri::command]
async fn ping_host(host: String, port: u16) -> Result<u64, String> {
    let t = std::time::Instant::now();
    let c = tokio::net::TcpStream::connect((host.as_str(), port));
    match tokio::time::timeout(std::time::Duration::from_secs(15), c).await {
        Ok(Ok(_)) => Ok(t.elapsed().as_millis() as u64),
        _ => Err("KO".into()),
    }
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Stats {
    cpu: f64,
    ram_used_kb: u64,
    ram_total_kb: u64,
    uptime_s: u64,
    net_rx_bps: u64,
    net_tx_bps: u64,
    disk_used_kb: u64,
    disk_total_kb: u64,
}

/// Output dello script: 2 righe `cpu ...` (1 s di distanza), `net rx1 tx1 rx2 tx2`, MemTotal, MemAvailable, uptime, `disk used total`.
fn parse_stats(out: &str) -> Option<Stats> {
    let mut l = out.lines();
    let cpu = |s: &str| -> Option<(u64, u64)> {
        let v: Vec<u64> = s.split_whitespace().skip(1).map(|x| x.parse().unwrap_or(0)).collect();
        (v.len() >= 5).then(|| (v.iter().take(8).sum(), v[3] + v[4]))
    };
    let (t1, i1) = cpu(l.next()?)?;
    let (t2, i2) = cpu(l.next()?)?;
    let v4 = |s: &str| -> Option<Vec<u64>> {
        let v: Vec<u64> = s.split_whitespace().skip(1).map(|x| x.parse().ok()).collect::<Option<_>>()?;
        (v.len() == 4).then_some(v)
    };
    let n = v4(l.next()?)?;
    let kb = |s: &str| s.split_whitespace().nth(1)?.parse::<u64>().ok();
    let total = kb(l.next()?)?;
    let avail = kb(l.next()?)?;
    let up = l.next()?.split_whitespace().next()?.parse::<f64>().ok()?;
    let (du, dt_kb) = l
        .next()
        .and_then(|s| {
            let v: Vec<u64> = s.split_whitespace().skip(1).filter_map(|x| x.parse().ok()).collect();
            (v.len() == 2).then(|| (v[0], v[1]))
        })
        .unwrap_or((0, 0));
    let dt = t2.saturating_sub(t1).max(1) as f64;
    Some(Stats {
        cpu: (100.0 * (1.0 - i2.saturating_sub(i1) as f64 / dt)).clamp(0.0, 100.0),
        ram_used_kb: total.saturating_sub(avail),
        ram_total_kb: total,
        uptime_s: up as u64,
        net_rx_bps: n[2].saturating_sub(n[0]),
        net_tx_bps: n[3].saturating_sub(n[1]),
        disk_used_kb: du,
        disk_total_kb: dt_kb,
    })
}

/// Esegue lo script su un canale exec separato della stessa connessione. Solo Linux: altrove il parse fallisce ("n/d").
#[tauri::command]
async fn ssh_stats(s: State<'_, AppState>, sid: u64) -> Result<Stats, String> {
    let h = s.handles.lock().await.get(&sid).cloned().ok_or("Sessione chiusa")?;
    stats_of(&h).await
}

/// Statistiche di un host dato il suo handle SSH (terminale o SFTP dedicato).
pub async fn stats_of(h: &client::Handle<Client>) -> Result<Stats, String> {
    let mut ch = h.channel_open_session().await.map_err(|e| e.to_string())?;
    // shortcut: rete = somma di tutte le interfacce tranne lo, su un solo secondo; ifaccia con nome senza spazio dopo ':' (contatori molto grandi) non contata.
    ch.exec(true, "N1=$(awk 'NR>2 && $1!~/^lo:/{rx+=$2;tx+=$10} END{print rx+0,tx+0}' /proc/net/dev); head -n1 /proc/stat; sleep 1; head -n1 /proc/stat; N2=$(awk 'NR>2 && $1!~/^lo:/{rx+=$2;tx+=$10} END{print rx+0,tx+0}' /proc/net/dev); echo net $N1 $N2; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo; cat /proc/uptime; df -P / | awk 'NR==2{print \"disk\",$3,$2}'")
        .await
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    let read = async {
        while let Some(m) = ch.wait().await {
            match m {
                ChannelMsg::Data { data } => out.extend_from_slice(&data),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), read).await.map_err(|_| "timeout")?;
    parse_stats(&String::from_utf8_lossy(&out)).ok_or_else(|| "n/d".to_string())
}

#[tauri::command]
async fn ssh_close(s: State<'_, AppState>, sid: u64) -> Result<(), String> {
    // Il drop dell'ultimo Arc chiude il canale; il task di lettura termina e rimuove il resto.
    s.inputs.lock().unwrap().remove(&sid);
    // Da qui nessuno conferma più i byte: senza questo il task di lettura resterebbe in attesa di un ack.
    if let Some(f) = s.flows.lock().unwrap().remove(&sid) {
        f.closed.store(true, Ordering::Release);
        f.wake.notify_one();
    }
    if let Some(w) = s.sessions.lock().await.remove(&sid) {
        let _ = w.close().await;
    }
    Ok(())
}

#[tauri::command]
fn app_exit(app: tauri::AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn app_wipe(s: State<AppState>) -> Result<(), String> {
    let db = s.db.lock().unwrap();
    db.execute_batch("DELETE FROM hosts; DELETE FROM profiles; DELETE FROM motd;").map_err(|e| e.to_string())?;
    drop(db);
    for f in ["sync.enc", "sync.rec", "known_hosts"] {
        let _ = std::fs::remove_file(s.dir.join(f));
    }
    *s.sync_cfg.lock().unwrap() = None;
    *s.recovery.lock().unwrap() = None;
    s.pin_tries.store(0, std::sync::atomic::Ordering::Relaxed);
    for k in ["sync", "sync-pin", "sync-rec"] {
        let _ = secret_set(k, "");
    }
    s.kick.notify_one();
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Cache/localStorage di WebView2 (tema, recenti) nei dati dell'utente: un exe copiato non deve portarsi dietro gli host.
    #[cfg(windows)]
    if let Some(appdata) = std::env::var_os("APPDATA") {
        // Sicuro: siamo ancora single-thread, prima di Tauri.
        unsafe { std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", PathBuf::from(appdata).join("dev.rudetermi.app").join("webview")) };
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // shortcut: nessuna migrazione da data/ accanto all'exe, altrimenti una copia dell'exe riporterebbe gli host.
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let db = Connection::open(dir.join("rudetermi.db"))?;
            init_db(&db)?;
            app.manage(AppState {
                db: Mutex::new(db),
                dir,
                sessions: Default::default(),
                inputs: Default::default(),
                flows: Default::default(),
                handles: Default::default(),
                kick: Default::default(),
                sync_cfg: Default::default(),
                pin_tries: Default::default(),
                recovery: Default::default(),
                hostkey_waiters: Default::default(),
                sftp: Default::default(),
            });
            sync::start(app.handle().clone());
            tauri::async_runtime::spawn(motd_startup(app.handle().clone()));
            tauri::async_runtime::spawn(bor_loop(app.handle().clone()));
            update::cleanup();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_hosts, ntp_offset, save_host, delete_host, import_hosts, sync_bor, save_export, putty_sessions, list_profiles, save_profile, delete_profile, list_folders, save_folder, delete_folder_row, connect, ping_host, ssh_stats, ssh_write, ssh_ack, ssh_resize, ssh_close, tmux_kill, motd_list,
            app_exit, app_wipe, hostkey_reply,
            sftp::sftp_open, sftp::sftp_connect, sftp::sftp_close, sftp::sftp_stats, sftp::sftp_home, sftp::sftp_list, sftp::sftp_tree, sftp::path_exists, sftp::local_tree, sftp::local_stat, sftp::sftp_transfer, sftp::sftp_cancel, sftp::sftp_delete,
            sync::sync_state, sync::sync_unlock, sync::sync_get, sync::sync_set, sync::sync_now, sync::sync_smtp_test, sync::sync_recover_send, sync::sync_recover_reset,
            sync::sync_export, sync::sync_import,
            update::check_update, update::download_update, update::apply_update, update::open_release
        ])
        .build(tauri::generate_context!())
        .expect("errore avvio RudeTermi")
        .run(|_app, event| {
            // «Ricorda dopo»: l'exe scaricato si installa alla chiusura dell'app.
            if let tauri::RunEvent::Exit = event {
                let _ = update::swap_in();
            }
        });
}

#[derive(Deserialize)]
struct BorResp { code: i64, desc: String, data: Vec<BorRaspi> }

#[derive(Deserialize)]
struct BorRaspi { id: i64, name: String, ip: String }

const BOR_URL: &str = "http://bormanagment.ddns.net:14998/popup/server/manager.php?cmd=fetch_raspi";

/// Host BOR da tenere: 10.8.x.x (principale) e 10.7.x.x (backup del 10.8, come host separato).
fn bor_in_scope(ip: &str) -> bool {
    ip.starts_with("10.8.") || ip.starts_with("10.7.")
}

/// Allinea gli host del gruppo BOR alla lista del server: crea, aggiorna e cancella. Legge solo dal server.
#[tauri::command]
async fn sync_bor(s: State<'_, AppState>) -> Result<String, String> {
    bor_sync_inner(&s).await
}

/// Ogni 5 minuti (e subito all'avvio) aggiorna gli host BOR; se il server è irraggiungibile riprova al giro successivo.
async fn bor_loop(app: tauri::AppHandle) {
    loop {
        let state = app.state::<AppState>();
        if let Ok(msg) = bor_sync_inner(&state).await {
            let _ = app.emit("bor-synced", msg);
        }
        tokio::time::sleep(std::time::Duration::from_secs(300)).await;
    }
}

/// Uid stabile di un host BOR: deve essere lo stesso su tutti i dispositivi.
fn bor_uid(ip: &str) -> String {
    format!("bor-{ip}")
}

/// Crea o aggiorna l'host BOR per IP. Ritorna 1 se la riga è cambiata, 0 se era già uguale.
fn bor_upsert(c: &Connection, name: &str, ip: &str, pid: i64) -> rusqlite::Result<usize> {
    c.execute(
        &format!("INSERT INTO hosts (name,host,port,user,grp,tags,key_path,profile_id,jump_host_id,agent_forward,pinned,no_ping,local_only,tmux,uid,updated,deleted)
         VALUES (?1,?2,22,'','BOR','','',?3,NULL,0,0,0,0,0,?4,{NOW},0)
         ON CONFLICT(uid) DO UPDATE SET name=excluded.name,host=excluded.host,profile_id=excluded.profile_id,local_only=0,deleted=0,updated=excluded.updated
         WHERE hosts.name<>excluded.name OR hosts.profile_id IS NOT excluded.profile_id OR hosts.local_only<>0 OR hosts.deleted<>0"),
        params![name, ip, pid, bor_uid(ip)],
    )
}

async fn bor_sync_inner(s: &AppState) -> Result<String, String> {
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(20)).build().map_err(|e| e.to_string())?;
    let body = client.get(BOR_URL).send().await.map_err(|e| e.to_string())?.text().await.map_err(|e| e.to_string())?;
    let resp: BorResp = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    if resp.code != 0 {
        return Err(format!("Server BOR: {}", resp.desc));
    }
    let list: Vec<BorRaspi> = resp.data.into_iter().filter(|r| bor_in_scope(&r.ip)).collect();
    let c = s.db.lock().unwrap();
    let pid = db_profiles(&c).map_err(|e| e.to_string())?.into_iter().find(|p| p.name == "BOR").and_then(|p| p.id).ok_or("Profilo BOR non trovato")?;
    // Ogni host BOR ha uid = bor-<ip>: tutti i dispositivi scrivono lo stesso record, quindi il sync non crea copie.
    // Le righe BOR con uid diverso (copie create prima di questa correzione) e quelle non più nel server si segnano cancellate.
    let rows: Vec<(i64, String, String)> = c
        .prepare("SELECT id,host,uid FROM hosts WHERE grp='BOR' AND deleted=0").map_err(|e| e.to_string())?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(|e| e.to_string())?
        .collect::<Result<_, _>>().map_err(|e| e.to_string())?;
    let mut removed = 0;
    for (id, ip, uid) in &rows {
        let keep = uid == &bor_uid(ip) && list.iter().any(|r| &r.ip == ip);
        if !keep {
            c.execute(&format!("UPDATE hosts SET deleted=1, updated={NOW} WHERE id=?1"), [id]).map_err(|e| e.to_string())?;
            removed += 1;
        }
    }
    let mut changed = 0;
    for r in &list {
        let dup = list.iter().filter(|x| x.name == r.name).count() > 1;
        let base = if dup { format!("{} (id {})", r.name, r.id) } else { r.name.clone() };
        let name = if r.ip.starts_with("10.7.") { format!("{base} (backup)") } else { base };
        changed += bor_upsert(&c, &name, &r.ip, pid).map_err(|e| e.to_string())?;
    }
    s.kick.notify_one();
    Ok(format!("Host BOR: {changed} creati o aggiornati, {removed} rimossi o doppioni eliminati"))
}

/// Import in blocco: come save_host, senza password (quelle non passano dall'import).
#[tauri::command]
fn import_hosts(s: State<AppState>, hosts: Vec<Host>) -> Result<usize, String> {
    {
        let c = s.db.lock().unwrap();
        for h in &hosts {
            db_save(&c, h).map_err(|e| e.to_string())?;
        }
    }
    s.kick.notify_one();
    Ok(hosts.len())
}

/// Salva un export nella cartella Download e ritorna il percorso. Dal frontend arriva solo il nome file, mai un percorso.
#[tauri::command]
fn save_export(app: tauri::AppHandle, name: String, content: String) -> Result<String, String> {
    let file = std::path::Path::new(&name).file_name().ok_or("Nome file non valido")?;
    let path = app.path().download_dir().map_err(|e| e.to_string())?.join(file);
    std::fs::write(&path, content).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

#[cfg(windows)]
fn read_putty_reg() -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    let out = std::process::Command::new("reg")
        .args(["query", r"HKCU\Software\SimonTatham\PuTTY\Sessions", "/s"])
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW: niente console a comparsa
        .output()
        .map_err(|e| e.to_string())?;
    // Chiave assente (nessuna sessione salvata): exit code diverso da 0.
    Ok(if out.status.success() { String::from_utf8_lossy(&out.stdout).into_owned() } else { String::new() })
}

#[cfg(not(windows))]
fn read_putty_reg() -> Result<String, String> {
    Err("Import da PuTTY disponibile solo su Windows".into())
}

#[tauri::command]
fn putty_sessions() -> Result<Vec<Host>, String> {
    Ok(parse_putty(&read_putty_reg()?))
}

/// Output di `reg query /s`: una riga per sessione (chiave), poi i valori indentati `Nome REG_TIPO valore`.
fn parse_putty(txt: &str) -> Vec<Host> {
    let mut sess: Vec<(String, Vec<(String, String)>)> = vec![];
    for line in txt.lines() {
        if line.starts_with("HKEY_") {
            sess.push((pct_decode(line.rsplit('\\').next().unwrap_or("")), vec![]));
        } else if let (Some((_, kv)), Some((k, rest))) = (sess.last_mut(), line.trim().split_once(char::is_whitespace)) {
            if let Some((_, v)) = rest.trim_start().split_once(char::is_whitespace) {
                kv.push((k.to_string(), v.trim().to_string()));
            }
        }
    }
    sess.into_iter()
        .filter_map(|(name, kv)| {
            let get = |k: &str| kv.iter().find(|(x, _)| x == k).map(|(_, v)| v.clone()).unwrap_or_default();
            let (host, proto) = (get("HostName"), get("Protocol"));
            if host.is_empty() || (!proto.is_empty() && proto != "ssh") {
                return None; // Default Settings e sessioni non SSH
            }
            Some(Host {
                id: None,
                name,
                host,
                port: u16::from_str_radix(get("PortNumber").trim_start_matches("0x"), 16).unwrap_or(22),
                user: get("UserName"),
                group: "PuTTY".into(),
                tags: String::new(),
                key_path: get("PublicKeyFile"),
                profile_id: None,
                jump_host_id: None,
                agent_forward: false,
                ..Default::default()
            })
        })
        .collect()
}

/// Nomi delle chiavi di registro: spazi e caratteri speciali sono codificati %XX (UTF-8).
fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut o = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = b.get(i + 1..i + 3).filter(|_| b[i] == b'%');
        match hex.and_then(|h| u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok()) {
            Some(v) => { o.push(v); i += 3; }
            None => { o.push(b[i]); i += 1; }
        }
    }
    String::from_utf8_lossy(&o).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_in_use_is_listed() {
        let c = Connection::open_in_memory().unwrap();
        init_db(&c).unwrap();
        let pid = db_save_profile(&c, &Profile { id: None, name: "p".into(), user: "u".into(), key_path: "".into(), command: "".into(), local_only: false }).unwrap();
        let h = Host {
            id: None, name: "web".into(), host: "h".into(), port: 22, user: "".into(),
            group: "".into(), tags: "".into(), key_path: "".into(), profile_id: Some(pid), jump_host_id: None, agent_forward: false,
            ..Default::default()
        };
        db_save(&c, &h).unwrap();
        assert_eq!(db_profile_users(&c, pid).unwrap(), vec!["web".to_string()]);
    }

    #[test]
    fn stats_parse() {
        let o = "cpu  100 0 100 800 0 0 0 0
cpu  150 0 150 900 0 0 0 0
net 1000 2000 1500 2600
MemTotal: 8000 kB
MemAvailable: 2000 kB
90061.5 1
disk 500 1000
";
        let s = parse_stats(o).unwrap();
        assert_eq!((s.ram_used_kb, s.ram_total_kb, s.uptime_s), (6000, 8000, 90061));
        assert!((s.cpu - 50.0).abs() < 0.01);
        assert_eq!((s.net_rx_bps, s.net_tx_bps), (500, 600));
        assert_eq!((s.disk_used_kb, s.disk_total_kb), (500, 1000));
        assert!(parse_stats("garbage").is_none());
    }

    #[test]
    fn host_roundtrip() {
        let c = Connection::open_in_memory().unwrap();
        init_db(&c).unwrap();
        let h = Host {
            id: None, name: "a".into(), host: "h".into(), port: 22,
            user: "u".into(), group: "g".into(), tags: "t".into(), key_path: "".into(), profile_id: None, jump_host_id: None, agent_forward: false,
            pinned: true, no_ping: true, local_only: true, tmux: true,
        };
        db_save(&c, &h).unwrap();
        let got = db_list(&c).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(Host { id: None, ..got[0].clone() }, h);
    }

    #[test]
    fn putty_parse() {
        let txt = "HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Default%20Settings\n    HostName    REG_SZ    \n\nHKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Prod%20web\n    HostName    REG_SZ    10.0.0.5\n    PortNumber    REG_DWORD    0x7d0\n    UserName    REG_SZ    deploy\n    Protocol    REG_SZ    ssh\n\nHKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Telnet\n    HostName    REG_SZ    old\n    Protocol    REG_SZ    telnet\n";
        let h = parse_putty(txt);
        assert_eq!(h.len(), 1);
        assert_eq!((h[0].name.as_str(), h[0].host.as_str(), h[0].port, h[0].user.as_str()), ("Prod web", "10.0.0.5", 2000, "deploy"));
    }
}

#[cfg(test)]
mod bor_tests {
    use super::bor_in_scope;

    #[test]
    fn bor_upsert_is_idempotent_per_ip() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        super::init_db(&c).unwrap();
        assert_eq!(super::bor_upsert(&c, "A", "10.8.1.1", 5).unwrap(), 1);
        assert_eq!(super::bor_upsert(&c, "A", "10.8.1.1", 5).unwrap(), 0);
        assert_eq!(super::bor_upsert(&c, "B", "10.8.1.1", 5).unwrap(), 1);
        let n: i64 = c.query_row("SELECT count(*) FROM hosts WHERE grp='BOR' AND deleted=0", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn bor_scope_keeps_10_8_and_10_7_0_0_only() {
        assert!(bor_in_scope("10.8.1.26"));
        assert!(bor_in_scope("10.7.0.0"));
        assert!(bor_in_scope("10.7.1.5"));
        assert!(!bor_in_scope("192.168.1.1"));
        assert!(!bor_in_scope("10.80.1.1"));
    }
}
