//! Sync remoto di host e profili verso un bucket S3/MinIO.
//! Un oggetto cifrato per record: `hosts/<uid>_<updated_ms>_<0|1>`; vince `updated` più recente (last-write-wins).
//! La versione nel nome permette di decidere cosa scaricare con una sola LIST; le cancellazioni sono oggetti vuoti (tombstone).
//! `key_path` e le password non viaggiano mai: restano locali a ogni dispositivo.
use std::{
    collections::{HashMap, HashSet},
    sync::atomic::Ordering,
    time::Duration,
};

use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit};
use rusqlite::{params, Connection};
use s3::{creds::Credentials, error::S3Error, Bucket, Region};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{secret_get, secret_set, AppState};

/// Credenziali e configurazione stanno in un'unica voce del keychain.
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Cfg {
    endpoint: String,
    bucket: String,
    region: String,
    access: String,
    secret: String,
    /// Passphrase di cifratura: se la perdi i dati nel bucket sono irrecuperabili.
    pass: String,
    interval: u64,
    #[serde(default)]
    recovery_email: String,
    #[serde(default)]
    smtp_enabled: bool,
    #[serde(default)]
    smtp_host: String,
    #[serde(default)]
    smtp_tls: String,
    #[serde(default)]
    smtp_port: u16,
    #[serde(default)]
    smtp_sender_name: String,
    #[serde(default)]
    smtp_sender_email: String,
    #[serde(default)]
    smtp_auth: bool,
    #[serde(default)]
    smtp_user: String,
    #[serde(default)]
    smtp_pass: String,
    /// Le password di host e profili viaggiano nei record, cifrate con la passphrase.
    #[serde(default = "yes")]
    sync_pw: bool,
}

fn yes() -> bool {
    true
}

const MIN_INTERVAL: u64 = 30;
const MAX_PIN_TRIES: u8 = 5;
const DEFAULT_REGION: &str = "us-east-1";
/// Profili e cartelle prima degli host: gli host li referenziano.
const KINDS: [&str; 3] = ["profiles", "folders", "hosts"];

#[derive(Serialize)]
pub struct SyncState {
    configured: bool,
    unlocked: bool,
    has_pin: bool,
}

fn cfg_path(s: &AppState) -> std::path::PathBuf {
    s.dir.join("sync.enc")
}

fn rec_path(s: &AppState) -> std::path::PathBuf {
    s.dir.join("sync.rec")
}

fn save_rec(s: &AppState, cfg: &Cfg) -> Result<(), String> {
    if !cfg.smtp_enabled || cfg.recovery_email.trim().is_empty() || cfg.smtp_host.trim().is_empty() {
        let _ = std::fs::remove_file(rec_path(s));
        let _ = secret_set("sync-rec", "");
        return Ok(());
    }
    let mut k = [0u8; 32];
    getrandom::fill(&mut k).map_err(|e| e.to_string())?;
    let ci = Aes256Gcm::new_from_slice(&k).map_err(|e| e.to_string())?;
    let blob = seal(&ci, &serde_json::to_vec(cfg).map_err(|e| e.to_string())?)?;
    std::fs::write(rec_path(s), blob).map_err(|e| e.to_string())?;
    secret_set("sync-rec", &to_hex(&k))
}

fn load_rec(s: &AppState) -> Result<Cfg, String> {
    let k = secret_get("sync-rec").and_then(|h| from_hex(&h)).ok_or("Recupero email non configurato.")?;
    let ci = Aes256Gcm::new_from_slice(&k).map_err(|e| e.to_string())?;
    let enc = std::fs::read(rec_path(s)).map_err(|_| "Recupero email non configurato.".to_string())?;
    let raw = unseal(&ci, &enc).map_err(|_| "Dati recupero corrotti.".to_string())?;
    serde_json::from_slice(&raw).map_err(|e| e.to_string())
}

struct Row {
    id: i64,
    uid: String,
    updated: i64,
    deleted: bool,
    body: Value,
}

/// Cartelle con Sync spento: gli host dentro restano locali (come `local_only`).
const PRIVATE_FOLDER: &str = "grp IN (SELECT name FROM folders WHERE local_only=1 AND deleted=0)";

/// Record solo locali (`local_only`, o host in una cartella privata): non si caricano né si applicano dal bucket.
fn private_uids(c: &Connection, kind: &str) -> rusqlite::Result<HashSet<String>> {
    let sql = if kind == "hosts" { format!("SELECT uid FROM hosts WHERE local_only=1 OR {PRIVATE_FOLDER}") } else { format!("SELECT uid FROM {kind} WHERE local_only=1") };
    c.prepare(&sql)?.query_map([], |r| r.get(0))?.collect()
}

/// Record da rimuovere dal bucket perché diventati locali. Per gli host solo quelli della cartella privata: il flag «Solo su questo dispositivo» non cancella mai nulla.
fn tomb_uids(c: &Connection, kind: &str) -> rusqlite::Result<HashSet<String>> {
    let sql = if kind == "hosts" { format!("SELECT uid FROM hosts WHERE local_only=0 AND deleted=0 AND {PRIVATE_FOLDER}") } else { format!("SELECT uid FROM {kind} WHERE local_only=1") };
    c.prepare(&sql)?.query_map([], |r| r.get(0))?.collect()
}

