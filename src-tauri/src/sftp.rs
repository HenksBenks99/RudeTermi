//! SFTP sul canale della stessa connessione SSH del terminale (`handles`, indicizzato dal cid).
use super::AppState;
use russh_sftp::client::SftpSession;
use serde::Serialize;
use std::{collections::{HashMap, HashSet}, path::{Path, PathBuf}, sync::{atomic::{AtomicU64, Ordering}, Arc, Mutex}};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

static NEXT_FID: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub struct Store {
    conns: tokio::sync::Mutex<HashMap<u64, Arc<SftpSession>>>,
    // Connessioni SSH dedicate (SFTP senza terminale), per sid della scheda: vanno tenute vive finché c'è il pannello.
    own: tokio::sync::Mutex<HashMap<u64, Arc<russh::client::Handle<super::Client>>>>,
    cancel: Mutex<HashSet<u64>>,
}

#[derive(Serialize)]
pub struct Entry { name: String, dir: bool, size: u64, mtime: u64 }

#[derive(Serialize)]
pub struct Item { rel: String, dir: bool, size: u64 }

fn es<E: std::fmt::Display>(e: E) -> String { e.to_string() }

/// Unisce due pezzi di percorso con '/' (remoto) senza doppi slash.
fn rj(a: &str, b: &str) -> String {
    if a.is_empty() { b.into() } else if a.ends_with('/') { format!("{a}{b}") } else { format!("{a}/{b}") }
}

/// Percorso locale da base + rel (rel usa '/', il separatore si adatta all'OS).
fn local_join(base: &str, rel: &str) -> PathBuf {
    rel.split('/').filter(|c| !c.is_empty()).fold(PathBuf::from(base), |p, c| p.join(c))
}

async fn sess(s: &AppState, fid: u64) -> Result<Arc<SftpSession>, String> {
    s.sftp.conns.lock().await.get(&fid).cloned().ok_or_else(|| "Connessione SFTP chiusa".into())
}

async fn subsystem(h: &russh::client::Handle<super::Client>) -> Result<Arc<SftpSession>, String> {
    let ch = h.channel_open_session().await.map_err(es)?;
    ch.request_subsystem(true, "sftp").await.map_err(es)?;
    Ok(Arc::new(SftpSession::new(ch.into_stream()).await.map_err(es)?))
}

#[tauri::command]
pub async fn sftp_open(s: State<'_, AppState>, sid: u64) -> Result<u64, String> {
    let h = s.handles.lock().await.get(&sid).cloned().ok_or("Sessione chiusa")?;
    let sf = subsystem(&h).await?;
    let fid = NEXT_FID.fetch_add(1, Ordering::Relaxed);
    s.sftp.conns.lock().await.insert(fid, sf);
    Ok(fid)
}

/// SFTP senza terminale: apre una connessione SSH dedicata, come fa il terminale.
#[tauri::command]
pub async fn sftp_connect(app: AppHandle, s: State<'_, AppState>, sid: u64, host: super::Host, secret: Option<String>) -> Result<u64, String> {
    let (user, key_path, _, _, used) = super::resolve_creds(&s, &host, secret)?;
    let h = Arc::new(super::connect_session(&app, &s, &host, &user, &key_path, used).await?);
    let sf = subsystem(&h).await?;
    let fid = NEXT_FID.fetch_add(1, Ordering::Relaxed);
    s.sftp.conns.lock().await.insert(fid, sf);
    s.sftp.own.lock().await.insert(sid, h);
    Ok(fid)
}

#[tauri::command]
pub async fn sftp_close(s: State<'_, AppState>, fid: u64, sid: u64) -> Result<(), String> {
    s.sftp.conns.lock().await.remove(&fid);
    s.sftp.own.lock().await.remove(&sid);
    Ok(())
}

/// Statistiche dell'host per uno SFTP standalone (connessione dedicata, senza terminale).
#[tauri::command]
pub async fn sftp_stats(s: State<'_, AppState>, sid: u64) -> Result<super::Stats, String> {
    let h = s.sftp.own.lock().await.get(&sid).cloned().ok_or("Sessione chiusa")?;
    super::stats_of(&h).await
}

