# Handoff RudeTermi (aggiornato 2026-12-12)

## FLUSSO OBBLIGATORIO (dal 2026-12-12)
Ogni modifica al codice segue sempre questo ordine, senza eccezioni:
1. Implementazione nel repo di lavoro (`C:\Users\Riccardo\Desktop\RudeTermi`), senza commit.
2. **Beta locale**, a ogni modifica, in quest'ordine:
   - chiudere `RudeTermi.exe` se è aperto (`Get-Process RudeTermi` poi `Stop-Process -Id`), e chiudere i WebView2 `dev.rudetermi` orfani (vedi Gotcha);
   - **Scratchpad vecchi**: prima di una beta eliminare le cartelle `scratchpad` delle sessioni precedenti (`...\Temp\claude\s\<sessione>\scratchpad`), tranne quella della sessione corrente e quella che contiene l'exe che l'utente sta testando (per quest'ultima chiedere prima di chiudere l'exe). Richiesta esplicita dell'utente: non devono accumularsi. Eliminazione fatta il 2026-12-12 (24 cartelle).
   - Cartella della beta: nella sessione corrente, `...\scratchpad\RudeTermi-beta<N>` (copia senza `.git`, `target`, `data`, `graphify-out`, `BUG`, `.claude`, `src-tauri/dati minio.txt`). Copia da PowerShell (`Copy-Item` per voce, senza `robocopy` con percorsi in stile barra: l'ultima volta ha copiato 0 file).
   - `CARGO_TARGET_DIR=<cartella beta>\target npm run tauri build -- --no-bundle` (circa 3–4 min). Exe: `<cartella beta>\target\release\RudeTermi.exe`. Log: `<scratchpad>\RudeTermi-beta<N>-build.log`.
   - **Sonda di fine build**: lanciare in background un comando che aspetta la riga `BUILD_EXIT` nel log e poi controlla che l'exe esista. Quando finisce avvisa da sola: non serve interrogare la build. Il "completed" del wrapper non significa che la build sia finita: controllare il log.
   - a build finita, **aprire in Esplora risorse la cartella che contiene l'exe** (`<cartella beta>\target\release`), così l'utente lo trova subito (richiesta esplicita dell'utente, valida per ogni beta).
3. L'utente prova la beta a mano e dà l'ok. Finché non dà l'ok: nessun commit, nessun tag, nessuna release.
4. Solo dopo l'ok: commit su `main`, bump versione (regola sopra), push, tag `vX` (avvia la build macOS `mac.yml`), release con `RudeTermi.exe`, dmg quando la run macOS finisce (vedi procedura release).

## Finestre interne e notifiche (committate e pubblicate in 1.0.18)
- Nessun `confirm`/`alert` nativo in `src/App.tsx` e `src/Sftp.tsx`. Al loro posto: `askBox` (conferma, Annulla + pulsante) e `notify` (solo OK), modal interno `dlg` nello stile di "aggiorna versione".
- Causa del bug "Elimina host dalla griglia": la conferma nativa compariva come finestra separata dal WebView; ora la conferma è interna e l'eliminazione parte solo dal pulsante.
- SFTP: la conferma di cancellazione sull'host è un pannello interno (`.sftp-ask`). I selettori di file/cartella restano quelli di sistema (scelta dell'utente).
- Beta usata per il test del 2026-12-12 (menu sessioni + finestre interne): `...\Temp\claude\s\030003766887\scratchpad\RudeTermi-beta2\target\release\RudeTermi.exe`. Il menu è descritto più sotto, in «Menu sessioni aperte».
- Beta precedente (solo finestre interne): `...\Temp\claude\s\569530807744\scratchpad\RudeTermi-beta`. Il suo exe era ancora aperto durante la build della nuova: da chiudere solo su richiesta dell'utente.

## Menu sessioni aperte (committato in 1.0.18, testato dall'utente sulla beta2)
- Tasto destro su ogni riga sotto «Sessioni aperte» (`src/App.tsx`, stato `sideMenu`): «Portami lì» e «Chiudi». Ogni riga è un workspace: le voci agiscono sul pannello SSH con il focus, o sul primo SSH (`sideSid`).
- «Portami lì»: mette a fuoco la tab. Senza tab SSH (solo SFTP) mostra un avviso.
- «Chiudi»: host salvato (stesso host e porta in `hosts`) → chiude subito. Non salvato → dialogo «Vuoi salvare questo host?» (`closeAsk`):
  - Salva: apre il wizard `reduced` come Recenti → Salva; la tab resta aperta; password solo se la sessione era «ricorda».
  - Non salvare: chiude la tab.
  - Annulla: niente.
- Nessun test automatico: l'utente ha scelto di non aggiungere Vitest (nessuna dipendenza nuova).
- Tsc passa. Dopo il test dell'utente sulla beta2 ha dato l'ok: committato e pubblicato in 1.0.18.
- **Notifiche in-app** (`src/App.tsx`, `src/App.css`): avvisi in basso a destra, scorrono da destra con dissolvenza (`prefers-reduced-motion` rispettato). Verdi per salvataggi e creazioni, rossi per eliminazioni e errori. Successi 3 s, errori 6 s, chiudibili con un click. Funzioni: `notifyOk` (verde), `notify` (rosso). Notificate: host salvato/eliminato/duplicato/spostato/incollato, profilo creato/salvato/eliminato, cartella eliminata, voce rimossa da Recenti, export/import, Sync salvato/importato, NTP aggiornato, email di test, «Cancella tutti i dati», errori. Non notificate: apertura sessioni, pannelli, ricerca, tema, pin/modifiche minori (`patchHost`), errori del pannello SFTP (restano nel pannello).
- Testato dall'utente sulla beta: ok (vedi 1.0.18). Restano da provare a fondo, se serve: elimina host dalla griglia (tasto destro), elimina cartella, elimina profilo, cancellazione SFTP, «Cancella tutti i dati».

## 1.0.18 (pubblicata il 2026-12-12 dopo test beta dell'utente, tag `v1.0.18`)
- Notifiche in-app verdi/rosse, finestre interne al posto di `confirm`/`alert` nativi (`askBox`, `notify`, `notifyOk`).
- Menu tasto destro sulle righe di «Sessioni aperte»: «Portami lì» e «Chiudi» (vedi sezione «Menu sessioni aperte» sopra).
- Verificato: `tsc --noEmit`, build beta e build release. Test a mano dell'utente sulla beta, ok dato per il commit.
- Commit `8ff9f88` su `main`, tag `v1.0.18` su `8ff9f88`. Release con `RudeTermi.exe` e `RudeTermi_1.0.18_universal.dmg` (build macOS del tag completata con successo).
- Non verificato: il dmg su macOS.
- Cartella di build: `...\scratchpad\RudeTermi-beta2` (sessione `030003766887`). Da eliminare alla prossima beta (regola scratchpad sopra), tranne se l'utente sta ancora usando l'exe.

## 1.0.17 (pubblicata il 2026-12-12 dopo test beta dell'utente, tag `v1.0.17`)
Beta testata dall'utente e poi committata come 1.0.17. La cartella beta locale è stata cancellata dopo la release.
- **Sidebar Profili** (correzione della seconda build): la riga di sync (stato, ⟳ aggiornamenti, ⚙) resta in basso come nella vista Host. Causa: `.list` ha `flex: 1`, e nella vista Profili mancava quel contenitore. Ora c'è un `<div className="list" />` dopo «+ Nuovo profilo». Stesso identificatore `dev.rudetermi.app` della 1.0.6: stessi dati e localStorage dell'exe installato.
- **Cartelle** (menu tasto destro sulla cartella in sidebar): «Elimina» sposta gli host in «Senza gruppo» (con conferma); «Elimina tutto» cancella anche gli host, con il nome della cartella da digitare. Non disponibile per «Senza gruppo».
- **Ricerca sidebar**: × quando c'è testo; Esc svuota la ricerca solo con il cursore nella barra della sidebar.
- **Vista Profili**: la sidebar mostra solo «+ Nuovo profilo»; la lista sta nell'area centrale. Menu tasto destro sulle card profilo nell'area centrale.
- **Recenti**: tasto destro → Modifica, Connetti, Salva (disattivo per gli host salvati), Elimina (toglie solo la voce da Recenti). `rt.recent` ora può contenere oggetti host senza id (connessioni IP al volo).
- **IP + Invio** (pannello nuovo host): pulsanti Connetti (connette senza salvare, va in Recenti), Salva e connetti, Annulla.
- **Data e ora** sopra la lista host (solo vista Host), componente `Clock`.
- **NTP** nelle Impostazioni, sotto il sync: server (default `pool.ntp.org`), controllo ogni 60–3600 s, Ricontrolla. Solo misura lo scarto (comando Rust `ntp_offset`, SNTP UDP 123), non cambia l'orologio. Config in `localStorage` `rt.ntp`.
- File: `src/App.tsx`, `src/App.css`, `src-tauri/src/lib.rs`.
- Verificato: `tsc --noEmit`, `cargo check`, build beta. **Non verificato** nell'app.
- Rischi da provare: sessioni su host senza id (IP al volo) con tmux, comando post-login e riconnessione; eliminazione cartella con molti host; NTP bloccato da firewall (UDP 123).
- Nessun test automatico per il parser SNTP (regola ponytail: da aggiungere).

Progetto: repo `C:\Users\Riccardo\Desktop\RudeTermi` (Tauri 2 + React 19 + TS + Vite, xterm.js, rusqlite, russh 0.65.4 con ring, keyring v3, reqwest + sha2 per gli aggiornamenti). Client SSH open source (MIT), UI in italiano con termini tecnici in inglese, tema scuro + "Psycho mode" chiaro. Clean-room rispetto a Voltius (non leggerne il sorgente).
Repo GitHub: https://github.com/HenksBenks99/RudeTermi (pubblico), branch `main`, `gh` loggato come HenksBenks99.

Versione pubblicata: **v1.0.18** (tag `v1.0.18`, release con `RudeTermi.exe` portable; dmg quando finisce la build macOS del tag). Ultime novità: 1.0.17 (cartelle con Elimina/Elimina tutto, ricerca con ×/Esc, Profili senza lista in sidebar, menu Recenti con Salva, pannello IP con Connetti, data e ora, NTP nelle Impostazioni), finestra di aggiornamento con note complete (1.0.10), tmux per host (1.0.9), menu host con tasto destro (1.0.8). Il dmg macOS arriva dalla build del tag.
`main` ora contiene anche il commit 1.0.6 (prima era fermo alla 1.0.5; il tag `v1.0.6` stava su un commit fuori da `main`).

## Preferenze di lavoro
- Risposte all'utente in italiano. Codice con /ponytail ultra.
- Prima di scrivere codice nuovo: domande con `/mattpocock-skills:grill-me`, **una alla volta**, brevi, con risposta consigliata. Mai liste lunghe di domande.
- Chiudere ogni risposta con cosa è saltato / non verificato e rischi.
- Versioning: ogni commit incrementa la versione (patch). README-only: commit diretto senza bump né release.
- Commit con identità `HenksBenks99 <HenksBenks99@users.noreply.github.com>` (il repo ha come default un'email personale: non usarla). Trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Su GitHub esiste solo `main` e deve restare così: niente branch nuovi, né locali di lavoro né remoti. Le prove si fanno in una copia sandbox, poi si porta tutto su `main` al commit.
- Commit e release solo dopo che l'utente ha testato la beta e ha dato l'ok.
- Non committare né esporre mai `data/`, `.env`, `src-tauri/dati minio.txt`, credenziali.
- Non aggiornare l'eseguibile sul PC dell'utente da solo: i test di aggiornamento li fa lui dalla release. Vale anche dopo una nuova release pubblicata: non sostituire, installare o avviare la versione nuova sul PC dell'utente, né lanciare l'aggiornamento automatico (⟳) al suo posto.
- Il programma è **portable**: niente installer (NSIS/MSI). Su GitHub si carica solo `RudeTermi.exe`.
- Azioni fuori dal repo (release, push, cancellazione di branch remoti): chiedere prima, non decidere da soli. Su release e branch ho già sbagliato una volta (release puntata a un branch invece di `main`, branch remoto pubblicato senza richiesta).

## 1.0.7 (pubblicata il 2026-12-10, contenuto)
- Copia del progetto senza `.git` in `C:\Users\Riccardo\AppData\Local\Temp\claude\s\997966878529\scratchpad\RudeTermi-beta` (cartella temporanea: può sparire con una pulizia o un riavvio).
- Exe: `...\RudeTermi-beta\target\release\RudeTermi.exe` (build del 2026-12-09 23:01, passata). Log build: `...\RudeTermi-beta\build-beta.log`.
- Build: `CARGO_TARGET_DIR=<sandbox>\target npm run tauri build -- --no-bundle` dalla cartella sandbox (circa 2–3 min). Se la beta è aperta la build fallisce con "failed to rename app binary … Accesso negato": chiuderla con `Stop-Process`.
- **Attenzione:** la beta usa lo stesso identificatore `dev.rudetermi.app` della 1.0.6, quindi gli stessi dati (`%APPDATA%\dev.rudetermi.app`: database, known_hosts, sync) e le stesse credenziali. L'utente ha deciso di non separarli per ora.
- Modifiche (file cambiati: `src/App.tsx`, `src/Sftp.tsx`, `src/Sftp.css`, `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`):
  1. **📁 sul terminale giusto** (`openSftp(host, fromSid?)` in `App.tsx`): dal pulsante nell'header del pannello usa il terminale cliccato; dalla lista host usa il terminale attivo se è di quell'host, altrimenti il primo.
  2. **Cartelle in conflitto** (`Sftp.tsx`, solo frontend): prima di unire chiede Unisci / Rinomina / Salta / Sovrascrivi. Sovrascrivi sostituisce solo i file con lo stesso nome e non cancella niente. La scelta sulla cartella vale per tutto il suo contenuto. Con Unisci, i file in conflitto dentro la cartella chiedono di nuovo. "Ricorda per questa coda" si azzera quando la coda si svuota.
  3. **Data e ora di modifica** nella lista SFTP accanto alla dimensione (`mtime` già inviato dal backend, formato `it-IT`, classe `.sftp-date`).
  4. **Password fuori dal log comandi** (`App.tsx`, ref `secret`): se l'output del server finisce con un prompt tipo `password:` o `[sudo] password for x:`, i tasti non entrano nel log fino a Invio o Ctrl+C. Limite: il prompt è riconosciuto solo se arriva intero in un pacchetto.
  5. **Password nel sync S3** (`sync.rs`, `lib.rs`, `App.tsx`; deciso con l'utente il 2026-12-10). Interruttore «Sincronizza anche le password» (`Cfg.sync_pw`, default acceso, anche per le config già salvate). La password sta in `secret` dentro il corpo cifrato del record, quindi **il formato del bucket non cambia** e un dispositivo 1.0.6 legge gli stessi record ignorando il campo. In upload si legge dal keychain (`host:{id}`, `profile:{id}`), in download si scrive nel keychain.
     - Primo giro con l'interruttore acceso su un bucket: `bump_secrets` aggiorna `updated` dei record con una password locale, così vengono ricaricati con la password. Il marcatore sta nel keychain (voce `sync-pw` = `endpoint/bucket`), si azzera se l'interruttore si spegne.
     - `connect` con «ricorda» ora aggiorna anche `updated`, altrimenti la password salvata al login non partirebbe.
     - Limiti: svuotare una password in locale non la cancella dagli altri PC; un record che arriva senza password non tocca quella locale; vince sempre il record più recente, password compresa; spegnere l'interruttore non toglie le password già nel bucket. `known_hosts`, `key_path` e host `local_only` restano locali.
  6. **Animazione di apertura dei pannelli** (`src/App.css`): le 11 finestre `.modal` si aprono con dissolvenza dello sfondo (150 ms) e riquadro che sale di 8 px ingrandendosi da 96% a 100% (180 ms). Solo apertura, non chiusura; disattivata con `prefers-reduced-motion`.
  7. **Icona dell'app** (`src-tauri/icons/*`): «RT» viola `#7c5cff` grassetto su quadrato scuro `#14161c` arrotondato. Generata da un SVG con `npx tauri icon`; ho tolto le cartelle `android/` e `ios/` e `64x64.png` che il comando aggiunge, per restare sullo stesso elenco di file di prima. Sorgente SVG: `icon-src/icon.svg` (solo nella sandbox, da copiare nel repo se serve rigenerarla).
  8. **Welcome page e animazioni schede** (`src/App.tsx`, `src/App.css`): la schermata «Sblocca Sync» (solo se il sync è configurato) ha sopra logo RT che fluttua, nome e slogan, sfondo con alone viola, riquadro che entra con 200 ms di ritardo. Le schede e i riquadri entrano con dissolvenza (200 ms); alla chiusura `closeTab` ora aspetta 150 ms (stato `closing`, classe `.out`) e poi chiama `closeNow`, che è il vecchio `closeTab`. Cambiando scheda il riquadro rifà la dissolvenza (display none → flex). Con `prefers-reduced-motion` niente animazioni.
- Verificato: `tsc --noEmit`, `cargo test` (11 passati, 1 ignorato), build Tauri (exe aggiornato). **Non verificato**: nessuna delle 8 modifiche provata a mano nell'app vera (la welcome page l'ho vista solo in una pagina di prova col CSS compilato, non l'uscita delle schede); sync delle password mai provato con un bucket reale e due dispositivi (nessun test automatico: tocca il keychain).
- Cosa deve testare l'utente: 📁 da header e da lista host; dialog cartelle (Unisci, Rinomina, Salta, Sovrascrivi, ricorda); colonna data; login con password senza che compaia nel Log; password che compaiono sul secondo PC dopo il sync.

## 1.0.8 (pubblicata il 2026-12-10: release con exe e dmg, tag `v1.0.8` su `6afe31f`)
- Tasto destro sulla card host della vista griglia (`.hcard`) e sulla riga della vista lista (`.row-host`) apre lo stesso menu dei tre puntini (`hostMenu` in `src/App.tsx`), con selezione dell'host come il ⋯. Il menu della tab del terminale resta com'è.
- Limite: il tasto destro sul campo di rinomina inline apre comunque il menu (non è stato escluso).
- Verificato: `tsc --noEmit`. **Non verificato** nell'app.
- L'exe installato dall'utente resta la 1.0.7: l'utente aggiorna lui dalla release quando la pubblica.

## 1.0.10 (pubblicata il 2026-12-10: release con exe e dmg, tag `v1.0.10` su `181d941`)
- Aggiornamento: ⟳ controlla la release e apre una finestra nell'app (`upd` in `src/App.tsx`), non più i `confirm` nativi. Note complete e scrollabili in markdown (`marked` + `DOMPurify`). «Scarica e riavvia» chiama `install_update`; «Annulla» chiude e non scarica nulla. L'avviso sessioni aperte sta nella stessa finestra.
- Il download partiva già solo dopo OK: il difetto era il popup (note tagliate a 400 caratteri, nessuno scorrimento).
- Non verificato nell'app. Da provare sull'exe 1.0.10: aggiornare dalla 1.0.9 con ⟳, note lunghe, sessioni aperte, Annulla (non deve scaricare nulla), OK (deve scaricare e riavviare).
- Il popup vecchio resta nella 1.0.9 già pubblicata: chi aggiorna da lì vede ancora il `confirm` nativo.

## 1.0.9 (pubblicata il 2026-12-10: release con exe e dmg, tag `v1.0.9`)
- **tmux** (riattacco): interruttore «Usa tmux» per host (`Host.tmux`, colonna `tmux`, nel sync). Ogni pane terminale ha un nome sessione `rt-<sid>-<base36>` salvato nello snapshot. `connect` dopo la shell invia `command -v tmux && tmux new-session -A -s <nome> || echo '… shell normale'` (senza `exec`: uscendo da tmux o con Ctrl+B d resta la shell).
- Chiusura voluta della tab/pane: `tmux_kill` (exec `tmux kill-session` sulla connessione attiva) prima di chiudere. La riconnessione non la chiama.
- Limiti: se la connessione è già caduta alla chiusura, la sessione tmux resta sull'host. Con un profilo che ha un comando post-login, il comando tmux viene digitato dopo di esso. Shell solo POSIX (bash/zsh): `>/dev/null 2>&1` non va in fish. Il nome tmux viene salvato nello snapshot: un host con tmux acceso ma tab vecchie senza nome ne riceve uno nuovo.
- Verificato: `tsc --noEmit`, `cargo test` (12 passati, 1 ignorato: test nuovo `nomi_tmux`, roundtrip host con `tmux`). Verificato dall'utente con exe di test: riattacco e chiusura funzionano. Non verificato su host con fish o con profilo post-login.

## Release: procedura
1. Bump versione in `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` (`tauri-app`), `HANDOFF.md`. Commit + push `main`.
2. **Non creare il tag mentre una build macOS è in corso.** `gh run list -R HenksBenks99/RudeTermi --workflow mac.yml` deve mostrare l'ultima run completata. Il tag `v*` avvia `.github/workflows/mac.yml`.
3. Eseguibile Windows: se `RudeTermi.exe` è aperto dall'utente, la build in `src-tauri\target\release` fallisce (file bloccato). In quel caso compilare in una cartella separata: `CARGO_TARGET_DIR=<cartella> npm run tauri build -- --no-bundle` (circa 3 min, in background). Il PID del processo si controlla con `Get-Process RudeTermi` e il path con `(Get-Process -Id <pid>).Path`.
4. Release: `gh release create vX --target main --title ... --notes ...` con l'exe come asset (il target deve essere un nome di branch, non uno SHA). La 1.0.6 è stata pubblicata direttamente, senza bozza.
5. Tag: `git tag -a vX -m ... <sha>` e `git push origin vX` (avvia la build macOS).
6. Pubblicazione Windows: `gh release edit vX --draft=false`. Per la regola "la release più recente deve avere exe e dmg", il dmg arriva dopo. Non ci sono altri vincoli.
7. Dmg: quando la run macOS finisce, `gh run download <id> -R HenksBenks99/RudeTermi -D <cartella>` e `gh release upload vX <dmg>`.
8. Verifica: `gh api repos/HenksBenks99/RudeTermi/releases/latest -q .tag_name`.

## Aggiornamento automatico (src-tauri/src/update.rs)
- Pulsante ⟳ accanto a *Sync ok*: controlla `releases/latest` su GitHub, solo su richiesta. Le pre-release non vengono proposte.
- Solo Windows: scarica `RudeTermi.exe` dalla release (prefisso URL controllato), verifica SHA-256 con il `digest` pubblicato da GitHub, rinomina l'exe corrente in `.old`, mette il nuovo, lo avvia e chiude. Su macOS il pulsante mostra la versione e il link al dmg.
- Verificato dall'utente con successo il 2026-12-09 (dalla 1.0.2 alla 1.0.3). In 1.0.3 ogni errore dice il passo e il file (`percorso app`, `scrittura`, `rinomina`, `sostituzione`, `avvio`).
- Il bug originale (`os error 2` dalla 1.0.1) non è mai stato riprodotto: la 1.0.3 non ha cambiato la logica, solo i messaggi, e il test è andato a buon fine.

## SFTP (1.0.6, branch locale `feat/sftp`, commit `4da098d`)
- Backend `src-tauri/src/sftp.rs` (russh-sftp 4.0.0), frontend `src/Sftp.tsx` + `src/Sftp.css`. Dialog Tauri per conferme e scelta file.
- Pulsante 📁 sull'host: apre SFTP standalone (connessione SSH propria, senza terminale). Se esiste già un terminale per quell'host, lo SFTP si affianca in split. Un secondo 📁 riporta alla tab standalone già aperta.
- Funzioni: navigazione, carica file/cartella, esporta (download), elimina (ricorsiva, con conferma, irreversibile), coda trasferimenti con annullamento, conflitti, drag and drop, riconnessione manuale.
- Tab SFTP standalone con suffisso «· SFTP»; i pannelli SFTP sono esclusi dalla digitazione multipla (⌨ Multi).
- Ripristino sessione: i pannelli SFTP si riaprono come SFTP (non come terminale).
- Barra risorse (CPU/RAM/disco/rete/uptime) funzionante anche in SFTP (`sftp_stats`).
- **Provata dall'utente con server reali: funziona.**
- Backend: per le cartelle `transfer()` crea la cartella se non esiste (remota con `create_dir`, locale con `create_dir_all`), quindi da solo unisce in silenzio; la richiesta all'utente è tutta nel frontend (1.0.7-beta). I conflitti sui file usano `path_exists`.
- Limiti noti ancora aperti: lo SFTP standalone non chiede la password (serve aver aperto una volta il terminale). Risolti nella 1.0.7-beta: 📁 che usava il primo terminale trovato, cartelle unite senza chiedere.
- Il commit `4da098d` è solo locale: il branch remoto `feat/sftp` è stato cancellato su richiesta dell'utente. Il branch locale `feat/sftp` resta per ora (l'utente non vuole cancellarlo adesso).

## Stato dell'app
- Host e profili con credenziali nel Gestore credenziali di Windows (servizio `RudeTermi`, keyring v3) o nel portachiavi macOS, mai nel DB. **Deciso: le password restano lì**, niente file cifrato portable. Wizard nuovo host, menu tasto destro, Ctrl+D chiude tab, riconnessione automatica (10 tentativi, circa 30 s, nuova shell), ↻ sulla tab, zoom Ctrl/Cmd+rotella, comando post-login per profilo, log comandi per tab (ultimi 200, in memoria).
- Split pane annidati, ProxyJump (`direct-tcpip`), agent forwarding, verifica host key al primo accesso (fingerprint SHA-256) con avviso e `Sostituisci chiave`.
- Pallino di stato host (`src/App.tsx`, funzione `dot`): verde = sessione viva (anche con un solo ping KO); giallo = due ping KO di fila con sessione viva, oppure riconnessione in corso; rosso = riconnessione fallita, oppure host irraggiungibile senza sessione; host con controllo ping disattivato = segue solo la sessione. Ping TCP ogni 15 s, timeout 15 s. Keepalive SSH 5 s (`src-tauri/src/lib.rs`, `client::Config`): caduta rilevata in circa 15–20 s.
- Barra info CPU/RAM/disco/rete/uptime per sessione (canale exec ogni 5 s, solo Linux).
- Import/Export: PuTTY (solo Windows), export cifrato con passphrase, CSV host.
- Sync remoto S3/MinIO cifrato (dettagli sotto), recupero Master Password via SMTP (OTP 6 cifre, 10 min), PIN opzionale (5 tentativi), reset completo locale (`app_wipe`).
- **Dove salva i dati:** l'exe è portable (nessun installer), ma i dati NON sono accanto all'exe. Stanno in `app_data_dir` (`src-tauri/src/lib.rs`, `app.path().app_data_dir()`), con identificatore `dev.rudetermi.app`: su Windows `%APPDATA%\dev.rudetermi.app`, su macOS `~/Library/Application Support/dev.rudetermi.app`. Le password sono nel gestore credenziali del sistema. Spostare l'exe su un altro PC non porta con sé né dati né password: per quello serve Sync o l'export.

## Sync remoto (src-tauri/src/sync.rs)
- Host e profili, non known_hosts; `key_path` e password host non viaggiano.
- Oggetti `hosts|profiles/<uid>_<updated>_<0|1>` + oggetto `salt`; AES-256-GCM, chiave scrypt(passphrase, salt). Last-write-wins per record; tombstone = flag 1. Ogni save fa `kick` (sync immediato). Eventi `sync-status`, `sync-changed`.
- Test: `cargo test` = 9 passati, 1 `#[ignore]`. `e2e_bucket` contatta il bucket reale: `cargo test e2e -- --ignored` con `RT_S3_ENDPOINT`, `RT_S3_BUCKET`, `RT_S3_ACCESS`, `RT_S3_SECRET`. Sonda separata: `sync-probe/`.
- Debiti: clock sfasato altera il last-write-wins; race alla creazione del `salt` se due dispositivi inizializzano insieme; scrypt rifatto a ogni giro (~100 ms); due dispositivi che creano lo stesso host in modo indipendente lo duplicano; cancellazione remota di un profilo usato da un host locale non protetta; blob keychain Windows con limite ~1280 caratteri.
- **Sicurezza:** `src-tauri/dati minio.txt` (locale, non committato) contiene le credenziali ROOT di MinIO in chiaro. Da fare: spostarlo fuori dal progetto, creare una access key dedicata al bucket `rudeterm` e ruotare la password root. L'utente ha rimandato questo punto.

## Mac
- Build: `.github/workflows/mac.yml` (macos-latest, `--target universal-apple-darwin`, artefatto `RudeTermi-macos` con il `.dmg`). Parte con un tag `v*` o a mano (`gh workflow run mac.yml`). Il repo è pubblico.
- App NON firmata né notarizzata: primo avvio tasto destro → Apri, oppure `xattr -dr com.apple.quarantine /Applications/RudeTermi.app`.
- **Provata dall'utente su macOS: funziona.** Niente da fare sul Mac per ora; firma Apple non richiesta.
- Su Mac i dati partono vuoti: configurare Sync con la stessa passphrase; password host e percorsi chiave da reinserire.

## Verifiche
- Verificato: `tsc --noEmit`, `cargo test`, build release Windows, avvio, aggiornamento automatico 1.0.2 → 1.0.3 (dall'utente), 1.0.6 con server SSH/SFTP reali (dall'utente), app su macOS (dall'utente).
- Non verificato: le modifiche della 1.0.7-beta (vedi sopra), sync con un bucket reale da più dispositivi.

## Gotcha
- Chiudere RudeTermi con PowerShell `Stop-Process` (per PID o nome), mai `kill` dalla shell: lascia processi `msedgewebview2` orfani (cartella dati `dev.rudetermi`) che bloccano il riavvio con "La risorsa richiesta è in uso" (0x800700AA) o crash 0xc0000409. Chiudere solo i WebView2 con `dev.rudetermi` nella command line.
- I file sorgente sono LF. Git su Windows può avvisare LF→CRLF: è solo un avviso, nessun `.gitattributes`.
- Protocollo errori connect: "NEEDSECRET", "AUTH:", "HOSTKEY:" sono fatali; gli altri sono errori di rete (retry).
- Non si può fare `git worktree` di `main` mentre `main` è già in checkout: per questo la beta è una copia di cartella.

## Debiti noti
- Log comandi ricostruito dai tasti: niente frecce/Tab/vim. Password ai prompt: escluse dalla 1.0.7-beta (euristica, vedi sopra).
- La riconnessione apre una nuova shell e non ripristina lo schermo (sugli host con tmux riattacca la sessione, vedi 1.0.9).
- Byte del terminale come array JSON (throughput).
- Menu contestuale può uscire dallo schermo.
- Crate ancora chiamato `tauri-app` (in `Cargo.toml` e `Cargo.lock`).
- Nessun test frontend.
- Analisi Ghidra di Voltius mai iniziata.
- Pallino di stato: nessun test automatico.
- SFTP: vedi sezione SFTP sopra.

## Richieste aperte dell'utente (non ancora implementate)
- Restyling della lista host secondo il design nella cartella "UI reference" (fuori dal repo): da confrontare con il design prima di toccare il codice.
- ~~Menu dei tre puntini sull'host…~~ Fatto in 1.0.8: il tasto destro su card e riga apre lo stesso menu dei tre puntini.
- Import/Export nella sezione Sync: esportare la configurazione completa (host e profili) per portarla su un altro computer senza farlo a mano. Richiede una decisione su formato e cifratura (probabilmente l'export cifrato già esistente).

## Rimandati dall'utente (non riproporre a meno che lo chieda)
- Identificatore separato per la beta (dati separati dalla 1.0.6).
- Spostare `dati minio.txt` e ruotare la password root di MinIO.
- Cancellare il branch locale `feat/sftp` dopo il merge.
- Firma Apple.

## Prossimi passi possibili
- Provare l'aggiornamento 1.0.9 → 1.0.10 con la nuova finestra (vedi 1.0.10).
- Stato storia git: il commit `08124d2` porta il messaggio «1.0.9» ma non cambia la versione (lasciato così, non riscritto). Il commit 1.0.9 è stato rebasato sopra `7026714` (modifica README dell'utente), quindi il suo hash è `deaa8fa`, il tag `v1.0.9` resta su `df3aa14`.
- Il commit 1.0.9 ha il trailer Opus 5.5 (previsto dall'handoff); dal 1.0.10 i trailer sono Haiku 5.5, come richiesto dalle istruzioni di attribuzione.
- Cartelle non tracciate, da non committare senza chiedere: `graphify-out/` e `BUG/`.
- `UI Reference/` (screenshot Voltius) è tracciato nel repo pubblico: decisione ancora aperta se rimuoverlo.
- Rinomina del crate.

## Skill suggerite
- mattpocock-skills:grill-me (decisioni, una domanda alla volta), ponytail:ponytail (ultra), mattpocock-skills:diagnosing-bugs (crash all'avvio), ponytail:ponytail-debt (elenco shortcut).

## Idee sync (ricerca web 2026-12-10, nessuna scelta presa)
- Il sync resta solo S3/MinIO per ora. Provato e poi scartato il 2026-12-10: backend GitHub Gist (device flow, Client ID da creare a mano), formato a 16+16 shard, password nel sync, tombstone per sempre, migrazione tra backend. Il lavoro non è salvato nel repo.
- Altri client open source (Netcatty, Voltius, Zync, Shellit) cifrano lato client prima dell'upload, con backend proprio o cloud personale. Termius: coppia di chiavi con chiave privata protetta dalla password di cifratura, e un interruttore che tiene password e chiavi solo in locale mentre gli host continuano a sincronizzarsi.