fn rows(c: &Connection, kind: &str) -> rusqlite::Result<Vec<Row>> {
    // Host con profilo locale: il profilo non viaggia, quindi l'host porta lo user e nessun riferimento (l'altro PC chiede le credenziali).
    let sql = match kind {
        "hosts" => "SELECT uid,updated,deleted,id,json_object('name',name,'host',host,'port',port,
            'user',CASE WHEN (SELECT local_only FROM profiles p WHERE p.id=hosts.profile_id)=1 THEN (SELECT user FROM profiles p WHERE p.id=hosts.profile_id) ELSE user END,
            'grp',grp,'tags',tags,
            'profile_uid',CASE WHEN (SELECT local_only FROM profiles p WHERE p.id=hosts.profile_id)=1 THEN NULL ELSE (SELECT uid FROM profiles p WHERE p.id=hosts.profile_id) END,
            'jump_uid',(SELECT uid FROM hosts j WHERE j.id=hosts.jump_host_id),'agent_forward',agent_forward,'pinned',pinned,'no_ping',no_ping,'tmux',tmux) FROM hosts WHERE local_only=0 AND NOT (grp IN (SELECT name FROM folders WHERE local_only=1 AND deleted=0))",
        "folders" => "SELECT uid,updated,deleted,id,json_object('name',name) FROM folders WHERE local_only=0",
        _ => "SELECT uid,updated,deleted,id,json_object('name',name,'user',user,'command',command) FROM profiles WHERE local_only=0",
    };
    c.prepare(sql)?
        .query_map([], |r| {
            Ok(Row {
                uid: r.get(0)?,
                updated: r.get(1)?,
                deleted: r.get::<_, i64>(2)? != 0,
                id: r.get(3)?,
                body: serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or_default(),
            })
        })?
        .collect()
}

/// Applica un record remoto. Ritorna l'account del keychain da svuotare se il record è stato cancellato.
fn apply(c: &Connection, kind: &str, uid: &str, updated: i64, deleted: bool, b: &Value) -> Result<Option<String>, String> {
    let e = |e: rusqlite::Error| e.to_string();
    if deleted {
        let id: Option<i64> = c.query_row(&format!("SELECT id FROM {kind} WHERE uid=?1"), [uid], |r| r.get(0)).ok();
        if kind == "profiles" {
            // Profilo diventato locale altrove: gli host che lo usavano restano senza profilo, con lo user copiato (poi chiedono la password).
            if let Some(pid) = id {
                let user: String = c.query_row("SELECT user FROM profiles WHERE id=?1", [pid], |r| r.get(0)).unwrap_or_default();
                c.execute("UPDATE hosts SET profile_id=NULL, user=?2 WHERE profile_id=?1", params![pid, user]).map_err(e)?;
            }
        }
        c.execute(&format!("UPDATE {kind} SET deleted=1, updated=?2 WHERE uid=?1"), params![uid, updated]).map_err(e)?;
        let t = match kind { "hosts" => "host", "folders" => "folder", _ => "profile" };
        return Ok(id.map(|id| format!("{t}:{id}")));
    }
    let s = |k: &str| b[k].as_str().unwrap_or_default().to_string();
    if kind == "folders" {
        c.execute(
            "INSERT INTO folders (uid,name,updated,deleted,local_only) VALUES (?1,?2,?3,0,0)
             ON CONFLICT(uid) DO UPDATE SET name=excluded.name,updated=excluded.updated,deleted=0",
            params![uid, s("name"), updated],
        )
        .map_err(e)?;
        return Ok(None);
    }
    if kind == "hosts" {
        let pid: Option<i64> = b["profile_uid"].as_str().and_then(|u| c.query_row("SELECT id FROM profiles WHERE uid=?1 AND deleted=0", [u], |r| r.get(0)).ok());
        let jid: Option<i64> = b["jump_uid"].as_str().and_then(|u| c.query_row("SELECT id FROM hosts WHERE uid=?1", [u], |r| r.get(0)).ok());
        let af = b["agent_forward"].as_i64().unwrap_or(0) != 0 || b["agent_forward"].as_bool().unwrap_or(false);
        c.execute(
            "INSERT INTO hosts (uid,name,host,port,user,grp,tags,key_path,profile_id,jump_host_id,agent_forward,pinned,no_ping,tmux,updated,deleted)
             VALUES (?1,?2,?3,?4,?5,?6,?7,'',?8,?9,?10,?11,?12,?13,?14,0)
             ON CONFLICT(uid) DO UPDATE SET name=excluded.name,host=excluded.host,port=excluded.port,user=excluded.user,
               grp=excluded.grp,tags=excluded.tags,profile_id=excluded.profile_id,jump_host_id=excluded.jump_host_id,
               agent_forward=excluded.agent_forward,pinned=excluded.pinned,no_ping=excluded.no_ping,tmux=excluded.tmux,updated=excluded.updated,deleted=0",
            params![uid, s("name"), s("host"), b["port"].as_i64().unwrap_or(22), s("user"), s("grp"), s("tags"), pid, jid, af as i64,
                b["pinned"].as_i64().unwrap_or(0), b["no_ping"].as_i64().unwrap_or(0), b["tmux"].as_i64().unwrap_or(0), updated],
        )
    } else {
        c.execute(
            "INSERT INTO profiles (uid,name,user,key_path,command,updated,deleted) VALUES (?1,?2,?3,'',?4,?5,0)
             ON CONFLICT(uid) DO UPDATE SET name=excluded.name,user=excluded.user,command=excluded.command,updated=excluded.updated,deleted=0",
            params![uid, s("name"), s("user"), s("command"), updated],
        )
    }
    .map_err(e)?;
    Ok(None)
}

