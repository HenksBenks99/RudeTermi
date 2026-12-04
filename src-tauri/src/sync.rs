//! Sync remoto di host e profili verso un bucket S3/MinIO.
//! Un oggetto cifrato per record: `hosts/<uid>_<updated_ms>_<0|1>`; vince `updated` più recente (last-write-wins).
//! La versione nel nome permette di decidere cosa scaricare con una sola LIST; le cancellazioni sono oggetti vuoti (tombstone).
//! `key_path` e le password non viaggiano mai: restano locali a ogni dispositivo.
use std::{
    collections::{HashMap, HashSet},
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
}

const MIN_INTERVAL: u64 = 30;
const DEFAULT_REGION: &str = "us-east-1";
/// Profili prima degli host: gli host li referenziano.
const KINDS: [&str; 2] = ["profiles", "hosts"];

fn cfg() -> Option<Cfg> {
    serde_json::from_str::<Cfg>(&secret_get("sync")?).ok().filter(|c| !c.endpoint.is_empty())
}

struct Row {
    uid: String,
    updated: i64,
    deleted: bool,
    body: Value,
}

fn rows(c: &Connection, kind: &str) -> rusqlite::Result<Vec<Row>> {
    let sql = if kind == "hosts" {
        "SELECT uid,updated,deleted,json_object('name',name,'host',host,'port',port,'user',user,'grp',grp,'tags',tags,
            'profile_uid',(SELECT uid FROM profiles WHERE id=hosts.profile_id)) FROM hosts"
    } else {
        "SELECT uid,updated,deleted,json_object('name',name,'user',user,'command',command) FROM profiles"
    };
    c.prepare(sql)?
        .query_map([], |r| {
            Ok(Row {
                uid: r.get(0)?,
                updated: r.get(1)?,
                deleted: r.get::<_, i64>(2)? != 0,
                body: serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or_default(),
            })
        })?
        .collect()
}

