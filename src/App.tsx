import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import SftpPane from "./Sftp";
import { marked } from "marked";
import DOMPurify from "dompurify";
import "@xterm/xterm/css/xterm.css";
import "./App.css";
import { version } from "../package.json";

type Host = {
  id: number | null;
  name: string;
  host: string;
  port: number;
  user: string;
  group: string;
  tags: string;
  key_path: string;
  profile_id: number | null;
  jump_host_id: number | null;
  agent_forward: boolean;
  pinned: boolean;
  no_ping: boolean;
  local_only: boolean;
  tmux: boolean;
};
type Profile = { id: number | null; name: string; user: string; key_path: string; command: string; local_only: boolean };
type Folder = { name: string; local_only: boolean }; // cartella vuota o con flag Sync; gli host restano nel loro campo group
type SyncCfg = {
  endpoint: string; bucket: string; region: string; access: string; secret: string; pass: string; interval: number;
  recovery_email: string; smtp_enabled: boolean; smtp_host: string; smtp_tls: string; smtp_port: number;
  smtp_sender_name: string; smtp_sender_email: string; smtp_auth: boolean; smtp_user: string; smtp_pass: string; sync_pw: boolean;
};
type SyncState = { configured: boolean; unlocked: boolean; has_pin: boolean };
const isBor = (h: Host) => h.group.trim().toLowerCase() === "bor"; // gruppo BOR: mostra la versione BOROS dal MOTD
type Motd = { id: number; ver: string; at: number };
type Tab = { sid: number; host: Host; secret: string; remember: boolean; rc: number; sftpFor?: number; sftpOnly?: boolean; tm?: string }; // tm: nome della sessione tmux della tab (solo host con tmux) // sftpFor: sid del terminale a cui è collegato il pannello SFTP; sftpOnly: SFTP senza terminale
type Asking = { host: Host; msg: string };
type Wizard = { step: 1 | 2 | 3; host: string; port: number; name: string; group: string; profileId: number | null; user: string; pass: string; key: string; split?: { wsId: number; targetSid: number; dir: "h" | "v" }; reduced?: boolean /* da Recenti con tab SSH aperta: solo Salva, credenziali dalla sessione */ };

// Recenti: id di host salvati, oppure host non salvato (connessione IP al volo, id null).
type RecentItem = number | Host;
const sameRecent = (r: RecentItem, h: Host) => typeof r === "number" ? r === h.id : r.host === h.host && r.port === h.port && r.user === h.user;

const emptyProfile = (): Profile =>({ id: null, name: "", user: "", key_path: "", command: "", local_only: false });
// [user@]host[:porta], dove host è un IP o un hostname.
const parseTarget = (q: string) => {
  const m = q.trim().match(/^(?:([^@\s]+)@)?([A-Za-z0-9][A-Za-z0-9.-]*)(?::(\d{1,5}))?$/);
  return m && { user: m[1] ?? "", host: m[2], port: m[3] ? Number(m[3]) : 22 };
};

const emptyHost = (): Host => ({
  id: null, name: "", host: "", port: 22, user: "", group: "", tags: "", key_path: "", profile_id: null,
  jump_host_id: null, agent_forward: false, pinned: false, no_ping: false, local_only: false, tmux: false,
});

type PaneNode = { kind: "leaf"; sid: number } | { kind: "split"; dir: "h" | "v"; r?: number; a: PaneNode; b: PaneNode };
type Workspace = { id: number; name: string; tree: PaneNode; color?: string };
type SnapNode = { kind: "leaf"; h: number; sftp?: boolean; tm?: string } |{ kind: "split"; dir: "h" | "v"; a: SnapNode; b: SnapNode };
type Snap = { ws: { name: string; color?: string; tree: SnapNode }[] };
const SNAP_KEY = "rt.session"; // layout delle tab aperte, riproposto all'avvio
const TAB_COLORS = ["#e5484d", "#3fb950", "#e5c07b", "#7c5cff"];
const readSnap = (): Snap | null => { try { return JSON.parse(localStorage.getItem(SNAP_KEY) ?? "null"); } catch { return null; } };
type HostKeyAsk = { id: number; host: string; port: number; alg: string; fp: string; changed: boolean };

const splitLeaf = (n: PaneNode | null, target: number, dir: "h" | "v", newSid: number): PaneNode => {
  if (!n) return { kind: "leaf", sid: newSid };
  if (n.kind === "leaf") return n.sid === target ? { kind: "split", dir, a: n, b: { kind: "leaf", sid: newSid } } : n;
  return { ...n, a: splitLeaf(n.a, target, dir, newSid), b: splitLeaf(n.b, target, dir, newSid) };
};

const removeLeaf = (n: PaneNode | null, target: number): PaneNode | null => {
  if (!n) return null;
  if (n.kind === "leaf") return n.sid === target ? null : n;
  const a = removeLeaf(n.a, target);
  const b = removeLeaf(n.b, target);
  if (!a) return b;
  if (!b) return a;
  return { ...n, a, b };
};

const leaves = (n: PaneNode): number[] => (n.kind === "leaf" ? [n.sid] : [...leaves(n.a), ...leaves(n.b)]);

// Layout piatto: ogni riquadro ha una chiave stabile (sid), quindi uno split non lo rimonta e la sessione SSH resta viva.
const GAP = 6; // spessore della barra tra due riquadri
const MIN = 120; // minimo per riquadro nella direzione dello split: sotto questa soglia si restringe senza sforare la finestra
type Box = { sid: number; x: number; y: number; w: number; h: number };
type Bar = { path: string; dir: "h" | "v"; x: number; y: number; w: number; h: number; a: number; avail: number };
const setRatio = (n: PaneNode, p: string, r: number): PaneNode =>
  n.kind === "leaf" ? n : p === "" ? { ...n, r } : p[0] === "0" ? { ...n, a: setRatio(n.a, p.slice(1), r) } : { ...n, b: setRatio(n.b, p.slice(1), r) };
const place = (n: PaneNode, x: number, y: number, w: number, h: number, path: string, boxes: Box[], bars: Bar[]): void => {
  if (n.kind === "leaf") return void boxes.push({ sid: n.sid, x, y, w, h });
  const avail = (n.dir === "h" ? w : h) - GAP;
  const lo = Math.max(0, Math.min(MIN, avail / 2)); // mai più dello spazio disponibile: nessuno sforamento
  const a = Math.min(Math.max((n.r ?? 0.5) * avail, lo), avail - lo);
  const b = avail - a;
  if (n.dir === "h") {
    bars.push({ path, dir: "h", x: x + a, y, w: GAP, h, a, avail });
    place(n.a, x, y, a, h, path + "0", boxes, bars);
    place(n.b, x + a + GAP, y, b, h, path + "1", boxes, bars);
  } else {
    bars.push({ path, dir: "v", x, y: y + a, w, h: GAP, a, avail });
    place(n.a, x, y, w, a, path + "0", boxes, bars);
    place(n.b, x, y + a + GAP, w, b, path + "1", boxes, bars);
  }
};