fn acct(kind: &str, id: i64) -> String {
    format!("{}:{id}", match kind { "hosts" => "host", "folders" => "folder", _ => "profile" })
}

/// Segna come modificati i record con una password locale, così il prossimo giro li carica con la password dentro.
fn bump_secrets(c: &Connection) {
    for kind in KINDS {
        let ids: Vec<i64> = c.prepare(&format!("SELECT id FROM {kind} WHERE deleted=0")).and_then(|mut q| q.query_map([], |r| r.get(0))?.collect()).unwrap_or_default();
        for id in ids.into_iter().filter(|id| secret_get(&acct(kind, *id)).is_some_and(|x| !x.is_empty())) {
            let _ = c.execute(&format!("UPDATE {kind} SET updated={} WHERE id=?1", crate::NOW), [id]);
        }
    }
}

/// Salva nel keychain la password arrivata col record remoto (se c'è). Errori ignorati: non devono fermare il sync.
fn pull_secret(c: &Connection, kind: &str, uid: &str, b: &Value) {
    let Some(sec) = b["secret"].as_str().filter(|x| !x.is_empty()) else { return };
    if let Ok(id) = c.query_row(&format!("SELECT id FROM {kind} WHERE uid=?1"), [uid], |r| r.get(0)) {
        let _ = secret_set(&acct(kind, id), sec);
    }
}

// Formato oggetto: nonce(12) | cifrato+tag. La chiave deriva dalla passphrase con il salt condiviso (`salt` nel bucket).
fn derive(pass: &str, salt: &[u8]) -> Result<Aes256Gcm, String> {
    let mut k = [0u8; 32];
    // shortcut: N=2^15 (~100 ms) per non pesare ad ogni tick; alzare se si vuole più resistenza al brute force.
    let p = scrypt::Params::new(15, 8, 1).map_err(|e| e.to_string())?;
    scrypt::scrypt(pass.as_bytes(), salt, &p, &mut k).map_err(|e| e.to_string())?;
    Aes256Gcm::new_from_slice(&k).map_err(|e| e.to_string())
}

fn seal(c: &Aes256Gcm, data: &[u8]) -> Result<Vec<u8>, String> {
    let mut n = [0u8; 12];
    getrandom::fill(&mut n).map_err(|e| e.to_string())?;
    let mut out = n.to_vec();
    out.extend(c.encrypt(&n.into(), data).map_err(|_| "cifratura fallita")?);
    Ok(out)
}

fn unseal(c: &Aes256Gcm, buf: &[u8]) -> Result<Vec<u8>, String> {
    let n: [u8; 12] = buf.get(..12).and_then(|n| n.try_into().ok()).ok_or("oggetto corrotto")?;
    c.decrypt(&n.into(), &buf[12..]).map_err(|_| "AUTH:Passphrase errata o dati corrotti".to_string())
}

fn seal_local(pass: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    let mut salt = [0u8; 16];
    getrandom::fill(&mut salt).map_err(|e| e.to_string())?;
    let ci = derive(pass, &salt)?;
    let mut out = salt.to_vec();
    out.extend(seal(&ci, data)?);
    Ok(out)
}

fn unseal_local(pass: &str, buf: &[u8]) -> Result<Vec<u8>, String> {
    if buf.len() < 28 {
        return Err("dati corrotti".into());
    }
    let (salt, rest) = buf.split_at(16);
    unseal(&derive(pass, salt)?, rest)
}

fn to_hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn from_hex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok()).collect()
}

fn bucket(c: &Cfg) -> Result<Box<Bucket>, S3Error> {
    let region = Region::Custom {
        region: if c.region.is_empty() { DEFAULT_REGION.into() } else { c.region.clone() },
        endpoint: c.endpoint.trim_end_matches('/').to_string(),
    };
    let creds = Credentials::new(Some(&c.access), Some(&c.secret), None, None, None)?;
    let mut b = Bucket::new(&c.bucket, region, creds)?.with_path_style();
    b.set_request_timeout(Some(Duration::from_secs(15)));
    Ok(b)
}

/// "OFFLINE:" = il server non ha risposto (rete); altro = il server ha risposto con un errore.
fn net(e: S3Error) -> String {
    match e {
        S3Error::HttpFailWithBody(c, b) => format!("Server S3 {c}: {}", b.chars().take(200).collect::<String>()),
        S3Error::HttpFail => "Server S3: risposta non valida".into(),
        e => format!("OFFLINE:{e}"),
    }
}