/// Applica un record remoto. Ritorna l'account del keychain da svuotare se il record è stato cancellato.
fn apply(c: &Connection, kind: &str, uid: &str, updated: i64, deleted: bool, b: &Value) -> Result<Option<String>, String> {
    let e = |e: rusqlite::Error| e.to_string();
    if deleted {
        let id: Option<i64> = c.query_row(&format!("SELECT id FROM {kind} WHERE uid=?1"), [uid], |r| r.get(0)).ok();
        c.execute(&format!("UPDATE {kind} SET deleted=1, updated=?2 WHERE uid=?1"), params![uid, updated]).map_err(e)?;
        let t = if kind == "hosts" { "host" } else { "profile" };
        return Ok(id.map(|id| format!("{t}:{id}")));
    }
    let s = |k: &str| b[k].as_str().unwrap_or_default().to_string();
    if kind == "hosts" {
        let pid: Option<i64> = b["profile_uid"].as_str().and_then(|u| c.query_row("SELECT id FROM profiles WHERE uid=?1", [u], |r| r.get(0)).ok());
        c.execute(
            "INSERT INTO hosts (uid,name,host,port,user,grp,tags,key_path,profile_id,updated,deleted)
             VALUES (?1,?2,?3,?4,?5,?6,?7,'',?8,?9,0)
             ON CONFLICT(uid) DO UPDATE SET name=excluded.name,host=excluded.host,port=excluded.port,user=excluded.user,
               grp=excluded.grp,tags=excluded.tags,profile_id=excluded.profile_id,updated=excluded.updated,deleted=0",
            params![uid, s("name"), s("host"), b["port"].as_i64().unwrap_or(22), s("user"), s("grp"), s("tags"), pid, updated],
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

    let mut changed = false;
    for kind in KINDS {
        let local = rows(&s.db.lock().unwrap(), kind).map_err(|e| e.to_string())?;
        let mut rem = remote.remove(kind).unwrap_or_default();
        let uids: HashSet<String> = local.iter().map(|r| r.uid.clone()).chain(rem.keys().cloned()).collect();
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
                }
                changed = true;
                Some(key.clone())
            } else if lu > ru {
                let r = l.unwrap();
                let key = format!("{kind}/{}_{}_{}", r.uid, r.updated, r.deleted as u8);
                let data = if r.deleted { vec![] } else { seal(&ci, &serde_json::to_vec(&r.body).map_err(|e| e.to_string())?)? };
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
    Ok(changed)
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
            match cfg() {
                None => status(&app, "off", ""),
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
pub fn sync_get() -> Cfg {
    cfg().unwrap_or(Cfg { interval: 300, region: DEFAULT_REGION.into(), ..Default::default() })
}

/// Endpoint vuoto = sync disattivato (cancella la configurazione).
#[tauri::command]
pub fn sync_set(s: State<AppState>, cfg: Cfg) -> Result<(), String> {
    if cfg.endpoint.is_empty() {
        secret_set("sync", "")?;
    } else {
        if cfg.bucket.is_empty() || cfg.access.is_empty() || cfg.secret.is_empty() || cfg.pass.is_empty() {
            return Err("Servono bucket, access key, secret key e passphrase.".into());
        }
        let cfg = Cfg { interval: cfg.interval.max(MIN_INTERVAL), ..cfg };
        secret_set("sync", &serde_json::to_string(&cfg).map_err(|e| e.to_string())?)?;
    }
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
    fn seal_roundtrip_and_wrong_pass() {
        let a = derive("giusta", b"0123456789abcdef").unwrap();
        let blob = seal(&a, b"ciao").unwrap();
        assert_eq!(unseal(&a, &blob).unwrap(), b"ciao");
        assert!(unseal(&derive("sbagliata", b"0123456789abcdef").unwrap(), &blob).unwrap_err().starts_with("AUTH:"));
        assert!(unseal(&a, b"corto").is_err());
    }

    /// Due "dispositivi" (DB in memoria) contro un bucket vero. Lancio: `cargo test e2e -- --ignored` con RT_S3_ENDPOINT/BUCKET/ACCESS/SECRET.
    /// Gli id dei record scaricati partono da 9_000_000_001: la cancellazione dei segreti non tocca il keychain reale.
    #[tokio::test]
    #[ignore = "richiede un bucket vero"]
    async fn e2e_bucket() {
        let env = |k: &str| std::env::var(k).unwrap();
        let c = Cfg { endpoint: env("RT_S3_ENDPOINT"), bucket: env("RT_S3_BUCKET"), region: "us-east-1".into(), access: env("RT_S3_ACCESS"), secret: env("RT_S3_SECRET"), pass: "e2e-test".into(), interval: 30 };
        let dev = || {
            let d = db();
            d.execute("INSERT INTO hosts (id,name,host,port,user,grp,tags,key_path,uid,updated,deleted) VALUES (9000000000,'x','x',1,'','','','','dummy-h',0,1)", []).unwrap();
            d.execute("INSERT INTO profiles (id,name,user,key_path,command,uid,updated,deleted) VALUES (9000000000,'x','','','','dummy-p',0,1)", []).unwrap();
            AppState { db: std::sync::Mutex::new(d), dir: std::env::temp_dir(), sessions: Default::default(), handles: Default::default(), kick: Default::default() }
        };
        let (a, b) = (dev(), dev());
        let pid = crate::db_save_profile(&a.db.lock().unwrap(), &crate::Profile { id: None, name: "e2e-p".into(), user: "u".into(), key_path: "".into(), command: "".into() }).unwrap();
        let mut h = crate::Host { id: None, name: "e2e-h".into(), host: "h".into(), port: 22, user: "".into(), group: "".into(), tags: "".into(), key_path: "".into(), profile_id: Some(pid) };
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
        let pid = crate::db_save_profile(&a, &crate::Profile { id: None, name: "p".into(), user: "u".into(), key_path: "/mia/chiave".into(), command: "sudo su".into() }).unwrap();
        crate::db_save(&a, &crate::Host {
            id: None, name: "web".into(), host: "h".into(), port: 2222, user: "".into(), group: "g".into(),
            tags: "t".into(), key_path: "/mia/chiave".into(), profile_id: Some(pid),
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
}
