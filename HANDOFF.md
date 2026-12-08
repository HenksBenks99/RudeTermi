# Handoff RudeTermi (2026-12-04)

Progetto: cartella del repo (Tauri 2 + React 19 + TS + Vite, xterm.js, rusqlite, russh 0.65.4 con ring, keyring v3). Client SSH open source (MIT), UI in italiano con termini tecnici in inglese, tema scuro + "Psycho mode" chiaro. Clean-room rispetto a Voltius (non leggerne il sorgente). Versione v1.0.2.
Risposte all'utente in italiano. Codice con /ponytail ultra; prima di scrivere codice avvisare l'utente (round /mattpocock-skills:grill-me con domande numerate e risposta consigliata). Chiudere ogni risposta con cosa è saltato/non verificato e rischi.

## Stato
Funzionante (verificato solo con tsc, cargo test = 3 test, build release, avvio): host/profili con keychain, wizard nuovo host, menu tasto destro, Ctrl+D chiude tab, riconnessione 30 s, ↻, zoom Ctrl+rotella, comando post-login per profilo, pallino stato host (TCP connect, timeout 15 s, ogni 15 s, ms accanto), barra info CPU/RAM/uptime (canale exec ogni 5 s, solo Linux), finestra Log ultimi 200 comandi per tab (in memoria).
Mai provato con un vero server SSH né con la finestra visibile (rendering UI non visto).
Codice: src-tauri/src/lib.rs (backend), src/App.tsx, src/App.css. Exe: src-tauri/target/release/RudeTermi.exe (build: `npm run tauri build -- --no-bundle`, ~4 min, lanciarla in background). DB e known_hosts: %APPDATA%\dev.rudetermi.app\.

## Fatto dopo il primo handoff (2026-12-08)
- **Gruppo a tendina**: componente `GroupSelect` in `src/App.tsx` usato sia nel wizard `Nuovo host` che in `Dettagli host` (gruppi esistenti + `+ Nuovo gruppo…` inline).
- **Master Password + PIN per Sync** (`src-tauri/src/sync.rs`, `src/App.tsx`, `src/App.css`):
  - Configurazione Sync cifrata localmente in `data/sync.enc` (AES-256-GCM + scrypt) con Master Password (rimosso il salvataggio in chiaro nel keychain).
  - PIN rapido opzionale salvato cifrato nel keychain (`sync-pin`), max 5 tentativi poi rimosso con fallback alla Master Password.
  - Schermata di sblocco opaca all'avvio (`modal opaque`); `Annulla` chiude l'app (`app_exit`).
- **Recupero Master Password via SMTP + Reset completo** (`src-tauri/src/sync.rs`, `src-tauri/src/lib.rs`, `src-tauri/Cargo.toml`):
  - Aggiunta dipendenza `lettre` (rustls). Configurazione SMTP completa in Sync (abilita, server, TLS/SSL/nessuna, porta, sender name/email, auth user/pass, `Test SMTP` prima del salvataggio).
  - `sync.rec` + chiave `sync-rec` nel keychain per inviare OTP a 6 cifre (10 min) e reimpostare Master Password/PIN; fallback `app_wipe` per reset completo locale.
- **Split Pane, ProxyJump, Agent Forwarding e HostKey TOFU** (`src-tauri/src/lib.rs`, `src-tauri/src/sync.rs`, `src/App.tsx`, `src/App.css`):
  - Workspace indipendenti per ogni tab + albero di split annidato (`◫`/`⊟`/`×`) con selettore host nel nuovo riquadro.
  - Campi `jump_host_id` (ProxyJump via `direct-tcpip`) e `agent_forward` su `Host` (DB + Sync).
  - Modale `hostkey-ask` / `hostkey_reply` con fingerprint SHA-256 alla prima connessione e avviso rosso + `Sostituisci chiave` se la chiave cambia.
- **Stato build**: `tsc --noEmit`, `vite build` e `cargo test` (6 passati, 1 `#[ignore]`) ok; ultima build `RudeTermi.exe` compilata ma bloccata in rinomina perché `RudeTermi.exe` era aperto.