type Versions = Vec<(String, i64, bool)>; // (chiave, updated, deleted)

/// Un giro completo: scarica i record più nuovi, carica quelli locali più nuovi. Ritorna se il DB locale è cambiato.
async fn run(s: &AppState, c: &Cfg) -> Result<bool, String> {
    let b = bucket(c).map_err(net)?;
    let salt = match b.get_object("salt").await {
        Ok(r) => r.to_vec(),
        Err(S3Error::HttpFailWithBody(404, _)) => {
            let mut v = [0u8; 16];
            getrandom::fill(&mut v).map_err(|e| e.to_string())?;
            b.put_object("salt", &v).await.map_err(net)?;
            v.to_vec()
        }
        Err(e) => return Err(net(e)),
    };
    let ci = derive(&c.pass, &salt)?;

    let mut remote: HashMap<&str, HashMap<String, Versions>> = KINDS.iter().map(|k| (*k, HashMap::new())).collect();
    for page in b.list(String::new(), None).await.map_err(net)? {
        for o in page.contents {
            let parsed = o.key.split_once('/').and_then(|(kind, name)| {
                let mut p = name.splitn(3, '_');
                Some((kind, p.next()?.to_string(), p.next()?.parse::<i64>().ok()?, p.next()? == "1"))
            });
            if let Some((kind, uid, upd, del)) = parsed
                && let Some(m) = remote.get_mut(kind)
            {
                m.entry(uid).or_default().push((o.key.clone(), upd, del));
            }
        }
    }

    // Prima volta con le password attive su questo bucket: ricarica i record che ne hanno una.
    let mark = format!("{}/{}", c.endpoint, c.bucket);
    let push = c.sync_pw && secret_get("sync-pw").as_deref() != Some(&mark);
    if push {
        bump_secrets(&s.db.lock().unwrap());
    }
    let mut changed = false;
    for kind in KINDS {
        let local = rows(&s.db.lock().unwrap(), kind).map_err(|e| e.to_string())?;
        let mut rem = remote.remove(kind).unwrap_or_default();
        let private = private_uids(&s.db.lock().unwrap(), kind).map_err(|e| e.to_string())?;
        // Record diventati locali (profilo/cartella con Sync spento, host dentro una cartella così): tombstone nel bucket.
        // Il flag «Solo su questo dispositivo» dell'host non tocca il bucket.
        let tomb = tomb_uids(&s.db.lock().unwrap(), kind).map_err(|e| e.to_string())?;
        for uid in tomb {
            let vs = rem.remove(&uid).unwrap_or_default();
            if vs.iter().all(|v| v.2) {
                continue;
            }
            let ts = vs.iter().map(|v| v.1 + 1).max().unwrap_or(0).max(now_ms());
            b.put_object(&format!("{kind}/{uid}_{ts}_1"), &[]).await.map_err(net)?;
            for (k, ..) in &vs {
                let _ = b.delete_object(k).await;
            }
        }
        let uids: HashSet<String> = local.iter().map(|r| r.uid.clone()).chain(rem.keys().cloned()).filter(|u| !private.contains(u)).collect();
        for uid in uids {
            let l = local.iter().find(|r| r.uid == uid);
            let versions = rem.remove(&uid).unwrap_or_default();
            let best = versions.iter().max_by_key(|v| v.1);
            let (lu, ru) = (l.map(|r| r.updated), best.map(|v| v.1));
            let keep = if ru > lu {
                let (key, upd, del) = best.unwrap();
                let body = if *del {
                    Value::Null
                } else {
                    let raw = b.get_object(key).await.map_err(net)?.to_vec();
                    serde_json::from_slice(&unseal(&ci, &raw)?).map_err(|e| e.to_string())?
                };
                let wipe = apply(&s.db.lock().unwrap(), kind, &uid, *upd, *del, &body)?;
                if let Some(a) = wipe {
                    secret_set(&a, "")?;
                } else if c.sync_pw {
                    pull_secret(&s.db.lock().unwrap(), kind, &uid, &body);
                }
                changed = true;
                Some(key.clone())
            } else if lu > ru {
                let r = l.unwrap();
                let key = format!("{kind}/{}_{}_{}", r.uid, r.updated, r.deleted as u8);
                let mut body = r.body.clone();
                if c.sync_pw && let Some(sec) = secret_get(&acct(kind, r.id)).filter(|x| !x.is_empty()) {
                    body["secret"] = json!(sec);
                }
                let data = if r.deleted { vec![] } else { seal(&ci, &serde_json::to_vec(&body).map_err(|e| e.to_string())?)? };
                b.put_object(&key, &data).await.map_err(net)?;
                Some(key)
            } else {
                best.map(|v| v.0.clone())
            };
            // Versioni superate dello stesso record (anche lasciate da scritture concorrenti).
            for (k, ..) in versions.iter().filter(|v| Some(&v.0) != keep.as_ref()) {
                let _ = b.delete_object(k).await;
            }
        }
    }
    // Marcatore nel keychain: i prossimi giri non ricaricano tutto; se le password si spengono si azzera.
    if push {
        let _ = secret_set("sync-pw", &mark);
    } else if !c.sync_pw {
        let _ = secret_set("sync-pw", "");
    }
    Ok(changed)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn status(app: &AppHandle, state: &str, msg: &str) {
    let _ = app.emit("sync-status", json!({ "state": state, "msg": msg }));
}

/// Un solo task: i giri non si sovrappongono. Si risveglia al timer o a `kick` (modifica locale, salvataggio config).
pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let s = app.state::<AppState>();
        loop {
            let mut wait = MIN_INTERVAL;
            let current = s.sync_cfg.lock().unwrap().clone();
            match current {
                None => status(&app, if cfg_path(&s).exists() { "locked" } else { "off" }, ""),
                Some(c) => {
                    wait = c.interval.max(MIN_INTERVAL);
                    match run(&s, &c).await {
                        Ok(changed) => {
                            status(&app, "ok", "");
                            if changed {
                                let _ = app.emit("sync-changed", ());
                            }
                        }
                        Err(m) => match m.strip_prefix("OFFLINE:") {
                            Some(m) => status(&app, "offline", m),
                            None => status(&app, "error", m.strip_prefix("AUTH:").unwrap_or(&m)),
                        },
                    }
                }
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(wait)) => {}
                _ = s.kick.notified() => {}
            }
        }
    });
}

