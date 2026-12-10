# 🖥️ RudeTermi

[![Release](https://img.shields.io/github/v/release/HenksBenks99/RudeTermi?label=release&color=orange)](https://github.com/HenksBenks99/RudeTermi/releases/latest)
[![Licenza](https://img.shields.io/badge/licenza-MIT-blue)](LICENSE)
![Piattaforme](https://img.shields.io/badge/piattaforme-Windows%20%7C%20macOS-lightgrey)
![Stack](https://img.shields.io/badge/Tauri%202%20%2B%20React%2019%20%2B%20Rust-informational)

**Client SSH desktop** che tiene host e profili in un unico posto, apre più terminali in tab e split, e sincronizza la configurazione tra i tuoi dispositivi tramite un **bucket S3/MinIO cifrato**. Non c'è un server RudeTermi: i tuoi dati restano sul tuo bucket.

> 📦 **Scarica:** l'ultima versione è nella pagina [Releases](https://github.com/HenksBenks99/RudeTermi/releases/latest). Su Windows c'è l'eseguibile portabile `RudeTermi.exe`; su macOS il file `.dmg` universale.

---

## ✨ Cosa fa

| | Funzione | Dettagli |
|---|---|---|
| 🗂️ | **Host** | Indirizzo, porta, utente e metodo di accesso (password o chiave). Le password finiscono nel gestore credenziali del sistema, **mai nel database**. Il menu azioni si apre col tasto destro sulla card o sulla riga, o col pulsante ⋯. |
| 👤 | **Profili** | Credenziali riutilizzabili su più host, con un comando eseguito automaticamente dopo il login. |
| 💻 | **Terminale** | xterm.js con tab e split pane annidati, zoom con `Ctrl`/`Cmd` + rotella, riconnessione automatica dopo 30 secondi di caduta. Con **tmux** (opzione per host) la riconnessione riattacca la sessione con schermo e cronologia. |
| 🔐 | **SSH avanzato** | ProxyJump, agent forwarding, verifica della host key al primo accesso (fingerprint SHA-256) con avviso se cambia. |
| 📶 | **Stato host** | Pallino verde/giallo/rosso con la latenza in millisecondi (TCP ogni 15 secondi). Verde = sessione viva, giallo = riconnessione o host non risponde, rosso = sessione caduta o host irraggiungibile. Barra con CPU, RAM e uptime sui server Linux. |
| 🧾 | **Log comandi** | Ultimi 200 comandi di ogni tab, in memoria. |
| 🔄 | **Import / Export** | Import da PuTTY (solo Windows), export cifrato con passphrase per portare tutto su un altro PC, export CSV degli host. |
| ☁️ | **Sync remoto** | Host e profili sincronizzati su S3/MinIO, cifrati end-to-end (vedi sotto). |
| 📁 | **SFTP** | Browser remoto a pannelli, carica ed esporta file e cartelle, elimina (con conferma), coda dei trasferimenti con annullamento, drag and drop. Si apre dal 📁 sulla card host o dall'header del terminale, anche in split. |
| ⬆️ | **Aggiornamenti** | Il pulsante ⟳ accanto a *Sync ok* controlla le release su GitHub, solo su richiesta. |

---

## ☁️ Come funziona il sync

```mermaid
flowchart LR
    A["💻 PC 1<br/>Master Password"] -->|"AES-256-GCM<br/>blob cifrati"| B[("🪣 Bucket S3 / MinIO<br/>solo blob illeggibili")]
    B -->|"AES-256-GCM"| C["💻 PC 2<br/>stessa Master Password"]
```

- 🔑 La configurazione del sync (endpoint, bucket, chiavi, passphrase) è cifrata localmente con una **Master Password**, derivata con **scrypt**. Facoltativamente puoi impostare un **PIN** rapido, salvato cifrato nel gestore credenziali; dopo 5 tentativi errati il PIN viene rimosso.
- 🛡️ Host e profili sono cifrati con **AES-256-GCM** prima del caricamento. Chi legge il bucket vede solo blob cifrati.
- ⏱️ Il conflitto si risolve per record con **last-write-wins**, sul timestamp di modifica. Le cancellazioni sono tombstone.
- 🔐 **Password degli host:** viaggiano nel record cifrato (dalla 1.0.7). Si disattivano con l'interruttore «Sincronizza anche le password»; spegnerlo non cancella quelle già nel bucket. Vince sempre il record più recente.
- 🚫 **Non viaggiano:** percorsi delle chiavi private, `known_hosts` e gli host marcati «Solo su questo dispositivo». Restano per dispositivo: vanno reinseriti su ogni computer nuovo.
- 🆘 Recupero della Master Password: opzionale, via SMTP con codice a 6 cifre valido 10 minuti. Senza SMTP l'unica via è il reset completo locale.

---

## 📂 Dove stanno i dati

- 🪟 **Windows:** `%APPDATA%\dev.rudetermi.app\` (database `rudetermi.db`, `known_hosts`, dati WebView2)
- 🍎 **macOS:** `~/Library/Application Support/dev.rudetermi.app/`

🎒 Il programma è portabile: copiando l'eseguibile su un altro PC parti da un'installazione vuota. Gli host arrivano solo tramite **Sync** o **Import**.

---

## ⬆️ Aggiornamenti

Dalla versione 1.0.1 l'app può aggiornarsi da sola (su Windows):

1. Clicca **⟳** accanto a *Sync ok*.
2. Se c'è una release più recente, RudeTermi chiede conferma e mostra le novità.
3. Scarica `RudeTermi.exe`, verifica il **SHA-256** pubblicato su GitHub, sostituisce l'eseguibile e riavvia.

I tuoi dati in `%APPDATA%` non vengono toccati. Se hai sessioni aperte, l'app ti avvisa prima di chiuderle. Su macOS il pulsante mostra la nuova versione e il link alla release.

---

## 🛠️ Requisiti e sviluppo

**Requisiti**

- 🟢 [Node.js](https://nodejs.org/) LTS e npm
- 🦀 [Rust](https://www.rust-lang.org/tools/install) stabile
- ⚙️ Prerequisiti di Tauri 2 per il tuo sistema: <https://tauri.app/start/prerequisites/>
- 🪟 Windows: WebView2 (già presente su Windows 11)

**Avvio in sviluppo**

```bash
npm install
npm run tauri dev
```

**Build dell'eseguibile senza installer**

```bash
npm run tauri build -- --no-bundle
```

L'eseguibile esce in `src-tauri/target/release/RudeTermi.exe`.

**Test**

```bash
cd src-tauri && cargo test
```

Il test `e2e_bucket` contatta un bucket reale e viene saltato di default. Si lancia con `cargo test e2e -- --ignored`, con le variabili `RT_S3_ENDPOINT`, `RT_S3_BUCKET`, `RT_S3_ACCESS` e `RT_S3_SECRET`.

**Build macOS:** il workflow `.github/workflows/mac.yml` produce un `.dmg` universale. Si avvia a mano o con un tag `v*`.

---

## 🧱 Struttura

- `src/App.tsx`, `src/App.css`: interfaccia React
- `src/Sftp.tsx`, `src/Sftp.css`: browser SFTP e coda dei trasferimenti
- `src-tauri/src/lib.rs`: database SQLite, host, profili, connessioni SSH (russh), stato host, comandi Tauri
- `src-tauri/src/sftp.rs`: backend SFTP (russh-sftp)
- `src-tauri/src/sync.rs`: sync S3, cifratura, import/export, recupero via SMTP
- `src-tauri/src/update.rs`: controllo e installazione degli aggiornamenti
- `sync-probe/`: piccola sonda separata per il bucket
- `UI Reference/`: immagini di riferimento per il design

---

## 📊 Stato

| Area | Stato |
|---|---|
| Compilazione TypeScript e Rust | ✅ Verificato |
| `cargo test` | ✅ 9 passati, 1 ignorato (bucket reale) |
| Build release Windows | ✅ Verificato |
| Connessione a un server SSH reale | ✅ Verificato |
| Verifica visiva completa dell'interfaccia | ✅ Verificato |
| SFTP con server reali | ✅ Verificato |
| Menu host con tasto destro su card e riga (1.0.8) | ✅ Verificato |
| tmux per host: riattacco alla riconnessione, chiusura termina la sessione (1.0.9) | ✅ Verificato |
| Sync con bucket reale | ✅ Verificato |
| Pallino di stato legato alla sessione SSH | ✅ Verificato |
| App macOS | ✅ Provata su Mac. Non firmata: al primo avvio usa tasto destro → **Apri** |

---

## ⚠️ Limiti noti

- 🔁 La riconnessione automatica apre una nuova shell; non ripristina lo schermo precedente.
- 🔑 Il log comandi ricostruisce i tasti digitati. Le password ai prompt (`password:`) vengono escluse solo se il prompt arriva intero in un pacchetto.
- 🔀 Agent forwarding e ProxyJump non sono ancora stati provati con un server reale.
- 📁 Lo SFTP aperto direttamente dalla lista host non chiede la password: serve aver aperto una volta il terminale di quell'host.
- 🧷 tmux: serve tmux sull'host (senza, si apre una shell normale). La sessione tmux si chiude con la tab, non con la sola caduta della rete.
- 🕒 Un orologio sfasato tra dispositivi può alterare il last-write-wins.

---

<p align="center">
  Licenza <a href="LICENSE">MIT</a> · Fatto con Tauri, React e Rust 🦀
</p>