## Fatto dopo il primo handoff
- Portable: dati in `data\` accanto all'exe (rudetermi.db, known_hosts, webview via WEBVIEW2_USER_DATA_FOLDER); al primo avvio copia db/known_hosts da %APPDATA%\dev.rudetermi.app (migrazione non provata). Codice: `data_dir()` e `run()` in src-tauri/src/lib.rs. Provato: avvio da cartella vuota crea data\. Limiti: password restano nel Credential Manager (non portable; alternativa = file cifrato con master password, decisione sicurezza aperta), dati in chiaro, exe in cartella non scrivibile fallisce, serve WebView2.
- ↻ sulla tab: `term.reset()` + azzera buffer comando (src/App.tsx, effetto su tab.rc). La riconnessione automatica dopo caduta NON pulisce lo schermo (voluto, da chiedere se estendere). Non provato con SSH reale.

## Sync remoto (MinIO/S3) — 2026-12-04
- Cosa: host e profili (non known_hosts; `key_path` e password host NON viaggiano, restano per dispositivo). Codice: src-tauri/src/sync.rs, vista "Sync" in src/App.tsx. Config (endpoint, bucket, regione, access/secret key, passphrase, intervallo ≥30 s, default 300) in UN'unica voce keychain "sync" (JSON).
- Modello: colonne `uid` (globale), `updated` (ms), `deleted` (soft delete) su hosts e profiles (migrazione in `init_db`). Oggetti `hosts|profiles/<uid>_<updated>_<0|1>` + oggetto `salt`; contenuto AES-256-GCM, chiave scrypt(passphrase, salt). Last-write-wins per record; tombstone = oggetto con flag 1. Ogni save/delete fa `kick` (sync immediato); un solo task con timer. Eventi: `sync-status` {off|ok|offline|error}, `sync-changed`. Offline = "Sync remoto offline fino alla riconnessione", al ritorno pull+merge+push.
- Test: `cargo test` (6 test, 1 `#[ignore]`). Il test `e2e_bucket` usa un bucket vero: `cargo test e2e -- --ignored` con RT_S3_ENDPOINT/BUCKET/ACCESS/SECRET (passato contro il bucket reale; ripulisce i suoi oggetti). Sonda separata: sync-probe/ (`node server.mjs`).
- Debiti: clock sfasato tra dispositivi altera il last-write-wins; tombstone mai ripulite; race alla creazione del `salt` se due dispositivi inizializzano insieme; scrypt rifatto a ogni giro (~100 ms); chiave-based host arriva su un PC nuovo con key_path vuoto (appare come login a password); password host da reinserire per dispositivo; due dispositivi che creano lo stesso host in modo indipendente lo duplicano; cancellazione remota di un profilo usato da un host locale non protetta; blob keychain Windows con limite ~1280 caratteri; UI mai vista a finestra, sync mai provato dall'app con la UI.
- Sicurezza: src-tauri/dati minio.txt contiene le credenziali ROOT di MinIO in chiaro → spostarlo fuori dal progetto e usare una access key dedicata limitata al bucket `rudeterm`.

## Mac — 2026-12-04
- Repo privato: https://github.com/HenksBenks99/RudeTermi (branch main, remote origin, `gh` loggato come HenksBenks99). `.gitignore` esclude `**/dati minio.txt`, `data/`, `dist`, `target`.
- Build Mac: `.github/workflows/mac.yml` (macos-latest, `--target universal-apple-darwin`, artefatto `RudeTermi-macos` con il .dmg). Parte a mano (`gh workflow run mac.yml`) o con un tag `v*`. Prima build riuscita (run 47406537825, ~15+ min con coda runner). Scarico: GitHub → Actions → run → Artifacts, oppure `gh run download <id> -R HenksBenks99/RudeTermi`. Repo privato: i minuti macOS contano 10x, non lanciarla a ogni push.
- Codice: su non-Windows `data_dir()` usa `app_data_dir()` (~/Library/Application Support/dev.rudetermi.app), niente portable; `WEBVIEW2_USER_DATA_FOLDER` solo `#[cfg(windows)]`; zoom con Ctrl **o Cmd** + rotella. Keychain: feature `apple-native` già in Cargo.toml.
- App NON firmata né notarizzata: primo avvio tasto destro → Apri, oppure `xattr -dr com.apple.quarantine /Applications/RudeTermi.app`. Firma = Apple Developer Program (99 $/anno) + certificati nei secret GitHub (non fatto).
- MAI avviata su un Mac: rendering, keychain, sync e barra info (solo server Linux) da verificare. Sul Mac i dati partono vuoti: configurare Sync con la stessa passphrase; password host e percorsi chiave da reinserire.
- Da fare: raccogliere i difetti trovati sul Mac; access key MinIO dedicata al bucket + ruotare la password root (era in `dati minio.txt`); eventuale build solo Apple Silicon se la universale è lenta; CRLF/LF: git avvisa che converte LF→CRLF su Windows (nessun `.gitattributes`).

## Prossimi passi possibili
Zip di distribuzione (exe + istruzioni) o bundle NSIS; password portable; ProxyJump/agent forwarding; dialog fingerprint host key; test con un vero server SSH e verifica visiva UI; analisi Ghidra clean-room; rinomina crate.

## Gotcha
- Smoke test: NON usare `kill` dalla shell: lascia processi msedgewebview2 orfani (cartella dati dev.rudetermi) che bloccano il riavvio con "La risorsa richiesta è in uso" (0x800700AA) / crash 0xc0000409. Chiudere con PowerShell Stop-Process su RudeTermi e sui msedgewebview2 con 'dev.rudetermi' nella command line (non toccare altri WebView2).
- lib.rs, sync.rs, App.tsx e App.css sono LF (verificato 2026-12-04; il vecchio avviso CRLF non vale più); i file contengono stringhe con `\r\n`/`\x1b` letterali (usare Edit o chr(92)). tauri.conf.json senza BOM.
- Protocollo errori connect: "NEEDSECRET", "AUTH:", "HOSTKEY:" fatali; altri = rete (retry).

## Debiti noti
Pallino resta verde in sessione anche se il ping fallisce; log comandi ricostruito dai tasti (password finiscono nel log, niente frecce/Tab/vim); TOFU senza dialog fingerprint; ProxyJump e agent forwarding assenti; riconnessione apre nuova shell; byte come array JSON; menu contestuale può uscire dallo schermo; crate ancora `tauri-app`; analisi Ghidra di Voltius mai iniziata; nessun test frontend.

## Skill suggerite
- mattpocock-skills:grill-me (decisioni portable), ponytail:ponytail (ultra), mattpocock-skills:diagnosing-bugs (se crash all'avvio), ponytail:ponytail-debt (elenco shortcut).
