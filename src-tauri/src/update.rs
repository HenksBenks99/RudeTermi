use serde::Serialize;
use sha2::{Digest, Sha256};

const API: &str = "https://api.github.com/repos/HenksBenks99/RudeTermi/releases/latest";
const DL_PREFIX: &str = "https://github.com/HenksBenks99/RudeTermi/releases/download/";

#[derive(Serialize)]
pub struct UpdateInfo {
    version: String,
    notes: String,
    url: String,
    sha256: String,
}

fn newer(a: &str, b: &str) -> bool {
    let p = |s: &str| s.trim_start_matches('v').split('.').map(|x| x.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    p(a) > p(b)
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
    let asset = r["assets"].as_array().and_then(|a| a.iter().find(|x| x["name"] == "RudeTermi.exe")).ok_or("Nella release manca RudeTermi.exe")?;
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

/// Scarica la release, verifica l'hash, sostituisce l'exe e riavvia. Non tocca i dati in %APPDATA%.
#[tauri::command]
pub async fn install_update(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = app;
        return Err("Su macOS scarica il nuovo .dmg dalla pagina della release".into());
    }
    #[cfg(windows)]
    {
        let info = check_update().await?.ok_or("Nessun aggiornamento disponibile")?;
        let bytes = reqwest::get(&info.url).await.map_err(|e| e.to_string())?
            .error_for_status().map_err(|e| e.to_string())?
            .bytes().await.map_err(|e| e.to_string())?;
        let hex: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
        if hex != info.sha256 {
            return Err("Il file scaricato non corrisponde all'hash pubblicato: non installato".into());
        }
        let cur = std::env::current_exe().map_err(|e| format!("percorso dell'app: {e}"))?;
        let (new, old) = (cur.with_extension("new"), cur.with_extension("old"));
        std::fs::write(&new, &bytes).map_err(|e| format!("scrittura {}: {e}", new.display()))?;
        let _ = std::fs::remove_file(&old);
        // Windows non sovrascrive un exe in esecuzione, ma lo può rinominare.
        std::fs::rename(&cur, &old).map_err(|e| format!("rinomina {} -> {}: {e}", cur.display(), old.display()))?;
        if let Err(e) = std::fs::rename(&new, &cur) {
            let _ = std::fs::rename(&old, &cur);
            return Err(format!("sostituzione {} -> {}: {e}", new.display(), cur.display()));
        }
        std::process::Command::new(&cur).spawn().map_err(|e| format!("avvio {}: {e}", cur.display()))?;
        app.exit(0);
        Ok(())
    }
}

/// All'avvio: elimina il vecchio exe lasciato dall'aggiornamento precedente.
pub fn cleanup() {
    if let Ok(cur) = std::env::current_exe() {
        let _ = std::fs::remove_file(cur.with_extension("old"));
        let _ = std::fs::remove_file(cur.with_extension("new"));
    }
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
