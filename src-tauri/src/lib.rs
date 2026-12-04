use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};

mod sync;

use russh::{
    client::{self, Handler},
    keys::{self, PrivateKeyWithHashAlg, PublicKeyOrCertificate},
    ChannelMsg,
};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, State};

type Writer = Arc<russh::ChannelWriteHalf<client::Msg>>;

struct AppState {
    db: Mutex<Connection>,
    dir: PathBuf,
    sessions: Arc<tokio::sync::Mutex<HashMap<u64, Writer>>>,
    /// Handle della connessione: serve ad aprire canali exec (statistiche) senza toccare la shell.
    handles: Arc<tokio::sync::Mutex<HashMap<u64, Arc<client::Handle<Client>>>>>,
    /// Sveglia il task di sync remoto (modifica locale, config salvata).
    kick: tokio::sync::Notify,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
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
}

fn init_db(c: &Connection) -> rusqlite::Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS hosts (
            id INTEGER PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL,
            port INTEGER NOT NULL, user TEXT NOT NULL, grp TEXT NOT NULL,
            tags TEXT NOT NULL, key_path TEXT NOT NULL, profile_id INTEGER);
         CREATE TABLE IF NOT EXISTS profiles (
            id INTEGER PRIMARY KEY, name TEXT NOT NULL, user TEXT NOT NULL, key_path TEXT NOT NULL, command TEXT NOT NULL DEFAULT '');",
    )?;
    // Migrazione dai DB creati prima dei profili: fallisce se la colonna c'è già, ed è ok.
    let _ = c.execute("ALTER TABLE hosts ADD COLUMN profile_id INTEGER", []);
    let _ = c.execute("ALTER TABLE profiles ADD COLUMN command TEXT NOT NULL DEFAULT ''", []);
    // Sync: uid globale (gli id sono locali), `updated` in ms e cancellazione logica (tombstone).
    for t in ["hosts", "profiles"] {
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
    c.prepare("SELECT id,name,host,port,user,grp,tags,key_path,profile_id FROM hosts WHERE deleted=0 ORDER BY grp,name")?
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
            })
        })?
        .collect()
}