#[tauri::command]
pub fn sync_state(s: State<AppState>) -> SyncState {
    SyncState {
        configured: cfg_path(&s).exists(),
        unlocked: s.sync_cfg.lock().unwrap().is_some(),
        has_pin: secret_get("sync-pin").is_some(),
    }
}

#[tauri::command]
pub fn sync_get(s: State<AppState>) -> Cfg {
    s.sync_cfg
        .lock()
        .unwrap()
        .clone()
        .unwrap_or(Cfg { interval: 300, region: DEFAULT_REGION.into(), sync_pw: true, ..Default::default() })
}

/// Endpoint vuoto = sync disattivato (cancella la configurazione e il PIN).
#[tauri::command]
pub fn sync_set(s: State<AppState>, cfg: Cfg, master: String, pin: Option<String>) -> Result<(), String> {
    if cfg.endpoint.is_empty() {
        let _ = std::fs::remove_file(cfg_path(&s));
        let _ = std::fs::remove_file(rec_path(&s));
        *s.sync_cfg.lock().unwrap() = None;
        let _ = secret_set("sync", "");
        let _ = secret_set("sync-pin", "");
        let _ = secret_set("sync-rec", "");
    } else {
        if cfg.bucket.is_empty() || cfg.access.is_empty() || cfg.secret.is_empty() || cfg.pass.is_empty() {
            return Err("Servono bucket, access key, secret key e passphrase.".into());
        }
        if master.is_empty() {
            return Err("Serve la Master Password per cifrare la configurazione.".into());
        }
        let cfg = Cfg { interval: cfg.interval.max(MIN_INTERVAL), ..cfg };
        let blob = seal_local(&master, &serde_json::to_vec(&cfg).map_err(|e| e.to_string())?)?;
        std::fs::write(cfg_path(&s), blob).map_err(|e| e.to_string())?;
        save_rec(&s, &cfg)?;
        let _ = secret_set("sync", "");
        if let Some(p) = pin {
            if p.is_empty() {
                secret_set("sync-pin", "")?;
            } else {
                let pblob = seal_local(&p, master.as_bytes())?;
                secret_set("sync-pin", &to_hex(&pblob))?;
            }
        }
        *s.sync_cfg.lock().unwrap() = Some(cfg);
        s.pin_tries.store(0, Ordering::Relaxed);
    }
    s.kick.notify_one();
    Ok(())
}

/// File di export della sola config Sync. Con password il contenuto è cifrato, come i dati nel bucket.
fn make_file(cfg: &Cfg, password: &str) -> Result<String, String> {
    let file = if password.is_empty() {
        json!({ "rudetermi": "sync", "cfg": cfg })
    } else {
        let raw = serde_json::to_vec(cfg).map_err(|e| e.to_string())?;
        json!({ "rudetermi": "sync", "enc": to_hex(&seal_local(password, &raw)?) })
    };
    serde_json::to_string_pretty(&file).map_err(|e| e.to_string())
}

fn open_file(text: &str, password: &str) -> Result<Cfg, String> {
    let f: Value = serde_json::from_str(text).map_err(|_| "File non valido".to_string())?;
    if f["rudetermi"] != "sync" {
        return Err("Non è un export di configurazione Sync".into());
    }
    match f["enc"].as_str() {
        Some(hex) => {
            let raw = from_hex(hex).ok_or("File corrotto")?;
            let plain = unseal_local(password, &raw).map_err(|_| "Password del file errata".to_string())?;
            serde_json::from_slice(&plain).map_err(|e| e.to_string())
        }
        None => serde_json::from_value(f["cfg"].clone()).map_err(|e| e.to_string()),
    }
}

