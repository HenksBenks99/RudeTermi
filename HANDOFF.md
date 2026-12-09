# Handoff RudeTermi (2026-12-09)

Progetto: repo `C:\Users\Riccardo\Desktop\RudeTermi` (Tauri 2 + React 19 + TS + Vite, xterm.js, rusqlite, russh 0.65.4 con ring, keyring v3, reqwest + sha2 per gli aggiornamenti). Client SSH open source (MIT), UI in italiano con termini tecnici in inglese, tema scuro + "Psycho mode" chiaro. Clean-room rispetto a Voltius (non leggerne il sorgente).
Repo GitHub: https://github.com/HenksBenks99/RudeTermi (pubblico), branch `main`, `gh` loggato come HenksBenks99.

Versione attuale: **v1.0.4** (tag `v1.0.4`, layout split con barre e sessioni stabili).

## Preferenze di lavoro
- Risposte all'utente in italiano. Codice con /ponytail ultra.
- Prima di scrivere codice nuovo: round di domande numerate con risposta consigliata (`/mattpocock-skills:grill-me`), poi implementazione.
- Chiudere ogni risposta con cosa è saltato / non verificato e rischi.
- Versioning: ogni commit incrementa la versione (patch). README-only: commit diretto senza bump né release.
- Commit con identità `HenksBenks99 <HenksBenks99@users.noreply.github.com>` (il repo ha come default un'email personale: non usarla). Trailer `Co-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>`.
- Non committare né esporre mai `data/`, `.env`, `src-tauri/dati minio.txt`, credenziali.
- Non aggiornare l'eseguibile sul PC dell'utente da solo: i test di aggiornamento li fa lui dalla release.

## Release: procedura
1. Bump versione in `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` (`tauri-app`), `HANDOFF.md`. Commit + push `main`.
2. **Non creare il tag mentre una build macOS è in corso.** `gh run list -R HenksBenks99/RudeTermi --workflow mac.yml` deve mostrare l'ultima run completata. Il tag `v*` avvia `.github/workflows/mac.yml`.
3. Eseguibile Windows: se `RudeTermi.exe` è aperto dall'utente, la build in `src-tauri\target\release` fallisce (file bloccato). In quel caso compilare in una cartella separata: `CARGO_TARGET_DIR=<cartella> npm run tauri build -- --no-bundle` (circa 3 min, in background). Il PID del processo si controlla con `Get-Process RudeTermi` e il path con `(Get-Process -Id <pid>).Path`.
4. Bozza release: `gh release create vX --draft --target main --title ... --notes ...` (il target deve essere un nome di branch, non uno SHA). Poi `gh release upload vX RudeTermi.exe`.
5. Tag: `git tag -a vX -m ... <sha>` e `git push origin vX` (avvia la build macOS).
6. Pubblicazione Windows: `gh release edit vX --draft=false`. Per la regola "la release più recente deve avere exe e dmg", il dmg arriva dopo. Non ci sono altri vincoli.
7. Dmg: quando la run macOS finisce, `gh run download <id> -R HenksBenks99/RudeTermi -D <cartella>` e `gh release upload vX <dmg>`.
8. Verifica: `gh api repos/HenksBenks99/RudeTermi/releases/latest -q .tag_name`.

## Aggiornamento automatico (src-tauri/src/update.rs)
- Pulsante ⟳ accanto a *Sync ok*: controlla `releases/latest` su GitHub, solo su richiesta.
- Solo Windows: scarica `RudeTermi.exe` dalla release (prefisso URL controllato), verifica SHA-256 con il `digest` pubblicato da GitHub, rinomina l'exe corrente in `.old`, mette il nuovo, lo avvia e chiude. Su macOS il pulsante mostra la versione e il link al dmg.
- Verificato dall'utente con successo il 2026-12-09 (dalla 1.0.2 alla 1.0.3). In 1.0.3 ogni errore dice il passo e il file (`percorso app`, `scrittura`, `rinomina`, `sostituzione`, `avvio`).
- Il bug originale (`os error 2` dalla 1.0.1) non è mai stato riprodotto: la 1.0.3 non ha cambiato la logica, solo i messaggi, e il test è andato a buon fine.

## Stato dell'app
- Host e profili con credenziali nel gestore del sistema (mai nel DB). Wizard nuovo host, menu tasto destro, Ctrl+D chiude tab, riconnessione automatica (10 tentativi, circa 30 s, nuova shell), ↻ sulla tab, zoom Ctrl/Cmd+rotella, comando post-login per profilo, log comandi per tab (ultimi 200, in memoria).
- Split pane annidati, ProxyJump (`direct-tcpip`), agent forwarding, verifica host key al primo accesso (fingerprint SHA-256) con avviso e `Sostituisci chiave`.
- Pallino di stato host (`src/App.tsx`, funzione `dot`): verde = sessione viva (anche con un solo ping KO); giallo = due ping KO di fila con sessione viva, oppure riconnessione in corso; rosso = riconnessione fallita, oppure host irraggiungibile senza sessione; host con controllo ping disattivato = segue solo la sessione. Ping TCP ogni 15 s, timeout 15 s. Keepalive SSH 5 s (`src-tauri/src/lib.rs`, `client::Config`): caduta rilevata in circa 15–20 s.
- Barra info CPU/RAM/disco/rete/uptime per sessione (canale exec ogni 5 s, solo Linux).
- Import/Export: PuTTY (solo Windows), export cifrato con passphrase, CSV host.
- Sync remoto S3/MinIO cifrato (dettagli sotto), recupero Master Password via SMTP (OTP 6 cifre, 10 min), PIN opzionale (5 tentativi), reset completo locale (`app_wipe`).
- Portable su Windows: dati in `data\` accanto all'exe; su macOS in `~/Library/Application Support/dev.rudetermi.app`.

## Sync remoto (src-tauri/src/sync.rs)
- Host e profili, non known_hosts; `key_path` e password host non viaggiano.
- Oggetti `hosts|profiles/<uid>_<updated>_<0|1>` + oggetto `salt`; AES-256-GCM, chiave scrypt(passphrase, salt). Last-write-wins per record; tombstone = flag 1. Ogni save fa `kick` (sync immediato). Eventi `sync-status`, `sync-changed`.
- Test: `cargo test` = 9 passati, 1 `#[ignore]`. `e2e_bucket` contatta il bucket reale: `cargo test e2e -- --ignored` con `RT_S3_ENDPOINT`, `RT_S3_BUCKET`, `RT_S3_ACCESS`, `RT_S3_SECRET`. Sonda separata: `sync-probe/`.
- Debiti: clock sfasato altera il last-write-wins; tombstone mai ripulite; race alla creazione del `salt` se due dispositivi inizializzano insieme; scrypt rifatto a ogni giro (~100 ms); due dispositivi che creano lo stesso host in modo indipendente lo duplicano; cancellazione remota di un profilo usato da un host locale non protetta; blob keychain Windows con limite ~1280 caratteri.
- **Sicurezza:** `src-tauri/dati minio.txt` (locale, non committato) contiene le credenziali ROOT di MinIO in chiaro. Da fare: spostarlo fuori dal progetto, creare una access key dedicata al bucket `rudeterm` e ruotare la password root.

## Mac
- Build: `.github/workflows/mac.yml` (macos-latest, `--target universal-apple-darwin`, artefatto `RudeTermi-macos` con il `.dmg`). Parte con un tag `v*` o a mano (`gh workflow run mac.yml`). Minuti macOS a 10x su repo privato; il repo ora è pubblico.
- App NON firmata né notarizzata: primo avvio tasto destro → Apri, oppure `xattr -dr com.apple.quarantine /Applications/RudeTermi.app`.
- Mai avviata su un Mac: rendering, keychain, sync e barra info (solo Linux) da verificare. Su Mac i dati partono vuoti: configurare Sync con la stessa passphrase; password host e percorsi chiave da reinserire.

## Verifiche
- Verificato: `tsc --noEmit`, `cargo test`, build release Windows, avvio, aggiornamento automatico 1.0.2 → 1.0.3 (dall'utente).
- Non verificato: connessione a un server SSH reale (il README su GitHub, commit `51678d5` di `Henks`, segna "Verificato": non è stato confermato da me, da controllare), verifica visiva completa, sync con un bucket reale da più dispositivi, app macOS su un Mac vero.

## Gotcha
- Chiudere RudeTermi con PowerShell `Stop-Process` (per PID o nome), mai `kill` dalla shell: lascia processi `msedgewebview2` orfani (cartella dati `dev.rudetermi`) che bloccano il riavvio con "La risorsa richiesta è in uso" (0x800700AA) o crash 0xc0000409. Chiudere solo i WebView2 con `dev.rudetermi` nella command line.
- I file sorgente sono LF. Git su Windows può avvisare LF→CRLF: è solo un avviso, nessun `.gitattributes`.
- Protocollo errori connect: "NEEDSECRET", "AUTH:", "HOSTKEY:" sono fatali; gli altri sono errori di rete (retry).

## Debiti noti
- Log comandi ricostruito dai tasti: le password digitate finiscono nel log; niente frecce/Tab/vim.
- La riconnessione apre una nuova shell e non ripristina lo schermo.
- Byte del terminale come array JSON (throughput).
- Menu contestuale può uscire dallo schermo.
- Crate ancora chiamato `tauri-app` (in `Cargo.toml` e `Cargo.lock`).
- Nessun test frontend.
- Analisi Ghidra di Voltius mai iniziata.
- Pallino di stato: nessun test automatico; il comportamento va verificato con un server reale.

## Richieste aperte dell'utente (non ancora implementate)
- Restyling della lista host secondo il design nella cartella "UI reference" (fuori dal repo): da confrontare con il design prima di toccare il codice.
- Menu dei tre puntini sull'host con tutte le azioni disponibili per l'host, coerenti con il programma (lo screenshot è nella stessa cartella UI reference).
- Import/Export nella sezione Sync: esportare la configurazione completa (host e profili) per portarla su un altro computer senza farlo a mano. Richiede una decisione su formato e cifratura (probabilmente l'export cifrato già esistente).

## Prossimi passi possibili
- Test con un server SSH reale e verifica visiva della UI.
- Password portable (decisione sicurezza aperta: keychain vs file cifrato con Master Password).
- Zip di distribuzione o installer NSIS.
- Rinomina del crate.
- Firma Apple (99 $/anno + secret GitHub) per il dmg.

## Skill suggerite
- mattpocock-skills:grill-me (decisioni), ponytail:ponytail (ultra), mattpocock-skills:diagnosing-bugs (crash all'avvio), ponytail:ponytail-debt (elenco shortcut).