/// Elimina file e cartelle (ricorsivo) sull'host. I link simbolici si rimuovono senza seguirli.
#[tauri::command]
pub async fn sftp_delete(s: State<'_, AppState>, fid: u64, paths: Vec<String>) -> Result<(), String> {
    let sf = sess(&s, fid).await?;
    for root in paths {
        // Ogni cartella compare prima del suo contenuto: cancellando in ordine inverso i figli vanno prima.
        let mut order: Vec<(String, bool)> = Vec::new();
        let mut stack = vec![root];
        while let Some(p) = stack.pop() {
            let dir = sf.symlink_metadata(&p).await.map_err(es)?.is_dir();
            order.push((p.clone(), dir));
            if dir {
                for d in sf.read_dir(&p).await.map_err(es)? {
                    let n = d.file_name();
                    if !matches!(n.as_str(), "." | "..") { stack.push(rj(&p, &n)); }
                }
            }
        }
        for (p, dir) in order.iter().rev() {
            if *dir { sf.remove_dir(p).await.map_err(es)?; } else { sf.remove_file(p).await.map_err(es)?; }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_home(s: State<'_, AppState>, fid: u64) -> Result<String, String> {
    sess(&s, fid).await?.canonicalize(".").await.map_err(es)
}

#[tauri::command]
pub async fn sftp_list(s: State<'_, AppState>, fid: u64, path: String) -> Result<Vec<Entry>, String> {
    let sf = sess(&s, fid).await?;
    let v = sf.read_dir(path).await.map_err(es)?
        .filter(|d| !matches!(d.file_name().as_str(), "." | ".."))
        .map(|d| {
            let m = d.metadata();
            Entry { name: d.file_name(), dir: d.file_type().is_dir(), size: m.size.unwrap_or(0), mtime: m.mtime.unwrap_or(0) as u64 }
        })
        .collect();
    Ok(v)
}

/// Contenuto ricorsivo di una cartella remota; `rel` è relativo a `path`. Il genitore precede sempre i figli.
#[tauri::command]
pub async fn sftp_tree(s: State<'_, AppState>, fid: u64, path: String) -> Result<Vec<Item>, String> {
    let sf = sess(&s, fid).await?;
    let mut out = Vec::new();
    let mut stack = vec![String::new()];
    while let Some(rel) = stack.pop() {
        let dir = if rel.is_empty() { path.clone() } else { rj(&path, &rel) };
        for d in sf.read_dir(dir).await.map_err(es)? {
            let name = d.file_name();
            if matches!(name.as_str(), "." | "..") { continue; }
            let r = rj(&rel, &name);
            let dir = d.file_type().is_dir();
            if dir { stack.push(r.clone()); }
            out.push(Item { size: d.metadata().size.unwrap_or(0), rel: r, dir });
        }
    }
    Ok(out)
}

fn walk(dir: &Path, rel: &str, out: &mut Vec<Item>) -> Result<(), String> {
    for e in std::fs::read_dir(dir).map_err(es)? {
        let e = e.map_err(es)?;
        let ft = e.file_type().map_err(es)?;
        // Link simbolici non seguiti: evita cicli e copie fuori dalla cartella scelta.
        if ft.is_symlink() { continue; }
        let r = rj(rel, &e.file_name().to_string_lossy());
        let dir = ft.is_dir();
        out.push(Item { size: if dir { 0 } else { e.metadata().map_err(es)?.len() }, rel: r.clone(), dir });
        if dir { walk(&e.path(), &r, out)?; }
    }
    Ok(())
}

/// Contenuto ricorsivo di `base/rel`, con percorsi relativi a quella cartella (come `sftp_tree`).
#[tauri::command]
pub fn local_tree(base: String, rel: String) -> Result<Vec<Item>, String> {
    let mut out = Vec::new();
    walk(&local_join(&base, &rel), "", &mut out)?;
    Ok(out)
}

/// Dice se un percorso locale (file trascinato nella finestra) è una cartella.
#[tauri::command]
pub fn local_stat(path: String) -> Result<Item, String> {
    let m = std::fs::metadata(&path).map_err(es)?;
    Ok(Item { rel: String::new(), dir: m.is_dir(), size: if m.is_dir() { 0 } else { m.len() } })
}

/// Esiste già la destinazione? Per i conflitti: `down` guarda il PC, altrimenti l'host.
#[tauri::command]
pub async fn path_exists(s: State<'_, AppState>, fid: u64, down: bool, rbase: String, base: String, rel: String) -> Result<bool, String> {
    if down { return Ok(local_join(&base, &rel).exists()); }
    Ok(sess(&s, fid).await?.metadata(rj(&rbase, &rel)).await.is_ok())
}

async fn copy<R, W>(app: &AppHandle, s: &AppState, tid: u64, mut r: R, mut w: W, total: u64) -> Result<(), String>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buf = vec![0u8; 64 * 1024];
    let (mut done, mut last) = (0u64, 0u64);
    loop {
        if s.sftp.cancel.lock().unwrap().contains(&tid) { return Err("Annullato".into()); }
        let n = r.read(&mut buf).await.map_err(es)?;
        if n == 0 { break; }
        w.write_all(&buf[..n]).await.map_err(es)?;
        done += n as u64;
        if done - last >= 1 << 20 {
            last = done;
            let _ = app.emit("sftp-progress", (tid, done, total));
        }
    }
    w.shutdown().await.map_err(es)?;
    let _ = app.emit("sftp-progress", (tid, done, total));
    Ok(())
}

async fn transfer(app: &AppHandle, s: &AppState, sf: &SftpSession, tid: u64, down: bool, remote: &str, local: &Path, dir: bool) -> Result<(), String> {
    if dir {
        return if down {
            std::fs::create_dir_all(local).map_err(es)
        } else if sf.metadata(remote).await.is_ok() {
            Ok(())
        } else {
            sf.create_dir(remote).await.map_err(es)
        };
    }
    if down {
        if let Some(p) = local.parent() { std::fs::create_dir_all(p).map_err(es)?; }
        let total = sf.metadata(remote).await.map_err(es)?.size.unwrap_or(0);
        let r = sf.open(remote).await.map_err(es)?;
        let w = tokio::fs::File::create(local).await.map_err(es)?;
        let res = copy(app, s, tid, r, w, total).await;
        // File parziale rimosso se il trasferimento fallisce o viene annullato.
        if res.is_err() { let _ = std::fs::remove_file(local); }
        res
    } else {
        let total = std::fs::metadata(local).map_err(es)?.len();
        let r = tokio::fs::File::open(local).await.map_err(es)?;
        let w = sf.create(remote).await.map_err(es)?;
        let res = copy(app, s, tid, r, w, total).await;
        if res.is_err() { let _ = sf.remove_file(remote).await; }
        res
    }
}

/// Un elemento della coda: file o cartella (solo creazione), in un verso. `rel` è relativo a `rbase` (remoto) e `base` (locale).
#[tauri::command]
pub async fn sftp_transfer(app: AppHandle, s: State<'_, AppState>, fid: u64, tid: u64, down: bool, rbase: String, base: String, rel: String, dir: bool) -> Result<(), String> {
    let sf = sess(&s, fid).await?;
    let res = transfer(&app, &s, &sf, tid, down, &rj(&rbase, &rel), &local_join(&base, &rel), dir).await;
    s.sftp.cancel.lock().unwrap().remove(&tid);
    res
}

#[tauri::command]
pub fn sftp_cancel(s: State<'_, AppState>, tid: u64) {
    s.sftp.cancel.lock().unwrap().insert(tid);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_and_local_paths() {
        assert_eq!(rj("", "a"), "a");
        assert_eq!(rj("/x", "a"), "/x/a");
        assert_eq!(rj("/x/", "a"), "/x/a");
        assert_eq!(local_join("base", "d/f.txt"), Path::new("base").join("d").join("f.txt"));
    }

    #[test]
    fn local_tree_is_relative_and_parent_first() {
        let root = std::env::temp_dir().join(format!("rt-sftp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        std::fs::write(root.join("a/b/f.txt"), b"hi").unwrap();
        let t = local_tree(root.to_string_lossy().into_owned(), "a".into()).unwrap();
        let rels: Vec<&str> = t.iter().map(|i| i.rel.as_str()).collect();
        assert_eq!(rels, ["b", "b/f.txt"]);
        assert_eq!(t[1].size, 2);
        let _ = std::fs::remove_dir_all(&root);
    }
}
