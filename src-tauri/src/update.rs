use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::Emitter;

const API: &str = "https://api.github.com/repos/HenksBenks99/RudeTermi/releases/latest";
const DL_PREFIX: &str = "https://github.com/HenksBenks99/RudeTermi/releases/download/";

#[derive(Serialize)]
pub struct UpdateInfo {
    version: String,
    notes: String,
    url: String,
    sha256: String,
}

#[derive(Serialize, Clone)]
struct Progress {
    done: u64,
    total: u64,
}

fn newer(a: &str, b: &str) -> bool {
    let p = |s: &str| s.trim_start_matches('v').split('.').map(|x| x.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    p(a) > p(b)
}

/// Windows scarica l'exe; macOS il .dmg (l'installazione resta manuale).
fn is_package(name: &str) -> bool {
    if cfg!(windows) { name == "RudeTermi.exe" } else { name.ends_with(".dmg") }
}

#[tauri::command]
pub async fn check_update() -> Result<Option<UpdateInfo>, String> {
    let body = reqwest::Client::new()
        .get(API)
        .header("User-Agent", "RudeTermi")
        .header("Accept", "application/vnd.github+json")
        .send().await.map_err(|e| e.to_string())?
        .error_for_status().map_err(|e| e.to_string())?
        .text().await.map_err(|e| e.to_string())?;
    let r: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let tag = r["tag_name"].as_str().unwrap_or_default();
    if !newer(tag, env!("CARGO_PKG_VERSION")) {
        return Ok(None);
    }
    let asset = r["assets"].as_array().and_then(|a| a.iter().find(|x| x["name"].as_str().is_some_and(is_package))).ok_or("Nella release manca il pacchetto per questo sistema")?;
    let url = asset["browser_download_url"].as_str().unwrap_or_default();
    // Niente download da host diversi dalla release del repo.
    if !url.starts_with(DL_PREFIX) {
        return Err("URL di download inatteso: aggiornamento annullato".into());
    }
    let sha256 = asset["digest"].as_str().and_then(|d| d.strip_prefix("sha256:")).ok_or("Hash SHA-256 non pubblicato: aggiornamento annullato")?;
    Ok(Some(UpdateInfo {
        version: tag.trim_start_matches('v').into(),
        notes: r["body"].as_str().unwrap_or_default().into(),
        url: url.into(),
        sha256: sha256.into(),
    }))
}

/// Scarica l'exe nuovo a blocchi (emettendo l'avanzamento), ne verifica l'hash e lo salva accanto all'exe come `.new`.
/// Niente viene sostituito qui: la sostituzione avviene alla chiusura (`swap_in`).
#[tauri::command]
pub async fn download_update(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = app;
        return Err("Su macOS scarica il nuovo .dmg dalla pagina della release".into());
    }
    #[cfg(windows)]
    {
        let info = check_update().await?.ok_or("Nessun aggiornamento disponibile")?;
        let mut resp = reqwest::get(&info.url).await.map_err(|e| e.to_string())?
            .error_for_status().map_err(|e| e.to_string())?;
        let total = resp.content_length().unwrap_or(0);
        let mut bytes: Vec<u8> = Vec::with_capacity(total as usize);
        while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
            bytes.extend_from_slice(&chunk);
            let _ = app.emit("upd-progress", Progress { done: bytes.len() as u64, total });
        }
        let hex: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
        if hex != info.sha256 {
            return Err("Il file scaricato non corrisponde all'hash pubblicato: non installato".into());
        }
        let cur = std::env::current_exe().map_err(|e| format!("percorso dell'app: {e}"))?;
        let new = cur.with_extension("new");
        std::fs::write(&new, &bytes).map_err(|e| format!("scrittura {}: {e}", new.display()))?;
        Ok(())
    }
}

/// Se c'è un exe nuovo pronto (`.new`), lo mette al posto di quello in uso. Windows permette di rinominare un exe in esecuzione.
pub fn swap_in() -> Result<bool, String> {
    let cur = std::env::current_exe().map_err(|e| format!("percorso dell'app: {e}"))?;
    let (new, old) = (cur.with_extension("new"), cur.with_extension("old"));
    if !new.exists() {
        return Ok(false);
    }
    let _ = std::fs::remove_file(&old);
    std::fs::rename(&cur, &old).map_err(|e| format!("rinomina {} -> {}: {e}", cur.display(), old.display()))?;
    if let Err(e) = std::fs::rename(&new, &cur) {
        let _ = std::fs::rename(&old, &cur);
        return Err(format!("sostituzione {} -> {}: {e}", new.display(), cur.display()));
    }
    Ok(true)
}

/// «Chiudi tutto e riavvia»: sostituisce l'exe, avvia quello nuovo e chiude questo.
#[tauri::command]
pub fn apply_update(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = app;
        return Err("Su macOS l'installazione è manuale".into());
    }
    #[cfg(windows)]
    {
        if !swap_in()? {
            return Err("Nessun aggiornamento pronto".into());
        }
        let cur = std::env::current_exe().map_err(|e| format!("percorso dell'app: {e}"))?;
        std::process::Command::new(&cur).spawn().map_err(|e| format!("avvio {}: {e}", cur.display()))?;
        app.exit(0);
        Ok(())
    }
}

/// macOS: apre il .dmg della release nel browser. Accetta solo link della release del repo.
#[tauri::command]
pub fn open_release(url: String) -> Result<(), String> {
    if !url.starts_with(DL_PREFIX) {
        return Err("Link non consentito".into());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(&url).spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = url;
        Err("Apertura del link disponibile solo su macOS".into())
    }
}

/// All'avvio: elimina il vecchio exe lasciato dall'aggiornamento precedente; se è rimasto un exe nuovo pronto
/// (chiusura non avvenuta), lo installa ora.
pub fn cleanup() {
    if let Ok(cur) = std::env::current_exe() {
        let _ = std::fs::remove_file(cur.with_extension("old"));
    }
    let _ = swap_in();
}

#[cfg(test)]
mod tests {
    use super::newer;

    #[test]
    fn versions_compare() {
        assert!(newer("v2.0.0", "1.0.0"));
        assert!(newer("1.0.1", "1.0.0"));
        assert!(!newer("v1.0.0", "1.0.0"));
        assert!(!newer("1.0.0", "2.0.0"));
    }
}
