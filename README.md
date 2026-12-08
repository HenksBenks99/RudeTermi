# RudeTermi

Client SSH desktop per Windows (e macOS, in build), scritto con Tauri 2, React 19 e Rust. Tiene host e profili in un unico posto, apre più terminali in tab e split, e può sincronizzare la configurazione tra dispositivi tramite un bucket S3/MinIO cifrato.

Licenza: MIT (vedi [LICENSE](LICENSE)).

## Cosa fa

- **Host**: salva server con indirizzo, porta, utente e metodo di accesso (password o chiave). Le password finiscono nel gestore credenziali del sistema (Credential Manager su Windows, Keychain su macOS), non nel database.
- **Profili**: credenziali riutilizzabili da assegnare a più host, con un comando eseguito automaticamente dopo il login.
- **Terminale**: xterm.js con tab, split pane annidati, zoom con Ctrl (o Cmd) + rotella, ↻ per resettare la tab, riconnessione automatica dopo 30 secondi di caduta.
- **Connessioni avanzate**: ProxyJump (host di salto), agent forwarding, verifica della host key al primo accesso con fingerprint SHA-256 e avviso se la chiave cambia.
- **Stato host**: pallino verde/rosso con i millisecondi di latenza (connessione TCP ogni 15 secondi). Barra info con CPU, RAM e uptime per i server Linux.
- **Log comandi**: ultimi 200 comandi di ogni tab, in memoria.
- **Import/Export**:
  - import da PuTTY (solo Windows);
  - export/import della configurazione in un file cifrato, con passphrase, da usare per portare host e profili su un altro computer;
  - export CSV degli host.
- **Sync remoto**: host e profili sincronizzati su un bucket S3/MinIO (vedi sotto).

## Sync remoto

Il sync usa un bucket S3 o MinIO che scegli tu. Non c'è un server RudeTermi.

- La configurazione del sync (endpoint, bucket, chiavi, passphrase) è cifrata localmente con una **Master Password**, derivata con scrypt. Facoltativamente si può impostare un **PIN** rapido, salvato cifrato nel gestore credenziali; dopo 5 tentativi errati il PIN viene rimosso.
- Host e profili sono cifrati con AES-256-GCM prima di essere caricati. Chi legge il bucket vede solo blob cifrati.
- Il conflitto si risolve per record con **last-write-wins**, basato sul timestamp di modifica. Le cancellazioni sono tombstone.
- Non viaggiano: le password degli host, i percorsi delle chiavi private e `known_hosts`. Restano per dispositivo, quindi vanno reinserite su ogni computer nuovo.
- Recupero della Master Password: opzionale, via SMTP con codice a 6 cifre valido 10 minuti. Se non è configurato, l'unica via è il reset completo locale.

## Dove stanno i dati

- **Windows**: `%APPDATA%\dev.rudetermi.app\` (database `rudetermi.db`, `known_hosts`, dati WebView2).
- **macOS**: `~/Library/Application Support/dev.rudetermi.app/`.

Il programma è pensato per essere portabile: copiando l'eseguibile su un altro PC si parte con un'installazione vuota. Gli host arrivano solo tramite Sync o Import.

## Requisiti

- [Node.js](https://nodejs.org/) LTS e npm
- [Rust](https://www.rust-lang.org/tools/install) stabile
- Prerequisiti di Tauri 2 per il proprio sistema: <https://tauri.app/start/prerequisites/>
- Windows: WebView2 (già presente su Windows 11)

## Sviluppo

```bash
npm install
npm run tauri dev
```

Build dell'eseguibile senza installer:

```bash
npm run tauri build -- --no-bundle
```

L'eseguibile esce in `src-tauri/target/release/RudeTermi.exe`.

Test:

```bash
cd src-tauri && cargo test
```

Il test `e2e_bucket` contatta un bucket reale e viene saltato di default. Si lancia con `cargo test e2e -- --ignored`, con le variabili `RT_S3_ENDPOINT`, `RT_S3_BUCKET`, `RT_S3_ACCESS` e `RT_S3_SECRET`.

Build macOS: il workflow `.github/workflows/mac.yml` produce un `.dmg` universale. Si avvia a mano o con un tag `v*`.

## Struttura

- `src/App.tsx`, `src/App.css`: interfaccia React.
- `src-tauri/src/lib.rs`: database SQLite, host, profili, connessioni SSH (russh), stato host, comandi Tauri.
- `src-tauri/src/sync.rs`: sync S3, cifratura, import/export, recupero via SMTP.
- `sync-probe/`: piccola sonda separata per il bucket.
- `UI Reference/`: immagini di riferimento per il design.

## Stato

- Verificato: compilazione TypeScript e Rust, `cargo test` (6 test passati, 1 ignorato), build release su Windows.
- Non ancora verificato: connessione a un server SSH reale dall'app, verifica visiva completa dell'interfaccia, sync dall'interfaccia con un bucket configurato in più computer.
- macOS: build generata dal workflow, ma l'app non è mai stata avviata su un Mac. L'app non è firmata: al primo avvio usa tasto destro → Apri.

## Limiti noti

- La riconnessione automatica apre una nuova shell; non ripristina lo schermo precedente.
- Il pallino di stato resta verde durante la sessione anche se il ping fallisce.
- Il log comandi registra anche le password digitate.
- L'agent forwarding e il ProxyJump non sono ancora stati provati con un server reale.
- SFTP e tmux non sono implementati.
- Il clock sfasato tra dispositivi può alterare il last-write-wins.