fn db_save(c: &Connection, h: &Host) -> rusqlite::Result<i64> {
    // Upsert (non REPLACE): preserva uid e non rimette a zero le colonne di sync.
    c.execute(
        &format!("INSERT INTO hosts (id,name,host,port,user,grp,tags,key_path,profile_id,uid,updated,deleted)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,lower(hex(randomblob(16))),{NOW},0)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name,host=excluded.host,port=excluded.port,user=excluded.user,grp=excluded.grp,
           tags=excluded.tags,key_path=excluded.key_path,profile_id=excluded.profile_id,updated=excluded.updated,deleted=0"),
        params![h.id, h.name, h.host, h.port, h.user, h.group, h.tags, h.key_path, h.profile_id],
    )?;
    Ok(h.id.unwrap_or_else(|| c.last_insert_rowid()))
}

fn db_profiles(c: &Connection) -> rusqlite::Result<Vec<Profile>> {
    c.prepare("SELECT id,name,user,key_path,command FROM profiles WHERE deleted=0 ORDER BY name")?
        .query_map([], |r| Ok(Profile { id: r.get(0)?, name: r.get(1)?, user: r.get(2)?, key_path: r.get(3)?, command: r.get(4)? }))?
        .collect()
}

fn db_save_profile(c: &Connection, p: &Profile) -> rusqlite::Result<i64> {
    c.execute(
        &format!("INSERT INTO profiles (id,name,user,key_path,command,uid,updated,deleted)
         VALUES (?1,?2,?3,?4,?5,lower(hex(randomblob(16))),{NOW},0)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name,user=excluded.user,key_path=excluded.key_path,command=excluded.command,
           updated=excluded.updated,deleted=0"),
        params![p.id, p.name, p.user, p.key_path, p.command],
    )?;
    Ok(p.id.unwrap_or_else(|| c.last_insert_rowid()))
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

struct Client {
    host: String,
    port: u16,
    known_hosts: PathBuf,
}

impl Handler for Client {
    type Error = russh::Error;

    // shortcut: trust-on-first-use senza conferma dell'utente e chiave cambiata = errore generico;
    // aggiungere dialogo con fingerprint prima di una release pubblica.
    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            return Ok(false);
        };
        match keys::known_hosts::check_known_hosts_path(&self.host, self.port, key, &self.known_hosts) {
            Ok(true) => Ok(true),
            Ok(false) => Ok(keys::known_hosts::learn_known_hosts_path(
                &self.host,
                self.port,
                key,
                &self.known_hosts,
            )
            .is_ok()),
            Err(_) => Ok(false), // chiave cambiata: rifiuta
        }
    }
}

async fn open(
    h: &Host,
    user: &str,
    key_path: &str,
    secret: Option<String>,
    cols: u32,
    rows: u32,
    known_hosts: PathBuf,
) -> Result<(client::Handle<Client>, russh::Channel<client::Msg>), String> {
    let e = |e: &dyn std::fmt::Display| e.to_string();
    let handler = Client { host: h.host.clone(), port: h.port, known_hosts };
    // Keepalive: senza, una caduta silenziosa della rete non verrebbe mai rilevata (e quindi nemmeno la riconnessione).
    let cfg = client::Config {
        keepalive_interval: Some(std::time::Duration::from_secs(10)),
        ..Default::default()
    };
    let mut session = client::connect(Arc::new(cfg), (h.host.as_str(), h.port), handler)
        .await
        .map_err(|x| match x {
            russh::Error::UnknownKey => "HOSTKEY:La host key è cambiata o rifiutata: connessione bloccata".to_string(),
            x => format!("Connessione fallita: {x}"),
        })?;

    let ok = if key_path.is_empty() {
        session
            .authenticate_password(user, secret.unwrap_or_default())
            .await
            .map_err(|x| e(&x))?
    } else {
        let key = keys::load_secret_key(key_path, secret.as_deref())
            .map_err(|x| format!("AUTH:Chiave o passphrase non valida: {x}"))?;
        let hash = session.best_supported_rsa_hash().await.map_err(|x| e(&x))?.flatten();
        session
            .authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
            .await
            .map_err(|x| e(&x))?
    };
    if !ok.success() {
        return Err("AUTH:Autenticazione fallita".into());
    }

    let ch = session.channel_open_session().await.map_err(|x| e(&x))?;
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
) -> Result<(), String> {
    // Credenziali: dal profilo se presente, altrimenti dall'host. `secret` dalla UI batte quella nel keychain.
    let (user, key_path, account, command) = match host.profile_id {
        Some(pid) => {
            let c = s.db.lock().unwrap();
            let p = db_profiles(&c).map_err(|e| e.to_string())?.into_iter().find(|p| p.id == Some(pid));
            let p = p.ok_or("Profilo non trovato")?;
            (p.user, p.key_path, Some(format!("profile:{pid}")), p.command)
        }
        None => (host.user.clone(), host.key_path.clone(), host.id.map(|i| format!("host:{i}")), String::new()),
    };
    let used = secret.clone().or_else(|| account.as_deref().and_then(secret_get));
    if key_path.is_empty() && used.is_none() {
        return Err("NEEDSECRET".into());
    }
    let (session, ch) = open(&host, &user, &key_path, used, cols, rows, s.dir.join("known_hosts")).await?;
    if let (true, Some(a), Some(sec)) = (remember, &account, &secret) {
        secret_set(a, sec)?;
    }
    let session = Arc::new(session);
    s.handles.lock().await.insert(sid, session.clone());
    let (mut reader, writer) = ch.split();
    let writer = Arc::new(writer);
    s.sessions.lock().await.insert(sid, writer.clone());
    // shortcut: il comando parte subito, senza attendere il prompt; se chiede input (es. password di sudo) lo si digita a mano.
    if !command.trim().is_empty() {
        let _ = writer.data_bytes(format!("{}
", command.trim()).into_bytes()).await;
    }

    let sessions = s.sessions.clone();
    let handles = s.handles.clone();
    tauri::async_runtime::spawn(async move {
        let _keep_alive = session; // chiuso quando il task termina
        // Uscita pulita (Ctrl+D, exit) = exit-status o EOF prima della chiusura; caduta di rete = canale che finisce senza.
        let mut clean = false;
        while let Some(msg) = reader.wait().await {
            match msg {
                ChannelMsg::ExitStatus { .. } | ChannelMsg::Eof => clean = true,
                // shortcut: i byte viaggiano come array JSON; passare a un canale binario se il throughput pesa.
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    let _ = app.emit(&format!("ssh-data-{sid}"), data.to_vec());
                }
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        sessions.lock().await.remove(&sid);
        handles.lock().await.remove(&sid);
        let _ = app.emit(&format!("ssh-close-{sid}"), clean);
    });
    Ok(())
}

async fn writer(s: &AppState, sid: u64) -> Result<Writer, String> {
    s.sessions.lock().await.get(&sid).cloned().ok_or_else(|| "Sessione chiusa".to_string())
}

#[tauri::command]
async fn ssh_write(s: State<'_, AppState>, sid: u64, data: String) -> Result<(), String> {
    writer(&s, sid).await?.data_bytes(data.into_bytes()).await.map_err(|e| e.to_string())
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
struct Stats {
    cpu: f64,
    ram_used_kb: u64,
    ram_total_kb: u64,
    uptime_s: u64,
}

/// Output dello script: 2 righe `cpu ...` (1 s di distanza), MemTotal, MemAvailable, uptime.
fn parse_stats(out: &str) -> Option<Stats> {
    let mut l = out.lines();
    let cpu = |s: &str| -> Option<(u64, u64)> {
        let v: Vec<u64> = s.split_whitespace().skip(1).map(|x| x.parse().unwrap_or(0)).collect();
        (v.len() >= 5).then(|| (v.iter().take(8).sum(), v[3] + v[4]))
    };
    let (t1, i1) = cpu(l.next()?)?;
    let (t2, i2) = cpu(l.next()?)?;
    let kb = |s: &str| s.split_whitespace().nth(1)?.parse::<u64>().ok();
    let total = kb(l.next()?)?;
    let avail = kb(l.next()?)?;
    let up = l.next()?.split_whitespace().next()?.parse::<f64>().ok()?;
    let dt = t2.saturating_sub(t1).max(1) as f64;
    Some(Stats {
        cpu: (100.0 * (1.0 - i2.saturating_sub(i1) as f64 / dt)).clamp(0.0, 100.0),
        ram_used_kb: total.saturating_sub(avail),
        ram_total_kb: total,
        uptime_s: up as u64,
    })
}

/// Esegue lo script su un canale exec separato della stessa connessione. Solo Linux: altrove il parse fallisce ("n/d").
#[tauri::command]
async fn ssh_stats(s: State<'_, AppState>, sid: u64) -> Result<Stats, String> {
    let h = s.handles.lock().await.get(&sid).cloned().ok_or("Sessione chiusa")?;
    let mut ch = h.channel_open_session().await.map_err(|e| e.to_string())?;
    ch.exec(true, "head -n1 /proc/stat; sleep 1; head -n1 /proc/stat; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo; cat /proc/uptime")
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
    if let Some(w) = s.sessions.lock().await.remove(&sid) {
        let _ = w.close().await;
    }
    Ok(())
}

/// Portable: i dati stanno in `data/` accanto all'exe. Al primo avvio copia quelli della vecchia posizione (%APPDATA%).
/// shortcut: se l'exe sta in una cartella non scrivibile (es. Program Files) l'avvio fallisce; in quel caso spostarlo.
fn data_dir(old: PathBuf) -> std::io::Result<PathBuf> {
    // Su Mac/Linux niente portable: dentro un .app non si può scrivere. Posizione standard del sistema.
    if !cfg!(windows) {
        std::fs::create_dir_all(&old)?;
        return Ok(old);
    }
    let dir =std::env::current_exe()?.parent().expect("exe senza cartella").join("data");
    if !dir.exists() {
        std::fs::create_dir_all(&dir)?;
        for f in ["rudetermi.db", "known_hosts"] {
            if old.join(f).exists() {
                std::fs::copy(old.join(f), dir.join(f))?;
            }
        }
    }
    Ok(dir)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Cache/localStorage di WebView2 (tema, zoom) accanto ai dati, non in %LOCALAPPDATA%.
    #[cfg(windows)]
    if let Ok(exe) = std::env::current_exe() {
        // Sicuro: siamo ancora single-thread, prima di Tauri.
        unsafe { std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", exe.with_file_name("data").join("webview")) };
    }
    tauri::Builder::default()
        .setup(|app| {
            let dir = data_dir(app.path().app_data_dir()?)?;
            let db = Connection::open(dir.join("rudetermi.db"))?;
            init_db(&db)?;
            app.manage(AppState {
                db: Mutex::new(db),
                dir,
                sessions: Default::default(),
                handles: Default::default(),
                kick: Default::default(),
            });
            sync::start(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_hosts, save_host, delete_host, list_profiles, save_profile, delete_profile, connect, ping_host, ssh_stats, ssh_write, ssh_resize, ssh_close,
            sync::sync_get, sync::sync_set, sync::sync_now
        ])
        .run(tauri::generate_context!())
        .expect("errore avvio RudeTermi");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_in_use_is_listed() {
        let c = Connection::open_in_memory().unwrap();
        init_db(&c).unwrap();
        let pid = db_save_profile(&c, &Profile { id: None, name: "p".into(), user: "u".into(), key_path: "".into(), command: "".into() }).unwrap();
        let h = Host {
            id: None, name: "web".into(), host: "h".into(), port: 22, user: "".into(),
            group: "".into(), tags: "".into(), key_path: "".into(), profile_id: Some(pid),
        };
        db_save(&c, &h).unwrap();
        assert_eq!(db_profile_users(&c, pid).unwrap(), vec!["web".to_string()]);
    }

    #[test]
    fn stats_parse() {
        let o = "cpu  100 0 100 800 0 0 0 0
cpu  150 0 150 900 0 0 0 0
MemTotal: 8000 kB
MemAvailable: 2000 kB
90061.5 1
";
        let s = parse_stats(o).unwrap();
        assert_eq!((s.ram_used_kb, s.ram_total_kb, s.uptime_s), (6000, 8000, 90061));
        assert!((s.cpu - 50.0).abs() < 0.01);
        assert!(parse_stats("garbage").is_none());
    }

    #[test]
    fn host_roundtrip() {
        let c = Connection::open_in_memory().unwrap();
        init_db(&c).unwrap();
        let h = Host {
            id: None, name: "a".into(), host: "h".into(), port: 22,
            user: "u".into(), group: "g".into(), tags: "t".into(), key_path: "".into(), profile_id: None,
        };
        db_save(&c, &h).unwrap();
        let got = db_list(&c).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(Host { id: None, ..got[0].clone() }, h);
    }
}