#[tauri::command]
pub fn sync_export(s: State<AppState>, password: String) -> Result<String, String> {
    let cfg = s.sync_cfg.lock().unwrap().clone().ok_or("Sblocca Sync prima di esportare")?;
    make_file(&cfg, &password)
}

/// Master Password e PIN sono di questo PC: si chiedono all'import, non si esportano.
#[tauri::command]
pub fn sync_import(s: State<AppState>, text: String, password: String, master: String, pin: Option<String>) -> Result<(), String> {
    let cfg = open_file(&text, &password)?;
    sync_set(s, cfg, master, pin)
}

#[tauri::command]
pub fn sync_unlock(s: State<AppState>, secret: String, is_pin: bool) -> Result<(), String> {
    let master = if is_pin {
        let raw = secret_get("sync-pin").and_then(|h| from_hex(&h)).ok_or("PIN non impostato")?;
        match unseal_local(&secret, &raw) {
            Ok(m) => String::from_utf8(m).map_err(|_| "PIN corrotto".to_string())?,
            Err(_) => {
                let tries = s.pin_tries.fetch_add(1, Ordering::Relaxed) + 1;
                if tries >= MAX_PIN_TRIES {
                    let _ = secret_set("sync-pin", "");
                    s.pin_tries.store(0, Ordering::Relaxed);
                    return Err("Troppi tentativi errati: PIN rimosso. Usa la Master Password.".into());
                }
                return Err(format!("PIN errato ({tries}/{MAX_PIN_TRIES})"));
            }
        }
    } else {
        secret
    };
    let enc = std::fs::read(cfg_path(&s)).map_err(|e| e.to_string())?;
    let raw = unseal_local(&master, &enc).map_err(|_| "Master Password errata".to_string())?;
    let cfg: Cfg = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
    *s.sync_cfg.lock().unwrap() = Some(cfg);
    s.pin_tries.store(0, Ordering::Relaxed);
    s.kick.notify_one();
    Ok(())
}