function Layout({ tree, pane, onRatio }: { tree: PaneNode; pane: (sid: number) => React.ReactNode; onRatio: (path: string, r: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const drag = useRef<{ bar: Bar; pos: number } | null>(null);
  useEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const boxes: Box[] = [], bars: Bar[] = [];
  place(tree, 0, 0, size.w, size.h, "", boxes, bars);
  const cw = Math.max(size.w, ...boxes.map((b) => b.x + b.w));
  const ch = Math.max(size.h, ...boxes.map((b) => b.y + b.h));
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const r = (d.bar.a + (d.bar.dir === "h" ? e.clientX : e.clientY) - d.pos) / d.bar.avail;
    const lo = Math.min(MIN, d.bar.avail / 2) / d.bar.avail;
    onRatio(d.bar.path, Math.min(Math.max(r, lo), 1 - lo));
  };
  return (
    <div ref={ref} className="layout">
      <div style={{ position: "relative", width: cw, height: ch }}>
        {boxes.map((b) => (
          <div key={b.sid} className="slot" style={{ left: b.x, top: b.y, width: b.w, height: b.h }}>{pane(b.sid)}</div>
        ))}
        {bars.map((b) => (
          <div key={"bar" + b.path} className={"bar " + b.dir} style={{ left: b.x, top: b.y, width: b.w, height: b.h }}
            onPointerDown={(e) => { if (b.avail <= 0) return;e.currentTarget.setPointerCapture(e.pointerId); drag.current = { bar: b, pos: b.dir === "h" ? e.clientX : e.clientY }; }}
            onPointerMove={move}
            onPointerUp={() => { drag.current = null; }}
            onDoubleClick={() => onRatio(b.path, 0.5)} />
        ))}
      </div>
    </div>
  );
}
const DARK = { background: "#14161c", foreground: "#d7dae0" };
const LIGHT = { background: "#fbfaf5", foreground: "#22252b", cursor: "#22252b", selectionBackground: "#cfd8f3" };

// Tema personalizzato: override dei colori CSS e della palette ANSI, uno per modalità (scuro / psycho).
type Mode = "dark" | "psycho";
type Skin = { ui: Record<string, string>; ansi: string[] };
const SKIN_KEY = "rt.theme";
const UI_KEYS: [string, string][] = [["--bg", "Sfondo"], ["--panel", "Pannelli"], ["--line", "Bordi"], ["--text", "Testo"], ["--muted", "Testo secondario"], ["--accent", "Accento"], ["--danger", "Pericolo"]];
const ANSI_NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"];
const ANSI_START = ["#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5", "#7f7f7f", "#ff0000", "#00ff00", "#ffff00", "#5c5cff", "#ff00ff", "#00ffff", "#ffffff"];
const modeOf = (p: boolean): Mode => (p ? "psycho" : "dark");
const readSkins = (): Partial<Record<Mode, Skin>> => { try { return JSON.parse(localStorage.getItem(SKIN_KEY) ?? "{}"); } catch { return {}; } };
const applySkin = (p: boolean) => {
  const st = document.documentElement.style;
  UI_KEYS.forEach(([k]) => st.removeProperty(k));
  Object.entries(readSkins()[modeOf(p)]?.ui ?? {}).forEach(([k, v]) => st.setProperty(k, v));
};
const termTheme = (p: boolean) => {
  const base: Record<string, string> = p ? LIGHT : DARK;
  const s = readSkins()[modeOf(p)];
  return {
    ...base,
    background: s?.ui["--bg"] ?? base.background,
    foreground: s?.ui["--text"] ?? base.foreground,
    cursor: s?.ui["--text"] ?? base.cursor,
    ...(s ? Object.fromEntries(ANSI_NAMES.map((n, i) => [n, s.ansi[i]])) : {}),
  };
};
const terms = new Set<Terminal>(); // per aggiornare il tema delle sessioni già aperte
const updateTerms = (p: boolean) => terms.forEach((t) => { t.options.theme = termTheme(p); });

// CSV: name,host,port,user,group,tags (con o senza riga di intestazione). Campi tra virgolette se contengono virgole (le tag sono separate da virgola).
const splitCsv = (l: string): string[] => {
  const out: string[] = [];
  let cur = "", q = false;
  for (let i = 0; i < l.length; i++) {
    const c = l[i];
    if (q) {
      if (c === '"' && l[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { out.push(cur.trim()); cur = ""; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
};
const csvCell = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
const parseCsv = (txt: string): Host[] => {
  const lines = txt.split(/\r?\n/).filter(Boolean).map(splitCsv);
  const hdr = lines[0]?.map((c) => c.toLowerCase());
  const named = hdr?.[0] === "name";
  const cols = named ? hdr! : ["name", "host", "port", "user", "group", "tags"];
  return (named ? lines.slice(1) : lines)
    .map((r) => {
      const v = (k: string) => r[cols.indexOf(k)] ?? "";
      return { ...emptyHost(), name: v("name") || v("host"), host: v("host"), port: Number(v("port")) || 22, user: v("user"), group: v("group"), tags: v("tags") };
    })
    .filter((h) => h.host);
};

let nextConn = 1; // id della connessione lato backend: cambia a ogni (ri)connessione della stessa scheda
// Conferme dell'output elaborato: i blocchi grandi subito, i piccoli raggruppati (a ogni conferma il backend manda il blocco seguente).
const ACK_NOW = 32 * 1024, ACK_WAIT = 8;
// WebGL conviene solo se accelerato: in software (VM, desktop remoto) è più lento del renderer DOM.
let gpu: boolean | undefined;
const hasGpu = () => {
  if (gpu === undefined) {
    const g = document.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
    gpu = !!g;
    g?.getExtension("WEBGL_lose_context")?.loseContext();
  }
  return gpu;
};
const writers = new Map<number, (d: string) => void>(); // sid -> invio tasti, usato dalla digitazione multipla
// Una richiesta alla volta: per Tauri ogni invoke è una chiamata HTTP a sé e due ravvicinate possono arrivare scambiate (tasti in disordine, misura vecchia).
// Quello che si aggiunge mentre una è in corso parte con la successiva.
const inOrder = <T,>(add: (waiting: T | undefined, next: T) => T, send: (v: T) => Promise<unknown>) => {
  let waiting: T | undefined, busy = false;
  const go = () => {
    if (busy || waiting === undefined) return;
    const v = waiting;
    waiting = undefined;
    busy = true;
    send(v).catch(() => {}).finally(() => { busy = false; go(); });
  };
  return (next: T) => { waiting = add(waiting, next); go(); };
};
// Nome unico per la sessione tmux di una tab: ripartito dal salvataggio al ripristino, nuovo altrimenti.
const tmName = (h: Host, sid: number) => (h.tmux ? `rt-${sid}-${Date.now().toString(36)}` : undefined);
const cids = new Map<number, number>(); // sid della scheda -> connessione corrente: cambia a ogni riconnessione, le statistiche la usano
const RETRIES = 10; // 10 tentativi x 3 s = 30 s
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fatal = (m: string) => m === "NEEDSECRET" || m.startsWith("AUTH:") || m.startsWith("HOSTKEY:");

const fmtUp = (s: number) => (s >= 86400 ? `${Math.floor(s / 86400)}g ${Math.floor((s % 86400) / 3600)}h` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`);
const gb = (kb: number) => (kb / 1048576).toFixed(1).replace(".", ",");

type Stats = { cpu: number; ram_used_kb: number; ram_total_kb: number; uptime_s: number; net_rx_bps: number; net_tx_bps: number; disk_used_kb: number; disk_total_kb: number };
const pct = (a: number, b: number) => (b ? Math.round((100 * a) / b) : 0);
const rate = (b: number) => (b >= 1048576 ? `${(b / 1048576).toFixed(1).replace(".", ",")} MB/s` : `${Math.round(b / 1024)} KB/s`);

// Ogni 5 s su un canale exec separato; solo Linux. Un solo giro alla volta (lo script dura ~1 s).
// cid: connessione SSH da interrogare; own: SFTP standalone (connessione dedicata, comando sftp_stats).
function StatRow({ cid, own, label, up, active }: { cid?: number; own: boolean; label: string; up: boolean; active: boolean }) {
  const [st, setSt] = useState<Stats | null>(null);
  useEffect(() => {
    if (!up || cid == null) return;
    let busy = false;
    const poll = () => {
      if (busy) return;
      busy = true;
      invoke<Stats>(own ? "sftp_stats" : "ssh_stats", { sid: cid }).then(setSt, () => {}).finally(() => { busy = false; }); // errore: resta l'ultimo valore
    };
    poll();
    const t = setInterval(poll, 5000);
    return () => clearInterval(t);
  }, [cid, own, up]);
  const data = !up ? "non connesso" : st
    ? `CPU ${Math.round(st.cpu)}% · RAM ${pct(st.ram_used_kb, st.ram_total_kb)}% (${gb(st.ram_used_kb)} / ${gb(st.ram_total_kb)} GB) · DISCO ${pct(st.disk_used_kb, st.disk_total_kb)}% (${gb(st.disk_used_kb)} / ${gb(st.disk_total_kb)} GB) · ↓ ${rate(st.net_rx_bps)} ↑ ${rate(st.net_tx_bps)} · uptime ${fmtUp(st.uptime_s)}`
    : "dati non disponibili";
  return <div className={"statrow" + (active ? " on" : "")}><b>{label}</b> {data}</div>;
}

// Data e ora correnti: un timer proprio, così non ri-renderizza tutta l'app ogni secondo.
function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 1000); return () => clearInterval(t); }, []);
  return (
    <div className="clock">
      {now.toLocaleDateString("it-IT", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
      <b> · {now.toLocaleTimeString("it-IT")}</b>
    </div>
  );
}

function StatusBar({ rows, onLog, logOpen }: { rows: { sid: number; cid?: number; own: boolean; label: string; up: boolean; active: boolean }[]; onLog: () => void; logOpen: boolean }) {
  return (
    <div className="statusbar">
      <div className="statrows">{rows.map((r) => <StatRow key={r.sid} {...r} />)}</div>
      <button className={logOpen ? "primary" : ""} onClick={onLog}>Log</button>
    </div>
  );
}

type TermProps = {
  tab: Tab; active: boolean; psycho: boolean; fontSize: number;
  keys: boolean; onFocus: () => void; // keys: riquadro evidenziato e nessuna finestra aperta, la tastiera spetta a lui
  onAuth: (msg: string) => void; onEnd: () => void; onZoom: (d: number) => void;
  onState: (s: "connecting" | "up" | "down") => void; onCmd: (c: string) => void;
  targets: (sid: number) => number[]; // sessioni che ricevono i tasti digitati qui
};

function TermView({ tab, active, psycho, fontSize, keys, onFocus, onAuth, onEnd, onZoom, onState, onCmd, targets }: TermProps) {
  const el = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | undefined>(undefined);
  const fit = useRef<FitAddon | undefined>(undefined);
  const conn = useRef({ cid: 0, off: [] as UnlistenFn[], gen: 0 });
  const cb = useRef({ onAuth, onEnd, onZoom, onState, onCmd });
  cb.current = { onAuth, onEnd, onZoom, onState, onCmd };
  const line = useRef("");
  // Prompt password in corso (riconosciuto dal testo del server): i tasti non entrano nel log fino a Invio o Ctrl+C.
  const secret = useRef(false);
  const gt = useRef(targets);
  gt.current = targets;
  const av = useRef(active);
  av.current = active;
  // Notifica a fine comando: un \r avvia il conteggio; output seguito da 2 s di silenzio con più di 10 s totali = comando finito.
  // shortcut: euristica, un comando muto o che non finisce con silenzio non notifica; la soglia 10 s è fissa.
  const pend = useRef<{ start: number; last: number } | null>(null);
  const quiet = useRef(0);
  const finish = () => {
    const p = pend.current;
    pend.current = null;
    if (!p || !p.last || Date.now() - p.start < 10000) return;
    if (av.current && document.hasFocus()) return;
    if ("Notification" in window && Notification.permission === "granted") new Notification("RudeTermi", { body: `${tab.host.name}: comando completato` });
  };

  // Disegno con la GPU, solo per i riquadri visibili (il browser concede 16 contesti WebGL in tutto). Senza GPU resta il renderer DOM.
  const gl = useRef<WebglAddon | undefined>(undefined);
  const draw = (on: boolean) => {
    const t = term.current;
    if (!t || on === !!gl.current) return;
    if (gl.current) {
      const used = [...t.element!.querySelectorAll("canvas")].map((c) => c.getContext("webgl2"));
      gl.current.dispose();
      gl.current = undefined;
      used.forEach((g) => g?.getExtension("WEBGL_lose_context")?.loseContext()); // libera subito la memoria video
      return;
    }
    if (!hasGpu()) return;
    const a = new WebglAddon();
    try {
      a.onContextLoss(() => { draw(false); fit.current?.fit(); }); // la cella del renderer DOM ha un'altra larghezza
      t.loadAddon(a);
      gl.current = a;
    } catch { a.dispose(); }
  };

  const resize = useRef(inOrder<{ cols: number; rows: number }>((_, s) => s, ({ cols, rows }) => invoke("ssh_resize", { sid: conn.current.cid, cols, rows })));
  const detach = () => { conn.current.off.forEach((u) => u()); conn.current.off = []; };
  // Una connessione alla volta: gen invalida i tentativi di una connessione sostituita o chiusa.
  const start = async (first: boolean) => {
    const t = term.current!;
    const c = conn.current;
    const gen = ++c.gen;
    detach();
    if (c.cid) invoke("ssh_close", { sid: c.cid }).catch(() => {});
    // Il riquadro prende misura solo dopo il primo layout: collegarsi prima aprirebbe il PTY a 80x24.
    for (let i = 0; i < 20 && av.current && !el.current?.offsetWidth; i++) await wait(10);
    for (let n = 1; n <= RETRIES; n++) {
      if (gen !== c.gen) return;
      cb.current.onState("connecting");
      const cid = (c.cid = nextConn++);
      cids.set(tab.sid, cid);
      // Un canale per connessione: output in binario e, per ultimo, l'esito della chiusura.
      const out = new Channel<ArrayBuffer | number[] | { clean: boolean }>();
      let live = true, done = 0, timer = 0, since = Date.now();
      const ack = () => { window.clearTimeout(timer); timer = 0; const n = done; done = 0; invoke("ssh_ack", { sid: cid, n }).catch(() => {}); };
      c.off.push(() => { live = false; });
      out.onmessage = (m) => {
        if (!live) return;
        if ("clean" in m) {
          if (gen !== c.gen) return;
          if (m.clean) return cb.current.onEnd(); // uscita voluta (Ctrl+D, exit): chiude la scheda
          t.write("\r\n\x1b[33m[connessione persa]\x1b[0m\r\n");
          cb.current.onState("connecting");
          // Caduta appena entrati (il server chiude ogni sessione): una pausa, altrimenti gli accessi ripartono a raffica.
          return void window.setTimeout(() => { if (gen === c.gen) start(false); }, Date.now() - since < 5000 ? 3000 : 0);
        }
        const bytes = new Uint8Array(m); // number[] se il protocollo di Tauri è bloccato (proxy, antivirus) e passa dal ripiego JSON
        // Conferma a elaborazione finita: se xterm resta indietro il backend aspetta, invece di riempire la memoria.
        t.write(bytes, () => { done += bytes.length; if (done >= ACK_NOW) ack(); else timer ||= window.setTimeout(ack, ACK_WAIT); });
        // shortcut: prompt riconosciuto solo se arriva intero in un blocco, es. "password:" o "[sudo] password for x:". Basta la coda.
        if (/password[^:\r\n]*:\s*$/i.test(new TextDecoder().decode(bytes.subarray(-256)))) secret.current = true;
        if (pend.current) { pend.current.last = Date.now(); window.clearTimeout(quiet.current); quiet.current = window.setTimeout(finish, 2000); }
      };
      try {
        // Dimensione reale prima del PTY: il server disegna il prompt in base alle colonne che conosce.
        fit.current?.fit();
        await invoke("connect", { sid: cid, host: tab.host, secret: tab.secret || null, remember: first && tab.remember, cols: t.cols, rows: t.rows, tmux: tab.tm ?? null, out });
        since = Date.now();
        if (gen !== c.gen) return invoke("ssh_close", { sid: cid }).catch(() => {});
        // Il ridimensionamento avvenuto durante il collegamento è andato perso: lo rimanda ora che il canale esiste.
        resize.current({ cols: t.cols, rows: t.rows });
        cb.current.onState("up");
        if (!first || n > 1) { t.reset(); t.write(`\x1b[32m[riconnesso — ${tab.tm ? "sessione tmux ripresa" : "nuova shell"}]\x1b[0m\r\n`); }
        return;
      } catch (err) {
        const m = String(err);
        detach();
        if (gen !== c.gen) return;
        if (fatal(m)) {
          if (m.startsWith("HOSTKEY:")) return void t.write(`\r\n\x1b[31m${m.slice(8)}\x1b[0m\r\n`);
          return cb.current.onAuth(m);
        }
        // shortcut: anche il primo collegamento fallito per rete ritenta; se il server è davvero giù si aspettano comunque 30 s.
        t.write(`\r\n\x1b[31m${m}\x1b[0m\r\n\x1b[33mRiconnessione… (${n}/${RETRIES})\x1b[0m`);
        await wait(3000);
      }
    }
    if (gen === c.gen) cb.current.onState("down");
    if (gen === c.gen) t.write("\r\n\x1b[31m[riconnessione fallita: usa ↻ per riprovare]\x1b[0m\r\n");
  };

  useEffect(() => {
    const t = new Terminal({
      cursorBlink: true, fontSize, fontFamily: "Cascadia Mono, Consolas, monospace",
      theme: termTheme(psycho),
    });
    const f = new FitAddon();
    // fit() a larghezza 0 (tab nascosta) riduce il buffer a 2x1 e rovina il prompt: lo blocco ovunque
    const fitRaw = f.fit.bind(f);
    f.fit = () => { if (el.current && el.current.offsetWidth > 0) fitRaw(); };
    t.loadAddon(f);
    t.open(el.current!);
    term.current = t;
    draw(active); // prima di fit(): con WebGL la cella ha un'altra larghezza, quindi cambiano le colonne
    f.fit();
    terms.add(t);
    fit.current = f;
    writers.set(tab.sid, inOrder<string>((a = "", d) => a + d, (data) => invoke("ssh_write", { sid: conn.current.cid, data })));
    if ("Notification" in window && Notification.permission === "default") Notification.requestPermission();
    t.onData((d) => {
      for (const s of gt.current(tab.sid)) writers.get(s)?.(d);
      if (d.includes("\r")) pend.current = { start: Date.now(), last: 0 };
      // shortcut: il comando è ricostruito dai tasti (niente frecce/Tab/vim); le password digitate ai prompt finiscono nel log. Solo in memoria.
      if (d.startsWith("\x1b")) return;
      for (const ch of d) {
        if (ch === "\r") { if (line.current.trim() && !secret.current) cb.current.onCmd(line.current.trim()); line.current = ""; secret.current = false; }
        else if (ch === "\x03") { line.current = ""; secret.current = false; }
        else if (ch === "\x7f") line.current = line.current.slice(0, -1);
        else if (ch >= " " && !secret.current) line.current += ch;
      }
    });
    t.onResize(resize.current);
    // Ctrl (Cmd su Mac) + rotella: zoom del testo (capture, così xterm non la consuma come scroll).
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      cb.current.onZoom(e.deltaY < 0 ? 1 : -1);
    };
    el.current!.addEventListener("wheel", wheel, { capture: true, passive: false });
    start(true);

    const ro = new ResizeObserver(() => el.current && el.current.offsetWidth > 0 && f.fit());
    ro.observe(el.current!);
    const c = conn.current;
    return () => {
      ro.disconnect();
      writers.delete(tab.sid);
      cids.delete(tab.sid);
      terms.delete(t);
      window.clearTimeout(quiet.current);
      c.gen++;
      detach();
      if (c.cid) invoke("ssh_close", { sid: c.cid }).catch(() => {});
      draw(false);
      t.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.sid]);

  // Riavvio manuale dal pulsante ↻ (rc cambia a ogni click).
  const firstRc = useRef(true);
  useEffect(() => {
    if (firstRc.current) { firstRc.current = false; return; }
    term.current?.reset(); // schermo, scrollback e modalità (es. vim): niente residui della sessione precedente
    line.current = "";
    start(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.rc]);

  useEffect(() => { if (term.current) term.current.options.theme = termTheme(psycho); }, [psycho]);
  useEffect(() => {
    if (!term.current) return;
    term.current.options.fontSize = fontSize;
    fit.current?.fit();
  }, [fontSize]);
  useEffect(() => { draw(active); if (active) { fit.current?.fit(); if (term.current) term.current.refresh(0, term.current.rows - 1); } }, [active]);
  // La tastiera segue il riquadro evidenziato; con una finestra aperta sopra non va a nessun terminale.
  useEffect(() => {
    if (!keys) return void term.current?.blur();
    // A evento concluso, così un clic su un altro campo ha già spostato il focus: a chi sta scrivendo altrove non si toglie la tastiera.
    const id = window.setTimeout(() => {
      const a = document.activeElement;
      if (a?.matches("input, textarea, select") && !a.closest(".term")) return;
      term.current?.focus();
    });
    return () => window.clearTimeout(id);
  }, [keys]);

  return <div ref={el} className="term" onFocus={onFocus} style={active ? undefined : { visibility: "hidden", position: "absolute", inset: 0, pointerEvents: "none" }} />;
}

function GroupSelect({ value, options, onChange }: { value: string; options: string[]; onChange: (v: string) => void }) {
  const [creating, setCreating] = useState(false);
  return (
    <label>
      Gruppo
      <select
        value={creating ? "__new__" : value}
        onChange={(e) => {
          const v = e.target.value;
          if (v === "__new__") {
            setCreating(true);
            onChange("");
          } else {
            setCreating(false);
            onChange(v);
          }
        }}
      >
        <option value="">Senza gruppo</option>
        {options.map((g) => <option key={g} value={g}>{g}</option>)}
        {value && !options.includes(value) && <option value={value}>{value}</option>}
        <option value="__new__">+ Nuovo gruppo…</option>
      </select>
      {creating && (
        <input autoFocus placeholder="Nome nuovo gruppo" value={value} onChange={(e) => onChange(e.target.value)} />
      )}
    </label>
  );
}

// Posiziona un menu contestuale dentro la finestra: sopra l'ancora se non c'è spazio sotto, scorrevole se non ci sta.
function placeCtx(el: HTMLElement, x: number, y: number, up = y) {
  const M = 8;
  el.style.maxHeight = "";
  let top = y + el.offsetHeight > innerHeight - M ? up - el.offsetHeight : y;
  if (top < M) { top = M; el.style.maxHeight = `${innerHeight - 2 * M}px`; }
  el.style.left = `${Math.max(M, Math.min(x, innerWidth - el.offsetWidth - M))}px`;
  el.style.top = `${top}px`;
}

type UpdInfo = { version: string; notes: string; url: string; sha256: string };

export default function App() {
  const [hosts, setHosts] = useState<Host[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [folderRows, setFolderRows] = useState<Folder[]>([]);
  const [folderNew, setFolderNew] = useState<{ name: string; local_only: boolean } | null>(null);
  const [view, setView] = useState<"host" | "profile" | "sync">("host");
  const [scfg, setScfg] = useState<SyncCfg | null>(null);
  const [syncState, setSyncState] = useState<SyncState>({ configured: false, unlocked: false, has_pin: false });
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [closing, setClosing] = useState<number[]>([]); // sid in chiusura: restano 150 ms con l'animazione di uscita
  const [unlockView, setUnlockView] = useState<"unlock" | "email" | "otp">("unlock");
  const [unlockPinMode, setUnlockPinMode] = useState(false);
  const [unlockSecret, setUnlockSecret] = useState("");
  const [recEmail, setRecEmail] = useState("");
  const [recOtp, setRecOtp] = useState("");
  const [recPin, setRecPin] = useState("");
  const [unlockErr, setUnlockErr] = useState("");
  const [masterPass, setMasterPass] = useState("");
  const [pinPass, setPinPass] = useState("");
  const [sstat, setSstat] = useState({ state: "off", msg: "" });
  const [draft, setDraft] = useState<Host | null>(null);
  const [pdraft, setPdraft] = useState<Profile | null>(null);
  const [pass, setPass] = useState(""); // password nuova del draft (host o profilo); vuoto = invariata
  const [query, setQuery] = useState("");
  const [folderSel, setFolderSel] = useState<string | null>(null); // cartella che filtra la parte centrale
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeWs, setActiveWs] = useState<number | null>(null);
  const [activeSid, setActiveSid] = useState<number | null>(null);
  const [splitPick, setSplitPick] = useState<{ wsId: number; targetSid: number; dir: "h" | "v" } | null>(null);
  const [splitQuery, setSplitQuery] = useState("");
  const [hkAsk, setHkAsk] = useState<HostKeyAsk | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [secret, setSecret] = useState("");
  const [remember, setRemember] = useState(true);
  const [wiz, setWiz] = useState<Wizard | null>(null);
  const [wizProf, setWizProf] = useState<Profile | null>(null); // «+ Nuovo profilo…» dentro il wizard
  useEffect(() => { if (!wiz) setWizProf(null); }, [wiz]);
  // Cambiando tab (da qualsiasi punto) la sessione a fuoco diventa una pane di quel workspace: l'ultima usata, altrimenti la prima.
  const lastPane = useRef(new Map<number, number>()); // workspace -> ultimo riquadro usato
  useEffect(() => {
    const w = workspaces.find((x) => x.id === activeWs);
    if (!w) return;
    const sids = leaves(w.tree);
    if (activeSid != null && sids.includes(activeSid)) return void lastPane.current.set(w.id, activeSid);
    const last = lastPane.current.get(w.id);
    setActiveSid(last != null && sids.includes(last) ? last : sids[0]);
  }, [activeWs, activeSid]);
  const [psycho, setPsycho] = useState(() => localStorage.getItem("psycho") === "1");
  const nextSid = useRef(1);
  const [ping, setPing] = useState<Record<number, number | null>>({}); // ms, null = KO
  const [misses, setMisses] = useState<Record<number, number>>({}); // ping KO consecutivi per host
  const [tstate, setTstate] = useState<Record<number, string>>({});
  const [motd, setMotd] = useState<Record<number, { ver: string; at: number }>>({});
  const [logs, setLogs] = useState<Record<number, { t: string; c: string }[]>>({});
  const [logOpen, setLogOpen] = useState(false);
  const hostsRef = useRef<Host[]>([]);
  hostsRef.current = hosts;
  const [sel, setSel] = useState<number | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; up?: number; host?: Host; profile?: Profile; folder?: string; recent?: boolean } | null>(null);
  const [folderDel, setFolderDel] = useState<{ name: string; n: number; typed: string } | null>(null); // Elimina tutto: conferma col nome
  // Finestra interna al posto di confirm: askBox risolve true/false.
  const [dlg, setDlg] = useState<{ msg: string; ok: string; danger?: boolean; res: (v: boolean) => void } | null>(null);
  const askBox = (msg: string, o: { ok?: string; danger?: boolean } = {}) => new Promise<boolean>((res) => setDlg({ msg, ok: o.ok ?? "OK", danger: o.danger, res }));
  const closeDlg = (v: boolean) => { dlg?.res(v); setDlg(null); };
  // Notifiche in basso a destra: verdi (notifyOk) per salvataggi e creazioni, rosse (notify) per errori ed eliminazioni.
  const [toasts, setToasts] = useState<{ id: number; msg: string; ok: boolean; out?: boolean }[]>([]);
  const toastSeq = useRef(0);
  const dismissToast = (id: number) => {
    setToasts((t) => t.map((x) => (x.id === id ? { ...x, out: true } : x)));
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 200);
  };
  const pushToast = (msg: string, ok: boolean) => {
    const id = ++toastSeq.current;
    setToasts((t) => [...t, { id, msg, ok }]);
    setTimeout(() => dismissToast(id), ok ? 3000 : 6000);
  };
  const notify = (msg: string) => pushToast(msg, false);
  const notifyOk = (msg: string) => pushToast(msg, true);
  const [ntp, setNtp] = useState(() => { try { return { server: "pool.ntp.org", every: 3600, ...JSON.parse(localStorage.getItem("rt.ntp") ?? "{}") }; } catch { return { server: "pool.ntp.org", every: 3600 }; } });
  const [ntpDraft, setNtpDraft] = useState(ntp); // campi della sezione NTP: applicati solo al blur
  const [ntpMsg, setNtpMsg] = useState<string>("");
  const [fontSize, setFontSize] = useState(() => Number(localStorage.getItem("fontSize")) || 14);
  const zoom = (d: number) => setFontSize((f) => {
    const n = Math.min(32, Math.max(8, f + d));
    localStorage.setItem("fontSize", String(n));
    return n;
  });
  const restart = (sid: number) => setTabs((t) => t.map((x) => (x.sid === sid ? { ...x, rc: x.rc + 1 } : x)));
  const [bcast, setBcast] = useState<Record<number, boolean>>({}); // digitazione multipla per workspace
  const [ren, setRen] = useState<{ id: number; v: string } | null>(null); // tab in rinomina
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; wsId: number } | null>(null);
  const [sideMenu, setSideMenu] = useState<{ x: number; y: number; wsId: number } | null>(null); // tasto destro su «Sessioni aperte»
  const [closeAsk, setCloseAsk] = useState<{ sid: number; host: Host } | null>(null); // «Chiudi» su un host non salvato
  const [pal, setPal] = useState<{ q: string; i: number } | null>(null); // ricerca globale (Ctrl+K)
  const [importOpen, setImportOpen] = useState(false);
  const [hostView, setHostView] = useState<"grid" | "list">("grid");
  const [themeDraft, setThemeDraft] = useState<Skin | null>(null);
  const [recent, setRecent] = useState<RecentItem[]>(() => JSON.parse(localStorage.getItem("rt.recent") ?? "[]"));
  const [recentOn, setRecentOn] = useState(() => localStorage.getItem("rt.recentOn") !== "0"); // Impostazioni: Recenti attivo (default sì)
  const toggleRecent = (on: boolean) => { localStorage.setItem("rt.recentOn", on ? "1" : "0"); setRecentOn(on); };
  const [checking, setChecking] = useState(false);
  // Aggiornamento: l'etichetta compare all'avvio; il popup solo al click. «Annulla/Ignora» vale per la sessione.
  const isWin = navigator.userAgent.includes("Windows");
  const [upd, setUpd] = useState<UpdInfo | null>(null);
  const [updIgnored, setUpdIgnored] = useState("");
  const [updOpen, setUpdOpen] = useState(false);
  const [updPhase, setUpdPhase] = useState<"idle" | "downloading" | "ready">("idle");
  const [updPct, setUpdPct] = useState(0);
  const updStarted = useRef(false);
  const findUpdate = async (manual: boolean) => {
    setChecking(true);
    try {
      const u = await invoke<UpdInfo | null>("check_update");
      if (u) setUpd(u);
      else if (manual) notifyOk(`RudeTermi è già aggiornato (v${version}).`);
      if (u && manual) setUpdOpen(true);
    } catch (e) {
      if (manual) notify(`Aggiornamento non riuscito: ${e}`);
    } finally {
      setChecking(false);
    }
  };
  // Una volta per avvio, dopo PIN/password (o subito se non ci sono).
  const startupUpdate = () => {
    if (updStarted.current) return;
    updStarted.current = true;
    // Dopo «Ricorda dopo» l'exe nuovo è stato installato alla chiusura: avvisa qui.
    const pending = localStorage.getItem("rt.updPending");
    if (pending) {
      localStorage.removeItem("rt.updPending");
      if (pending === version) notifyOk(`Aggiornamento effettuato: sei alla versione ${version}.`);
    }
    findUpdate(false);
  };
  const downloadUpd = async () => {
    if (!upd) return;
    setUpdPhase("downloading");
    setUpdPct(0);
    const un = await listen<{ done: number; total: number }>("upd-progress", (e) => {
      if (e.payload.total > 0) setUpdPct(Math.round((e.payload.done / e.payload.total) * 100));
    });
    try {
      await invoke("download_update");
      localStorage.setItem("rt.updPending", upd.version);
      setUpdPhase("ready");
    } catch (e) {
      setUpdPhase("idle");
      notify(`Download non riuscito: ${e}`);
    } finally {
      un();
    }
  };
  const applyUpd = async () => {
    try {
      await invoke("apply_update");
    } catch (e) {
      notify(`Riavvio non riuscito: ${e}`);
    }
  };
  const openRelease = async () => {
    if (!upd) return;
    try {
      await invoke("open_release", { url: upd.url });
    } catch (e) {
      notify(`${e}`);
    }
  };
  const updVisible = !!upd && (updPhase === "ready" || upd.version !== updIgnored);
  const [sideMini, setSideMini] = useState(() => localStorage.getItem("rt.sideMini") === "1");
  const [openFold, setOpenFold] = useState<Record<string, boolean>>({});
  const [clip, setClip] = useState<{ mode: "cut" | "copy"; host: Host } | null>(null); // Taglia / Copia host, per Incolla
  const [hren, setHren] = useState<{ id: number; v: string } | null>(null); // rinomina inline della card
  const [pwAsk, setPwAsk] = useState<{ title: string; need: boolean; run: (pw: string) => Promise<void> } | null>(null); // password del file Sync
  const [pwVal, setPwVal] = useState("");
  const syncFile = useRef<HTMLInputElement>(null);
  const hrenEsc = useRef(false); // Esc sulla rinomina: il blur successivo non deve salvare
  const [snapReady, setSnapReady] = useState(false); // false finché l'utente non ha risposto al ripristino: non sovrascrive lo snapshot
  const [restoreAsk, setRestoreAsk] = useState(false);
  useEffect(() => {
    if (readSnap()?.ws?.length) setRestoreAsk(true);
    else setSnapReady(true);
  }, []);
  useEffect(() => {
    if (!snapReady) return;
    const toSnap = (n: PaneNode): SnapNode | null => {
      if (n.kind === "leaf") {
        const t = tabs.find((x) => x.sid === n.sid);
        if (t?.host.id == null) return null;
        return { kind: "leaf", h: t.host.id, ...(t.sftpFor != null || t.sftpOnly ? { sftp: true } : {}), ...(t.tm ? { tm: t.tm } : {}) };
      }
      const a = toSnap(n.a), b = toSnap(n.b);
      return !a ? b : !b ? a : { kind: "split", dir: n.dir, a, b };
    };
    const ws = workspaces.flatMap((w) => { const tree = toSnap(w.tree); return tree ? [{ name: w.name, color: w.color, tree }] : []; });
    if (ws.length) localStorage.setItem(SNAP_KEY, JSON.stringify({ ws }));
    else localStorage.removeItem(SNAP_KEY);
  }, [workspaces, tabs, snapReady]);
  const restoreSession = () => {
    for (const sw of readSnap()?.ws ?? []) {
      const build = (n: SnapNode): PaneNode | null => {
        if (n.kind === "split") { const a = build(n.a), b = build(n.b); return !a ? b : !b ? a : { kind: "split", dir: n.dir, a, b }; }
        const host = hostsRef.current.find((h) => h.id === n.h);
        if (!host) return null;
        const sid = nextSid.current++;
        // Pannello SFTP in split: ripartito come SFTP dedicato, nella stessa tab.
        setTabs((t) => [...t, { sid, host, secret: "", remember: false, rc: 0, ...(n.sftp ? { sftpOnly: true } : { tm: n.tm ?? tmName(host, sid) }) }]);
        return { kind: "leaf", sid };
      };
      const tree = build(sw.tree);
      if (!tree) continue;
      const id = leaves(tree)[0];
      setWorkspaces((ws) => [...ws, { id, name: sw.name, tree, color: sw.color }]);
      setActiveWs(id);
      setActiveSid(id);
    }
    setRestoreAsk(false);
    setSnapReady(true);
  };
  // sessioni che ricevono i tasti digitati in `sid`: tutto il workspace se la digitazione multipla è attiva
  // Solo i terminali ricevono la digitazione multipla: i pannelli SFTP no.
  const isTerm = (s: number) => { const t = tabs.find((x) => x.sid === s); return !!t && !t.sftpFor && !t.sftpOnly; };
  const targetsOf = (sid: number): number[] => {
    const w = workspaces.find((x) => leaves(x.tree).includes(sid));
    return w && bcast[w.id] ? leaves(w.tree).filter(isTerm) : [sid];
  };
  const setTabColor = (wsId: number, color?: string) => setWorkspaces((ws) => ws.map((x) => (x.id === wsId ? { ...x, color } : x)));

  const syncBor = () => invoke<string>("sync_bor").then((msg) => { reload(); notifyOk(msg); }).catch((e) => notify(`Aggiornamento BOR fallito: ${e}`));

  const reload = () => {
    invoke<Host[]>("list_hosts").then(setHosts);
    invoke<Profile[]>("list_profiles").then(setProfiles);
    invoke<Folder[]>("list_folders").then(setFolderRows);
  };
  useEffect(() => { reload(); }, []);
  // Versione BOROS per host BOR: salvata nel DB, aggiornata dagli eventi del backend.
  useEffect(() => {
    invoke<Motd[]>("motd_list").then((rows) => setMotd(Object.fromEntries(rows.map((r) => [r.id, { ver: r.ver, at: r.at }]))));
    const un = listen<Motd>("motd", (e) => setMotd((m) => ({ ...m, [e.payload.id]: { ver: e.payload.ver, at: e.payload.at } })));
    return () => { un.then((f) => f()); };
  }, []);
  // Sync remoto: stato dal backend e ricarica quando arrivano modifiche da un altro dispositivo.
  useEffect(() => {
    const un = [
      listen<{ state: string; msg: string }>("sync-status", (e) => setSstat(e.payload)),
      listen("sync-changed", reload),
      listen("bor-synced", reload),
      listen<HostKeyAsk>("hostkey-ask", (e) => setHkAsk(e.payload)),
    ];
    invoke("sync_now"); // il primo stato può essere stato emesso prima che ascoltassimo
    return () => un.forEach((u) => u.then((f) => f()));
  }, []);
  // Ultima config caricata/salvata: confrontata con scfg per sapere se ci sono modifiche non salvate.
  const syncBase = useRef("");
  const refreshSync = async () => {
    const st = await invoke<SyncState>("sync_state");
    setSyncState(st);
    if (st.unlocked || !st.configured) {
      const c = await invoke<SyncCfg>("sync_get");
      setScfg(c);
      syncBase.current = JSON.stringify(c);
    }
    return st;
  };
  useEffect(() => {
    refreshSync().then((st) => {
      if (st.configured && !st.unlocked) {
        setUnlockPinMode(st.has_pin);
        setUnlockSecret("");
        setUnlockErr("");
        setUnlockOpen(true);
      } else startupUpdate();
    });
  }, []);
  useEffect(() => { if (view === "sync") refreshSync(); }, [view]);
  // NTP: misura all'avvio e poi ogni intervallo (60 s – 1 h). Solo misura, non cambia l'orologio.
  const checkNtp = (server: string) => invoke<number>("ntp_offset", { server })
    .then((d) => setNtpMsg(`Scarto ${d >= 0 ? "+" : "−"}${Math.abs(d * 1000).toFixed(0)} ms · controllo alle ${new Date().toLocaleTimeString("it-IT")}`))
    .catch((e) => setNtpMsg(String(e)));
  useEffect(() => {
    checkNtp(ntp.server);
    const every = Math.min(3600, Math.max(60, Number(ntp.every) || 60));
    const t = setInterval(() => checkNtp(ntp.server), every * 1000);
    return () => clearInterval(t);
  }, [ntp.server, ntp.every]);
  const commitNtp = () => {
    const c = { server: ntpDraft.server.trim() || "pool.ntp.org", every: Math.min(3600, Math.max(60, Number(ntpDraft.every) || 60)) };
    localStorage.setItem("rt.ntp", JSON.stringify(c));
    setNtp(c); setNtpDraft(c);
    notifyOk("NTP aggiornato");
  };
  const saveSync = async () => {
    if (!scfg) return false;
    try {
      await invoke("sync_set", {
        cfg: { ...scfg, interval: Math.max(30, Number(scfg.interval) || 300) },
        master: masterPass,
        pin: pinPass.trim() ? pinPass.trim() : null,
      });
      setMasterPass("");
      setPinPass("");
      await refreshSync();
      notifyOk("Impostazioni Sync salvate");
      return true;
    } catch (e) { notify(String(e)); return false; }
  };
  const syncDirty = () => !!scfg && (JSON.stringify(scfg) !== syncBase.current || masterPass !== "" || pinPass !== "");
  // Uscita dalla vista Sync con modifiche non salvate: chiede prima di proseguire.
  const [leaveAsk, setLeaveAsk] = useState<(() => void) | null>(null);
  const leaveSync = (then: () => void) => (view === "sync" && syncDirty() ? setLeaveAsk(() => then) : then());
  // Controllo TCP di tutti gli host salvati all'avvio e ogni 15 s, in parallelo; un solo controllo per host alla volta.
  useEffect(() => {
    const inflight = new Set<number>();
    // Le risposte arrivano una per host: si applicano insieme, altrimenti ogni host ridisegna tutta l'app.
    const got = new Map<number, number | null>();
    let flush = 0;
    const apply = () => {
      flush = 0;
      const all = [...got];
      got.clear();
      setPing((p) => ({ ...p, ...Object.fromEntries(all) }));
      setMisses((m) => ({ ...m, ...Object.fromEntries(all.map(([id, ms]) => [id, ms === null ? (m[id] ?? 0) + 1 : 0])) }));
    };
    const done = (id: number, ms: number | null) => { inflight.delete(id); got.set(id, ms); flush ||= window.setTimeout(apply, 250); };
    const check = () => hostsRef.current.forEach((h) => {
      if (h.id == null || h.no_ping || inflight.has(h.id)) return;
      const id = h.id;
      inflight.add(id);
      invoke<number>("ping_host", { host: h.host, port: h.port }).then((ms) => done(id, ms), () => done(id, null));
    });
    const t = setInterval(check, 15000);
    check(); // subito: rilanciato anche quando la lista host cambia (primo caricamento incluso)
    return () => { clearInterval(t); window.clearTimeout(flush); };
  }, [hosts.length]);
  const dot = (h: Host) => {
    const mine = tabs.filter((t) => t.host.id === h.id).map((t) => tstate[t.sid]);
    const p = h.id == null ? undefined : ping[h.id];
    // Sessione viva = verde; ping KO per 2 cicli con sessione viva = giallo (il keepalive dirà se cade).
    if (mine.includes("down")) return ["ko", p];
    if (mine.includes("connecting")) return ["wait", p];
    if (mine.includes("up")) return [h.id != null && (misses[h.id] ?? 0) >= 2 ? "wait" : "ok", p];
    if (h.no_ping) return ["off", undefined];
    return p === undefined ? ["wait", p] : p === null ? ["ko", p] : ["ok", p];
  };
  useEffect(() => {
    document.documentElement.dataset.theme = psycho ? "psycho" : "dark";
    localStorage.setItem("psycho", psycho ? "1" : "0");
    applySkin(psycho);
  }, [psycho]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPal({ q: "", i: 0 }); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const groupNames = useMemo(
    () => [...new Set([...hosts.map((h) => h.group.trim()), ...folderRows.map((f) => f.name)].filter(Boolean))].sort(),
    [hosts, folderRows],
  );
  const groups = useMemo(() => {
    const q = query.toLowerCase();
    const m = new Map<string, Host[]>();
    for (const h of hosts) {
      if (q && !`${h.name} ${h.host} ${h.group} ${h.tags}`.toLowerCase().includes(q)) continue;
      const g = h.group || "Senza gruppo";
      if (folderSel && g !== folderSel) continue;
      m.set(g, [...(m.get(g) ?? []), h]);
    }
    return [...m.entries()];
  }, [hosts, query, folderSel]);
  const matchHosts = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? hosts.filter((h) => `${h.name} ${h.host} ${h.group} ${h.tags}`.toLowerCase().includes(q)) : [];
  }, [hosts, query]);

  const saveRecent = (n: RecentItem[]) => { localStorage.setItem("rt.recent", JSON.stringify(n)); setRecent(n); };
  const openSession = (host: Host, sec = "", rem = false) => {
    if (recentOn) saveRecent([host.id ?? host, ...recent.filter((r) => !sameRecent(r, host))].slice(0, 5));
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); // es. Invio nella ricerca: la tastiera passa al terminale nuovo
    const sid = nextSid.current++;
    setTabs((t) => [...t, { sid, host, secret: sec, remember: rem, rc: 0, tm: tmName(host, sid) }]);
    setWorkspaces((w) => [...w, { id: sid, name: host.name, tree: { kind: "leaf", sid } }]);
    setActiveWs(sid);
    setActiveSid(sid);
  };
  const splitPane = (wsId: number, targetSid: number, dir: "h" | "v", host: Host) => {
    const sid = nextSid.current++;
    setTabs((t) => [...t, { sid, host, secret: "", remember: false, rc: 0, tm: tmName(host, sid) }]);
    setWorkspaces((ws) => ws.map((w) => (w.id === wsId ? { ...w, tree: splitLeaf(w.tree, targetSid, dir, sid) } : w)));
    setActiveSid(sid);
  };
  // Pannello SFTP affiancato al terminale dell'host; senza terminale aperto ne apre uno con il pannello accanto.
  // Con un terminale aperto per l'host: SFTP affiancato in split. Senza: tab SFTP standalone (riusa quello già aperto).
  // fromSid: terminale del pannello cliccato; senza, quello attivo se è dell'host, altrimenti il primo.
  const openSftp = (host: Host, fromSid?: number) => {
    const same = tabs.filter((t) => !t.sftpFor && !t.sftpOnly && host.id != null && t.host.id === host.id);
    const term = same.find((t) => t.sid === (fromSid ?? activeSid)) ?? same[0];
    const ws = term && workspaces.find((w) => leaves(w.tree).includes(term.sid));
    if (term && ws) {
      const sid = nextSid.current++;
      setTabs((t) => [...t, { sid, host, secret: "", remember: false, rc: 0, sftpFor: term.sid }]);
      setWorkspaces((ws2) => ws2.map((w) => (w.id === ws.id ? { ...w, tree: splitLeaf(w.tree, term.sid, "h", sid) } : w)));
      setActiveSid(sid);
      return;
    }
    const own = tabs.find((t) => t.sftpOnly && host.id != null && t.host.id === host.id);
    const ownWs = own && workspaces.find((w) => leaves(w.tree).includes(own.sid));
    if (own && ownWs) {
      setActiveWs(ownWs.id);
      setActiveSid(own.sid);
      return;
    }
    const sid = nextSid.current++;
    setTabs((t) => [...t, { sid, host, secret: "", remember: false, rc: 0, sftpOnly: true }]);
    setWorkspaces((w) => [...w, { id: sid, name: `${host.name} · SFTP`, tree: { kind: "leaf", sid } }]);
    setActiveWs(sid);
    setActiveSid(sid);
  };
  const closeTab = (sid: number) => {
    // Chiusura voluta: la sessione tmux sull'host va terminata (la riconnessione non passa di qui).
    const tm = tabs.find((x) => x.sid === sid)?.tm, cid = cids.get(sid);
    if (tm && cid != null) invoke("tmux_kill", { sid: cid, name: tm }).catch(() => {});
    setClosing((c) => [...c, sid]);
    setTimeout(() => { closeNow(sid); setClosing((c) => c.filter((x) => x !== sid)); }, 150);
  };
  const closeNow = (sid: number) => {
    // Riquadro attivo chiuso: il focus passa a quello rimasto nella stessa tab (altrimenti le metriche sparirebbero).
    const wsOf = workspaces.find((w) => leaves(w.tree).includes(sid));
    const left = wsOf && removeLeaf(wsOf.tree, sid);
    const rest = left ? leaves(left) : [];
    setTabs((t) => t.filter((x) => x.sid !== sid));
    setWorkspaces((ws) => {
      const next = ws
        .map((w) => ({ ...w, tree: removeLeaf(w.tree, sid)! }))
        .filter((w) => w.tree != null);
      if (activeWs != null && !next.some((w) => w.id === activeWs)) {
        setActiveWs(next[0]?.id ?? null);
      }
      return next;
    });
    setActiveSid((a) => (a === sid ? (rest[0] ?? null) : a));
  };
  // Password mancante o rifiutata: chiudi la scheda e chiedila.
  const onAuth = (tab: Tab, msg: string) => {
    closeTab(tab.sid);
    setSecret("");
    setRemember(true);
    setAsking({ host: tab.host, msg: msg === "NEEDSECRET" ? "Nessuna password salvata." : msg.replace("AUTH:", "") });
  };

  // Pannello con il focus del workspace, oppure il primo pannello SSH (no sftpOnly).
  const sideSid = (wsId: number) => {
    const w = workspaces.find((x) => x.id === wsId);
    const sids = w ? leaves(w.tree).filter((s) => tabs.some((t) => t.sid === s && !t.sftpOnly)) : [];
    return sids.find((s) => s === activeSid) ?? sids[0];
  };
  const goTo = (wsId: number) => {
    const sid = sideSid(wsId);
    if (sid == null) return notify("Nessuna tab SSH aperta per questo host");
    leaveSync(() => { setView("host"); setActiveWs(wsId); setActiveSid(sid); });
  };
  const closeFromSide = (wsId: number) => {
    const sid = sideSid(wsId);
    if (sid == null) return notify("Nessuna tab SSH aperta per questo host");
    const h = tabs.find((t) => t.sid === sid)!.host;
    const known = hosts.some((x) => x.host.toLowerCase() === h.host.toLowerCase() && x.port === h.port);
    if (known) return closeTab(sid);
    setCloseAsk({ sid, host: h });
  };
  // «Salva»: apre il wizard precompilato come Recenti → Salva; la tab resta aperta.
  const saveFromClose = () => {
    if (!closeAsk) return;
    const t = tabs.find((x) => x.sid === closeAsk.sid);
    setCloseAsk(null);
    setWiz({ ...wizFor(closeAsk.host), pass: t?.remember ? t.secret : "", reduced: true });
  };

  const select = (h: Host) => { setPdraft(null); setPass(""); setDraft(h); };
  const selectProfile = (p: Profile) => { setDraft(null); setPass(""); setPdraft(p); };

  const saveHost = async () => {
    if (!draft || !draft.name || !draft.host || (!draft.profile_id && !draft.user)) return notify("Servono nome, host e user (o un profilo).");
    await invoke("save_host", { host: draft, secret: draft.profile_id || !pass ? null : pass });
    setDraft(null); setPass("");
    reload();
    notifyOk("Host salvato correttamente");
  };
  const removeHost = async () => {
    if (draft?.id == null || !(await askBox(`Eliminare "${draft.name}"?`, { ok: "Elimina", danger: true }))) return;
    await invoke("delete_host", { id: draft.id });
    setDraft(null);
    reload();
    notify(`Host "${draft.name}" eliminato`);
  };
  const saveProfile = async () => {
    if (!pdraft || !pdraft.name || !pdraft.user) return notify("Servono nome e user.");
    await invoke("save_profile", { profile: pdraft, secret: pass || null });
    setPdraft(null); setPass("");
    reload();
    notifyOk(pdraft.id == null ? "Profilo creato correttamente" : "Profilo salvato correttamente");
  };
  const removeProfile = async () => {
    if (pdraft?.id == null || !(await askBox(`Eliminare "${pdraft.name}"?`, { ok: "Elimina", danger: true }))) return;
    try {
      await invoke("delete_profile", { id: pdraft.id });
      setPdraft(null);
      reload();
      notify("Profilo eliminato");
    } catch (e) { notify(String(e)); }
  };

  const onSearchEnter = () => {
    const t = parseTarget(query);
    const known = t && hosts.find((h) => h.host.toLowerCase() === t.host.toLowerCase() && h.port === t.port);
    if (known) { setQuery(""); return openSession(known); }
    if (t && /^[\d.]+$/.test(t.host)) { // IP: connessione diretta
      setQuery("");
      return setWiz({ step: 1, host: t.host, port: t.port, name: t.host, group: "", profileId: null, user: t.user, pass: "", key: "" });
    }
    if (matchHosts.length === 1) { setQuery(""); openSession(matchHosts[0]); } // nome: solo se univoco
  };
  const finishWizard = async (w: Wizard) => {
    const manual = w.profileId == null;
    const saved = await invoke<Host>("save_host", {
      host: { ...emptyHost(), name: w.name, host: w.host, port: w.port, group: w.group.trim(), user: manual ? w.user : "", key_path: manual ? w.key : "", profile_id: w.profileId },
      secret: manual && w.pass ? w.pass : null,
    });
    setWiz(null);
    reload();
    notifyOk("Host salvato correttamente");
    if (w.reduced) return; // salvataggio da Recenti: la sessione resta com'è
    if (w.split) splitPane(w.split.wsId, w.split.targetSid, w.split.dir, saved);
    else openSession(saved);
  };
  const createProfileInWizard = async () => {
    if (!wizProf || !wiz) return;
    if (!wizProf.name || !wizProf.user) return notify("Servono nome e user.");
    try {
      const id = await invoke<number>("save_profile", { profile: wizProf, secret: pass || null });
      setPass(""); setWizProf(null); reload();
      setWiz((w) => (w ? { ...w, profileId: id } : w));
      notifyOk("Profilo creato correttamente");
    } catch (e) { notify(String(e)); }
  };
  const wizNext = (w: Wizard) => {
    if (wizProf) return notify("Crea o annulla il nuovo profilo prima di salvare l'host.");
    if (!w.name.trim() || (w.profileId == null && !w.user.trim())) return;
    finishWizard(w);
  };
  // Connetti senza salvare: l'host resta solo in Recenti.
  const connectWiz = (w: Wizard) => {
    if (wizProf) return notify("Crea o annulla il nuovo profilo prima di connetterti.");
    const manual = w.profileId == null;
    setWiz(null);
    openSession({ ...emptyHost(), name: w.name.trim() || w.host, host: w.host, port: w.port, user: manual ? w.user : "", key_path: manual ? w.key : "", profile_id: w.profileId }, manual ? w.pass : "");
  };
  // Cartella: gli host vanno in «Senza gruppo» oppure, con «Elimina tutto», vengono cancellati.
  const deleteFolder = async (name: string, hs: Host[], all: boolean) => {
    try {
      for (const h of hs) {
        if (h.id == null) continue;
        if (all) await invoke("delete_host", { id: h.id });
        else await invoke("save_host", { host: { ...h, group: "" }, secret: null });
      }
      await invoke("delete_folder_row", { name });
      setFolderSel((f) => (f === name ? null : f));
      setFolderDel(null);
      reload();
      notify(all ? `Cartella «${name}» e host eliminati` : `Cartella «${name}» eliminata: host in «Senza gruppo»`);
    } catch (e) { notify(String(e)); }
  };
  const createFolder = async () => {
    if (!folderNew) return;
    const name = folderNew.name.trim();
    if (groupNames.includes(name)) return notify(`La cartella «${name}» esiste già`);
    try {
      await invoke("save_folder", { folder: { name, local_only: folderNew.local_only } });
      setFolderNew(null); reload();
      notifyOk(`Cartella «${name}» creata`);
    } catch (e) { notify(String(e)); }
  };
  const setFolderSync = async (name: string, sync: boolean) => {
    try {
      await invoke("save_folder", { folder: { name, local_only: !sync } });
      reload();
    } catch (e) { notify(String(e)); }
  };
  const removeRecent = (h: Host) => { saveRecent(recent.filter((r) => !sameRecent(r, h))); notify("Voce rimossa da Recenti"); };

  const field = <T extends Host | Profile>(d: T, set: (d: T) => void, k: keyof T, label: string, type = "text") => (
    <label>
      {label}
      <input
        type={type}
        value={d[k] as string | number}
        onChange={(e) => set({ ...d, [k]: type === "number" ? Number(e.target.value) : e.target.value })}
      />
    </label>
  );
  const passField = (label: string) => (
    <label>
      {label}
      <input type="password" placeholder="vuoto = invariata" value={pass} onChange={(e) => setPass(e.target.value)} />
    </label>
  );
  const profileName = (id: number | null) => profiles.find((p) => p.id === id)?.name;

  // Schermata vuota: cartelle = gruppi, host = tutti quelli filtrati.
  const hostsShown = groups.flatMap(([, hs]) => hs).sort((a, b) => Number(b.pinned) - Number(a.pinned)); // fissati in cima, ordine di gruppo conservato
  // Sidebar: cartelle e tag su tutti gli host (non filtrati dalla ricerca).
  const folderMap = hosts.reduce<Record<string, Host[]>>((m, h) => { const g = h.group || "Senza gruppo"; (m[g] ??= []).push(h); return m; }, {});
  for (const f of folderRows) folderMap[f.name] ??= []; // cartelle vuote
  const folders = Object.entries(folderMap);
  const tagList = [...new Set(hosts.flatMap((h) => h.tags.split(",").map((t) => t.trim()).filter(Boolean)))].sort();
  const recentHosts = recent.map((r) => (typeof r === "number" ? hosts.find((h) => h.id === r) : r)).filter((h): h is Host => !!h).sort((a, b) => Number(b.pinned) - Number(a.pinned));
  // Host non salvato (da IP al volo) → pannello di salvataggio precompilato.
  const wizFor = (h: Host): Wizard => ({ step: 1, host: h.host, port: h.port, name: h.name, group: h.group, profileId: h.profile_id, user: h.user, pass: "", key: h.key_path });
  // Tab SSH aperta verso lo stesso host (stesso host, porta, utente).
  const sessionTab = (h: Host) => tabs.find((t) => !t.sftpFor && !t.sftpOnly && t.host.host === h.host && t.host.port === h.port && t.host.user === h.user);
  const toggleMini = () => setSideMini((m) => { localStorage.setItem("rt.sideMini", m ? "0" : "1"); return !m; });
  const delHost = async (h: Host) => {
    if (h.id == null || !(await askBox(`Eliminare "${h.name}"?`, { ok: "Elimina", danger: true }))) return;
    await invoke("delete_host", { id: h.id });
    setDraft((d) => (d?.id === h.id ? null : d));
    reload();
    notify(`Host "${h.name}" eliminato`);
  };
  const importHosts = async (list: Host[]) => {
    const fresh = list.filter((h) => !hosts.some((x) => x.host === h.host && x.port === h.port && x.user === h.user));
    if (fresh.length) await invoke("import_hosts", { hosts: fresh });
    notifyOk(`Importati ${fresh.length} host (${list.length - fresh.length} già presenti).`);
    setImportOpen(false);
    reload();
  };
  const importPutty = () => invoke<Host[]>("putty_sessions").then(importHosts).catch((e) => notify(String(e)));
  const importCsv = (f: File) => f.text().then((t) => importHosts(parseCsv(t))).catch((e) => notify(String(e)));

  // Azioni host. Duplica e copia non portano la password del keychain: resta sull'host originale.
  const hostCsv = (hs: Host[]) => ["name,host,port,user,group,tags", ...hs.map((h) => [h.name, h.host, h.port, h.user, h.group, h.tags].map(csvCell).join(","))].join("\r\n");
  const exportHosts = (hs: Host[], file: string) => invoke<string>("save_export", { name: file, content: hostCsv(hs) }).then((p) => notifyOk(`Salvato in ${p}`)).catch((e) => notify(String(e)));
  const patchHost = (h: Host, p: Partial<Host>) => invoke("save_host", { host: { ...h, ...p }, secret: null }).then(reload).catch((e) => notify(String(e)));
  const duplicateHost = (h: Host) => invoke("save_host", { host: { ...h, id: null, name: `${h.name} (copia)`, pinned: false }, secret: null }).then(() => { reload(); notifyOk("Host duplicato"); }).catch((e) => notify(String(e)));
  const pasteInto = (group: string) => {
    if (!clip) return;
    const { mode, host } = clip;
    setClip(mode === "cut" ? null : clip);
    invoke("save_host", { host: { ...host, id: mode === "cut" ? host.id : null, group }, secret: null }).then(() => { reload(); notifyOk(mode === "cut" ? "Host spostato" : "Host incollato"); }).catch((e) => notify(String(e)));
  };
  const startRename = (h: Host) => { if (h.id == null) return; hrenEsc.current = false; setHren({ id: h.id, v: h.name }); };
  const commitRename = () => {
    if (!hren || hrenEsc.current) return;
    setHren(null);
    const h = hosts.find((x) => x.id === hren.id);
    const name = hren.v.trim();
    if (h && name && name !== h.name) patchHost(h, { name });
  };
  const hostMenu = (h: Host) => (
    <>
      <button onClick={() => { setMenu(null); select(h); }}>Modifica <kbd>E</kbd></button>
      <button onClick={() => { setMenu(null); startRename(h); }}>Rinomina <kbd>F2</kbd></button>
      <button onClick={() => { setMenu(null); openSession(h); }}>Connetti <kbd>Invio</kbd></button>
      <button onClick={() => { setMenu(null); duplicateHost(h); }}>Duplica <kbd>D</kbd></button>
      <hr />
      <button onClick={() => { setMenu(null); navigator.clipboard.writeText(h.host); }}>Copia host/IP</button>
      <button onClick={() => { setMenu(null); setClip({ mode: "cut", host: h }); }}>Taglia</button>
      <button onClick={() => { setMenu(null); setClip({ mode: "copy", host: h }); }}>Copia</button>
      {clip && <button onClick={() => { setMenu(null); pasteInto(h.group); }}>Incolla in «{h.group || "Senza gruppo"}»</button>}
      <button onClick={() => { setMenu(null); patchHost(h, { pinned: !h.pinned }); }}>{h.pinned ? "Togli da in alto" : "Fissa in alto"}</button>
      <button onClick={() => { setMenu(null); exportHosts([h], `${h.name.replace(/[\\/:*?"<>|]/g, "_")}.csv`); }}>Esporta questo host</button>
      <hr />
      <button onClick={() => { setMenu(null); patchHost(h, { local_only: !h.local_only }); }}>{h.local_only ? "✓ " : ""}Solo su questo dispositivo</button>
      <button onClick={() => { setMenu(null); patchHost(h, { no_ping: !h.no_ping }); }}>{h.no_ping ? "✓ " : ""}Disattiva controllo raggiungibilità</button>
      <hr />
      <button className="danger" onClick={() => { setMenu(null); delHost(h); }}>Elimina <kbd>Canc</kbd></button>
    </>
  );
  // Finestre, menu e rinomine tengono la tastiera; alla chiusura torna al terminale del riquadro evidenziato.
  const overlay = !!(pal || menu || tabMenu || sideMenu || ren || dlg || asking || hkAsk || wiz || splitPick || closeAsk || restoreAsk || leaveAsk || pwAsk
    || importOpen || themeDraft || folderNew || folderDel || (updOpen && upd) || unlockOpen);
  // Un clic su schede, pulsanti dei riquadri e divisori non toglie la tastiera al terminale: altrimenti Invio e Spazio premerebbero di nuovo quel pulsante.
  const keepKeys = (e: React.MouseEvent) => {
    if (e.button === 0 && document.activeElement?.closest(".term") && (e.target as Element).closest(".tabs, .pane-bar, .bar, .statusbar button")) e.preventDefault();
  };
  // Scorciatoie sulla card selezionata: solo con l'elenco host in vista, fuori da campi di testo, finestre e menu.
  const hostKeys = activeWs == null && view === "host" && !overlay && !hren && !draft && !pdraft;
  useEffect(() => {
    if (!hostKeys) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target instanceof HTMLElement && e.target.closest("input, textarea, select, .modal, .ctx")) return;
      const h = hosts.find((x) => x.id === sel);
      if (!h) return;
      if (e.key === "e") select(h);
      else if (e.key === "F2") startRename(h);
      else if (e.key === "Enter") openSession(h);
      else if (e.key === "d") duplicateHost(h);
      else if (e.key === "Delete") delHost(h);
      else return;
      e.preventDefault(); // il carattere non deve arrivare al terminale o al campo che prende il focus
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sel, hosts, hostKeys]);

  // Sync: export/import solo della configurazione (non host, Master Password né PIN).
  const exportSync = () => setPwAsk({
    title: "Esporta configurazione Sync",
    need: false,
    run: (pw) => invoke<string>("sync_export", { password: pw })
      .then((txt) => invoke<string>("save_export", { name: "rudetermi-sync.json", content: txt }))
      .then((p) => notifyOk(`Salvato in ${p}`))
      .catch((e) => notify(String(e))),
  });
  const importSync = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    if (!masterPass) return notify("Inserisci la Master Password nel pannello Sync: serve a proteggere la configurazione su questo PC.");
    try {
      const txt = await f.text();
      const run = (password: string) => invoke("sync_import", { text: txt, password, master: masterPass, pin: pinPass || null })
        .then(() => { notifyOk("Configurazione Sync importata."); refreshSync(); })
        .catch((er) => notify(String(er)));
      if (JSON.parse(txt).enc) setPwAsk({ title: "Importa configurazione Sync", need: true, run });
      else await run("");
    } catch (er) { notify(String(er)); }
  };

  // Tema: si parte dai colori correnti; "Salva" scrive per la modalità attiva.
  const openTheme = () => {
    const cs = getComputedStyle(document.documentElement);
    const saved = readSkins()[modeOf(psycho)];
    setThemeDraft({
      ui: Object.fromEntries(UI_KEYS.map(([k]) => [k, saved?.ui[k] ?? cs.getPropertyValue(k).trim()])),
      ansi: saved?.ansi ?? ANSI_START,
    });
    setPal(null);
  };
  const storeSkin = (skin: Skin | null) => {
    const all = readSkins();
    if (skin) all[modeOf(psycho)] = skin;
    else delete all[modeOf(psycho)];
    localStorage.setItem(SKIN_KEY, JSON.stringify(all));
    applySkin(psycho);
    updateTerms(psycho);
    setThemeDraft(null);
  };

  // Ricerca globale (Ctrl+K): tab aperte, host e azioni.
  const palItems: { label: string; run: () => void }[] = [
    ...workspaces.map((w) => ({ label: `Tab: ${w.name}`, run: () => setActiveWs(w.id) })),
    ...hosts.map((h) => ({ label: `Apri ${h.name} · ${h.host}:${h.port}`, run: () => openSession(h) })),
    { label: "Nuovo host", run: () => select(emptyHost()) },
    { label: "Nuovo profilo", run: () => { setView("profile"); selectProfile(emptyProfile()); } },
    { label: "Vai a Host", run: () => setView("host") },
    { label: "Vai a Profili", run: () => setView("profile") },
    { label: "Vai a Impostazioni", run: () => setView("sync") },
    { label: "Import / Export host", run: () => setImportOpen(true) },
    { label: "Tema", run: openTheme },
  ];
  const palShown = palItems.filter((it) => it.label.toLowerCase().includes((pal?.q ?? "").toLowerCase()));

  // Digitazione multipla: serve almeno un secondo riquadro nella tab attiva.
  const activeWsObj = workspaces.find((w) => w.id === activeWs);
  const multiOk = activeWsObj ? leaves(activeWsObj.tree).filter(isTerm).length >= 2 : false;

  // Host / Profili: nella sidebar, o nella barra sopra gli host quando la sidebar è compatta.
  const viewSeg = (
    <div className="seg">
      <button className={view === "host" ? "primary" : ""} onClick={() => leaveSync(() => { setView("host"); setActiveWs(null); })}>Host</button>
      <button className={view === "profile" ? "primary" : ""} onClick={() => leaveSync(() => { setView("profile"); setActiveWs(null); })}>Profili</button>
    </div>
  );

  return (
    <div className="app">
      <aside className={"side" + (sideMini ? " mini" : "")}>
        <div className="brand"><img className="logo" src="/icon.svg" alt="" /><span className="bname">RudeTermi <small>v{version}</small></span><button className="mtoggle" title="Comprimi / espandi" data-tip="Espandi / comprimi" onClick={toggleMini}>{sideMini ? "⇥" : "⇤"}</button></div>
        {!sideMini && viewSeg}
        {view === "host" ? (
          <>
            <div className="searchwrap">
              <input
                className="search"
                placeholder="Cerca, oppure IP + Invio per connettersi…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onSearchEnter(); } if (e.key === "Escape") setQuery(""); }}
              />
              {query && <button className="sclear" title="Cancella ricerca" onClick={() => setQuery("")}>×</button>}
            </div>
            <div className="list sidebody">
              {query.trim() && (
                <>
                  <div className="group">Risultati</div>
                  {matchHosts.map((h) => (
                    <div key={h.id} className="host" onClick={() => openSession(h)}>
                      <b>{h.name}</b>
                      <span>{h.host}:{h.port}</span>
                    </div>
                  ))}
                  {!matchHosts.length && <p className="muted">Nessun risultato.</p>}
                </>
              )}
              {workspaces.length > 0 && (
                <>
                  <div className="group">Sessioni aperte</div>
                  {workspaces.map((w) => (
                    <div key={w.id} className={"host" + (w.id === activeWs ? " sel" : "")} onClick={() => leaveSync(() => { setView("host"); setActiveWs(w.id); })}
                      onContextMenu={(e) => { e.preventDefault(); setSideMenu({ x: e.clientX, y: e.clientY, wsId: w.id }); }}>
                      <b>{w.name}</b>
                    </div>
                  ))}
                </>
              )}
              {recentOn && recentHosts.length > 0 && (
                <>
                  <div className="group" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    Recenti
                    <button className="gear" title="Svuota recenti" data-tip="Svuota recenti" onClick={() => { localStorage.setItem("rt.recent", "[]"); setRecent([]); }}>×</button>
                  </div>
                  {recentHosts.map((h) => (
                    <div key={h.id ?? `${h.host}:${h.port}`} className="host" onClick={() => openSession(h)}
                      onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, host: h, recent: true }); }}>
                      <b>{h.name}</b>
                      <span>{h.host}:{h.port}</span>
                    </div>
                  ))}
                </>
              )}
              <div className="group" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                Cartelle
                <button className="gear" title="Nuova cartella" data-tip="Nuova cartella" onClick={() => setFolderNew({ name: "", local_only: false })}>+</button>
              </div>
              {folders.map(([g, hs]) => (
                <div key={g}>
                  <div className={"host" + (folderSel === g ? " sel" : "")} onClick={() => { setActiveWs(null); setFolderSel((f) => (f === g ? null : g)); }}
                    onContextMenu={(e) => { if (g === "Senza gruppo") return; e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, folder: g }); }}>
                    <b><span style={{ cursor: "pointer" }} onClick={(e) => { e.stopPropagation(); setOpenFold((o) => ({ ...o, [g]: !o[g] })); }}>{openFold[g] ? "▾" : "▸"}</span> {g} <small className="ms">{hs.length}</small></b>
                  </div>
                  {openFold[g] && hs.map((h) => (
                    <div key={h.id} className={"host" + (sel === h.id ? " sel" : "")}
                      onClick={() => setSel(h.id)} onDoubleClick={() => openSession(h)}
                      onContextMenu={(e) => { e.preventDefault(); setSel(h.id); setMenu({ x: e.clientX, y: e.clientY, host: h }); }}>
                      <b>{h.name}</b>
                    </div>
                  ))}
                </div>
              ))}
              {tagList.length > 0 && (
                <>
                  <div className="group">Tag</div>
                  <div className="tagcloud">
                    {tagList.map((t) => <button key={t} className="tagchip" onClick={() => setQuery(t)}>{t}</button>)}
                  </div>
                </>
              )}
              {!hosts.length && <p className="muted">Nessun host salvato.</p>}
            </div>
          </>
        ) : view === "sync" ? (
          <div className="list">
            <h3>Generali</h3>
            <label className="switch">
              <input type="checkbox" checked={recentOn} onChange={(e) => toggleRecent(e.target.checked)} />
              Mostra «Recenti» nella sidebar (host aperti di recente)
            </label>
            <h3>Sync</h3>
            <p className="muted">Host e profili vengono cifrati con la passphrase e salvati nel bucket. Password e percorsi delle chiavi restano su questo dispositivo.</p>
    </div>
        ) : (
          <>
            <button className="primary" onClick={() => selectProfile(emptyProfile())}>+ Nuovo profilo</button>
            <div className="list" />
          </>
        )}
        <div className="syncrow">
        <div className="syncstat" title={sstat.msg} data-tip={sstat.msg || "Sync"} onClick={() => {
          if (syncState.configured && !syncState.unlocked) {
            setUnlockPinMode(syncState.has_pin); setUnlockSecret(""); setUnlockErr(""); setUnlockOpen(true);
          } else {
            setView("sync");
          }
        }}>
          <i key={sstat.state} className={"dot pulse " + ({ ok: "ok", offline: "ko", error: "ko", locked: "wait", off: "off" } as Record<string, string>)[sstat.state]} />
          {{ off: "Sync disattivato", ok: "Sync ok", locked: "Sync bloccato", offline: "Sync remoto offline fino alla riconnessione", error: "Sync: errore" }[sstat.state]}
          {sstat.state === "error" && <small className="muted"> {sstat.msg}</small>}
        </div>
        {updVisible && <button className="upd-badge" onClick={() => setUpdOpen(true)}>{updPhase === "ready" ? "Aggiornamento pronto" : "Aggiornamento disponibile"}</button>}
        <button className="gear" title="Aggiorna host BOR" data-tip="Aggiorna host BOR" onClick={syncBor}>BOR</button>
        <button className="gear" title="Controlla aggiornamenti" data-tip="Controlla aggiornamenti" disabled={checking} onClick={() => findUpdate(true)}>⟳</button>
        <button className="gear" title="Impostazioni" data-tip="Impostazioni" onClick={() => setView("sync")}>⚙</button>
        </div>
        <label className="switch">
          <input type="checkbox" checked={psycho} onChange={(e) => setPsycho(e.target.checked)} />
          Psycho mode
        </label>
      </aside>

      {leaveAsk && (
        <div className="modal" onClick={() => setLeaveAsk(null)}>
          <div className="box" onClick={(e) => e.stopPropagation()}>
            <h3>Modifiche Sync non salvate</h3>
            <p className="muted">Vuoi salvare la configurazione Sync prima di uscire?</p>
            <div className="row">
              <button className="primary" onClick={async () => {
                const next = leaveAsk;
                if (await saveSync()) { setLeaveAsk(null); next(); }
              }}>Salva</button>
              <button onClick={() => {
                const next = leaveAsk;
                setScfg(JSON.parse(syncBase.current)); setMasterPass(""); setPinPass("");
                setLeaveAsk(null); next();
              }}>Scarta</button>
              <button onClick={() => setLeaveAsk(null)}>Resta</button>
            </div>
          </div>
        </div>
      )}

      <main className="main" onMouseDown={keepKeys}>
        <div className="tabs">
          {workspaces.map((w) => {
            const split = w.tree.kind === "split";
            const who = leaves(w.tree).map((s) => { const h = tabs.find((x) => x.sid === s)?.host; return h ? `${h.name} · ${h.host}:${h.port}` : ""; }).join("\n");
            return (
            <div key={w.id} className={"tab" + (w.id === activeWs ? " on" : "") + (leaves(w.tree).every((s) => closing.includes(s)) ? " out" : "")} onClick={() => leaveSync(() => { setView("host"); setActiveWs(w.id); })} title={split ? who : undefined}
              style={w.color ? { borderTop: `3px solid ${w.color}` } : undefined}
              onContextMenu={(e) => { e.preventDefault(); setTabMenu({ x: e.clientX, y: e.clientY, wsId: w.id }); }}>
              {ren?.id === w.id ? (
                <input autoFocus value={ren.v} style={{ width: 120 }} onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setRen({ id: w.id, v: e.target.value })}
                  onBlur={() => { setWorkspaces((ws) => ws.map((x) => (x.id === w.id ? { ...x, name: ren.v.trim() || x.name } : x))); setRen(null); }}
                  onKeyDown={(e) => { if (e.key !== "Enter" && e.key !== "Escape") return; e.preventDefault(); if (e.key === "Enter") e.currentTarget.blur(); else setRen(null); }} />
              ) : (
                <span onDoubleClick={(e) => { e.stopPropagation(); setRen({ id: w.id, v: w.name }); }}>{w.name}</span>
              )}
              {split && <span className="badge">· Splitting-Mode</span>}
              {bcast[w.id] && leaves(w.tree).filter(isTerm).length >= 2 && <span className="badge bc">MULTI</span>}
              {!split && <button title="Riavvia sessione" onClick={(e) => { e.stopPropagation(); restart(leaves(w.tree)[0]); }}>↻</button>}
              <button onClick={(e) => {
                e.stopPropagation();
                const sids: number[] = [];
                const walk = (n: PaneNode): void => { if (n.kind === "leaf") sids.push(n.sid); else { walk(n.a); walk(n.b); } };
                walk(w.tree);
                sids.forEach(closeTab);
              }}>×</button>
            </div>
            );
          })}
          <button className="bcbtn" title="Cerca host, tab e azioni (Ctrl+K)" onClick={() => setPal({ q: "", i: 0 })}>⌕</button>
          {activeWs != null && (
            <button className={"bcbtn" + (bcast[activeWs] && multiOk ? " danger" : "")} aria-disabled={!multiOk}
              title={multiOk ? "Digitazione multipla: i tasti vanno a tutti i riquadri della tab"
                : "Per attivare questa funzione deve aprire almeno un altro host all'interno di questo tab con la modalità Splitting-Mode."}
              onClick={() => multiOk && setBcast((b) => ({ ...b, [activeWs]: !b[activeWs] }))}>⌨ Multi</button>
          )}
        </div>
        {view === "sync" && (
          <aside className="detail synccentral">
            <h3>Sync remoto (MinIO / S3)</h3>
            {syncState.configured && !syncState.unlocked ? (
              <>
                <p className="muted">Configurazione protetta da Master Password.</p>
                <button className="primary" onClick={() => { setUnlockPinMode(syncState.has_pin); setUnlockSecret(""); setUnlockErr(""); setUnlockOpen(true); }}>
                  Sblocca Sync
                </button>
              </>
            ) : scfg && (
              <>
                <label>Endpoint (https://…)<input value={scfg.endpoint} onChange={(e) => setScfg({ ...scfg, endpoint: e.target.value })} /></label>
                <div className="pair">
                  <label>Bucket<input value={scfg.bucket} onChange={(e) => setScfg({ ...scfg, bucket: e.target.value })} /></label>
                  <label>Regione<input value={scfg.region} onChange={(e) => setScfg({ ...scfg, region: e.target.value })} /></label>
                </div>
                <div className="pair">
                  <label>Access key<input value={scfg.access} onChange={(e) => setScfg({ ...scfg, access: e.target.value })} /></label>
                  <label>Secret key<input type="password" value={scfg.secret} onChange={(e) => setScfg({ ...scfg, secret: e.target.value })} /></label>
                </div>
                <label>Passphrase di cifratura<input type="password" value={scfg.pass} onChange={(e) => setScfg({ ...scfg, pass: e.target.value })} /></label>
                <p className="muted">Stessa passphrase su tutti i dispositivi. Se la perdi i dati nel bucket non sono recuperabili.</p>
                <label className="switch">
                  <input type="checkbox" checked={scfg.sync_pw} onChange={(e) => setScfg({ ...scfg, sync_pw: e.target.checked })} />
                  Sincronizza anche le password (cifrate con la passphrase)
                </label>
                <label>Intervallo (secondi, minimo 30)<input type="number" min={30} value={scfg.interval} onChange={(e) => setScfg({ ...scfg, interval: Number(e.target.value) })} /></label>
                <div className="pair">
                  <label>
                    Master Password (cifra la config locale)
                    <input type="password" value={masterPass} onChange={(e) => setMasterPass(e.target.value)} />
                  </label>
                  <label>
                    PIN rapido (opzionale)
                    <input type="password" inputMode="numeric" placeholder={syncState.has_pin ? "Lascia vuoto per mantenere" : "Es. 4-8 cifre"} value={pinPass} onChange={(e) => setPinPass(e.target.value)} />
                  </label>
                </div>
                <label className="switch">
                  <input type="checkbox" checked={scfg.smtp_enabled} onChange={(e) => setScfg({ ...scfg, smtp_enabled: e.target.checked })} />
                  Abilita recupero via SMTP
                </label>
                {scfg.smtp_enabled && (
                  <>
                    <label>Email di recupero<input type="email" value={scfg.recovery_email} onChange={(e) => setScfg({ ...scfg, recovery_email: e.target.value })} /></label>
                    <label>SMTP server<input placeholder="es. smtp.gmail.com" value={scfg.smtp_host} onChange={(e) => setScfg({ ...scfg, smtp_host: e.target.value })} /></label>
                    <div className="pair">
                    <label>
                      Tipo di connessione
                      <select value={scfg.smtp_tls || "tls"} onChange={(e) => {
                        const v = e.target.value;
                        setScfg({ ...scfg, smtp_tls: v, smtp_port: v === "ssl" ? 465 : v === "none" ? 25 : 587 });
                      }}>
                        <option value="tls">STARTTLS / TLS automatico (587)</option>
                        <option value="ssl">SSL / TLS implicito (465)</option>
                        <option value="none">Nessuna (25)</option>
                      </select>
                    </label>
                    <label>Porta servizio<input type="number" value={scfg.smtp_port || 587} onChange={(e) => setScfg({ ...scfg, smtp_port: Number(e.target.value) })} /></label>
                    </div>
                    <label>Sender name<input placeholder="RudeTermi" value={scfg.smtp_sender_name} onChange={(e) => setScfg({ ...scfg, smtp_sender_name: e.target.value })} /></label>
                    <label>Sender email<input type="email" placeholder="noreply@tuodominio.it" value={scfg.smtp_sender_email} onChange={(e) => setScfg({ ...scfg, smtp_sender_email: e.target.value })} /></label>
                    <label className="switch">
                      <input type="checkbox" checked={scfg.smtp_auth} onChange={(e) => setScfg({ ...scfg, smtp_auth: e.target.checked })} />
                      Autenticazione SMTP
                    </label>
                    {scfg.smtp_auth && (
                      <>
                        <label>SMTP username<input value={scfg.smtp_user} onChange={(e) => setScfg({ ...scfg, smtp_user: e.target.value })} /></label>
                        <label>SMTP password<input type="password" value={scfg.smtp_pass} onChange={(e) => setScfg({ ...scfg, smtp_pass: e.target.value })} /></label>
                      </>
                    )}
                    <button type="button" onClick={async () => {
                      try { await invoke("sync_smtp_test", { cfg: scfg }); notifyOk("Email di test inviata"); }
                      catch (e) { notify(String(e)); }
                    }}>Test SMTP</button>
                  </>
                )}
                <p className="muted">Endpoint vuoto + Salva = sync disattivato.</p>
                <div className="row">
                  <button className="primary" onClick={() => saveSync()}>Salva</button>
                  <button onClick={() => invoke("sync_now")}>Sincronizza ora</button>
                </div>
                <p className="muted">Esporta/importa salva solo la configurazione Sync (non gli host). Master Password e PIN si reinseriscono sul nuovo PC.</p>
                <div className="row">
                  <button onClick={exportSync}>Esporta configurazione</button>
                  <button onClick={() => syncFile.current?.click()}>Importa configurazione</button>
                  <input ref={syncFile} type="file" accept=".json,application/json" hidden onChange={importSync} />
                </div>
              </>
            )}
            <h3>Orario (NTP)</h3>
            <div className="pair">
              <label>Server NTP<input value={ntpDraft.server} onChange={(e) => setNtpDraft({ ...ntpDraft, server: e.target.value })} onBlur={commitNtp} /></label>
              <label>Controllo ogni (secondi, 60–3600)<input type="number" min={60} max={3600} value={ntpDraft.every} onChange={(e) => setNtpDraft({ ...ntpDraft, every: Number(e.target.value) })} onBlur={commitNtp} /></label>
            </div>
            <p className="muted">{ntpMsg || "Controllo in corso…"}</p>
            <button onClick={() => checkNtp(ntp.server)}>Ricontrolla</button>
          </aside>
        )}
        <div className="termwrap" style={view === "sync" ? { display: "none" } : undefined}>
          {workspaces.map((w) => (
            <div key={w.id} style={{ display: w.id === activeWs ? "flex" : "none", flex: 1, minWidth: 0, minHeight: 0 }}>
              <Layout tree={w.tree} onRatio={(path, r) => setWorkspaces((ws) => ws.map((x) => (x.id === w.id ? { ...x, tree: setRatio(x.tree, path, r) } : x)))}
                pane={(sid) => {
                  const t = tabs.find((x) => x.sid === sid);
                  if (!t) return null;
                  return (
                    <div className={"pane" + (t.sid === activeSid ? " on" : "") + (closing.includes(t.sid) ? " out" : "") + (bcast[w.id] && leaves(w.tree).length >= 2 ? " bc" : "")} onClick={() => setActiveSid(t.sid)}>
                      <div className="pane-label">{t.host.name} · {t.host.host}:{t.host.port}{(t.sftpFor != null || t.sftpOnly) && " · SFTP"}{!t.sftpFor && !t.sftpOnly && isBor(t.host) && t.host.id != null && motd[t.host.id] && ` · ${motd[t.host.id].ver}`}</div>
                      <div className="pane-bar">
                        {!t.sftpFor && !t.sftpOnly && <button title="File (SFTP)" onClick={(e) => { e.stopPropagation(); openSftp(t.host, t.sid); }}>📁</button>}
                        {leaves(w.tree).length >= 2 && !t.sftpFor && !t.sftpOnly && <button title="Riavvia sessione" onClick={(e) => { e.stopPropagation(); restart(t.sid); }}>↻</button>}
                        <button title="Dividi orizzontale" onClick={(e) => { e.stopPropagation(); setSplitPick({ wsId: w.id, targetSid: t.sid, dir: "h" }); }}>◫</button>
                        <button title="Dividi verticale" onClick={(e) => { e.stopPropagation(); setSplitPick({ wsId: w.id, targetSid: t.sid, dir: "v" }); }}>⊟</button>
                        <button title="Chiudi riquadro" onClick={(e) => { e.stopPropagation(); closeTab(t.sid); }}>×</button>
                      </div>
                      {t.sftpFor != null || t.sftpOnly ? <SftpPane key={t.sid} sid={t.sid} label={t.host.name} host={t.sftpOnly ? t.host : undefined} getCid={() => (t.sftpFor != null ? cids.get(t.sftpFor) : undefined)} onUp={(u) => setTstate((x) => ({ ...x, [t.sid]: u ? "up" : "down" }))} /> : <TermView key={t.sid} tab={t} active={w.id === activeWs} psycho={psycho} fontSize={fontSize} targets={targetsOf}
                        keys={w.id === activeWs && t.sid === activeSid && view !== "sync" && !overlay} onFocus={() => setActiveSid(t.sid)}
                        onAuth={(m) => onAuth(t, m)} onEnd={() => closeTab(t.sid)} onZoom={zoom}
                        onState={(st) => setTstate((x) => ({ ...x, [t.sid]: st }))}
                        onCmd={(c) => setLogs((l) => ({ ...l, [t.sid]: [{ t: new Date().toLocaleTimeString("it-IT"), c }, ...(l[t.sid] ?? [])].slice(0, 200) }))} />}
                    </div>
                  );
                }} />
            </div>
          ))}
          {activeWs == null && (
            <div className="home">
              <div className="hbar">
                {sideMini && viewSeg}
                <div className="seg vg">
                  <button className={hostView === "grid" ? "primary" : ""} title="Griglia" onClick={() => setHostView("grid")}>▦</button>
                  <button className={hostView === "list" ? "primary" : ""} title="Lista" onClick={() => setHostView("list")}>☰</button>
                </div>
                {view === "host" && <button onClick={() => setImportOpen(true)}>⬆⬇ Import/Export</button>}
                {view === "profile"
                  ? <button className="primary" onClick={() => selectProfile(emptyProfile())}>+ Nuovo profilo</button>
                  : <button className="primary" onClick={() => select(emptyHost())}>+ Nuovo host</button>}
              </div>
              {folderSel && view === "host" && (
                <div className="row" style={{ alignItems: "center" }}>
                  <span className="muted">Cartella</span>
                  <button className="tagchip" title="Mostra tutti gli host" onClick={() => setFolderSel(null)}>{folderSel} <span className="muted">✕</span></button>
                </div>
              )}
              {view === "host" && <Clock />}
              <div className="sec">{view === "profile" ? "Profili" : "Host"}</div>
              <div className={hostView === "grid" ? "cards" : "rows"}>
                {view === "profile" ? profiles.map((p) => {
                  const n = hosts.filter((h) => h.profile_id === p.id).length;
                  const sub = `${p.user || "—"} · ${p.key_path ? "chiave" : "password"}`;
                  return hostView === "grid" ? (
                    <div key={p.id} className={"card hcard" + (pdraft?.id === p.id ? " sel" : "")} onClick={() => selectProfile(p)}
                      onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, profile: p }); }}>
                      <div className="hhead"><span className="hicon">◎</span><b>{p.name}</b></div>
                      <span className="muted haddr">{sub}</span>
                      <div className="hsub">{n} host</div>
                    </div>
                  ) : (
                    <div key={p.id} className={"row-host" + (pdraft?.id === p.id ? " sel" : "")} onClick={() => selectProfile(p)}
                      onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, profile: p }); }}>
                      <i className="dot off" />
                      <b>{p.name}</b><span className="muted">{sub}</span>
                      <span className="muted">{n} host</span>
                    </div>
                  );
                }) : hostsShown.map((h) => {
                  const [cls, ms] = dot(h);
                  const addr = `${profileName(h.profile_id) ? `[${profileName(h.profile_id)}] ` : h.user ? `${h.user}@` : ""}${h.host}:${h.port}`;
                  const actions = (
                    <span className="hact">
                      <button title="File (SFTP)" onClick={(e) => { e.stopPropagation(); openSftp(h); }}>📁</button>
                      <button title="Modifica (E)" onClick={(e) => { e.stopPropagation(); select(h); }}>✎</button>
                      <button title="Altre azioni" onClick={(e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); setSel(h.id); setMenu({ x: r.left, y: r.bottom + 4, up: r.top - 4, host: h }); }}>⋯</button>
                    </span>
                  );
                  const name = hren && hren.id === h.id ? (
                    <input className="rename" autoFocus value={hren.v} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}
                      onChange={(e) => setHren({ id: hren.id, v: e.target.value })}
                      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { hrenEsc.current = true; setHren(null); } }}
                      onBlur={commitRename} />
                  ) : <b>{h.name}</b>;
                  return hostView === "grid" ? (
                    <div key={h.id} className={"card hcard" + (sel === h.id ? " sel" : "")} onClick={() => setSel(h.id)} onDoubleClick={() => openSession(h)}
                      onContextMenu={(e) => { e.preventDefault(); setSel(h.id); setMenu({ x: e.clientX, y: e.clientY, host: h }); }}>
                      <div className="hhead"><span className="hicon">›_</span>{name}{h.pinned && <span title="Fissato in alto">📌</span>}<span className="tagssh">SSH</span></div>
                      <span className="muted haddr">{addr}</span>
                      {isBor(h) && h.id != null && motd[h.id] && <span className="muted hsub">{motd[h.id].ver} · {new Date(motd[h.id].at).toLocaleDateString("it-IT", { day: "2-digit", month: "2-digit" })}</span>}
                      <div className="hsub"><i className={"dot " + cls} />{typeof ms === "number" ? `${ms} ms` : "—"}</div>
                      {actions}
                    </div>
                  ) : (
                    <div key={h.id} className={"row-host" + (sel === h.id ? " sel" : "")} onClick={() => setSel(h.id)} onDoubleClick={() => openSession(h)}
                      onContextMenu={(e) => { e.preventDefault(); setSel(h.id); setMenu({ x: e.clientX, y: e.clientY, host: h }); }}>
                      <i className={"dot " + cls} />{name}<span className="muted">{addr}</span>
                      <span className="muted">{typeof ms === "number" ? `${ms} ms` : "—"}</span>
                      {actions}
                    </div>
                  );
                })}
                {view === "profile" && !profiles.length && <p className="muted">Nessun profilo. Premi «+ Nuovo profilo».</p>}
                {view === "host" && !hostsShown.length && <p className="muted">{hosts.length ? "Nessun risultato." : "Nessun host salvato. Premi «+ Nuovo host» o scrivi un IP nella ricerca."}</p>}
              </div>
            </div>
          )}
          {logOpen && activeSid != null && (
            <div className="logwin">
              {(logs[activeSid] ?? []).map((l, i) => <div key={i}><span className="muted">{l.t}</span> {l.c}</div>)}
              {!(logs[activeSid] ?? []).length && <span className="muted">Nessun comando.</span>}
    </div>
          )}
    </div>
        {activeSid != null && (() => {
          const w = workspaces.find((x) => leaves(x.tree).includes(activeSid));
          const all = (w ? leaves(w.tree) : [activeSid]).flatMap((sid) => {
            const t = tabs.find((x) => x.sid === sid);
            // SFTP standalone: la sua connessione (cid = sid). SFTP in split: quella del terminale collegato.
            const cid = t?.sftpOnly ? sid : t?.sftpFor != null ? cids.get(t.sftpFor) : cids.get(sid);
            return t ? [{ sid, cid, own: !!t.sftpOnly, label: `${t.host.name} · ${t.host.host}`, up: tstate[sid] === "up", active: sid === activeSid }] : [];
          });
          // Una riga per host: se lo stesso host è aperto in più riquadri, tiene quello connesso.
          const byHost = new Map<string, (typeof all)[number]>();
          for (const r of all) {
            const p = byHost.get(r.label);
            const best = p && !p.up && r.up ? r : p ?? r;
            byHost.set(r.label, { ...best, up: !!(p?.up || r.up), active: !!(p?.active || r.active) });
          }
          const rows = [...byHost.values()];
          return <StatusBar rows={rows} onLog={() => setLogOpen((o) => !o)} logOpen={logOpen} />;
        })()}
      </main>

      {draft && (
        <aside className="detail">
          <h3>{draft.id == null ? "Nuovo host" : "Dettagli host"}</h3>
          {field(draft, setDraft, "name", "Nome")}
          {field(draft, setDraft, "host", "Host")}
          {field(draft, setDraft, "port", "Porta", "number")}
          <label>
            Profilo
            <select value={draft.profile_id ?? ""} onChange={(e) => setDraft({ ...draft, profile_id: e.target.value ? Number(e.target.value) : null })}>
              <option value="">Credenziali manuali</option>
              {profiles.map((p) => <option key={p.id} value={p.id!}>{p.name}</option>)}
            </select>
          </label>
          {!draft.profile_id && (
            <>
              {field(draft, setDraft, "user", "User")}
              {passField("Password")}
              {field(draft, setDraft, "key_path", "Chiave privata (vuoto = password)")}
            </>
          )}
          <GroupSelect key={draft.id ?? "new"} value={draft.group} options={groupNames} onChange={(g) => setDraft({ ...draft, group: g })} />
          {field(draft, setDraft, "tags", "Tag (separati da virgola)")}
          <label>
            ProxyJump (Bastion)
            <select value={draft.jump_host_id ?? ""} onChange={(e) => setDraft({ ...draft, jump_host_id: e.target.value ? Number(e.target.value) : null })}>
              <option value="">Connessione diretta</option>
              {hosts.filter((h) => h.id !== draft.id).map((h) => <option key={h.id} value={h.id!}>{h.name} ({h.host})</option>)}
            </select>
          </label>
          <label className="switch">
            <input type="checkbox" checked={draft.agent_forward} onChange={(e) => setDraft({ ...draft, agent_forward: e.target.checked })} />
            Agent Forwarding
          </label>
          <label className="switch" title="Ogni tab usa una sessione tmux: dopo una caduta si riattacca con schermo e cronologia. Richiede tmux sull'host.">
            <input type="checkbox" checked={draft.tmux} onChange={(e) => setDraft({ ...draft, tmux: e.target.checked })} />
            Usa tmux
          </label>
          <div className="row">
            <button className="primary" onClick={saveHost}>Salva</button>
            {draft.id != null && <button onClick={() => openSession(draft)}>Connetti</button>}
            {draft.id != null && <button className="danger" onClick={removeHost}>Elimina</button>}
            <button onClick={() => setDraft(null)}>Chiudi</button>
    </div>
        </aside>
      )}


      {pdraft && (
        <aside className="detail">
          <h3>{pdraft.id == null ? "Nuovo profilo" : "Dettagli profilo"}</h3>
          {field(pdraft, setPdraft, "name", "Nome")}
          {field(pdraft, setPdraft, "user", "User")}
          {passField(pdraft.key_path ? "Passphrase della chiave" : "Password")}
          {field(pdraft, setPdraft, "key_path", "Chiave privata (vuoto = password)")}
          {field(pdraft, setPdraft, "command", "Comando dopo il login (es. sudo su)")}
          <label className="switch">
            <input type="checkbox" checked={!pdraft.local_only} onChange={(e) => setPdraft({ ...pdraft, local_only: !e.target.checked })} />
            Sync: sincronizza con gli altri dispositivi
          </label>
          <div className="row">
            <button className="primary" onClick={saveProfile}>Salva</button>
            {pdraft.id != null && <button className="danger" onClick={removeProfile}>Elimina</button>}
            <button onClick={() => setPdraft(null)}>Chiudi</button>
    </div>
        </aside>
      )}

      {asking && (
        <div className="modal" onClick={() => setAsking(null)}>
          <form className="box" onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => { e.preventDefault(); openSession(asking.host, secret, remember); setAsking(null); }}>
            <h3>{asking.host.name}</h3>
            <p className="muted">{asking.msg}</p>
            <label>
              Password o passphrase
              <input autoFocus type="password" value={secret} onChange={(e) => setSecret(e.target.value)} />
            </label>
            <label className="switch">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              Salva nel keychain
            </label>
            <div className="row">
              <button className="primary" type="submit">Connetti</button>
              <button type="button" onClick={() => setAsking(null)}>Annulla</button>
    </div>
          </form>
    </div>
      )}

      {tabMenu && (
        <div className="ctx-bg" onClick={() => setTabMenu(null)} onContextMenu={(e) => { e.preventDefault(); setTabMenu(null); }}>
          <div className="ctx" ref={(el) => { if (el) placeCtx(el, tabMenu.x, tabMenu.y); }}>
            <button onClick={() => { const w = workspaces.find((x) => x.id === tabMenu.wsId); if (w) setRen({ id: w.id, v: w.name }); setTabMenu(null); }}>Rinomina</button>
            <div className="row" style={{ padding: "4px 8px" }}>
              {TAB_COLORS.map((c) => (
                <button key={c} title={c} style={{ background: c, width: 18, height: 18, padding: 0, borderRadius: 9 }}
                  onClick={() => { setTabColor(tabMenu.wsId, c); setTabMenu(null); }} />
              ))}
              <button title="Nessun colore" style={{ width: 18, height: 18, padding: 0, borderRadius: 9 }} onClick={() => { setTabColor(tabMenu.wsId, undefined); setTabMenu(null); }}>×</button>
            </div>
          </div>
        </div>
      )}
      {sideMenu && (
        <div className="ctx-bg" onClick={() => setSideMenu(null)} onContextMenu={(e) => { e.preventDefault(); setSideMenu(null); }}>
          <div className="ctx" ref={(el) => { if (el) placeCtx(el, sideMenu.x, sideMenu.y); }}>
            <button onClick={() => { const id = sideMenu.wsId; setSideMenu(null); goTo(id); }}>Portami lì</button>
            <button onClick={() => { const id = sideMenu.wsId; setSideMenu(null); closeFromSide(id); }}>Chiudi</button>
          </div>
        </div>
      )}
      {closeAsk && (
        <div className="modal" onClick={() => setCloseAsk(null)}>
          <div className="box" style={{ width: 460 }} onClick={(e) => e.stopPropagation()}>
            <h3>Vuoi salvare questo host?</h3>
            <p className="muted">{closeAsk.host.name} · {closeAsk.host.host}:{closeAsk.host.port} non è tra gli host salvati.</p>
            <div className="row">
              <button className="primary" autoFocus onClick={saveFromClose}>Salva</button>
              <button onClick={() => { const sid = closeAsk.sid; setCloseAsk(null); closeTab(sid); }}>Non salvare</button>
              <button onClick={() => setCloseAsk(null)}>Annulla</button>
            </div>
          </div>
        </div>
      )}
      {restoreAsk && (
        <div className="modal opaque">
          <div className="box">
            <h3>Riprendere le sessioni?</h3>
            <p className="muted">All'ultima chiusura c'erano tab aperte. Riprendendo, ogni host viene riconnesso.</p>
            <div className="row">
              <button className="primary" onClick={restoreSession}>Sì</button>
              <button onClick={() => { localStorage.removeItem(SNAP_KEY); setRestoreAsk(false); setSnapReady(true); }}>Annulla</button>
            </div>
          </div>
        </div>
      )}
      {pal && (
        <div className="modal" onClick={() => setPal(null)}>
          <div className="box" style={{ width: 480 }} onClick={(e) => e.stopPropagation()}>
            <input autoFocus placeholder="Cerca host, tab o azione…" value={pal.q}
              onChange={(e) => setPal({ q: e.target.value, i: 0 })}
              onKeyDown={(e) => {
                if (e.key === "Escape" || e.key === "Enter") e.preventDefault(); // il tasto non deve arrivare anche al terminale che riprende il focus
                if (e.key === "Escape") setPal(null);
                if (e.key === "ArrowDown") setPal({ ...pal, i: Math.min(pal.i + 1, palShown.length - 1) });
                if (e.key === "ArrowUp") setPal({ ...pal, i: Math.max(pal.i - 1, 0) });
                if (e.key === "Enter" && palShown[pal.i]) { setPal(null); palShown[pal.i].run(); }
              }} />
            <div className="list" style={{ maxHeight: 320 }}>
              {palShown.map((it, i) => (
                <button key={it.label} className={"pal-item" + (i === pal.i ? " on" : "")} onClick={() => { setPal(null); it.run(); }}>{it.label}</button>
              ))}
              {!palShown.length && <p className="muted">Nessun risultato.</p>}
            </div>
          </div>
        </div>
      )}
      {pwAsk && (
        <div className="modal" onClick={() => setPwAsk(null)}>
          <form className="box" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); pwAsk.run(pwVal); setPwAsk(null); setPwVal(""); }}>
            <h3>{pwAsk.title}</h3>
            <label>{pwAsk.need ? "Password del file" : "Password del file (opzionale, vuoto = file in chiaro)"}
              <input type="password" autoFocus value={pwVal} onChange={(e) => setPwVal(e.target.value)} />
            </label>
            <div className="row">
              <button type="submit" className="primary">Continua</button>
              <button type="button" onClick={() => setPwAsk(null)}>Annulla</button>
            </div>
          </form>
        </div>
      )}
      {importOpen && (
        <div className="modal" onClick={() => setImportOpen(false)}>
          <div className="box" onClick={(e) => e.stopPropagation()}>
            <h3>Import / Export host</h3>
            <button onClick={importPutty}>Sessioni PuTTY di questo PC</button>
            <label>File CSV (name,host,port,user,group,tags)
              <input type="file" accept=".csv,text/csv" onChange={(e) => { const f = e.target.files?.[0]; if (f) importCsv(f); }} />
            </label>
            <h3>Esporta host</h3>
            <button onClick={() => exportHosts(hosts, "rudetermi-host.csv")} disabled={!hosts.length}>Esporta tutti i host (CSV)</button>
            <div className="row"><button onClick={() => setImportOpen(false)}>Chiudi</button></div>
          </div>
        </div>
      )}
      {updOpen && upd && (
        <div className="modal" onClick={() => { if (updPhase !== "downloading") setUpdOpen(false); }}>
          <div className="box" style={{ width: 560 }} onClick={(e) => e.stopPropagation()}>
            <h3>Nuova versione v{upd.version} (hai v{version})</h3>
            {isWin && updPhase === "idle" && workspaces.length > 0 && <p>Hai {workspaces.length} sessioni aperte: l'aggiornamento le chiude.</p>}
            <div style={{ maxHeight: 360, overflowY: "auto" }} dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(marked.parse(upd.notes || "Nessuna nota di rilascio.", { async: false })) }} />
            {updPhase === "downloading" && <div className="upd-bar"><i style={{ width: `${updPct}%` }} /><span>Download {updPct}%</span></div>}
            {updPhase === "ready" && <p>Aggiornamento scaricato. Puoi riavviare ora, oppure l'app si aggiornerà quando la chiuderai.</p>}
            <div className="row">
              {!isWin && <button className="primary" onClick={openRelease}>Apri pagina release</button>}
              {isWin && updPhase === "idle" && <button className="primary" onClick={downloadUpd}>Scarica</button>}
              {isWin && updPhase === "ready" && <button className="primary" onClick={applyUpd}>Chiudi tutto e riavvia</button>}
              {isWin && updPhase === "ready" && <button onClick={() => setUpdOpen(false)}>Ricorda dopo</button>}
              {updPhase === "idle" && <button onClick={() => { setUpdIgnored(upd.version); setUpdOpen(false); }}>{isWin ? "Annulla" : "Ignora"}</button>}
            </div>
          </div>
        </div>
      )}
      {themeDraft && (
        <div className="modal" onClick={() => setThemeDraft(null)}>
          <div className="box" style={{ width: 520 }} onClick={(e) => e.stopPropagation()}>
            <h3>Tema {psycho ? "chiaro (psycho)" : "scuro"}</h3>
            <div className="themegrid">
              {UI_KEYS.map(([k, l]) => (
                <label key={k}>{l}
                  <input type="color" value={themeDraft.ui[k]} onChange={(e) => setThemeDraft({ ...themeDraft, ui: { ...themeDraft.ui, [k]: e.target.value } })} />
                </label>
              ))}
            </div>
            <div className="themegrid">
              {ANSI_NAMES.map((n, i) => (
                <label key={n}>{n}
                  <input type="color" value={themeDraft.ansi[i]} onChange={(e) => { const a = [...themeDraft.ansi]; a[i] = e.target.value; setThemeDraft({ ...themeDraft, ansi: a }); }} />
                </label>
              ))}
            </div>
            <div className="preview" style={{ background: themeDraft.ui["--bg"], color: themeDraft.ui["--text"] }}>
              <span style={{ color: themeDraft.ansi[2] }}>deploy@web-01</span>:<span style={{ color: themeDraft.ansi[4] }}>~</span>$ ls
              <span style={{ color: themeDraft.ansi[1] }}> errore</span> <span style={{ color: themeDraft.ansi[3] }}>avviso</span>
            </div>
            <div className="row">
              <button className="primary" onClick={() => storeSkin(themeDraft)}>Salva</button>
              <button onClick={() => storeSkin(null)}>Ripristina</button>
              <button onClick={() => setThemeDraft(null)}>Annulla</button>
            </div>
          </div>
        </div>
      )}
      {menu && (
        <div className="ctx-bg" onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }}>
          <div className="ctx" ref={(el) => { if (el) placeCtx(el, menu.x, menu.y, menu.up); }}>
            {menu.folder ? (() => {
              const f = menu.folder!;
              const hs = hosts.filter((h) => (h.group || "Senza gruppo") === f);
              return (
                <>
                  <button onClick={async () => { setMenu(null); if (await askBox(`Eliminare la cartella «${f}»? I ${hs.length} host verranno spostati in «Senza gruppo».`, { ok: "Elimina", danger: true })) deleteFolder(f, hs, false); }}>Elimina</button>
                  <button className="danger" onClick={() => { setMenu(null); setFolderDel({ name: f, n: hs.length, typed: "" }); }}>Elimina tutto</button>
                  <button onClick={() => { setMenu(null); setFolderSync(f, !!folderRows.find((r) => r.name === f)?.local_only); }}>
                    {folderRows.find((r) => r.name === f)?.local_only ? "☐ Sync" : "☑ Sync"}
                  </button>
                </>
              );
            })() : menu.recent && menu.host ? (() => {
              const h = menu.host!;
              const saved = h.id != null;
              return (
                <>
                  <button onClick={() => { setMenu(null); if (saved) select(h); else setWiz(wizFor(h)); }}>Modifica</button>
                  <button onClick={() => { setMenu(null); openSession(h); }}>Connetti <kbd>Invio</kbd></button>
                  {!saved && <button onClick={() => {
                    setMenu(null);
                    const t = sessionTab(h);
                    setWiz(t ? { ...wizFor(h), user: t.host.user, key: t.host.key_path, pass: t.secret, reduced: true } : wizFor(h));
                  }}>Salva</button>}
                  <hr />
                  <button className="danger" onClick={() => { setMenu(null); removeRecent(h); }}>Elimina</button>
                </>
              );
            })() : menu.host ? hostMenu(menu.host) : (
              <>
                <button onClick={() => { setMenu(null); selectProfile(menu.profile!); }}>Modifica</button>
                <button className="danger" onClick={async () => {
                  const p = menu.profile!;
                  setMenu(null);
                  if (!(await askBox(`Eliminare "${p.name}"?`, { ok: "Elimina", danger: true }))) return;
                  try { await invoke("delete_profile", { id: p.id }); setPdraft(null); reload(); notify("Profilo eliminato"); } catch (e) { notify(String(e)); }
                }}>Elimina</button>
              </>
            )}
    </div>
    </div>
      )}

      {folderNew && (
        <div className="modal" onClick={() => setFolderNew(null)}>
          <div className="box" onClick={(e) => e.stopPropagation()}>
            <h3>Nuova cartella</h3>
            <label>
              Nome
              <input autoFocus value={folderNew.name} onChange={(e) => setFolderNew({ ...folderNew, name: e.target.value })} />
            </label>
            <label className="switch">
              <input type="checkbox" checked={!folderNew.local_only} onChange={(e) => setFolderNew({ ...folderNew, local_only: !e.target.checked })} />
              Sync: sincronizza con gli altri dispositivi
            </label>
            <div className="row">
              <button className="primary" disabled={!folderNew.name.trim()} onClick={createFolder}>Crea</button>
              <button onClick={() => setFolderNew(null)}>Annulla</button>
            </div>
          </div>
        </div>
      )}
      {folderDel && (
        <div className="modal" onClick={() => setFolderDel(null)}>
          <div className="box" onClick={(e) => e.stopPropagation()}>
            <h3>Elimina tutto: «{folderDel.name}»</h3>
            <p className="muted">Verranno cancellati definitivamente {folderDel.n} host e le loro impostazioni. L'operazione non si annulla.</p>
            <label>
              Scrivi il nome della cartella per confermare
              <input autoFocus value={folderDel.typed} onChange={(e) => setFolderDel({ ...folderDel, typed: e.target.value })} />
            </label>
            <div className="row">
              <button className="danger" disabled={folderDel.typed !== folderDel.name}
                onClick={() => deleteFolder(folderDel.name, hosts.filter((h) => (h.group || "Senza gruppo") === folderDel.name), true)}>Elimina tutto</button>
              <button onClick={() => setFolderDel(null)}>Annulla</button>
            </div>
          </div>
        </div>
      )}
      {dlg && (
        <div className="modal" onClick={() => closeDlg(false)}>
          <div className="box" style={{ width: 460 }} onClick={(e) => e.stopPropagation()}>
            <p style={{ whiteSpace: "pre-wrap" }}>{dlg.msg}</p>
            <div className="row">
              <button className={dlg.danger ? "danger" : "primary"} autoFocus onClick={() => closeDlg(true)}>{dlg.ok}</button>
              <button onClick={() => closeDlg(false)}>Annulla</button>
            </div>
          </div>
        </div>
      )}
      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.ok ? "ok" : "err"}${t.out ? " out" : ""}`} onClick={() => dismissToast(t.id)}>{t.msg}</div>
        ))}
      </div>

      {wiz && (
        <div className="modal" onClick={() => setWiz(null)}>
          <form className="box" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); wizNext(wiz); }}>
            <h3>Nuovo host {wiz.host}:{wiz.port}</h3>
            <label>
              Nome
              <input autoFocus value={wiz.name} onChange={(e) => setWiz({ ...wiz, name: e.target.value })} />
            </label>
            <GroupSelect value={wiz.group} options={groupNames} onChange={(g) => setWiz({ ...wiz, group: g })} />
            <label>
              Profilo
              <select value={wizProf ? "__new" : wiz.profileId ?? ""} onChange={(e) => {
                if (e.target.value === "__new") { setWizProf(emptyProfile()); return; }
                setWizProf(null);
                setWiz({ ...wiz, profileId: e.target.value ? Number(e.target.value) : null });
              }}>
                <option value="">Credenziali manuali</option>
                {profiles.map((p) => <option key={p.id} value={p.id!}>{p.name}</option>)}
                <option value="__new">+ Nuovo profilo…</option>
              </select>
            </label>
            {wizProf && (
              <div className="wizprof">
                {field(wizProf, setWizProf, "name", "Nome")}
                {field(wizProf, setWizProf, "user", "User")}
                {passField(wizProf.key_path ? "Passphrase della chiave" : "Password")}
                {field(wizProf, setWizProf, "key_path", "Chiave privata (vuoto = password)")}
                {field(wizProf, setWizProf, "command", "Comando dopo il login (es. sudo su)")}
                <label className="switch">
                  <input type="checkbox" checked={!wizProf.local_only} onChange={(e) => setWizProf({ ...wizProf, local_only: !e.target.checked })} />
                  Sync: sincronizza con gli altri dispositivi
                </label>
                <div className="row">
                  <button className="primary" onClick={createProfileInWizard}>Crea profilo</button>
                  <button onClick={() => { setWizProf(null); setPass(""); }}>Annulla</button>
                </div>
              </div>
            )}
            {wiz.profileId == null && !wizProf && wiz.reduced && (
              <p className="muted">Se non inserisci un profilo l'host sarà salvato con la password della sessione SSH avviata.</p>
            )}
            {wiz.profileId == null && !wizProf && !wiz.reduced && (
              <>
                <label>
                  User
                  <input value={wiz.user} onChange={(e) => setWiz({ ...wiz, user: e.target.value })} />
                </label>
                <label>
                  Password
                  <input type="password" value={wiz.pass} onChange={(e) => setWiz({ ...wiz, pass: e.target.value })} />
                </label>
                <label>
                  Chiave privata (vuoto = password)
                  <input value={wiz.key} onChange={(e) => setWiz({ ...wiz, key: e.target.value })} />
                </label>
              </>
            )}
            <div className="row">
              <button className="primary" type="submit">
                {wiz.reduced ? "Salva" : "Salva e connetti"}
              </button>
              {!wiz.split && !wiz.reduced && <button type="button" onClick={() => connectWiz(wiz)}>Connetti</button>}
              <button type="button" onClick={() => setWiz(null)}>Annulla</button>
    </div>
          </form>
    </div>
      )}

      {unlockOpen && (
        <div className="modal opaque">
          <div className="welcome">
            <img className="logo" src="/icon.svg" alt="" />
            <h1>RudeTermi</h1>
            <p>Il tuo terminale SSH, ovunque.</p>
          </div>
          {unlockView === "unlock" && (
            <form
              className="box"
              onSubmit={async (e) => {
                e.preventDefault();
                setUnlockErr("");
                try {
                  await invoke("sync_unlock", { secret: unlockSecret, isPin: unlockPinMode });
                  setUnlockOpen(false);
                  setUnlockSecret("");
                  await refreshSync();
                  startupUpdate();
                } catch (err) {
                  setUnlockErr(String(err));
                  setUnlockSecret("");
                  const st = await invoke<SyncState>("sync_state");
                  setSyncState(st);
                  if (!st.has_pin) setUnlockPinMode(false);
                }
              }}
            >
              <h3>Sblocca Sync</h3>
              <label>
                {unlockPinMode ? "PIN rapido" : "Master Password"}
                <input
                  autoFocus
                  type="password"
                  inputMode={unlockPinMode ? "numeric" : undefined}
                  value={unlockSecret}
                  onChange={(e) => setUnlockSecret(e.target.value)}
                />
              </label>
              {unlockErr && <p className="muted" style={{ color: "var(--danger)" }}>{unlockErr}</p>}
              <div className="row">
                <button className="primary" type="submit">Sblocca</button>
                {unlockPinMode && (
                  <button type="button" onClick={() => { setUnlockPinMode(false); setUnlockSecret(""); setUnlockErr(""); }}>
                    Usa Master Password
                  </button>
                )}
                <button type="button" onClick={() => { setUnlockView("email"); setUnlockErr(""); }}>
                  Password dimenticata
                </button>
                <button type="button" onClick={() => invoke("app_exit")}>Annulla</button>
    </div>
            </form>
          )}

          {unlockView === "email" && (
            <form
              className="box"
              onSubmit={async (e) => {
                e.preventDefault();
                setUnlockErr("");
                try {
                  await invoke("sync_recover_send", { email: recEmail });
                  setUnlockView("otp");
                  setRecOtp("");
                  setUnlockSecret("");
                } catch (err) { setUnlockErr(String(err)); }
              }}
            >
              <h3>Recupero Master Password</h3>
              <label>
                Email di recupero
                <input autoFocus type="email" value={recEmail} onChange={(e) => setRecEmail(e.target.value)} />
              </label>
              {unlockErr && <p className="muted" style={{ color: "var(--danger)" }}>{unlockErr}</p>}
              <div className="row">
                <button className="primary" type="submit">Invia codice</button>
                <button type="button" onClick={() => { setUnlockView("unlock"); setUnlockErr(""); }}>Indietro</button>
    </div>
              <hr style={{ borderColor: "var(--line)", width: "100%" }} />
              <button
                type="button"
                className="danger"
                onClick={async () => {
                  if (!(await askBox("Cancellare tutti i dati locali (host, profili, config Sync)? I dati sul server S3 resteranno intatti.", { ok: "Cancella tutto", danger: true }))) return;
                  await invoke("app_wipe");
                  notify("Dati locali cancellati");
                  setUnlockOpen(false);
                  setUnlockView("unlock");
                  reload();
                  await refreshSync();
                }}
              >
                Ripristina app (cancella tutto)
              </button>
            </form>
          )}

          {unlockView === "otp" && (
            <form
              className="box"
              onSubmit={async (e) => {
                e.preventDefault();
                setUnlockErr("");
                try {
                  await invoke("sync_recover_reset", {
                    otp: recOtp,
                    newMaster: unlockSecret,
                    newPin: recPin.trim() ? recPin.trim() : null,
                  });
                  setUnlockOpen(false);
                  setUnlockView("unlock");
                  setUnlockSecret("");
                  setRecOtp("");
                  setRecPin("");
                  await refreshSync();
                } catch (err) { setUnlockErr(String(err)); }
              }}
            >
              <h3>Nuova Master Password</h3>
              <label>Codice OTP ricevuto<input autoFocus value={recOtp} onChange={(e) => setRecOtp(e.target.value)} /></label>
              <label>Nuova Master Password<input type="password" value={unlockSecret} onChange={(e) => setUnlockSecret(e.target.value)} /></label>
              <label>Nuovo PIN rapido (opzionale)<input type="password" inputMode="numeric" value={recPin} onChange={(e) => setRecPin(e.target.value)} /></label>
              {unlockErr && <p className="muted" style={{ color: "var(--danger)" }}>{unlockErr}</p>}
              <div className="row">
                <button className="primary" type="submit">Reimposta e sblocca</button>
                <button type="button" onClick={() => { setUnlockView("email"); setUnlockErr(""); }}>Indietro</button>
    </div>
            </form>
          )}
    </div>
      )}
      {hkAsk && (
        <div className="modal">
          <div className="box">
            <h3>{hkAsk.changed ? "⚠ Chiave server cambiata!" : "Verifica Host Key"}</h3>
            <p className="muted">{hkAsk.host}:{hkAsk.port} ({hkAsk.alg})</p>
            <code style={{ wordBreak: "break-all", fontSize: 12 }}>{hkAsk.fp}</code>
            {hkAsk.changed && <p className="muted" style={{ color: "var(--danger)" }}>La chiave è diversa da quella salvata: possibile attacco MITM.</p>}
            <div className="row">
              <button className={hkAsk.changed ? "danger" : "primary"} onClick={() => { invoke("hostkey_reply", { id: hkAsk.id, accept: true }); setHkAsk(null); }}>
                {hkAsk.changed ? "Sostituisci chiave" : "Accetta e salva"}
              </button>
              <button onClick={() => { invoke("hostkey_reply", { id: hkAsk.id, accept: false }); setHkAsk(null); }}>Annulla</button>
            </div>
          </div>
        </div>
      )}
      {splitPick && (() => {
        const sp = splitPick;
        const cur = tabs.find((t) => t.sid === sp.targetSid)?.host;
        const q = splitQuery.trim().toLowerCase();
        const shown = hosts.filter((h) => !q || h.name.toLowerCase().includes(q) || h.host.toLowerCase().includes(q));
        const close = () => { setSplitPick(null); setSplitQuery(""); };
        const pick = (h: Host) => { splitPane(sp.wsId, sp.targetSid, sp.dir, h); close(); };
        const enter = () => {
          const t = parseTarget(splitQuery);
          if (!t) return;
          const known = hosts.find((h) => h.host.toLowerCase() === t.host.toLowerCase() && h.port === t.port);
          if (known) return pick(known);
          setWiz({ step: 1, host: t.host, port: t.port, name: t.host, group: "", profileId: null, user: t.user, pass: "", key: "", split: sp });
          close();
        };
        return (
          <div className="modal" onClick={close}>
            <div className="box" onClick={(e) => e.stopPropagation()}>
              <h3>Apri host nel riquadro</h3>
              <input autoFocus placeholder="Cerca o ip / user@ip:porta" value={splitQuery} onChange={(e) => setSplitQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); enter(); } }} />
              <div className="list" style={{ maxHeight: 260 }}>
                {shown.map((h) => (
                  <div key={h.id} className="host" onClick={() => pick(h)}>
                    <b>{h.name}</b>
                    <span>{h.host}:{h.port}</span>
                  </div>
                ))}
              </div>
              <div className="row">
                {cur && <button onClick={() => { pick(cur); }}>Duplica sessione</button>}
                <button onClick={close}>Annulla</button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