async fn send_mail(cfg: &Cfg, subject: &str, body: String) -> Result<(), String> {
    if cfg.smtp_host.trim().is_empty() || cfg.recovery_email.trim().is_empty() {
        return Err("Servono SMTP server e Email di recupero.".into());
    }
    use lettre::{transport::smtp::authentication::Credentials, AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};
    let from_addr = if cfg.smtp_sender_email.trim().is_empty() { &cfg.smtp_user } else { &cfg.smtp_sender_email };
    let from = if cfg.smtp_sender_name.trim().is_empty() {
        from_addr.trim().to_string()
    } else {
        format!("{} <{}>", cfg.smtp_sender_name.trim(), from_addr.trim())
    };
    let msg = Message::builder()
        .from(from.parse().map_err(|e| format!("Mittente SMTP non valido: {e}"))?)
        .to(cfg.recovery_email.trim().parse().map_err(|e| format!("Email non valida: {e}"))?)
        .subject(subject)
        .body(body)
        .map_err(|e| e.to_string())?;
    let host = cfg.smtp_host.trim();
    let mut mailer = match cfg.smtp_tls.as_str() {
        "ssl" => AsyncSmtpTransport::<Tokio1Executor>::relay(host).map_err(|e| e.to_string())?,
        "none" => AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(host),
        _ => AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(host).map_err(|e| e.to_string())?,
    };
    if cfg.smtp_port > 0 {
        mailer = mailer.port(cfg.smtp_port);
    }
    if cfg.smtp_auth {
        mailer = mailer.credentials(Credentials::new(cfg.smtp_user.clone(), cfg.smtp_pass.clone()));
    }
    mailer.build().send(msg).await.map_err(|e| format!("Invio email fallito: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn sync_smtp_test(cfg: Cfg) -> Result<(), String> {
    send_mail(&cfg, "RudeTermi - Test SMTP", "Configurazione SMTP funzionante!".into()).await
}

#[tauri::command]
pub async fn sync_recover_send(s: State<'_, AppState>, email: String) -> Result<(), String> {
    let cfg = load_rec(&s)?;
    if !cfg.recovery_email.trim().eq_ignore_ascii_case(email.trim()) {
        return Err("Email non corrispondente.".into());
    }
    let mut b = [0u8; 4];
    getrandom::fill(&mut b).map_err(|e| e.to_string())?;
    let otp = format!("{:06}", u32::from_le_bytes(b) % 1_000_000);
    *s.recovery.lock().unwrap() = Some((otp.clone(), std::time::Instant::now()));
    send_mail(&cfg, "RudeTermi - Codice di ripristino", format!("Il tuo codice per reimpostare la Master Password è: {otp}\nValido per 10 minuti.")).await
}

#[tauri::command]
pub fn sync_recover_reset(s: State<AppState>, otp: String, new_master: String, new_pin: Option<String>) -> Result<(), String> {
    if new_master.is_empty() {
        return Err("Inserisci la nuova Master Password.".into());
    }
    let valid = {
        let g = s.recovery.lock().unwrap();
        matches!(&*g, Some((code, t)) if code == otp.trim() && t.elapsed() < Duration::from_secs(600))
    };
    if !valid {
        return Err("Codice OTP non valido o scaduto.".into());
    }
    let cfg = load_rec(&s)?;
    let blob = seal_local(&new_master, &serde_json::to_vec(&cfg).map_err(|e| e.to_string())?)?;
    std::fs::write(cfg_path(&s), blob).map_err(|e| e.to_string())?;
    match new_pin.filter(|p| !p.is_empty()) {
        Some(p) => secret_set("sync-pin", &to_hex(&seal_local(&p, new_master.as_bytes())?))?,
        None => secret_set("sync-pin", "")?,
    }
    *s.recovery.lock().unwrap() = None;
    *s.sync_cfg.lock().unwrap() = Some(cfg);
    s.pin_tries.store(0, Ordering::Relaxed);
    s.kick.notify_one();
    Ok(())
}

#[tauri::command]
pub fn sync_now(s: State<AppState>) {
    s.kick.notify_one();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        crate::init_db(&c).unwrap();
        c
    }

    #[test]
    fn local_seal_and_hex_roundtrip() {
        let blob = seal_local("master123", b"segreto").unwrap();
        let hex = to_hex(&blob);
        assert_eq!(unseal_local("master123", &from_hex(&hex).unwrap()).unwrap(), b"segreto");
        assert!(unseal_local("sbagliata", &blob).is_err());
        assert!(from_hex("abc").is_none());
    }

    #[test]
    fn seal_roundtrip_and_wrong_pass() {
        let a = derive("giusta", b"0123456789abcdef").unwrap();
        let blob = seal(&a, b"ciao").unwrap();
        assert_eq!(unseal(&a, &blob).unwrap(), b"ciao");
        assert!(unseal(&derive("sbagliata", b"0123456789abcdef").unwrap(), &blob).unwrap_err().starts_with("AUTH:"));
        assert!(unseal(&a, b"corto").is_err());
    }

    #[test]
    fn export_file_roundtrip() {
        let cfg = Cfg { endpoint: "https://e".into(), bucket: "b".into(), pass: "p".into(), ..Default::default() };
        assert_eq!(open_file(&make_file(&cfg, "").unwrap(), "").unwrap().bucket, "b");
        let enc = make_file(&cfg, "file-pw").unwrap();
        assert!(!enc.contains("https://e"), "con password il file non è in chiaro");
        assert_eq!(open_file(&enc, "file-pw").unwrap().endpoint, "https://e");
        assert!(open_file(&enc, "sbagliata").is_err());
        assert!(open_file(r#"{"x":1}"#, "").is_err());
    }

    /// Due "dispositivi" (DB in memoria) contro un bucket vero. Lancio: `cargo test e2e -- --ignored` con RT_S3_ENDPOINT/BUCKET/ACCESS/SECRET.
    /// Gli id dei record scaricati partono da 9_000_000_001: la cancellazione dei segreti non tocca il keychain reale.
    #[tokio::test]
    #[ignore = "richiede un bucket vero"]
    async fn e2e_bucket() {
        let env = |k: &str| std::env::var(k).unwrap();
        let c = Cfg { endpoint: env("RT_S3_ENDPOINT"), bucket: env("RT_S3_BUCKET"), region: "us-east-1".into(), access: env("RT_S3_ACCESS"), secret: env("RT_S3_SECRET"), pass: "e2e-test".into(), interval: 30, ..Default::default() };
        let dev = || {
            let d = db();
            d.execute("INSERT INTO hosts (id,name,host,port,user,grp,tags,key_path,uid,updated,deleted) VALUES (9000000000,'x','x',1,'','','','','dummy-h',0,1)", []).unwrap();
            d.execute("INSERT INTO profiles (id,name,user,key_path,command,uid,updated,deleted) VALUES (9000000000,'x','','','','dummy-p',0,1)", []).unwrap();
            AppState { db: std::sync::Mutex::new(d), dir: std::env::temp_dir(), sessions: Default::default(), inputs: Default::default(), handles: Default::default(), kick: Default::default(), sync_cfg: Default::default(), pin_tries: Default::default(), recovery: Default::default(), hostkey_waiters: Default::default(), sftp: Default::default(), flows: Default::default() }
        };
        let (a, b) = (dev(), dev());
        let pid = crate::db_save_profile(&a.db.lock().unwrap(), &crate::Profile { id: None, name: "e2e-p".into(), user: "u".into(), key_path: "".into(), command: "".into(), local_only: false }).unwrap();
        let mut h = crate::Host { id: None, name: "e2e-h".into(), host: "h".into(), port: 22, user: "".into(), group: "".into(), tags: "".into(), key_path: "".into(), profile_id: Some(pid), jump_host_id: None, agent_forward: false, ..Default::default() };
        h.id = Some(crate::db_save(&a.db.lock().unwrap(), &h).unwrap());
        let uids: Vec<String> = KINDS.iter().flat_map(|k| rows(&a.db.lock().unwrap(), k).unwrap()).map(|r| r.uid).chain(["dummy-h".into(), "dummy-p".into()]).collect();

        let res = async {
            run(&a, &c).await?;
            assert!(run(&b, &c).await?, "B doveva scaricare");
            let hb = crate::db_list(&b.db.lock().unwrap()).unwrap();
            assert_eq!(hb.len(), 1);
            assert_eq!(hb[0].name, "e2e-h");
            assert!(hb[0].profile_id.is_some());
            assert!(!run(&b, &c).await?, "secondo giro: niente da fare");

            crate::db_save(&a.db.lock().unwrap(), &crate::Host { name: "e2e-h2".into(), ..h.clone() }).unwrap();
            run(&a, &c).await?;
            run(&b, &c).await?;
            assert_eq!(crate::db_list(&b.db.lock().unwrap()).unwrap()[0].name, "e2e-h2");

            a.db.lock().unwrap().execute(&format!("UPDATE hosts SET deleted=1, updated={} WHERE id=?1", crate::NOW), [h.id]).unwrap();
            run(&a, &c).await?;
            run(&b, &c).await?;
            assert!(crate::db_list(&b.db.lock().unwrap()).unwrap().is_empty());
            Ok::<_, String>(())
        }
        .await;

        // Pulizia: via ogni oggetto creato dal test (anche in caso di fallimento).
        let bk = bucket(&c).unwrap();
        for page in bk.list(String::new(), None).await.unwrap() {
            for o in page.contents.iter().filter(|o| uids.iter().any(|u| o.key.contains(u.as_str()))) {
                bk.delete_object(&o.key).await.unwrap();
            }
        }
        res.unwrap();
    }

    #[test]
    fn records_travel_between_devices_and_deletes_propagate() {
        let (a, b) = (db(), db());
        let pid = crate::db_save_profile(&a, &crate::Profile { id: None, name: "p".into(), user: "u".into(), key_path: "/mia/chiave".into(), command: "sudo su".into(), local_only: false }).unwrap();
        crate::db_save(&a, &crate::Host {
            id: None, name: "web".into(), host: "h".into(), port: 2222, user: "".into(), group: "g".into(),
            tags: "t".into(), key_path: "/mia/chiave".into(), profile_id: Some(pid), jump_host_id: None, agent_forward: false,
            ..Default::default()
        })
        .unwrap();
        for kind in KINDS {
            for r in rows(&a, kind).unwrap() {
                apply(&b, kind, &r.uid, r.updated, r.deleted, &r.body).unwrap();
            }
        }
        let (h, p) = (crate::db_list(&b).unwrap(), crate::db_profiles(&b).unwrap());
        assert_eq!((h[0].name.as_str(), h[0].port, h[0].key_path.as_str()), ("web", 2222, "")); // key_path non viaggia
        assert_eq!(h[0].profile_id, p[0].id); // il riferimento al profilo è rimappato sugli id locali di B
        assert_eq!(p[0].command, "sudo su");

        // Cancellazione su A, propagata a B come tombstone.
        a.execute("UPDATE hosts SET deleted=1, updated=updated+1", []).unwrap();
        let r = &rows(&a, "hosts").unwrap()[0];
        let wipe = apply(&b, "hosts", &r.uid, r.updated, r.deleted, &Value::Null).unwrap();
        assert_eq!(wipe, Some(format!("host:{}", h[0].id.unwrap())));
        assert!(crate::db_list(&b).unwrap().is_empty());
    }

    #[test]
    fn local_profile_and_folder_stay_out_of_sync() {
        let a = db();
        let pid = crate::db_save_profile(&a, &crate::Profile { id: None, name: "priv".into(), user: "root".into(), key_path: "".into(), command: "".into(), local_only: true }).unwrap();
        crate::db_save(&a, &crate::Host { id: None, name: "h".into(), host: "h".into(), port: 22, profile_id: Some(pid), ..Default::default() }).unwrap();
        crate::db_save_folder(&a, &crate::Folder { name: "Lavoro".into(), local_only: true }).unwrap();
        crate::db_save(&a, &crate::Host { id: None, name: "p".into(), host: "p".into(), port: 22, group: "Lavoro".into(), ..Default::default() }).unwrap();
        assert!(rows(&a, "profiles").unwrap().is_empty());
        assert!(rows(&a, "folders").unwrap().is_empty());
        // L'host viaggia senza riferimento al profilo locale, con lo user del profilo; quello in cartella locale no.
        let hs = rows(&a, "hosts").unwrap();
        assert_eq!(hs.len(), 1);
        let hb = &hs[0].body;
        assert!(hb["profile_uid"].is_null());
        assert_eq!(hb["user"], "root");
        // Cartella sincronizzata: arriva all'altro dispositivo, con i suoi host.
        crate::db_save_folder(&a, &crate::Folder { name: "Lavoro".into(), local_only: false }).unwrap();
        assert_eq!(rows(&a, "hosts").unwrap().len(), 2);
        let b = db();
        for r in rows(&a, "folders").unwrap() {
            apply(&b, "folders", &r.uid, r.updated, r.deleted, &r.body).unwrap();
        }
        assert_eq!(crate::db_folders(&b).unwrap(), vec![crate::Folder { name: "Lavoro".into(), local_only: false }]);
    }
}
