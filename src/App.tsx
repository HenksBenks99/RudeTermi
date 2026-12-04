import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./App.css";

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
};
type Profile = { id: number | null; name: string; user: string; key_path: string; command: string };
type SyncCfg = { endpoint: string; bucket: string; region: string; access: string; secret: string; pass: string; interval: number };
type Tab = { sid: number; host: Host; secret: string; remember: boolean; rc: number };
type Asking = { host: Host; msg: string };
type Wizard = { step: 1 | 2 | 3; host: string; port: number; name: string; profileId: number | null; user: string; pass: string; key: string };

const emptyProfile = (): Profile => ({ id: null, name: "", user: "", key_path: "", command: "" });
// [user@]host[:porta], dove host è un IP o un hostname.
const parseTarget = (q: string) => {
  const m = q.trim().match(/^(?:([^@\s]+)@)?([A-Za-z0-9][A-Za-z0-9.-]*)(?::(\d{1,5}))?$/);
  return m && { user: m[1] ?? "", host: m[2], port: m[3] ? Number(m[3]) : 22 };
};

const emptyHost = (): Host => ({
  id: null, name: "", host: "", port: 22, user: "", group: "", tags: "", key_path: "", profile_id: null,
});

const DARK = { background: "#14161c", foreground: "#d7dae0" };
const LIGHT = { background: "#fbfaf5", foreground: "#22252b", cursor: "#22252b", selectionBackground: "#cfd8f3" };

let nextConn = 1; // id della connessione lato backend: cambia a ogni (ri)connessione della stessa scheda
const RETRIES = 10; // 10 tentativi x 3 s = 30 s
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fatal = (m: string) => m === "NEEDSECRET" || m.startsWith("AUTH:") || m.startsWith("HOSTKEY:");

const fmtUp = (s: number) => (s >= 86400 ? `${Math.floor(s / 86400)}g ${Math.floor((s % 86400) / 3600)}h` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`);
const gb = (kb: number) => (kb / 1048576).toFixed(1).replace(".", ",");

type Stats = { cpu: number; ram_used_kb: number; ram_total_kb: number; uptime_s: number };

// Ogni 5 s su un canale exec separato; solo Linux, altrove "n/d". Un solo giro alla volta (lo script dura ~1 s).
function StatusBar({ sid, up, onLog, logOpen }: { sid: number; up: boolean; onLog: () => void; logOpen: boolean }) {
  const [st, setSt] = useState<Stats | null>(null);
  useEffect(() => {
    if (!up) return;
    let busy = false;
    const poll = () => {
      if (busy) return;
      busy = true;
      invoke<Stats>("ssh_stats", { sid }).then(setSt, () => setSt(null)).finally(() => { busy = false; });
    };
    poll();
    const t = setInterval(poll, 5000);
    return () => clearInterval(t);
  }, [sid, up]);
  return (
    <div className="statusbar">
      <span>{st
        ? `CPU ${Math.round(st.cpu)}% · RAM ${Math.round((100 * st.ram_used_kb) / st.ram_total_kb)}% (${gb(st.ram_used_kb)} / ${gb(st.ram_total_kb)} GB) · uptime ${fmtUp(st.uptime_s)}`
        : "CPU n/d · RAM n/d · uptime n/d"}</span>
      <button className={logOpen ? "primary" : ""} onClick={onLog}>Log</button>
    </div>
  );
}

type TermProps = {
  tab: Tab; active: boolean; psycho: boolean; fontSize: number;
  onAuth: (msg: string) => void; onEnd: () => void; onZoom: (d: number) => void;
  onState: (s: "connecting" | "up" | "down") => void; onCmd: (c: string) => void;
};

function TermView({ tab, active, psycho, fontSize, onAuth, onEnd, onZoom, onState, onCmd }: TermProps) {
  const el = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | undefined>(undefined);
  const fit = useRef<FitAddon | undefined>(undefined);
  const conn = useRef({ cid: 0, off: [] as UnlistenFn[], gen: 0 });
  const cb = useRef({ onAuth, onEnd, onZoom, onState, onCmd });
  cb.current = { onAuth, onEnd, onZoom, onState, onCmd };
  const line = useRef("");

  const detach = () => { conn.current.off.forEach((u) => u()); conn.current.off = []; };
  // Una connessione alla volta: gen invalida i tentativi di una connessione sostituita o chiusa.
  const start = async (first: boolean) => {
    const t = term.current!;
    const c = conn.current;
    const gen = ++c.gen;
    detach();
    if (c.cid) invoke("ssh_close", { sid: c.cid }).catch(() => {});
    for (let n = 1; n <= RETRIES; n++) {
      if (gen !== c.gen) return;
      cb.current.onState("connecting");
      const cid = (c.cid = nextConn++);
      c.off.push(await listen<number[]>(`ssh-data-${cid}`, (e) => t.write(new Uint8Array(e.payload))));
      c.off.push(await listen<boolean>(`ssh-close-${cid}`, (e) => {
        if (gen !== c.gen) return;
        if (e.payload) return cb.current.onEnd(); // uscita voluta (Ctrl+D, exit): chiude la scheda
        t.write("\r\n\x1b[33m[connessione persa]\x1b[0m\r\n");
        cb.current.onState("connecting");
        start(false);
      }));
      try {
        await invoke("connect", { sid: cid, host: tab.host, secret: tab.secret || null, remember: first && tab.remember, cols: t.cols, rows: t.rows });
        if (gen !== c.gen) return invoke("ssh_close", { sid: cid }).catch(() => {});
        cb.current.onState("up");
        if (!first || n > 1) t.write("\x1b[32m[riconnesso — nuova shell]\x1b[0m\r\n");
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
      theme: psycho ? LIGHT : DARK,
    });
    const f = new FitAddon();
    t.loadAddon(f);
    t.open(el.current!);
    f.fit();
    term.current = t;
    fit.current = f;
    t.onData((d) => {
      invoke("ssh_write", { sid: conn.current.cid, data: d }).catch(() => {});
      // shortcut: il comando è ricostruito dai tasti (niente frecce/Tab/vim); le password digitate ai prompt finiscono nel log. Solo in memoria.
      if (d.startsWith("\x1b")) return;
      for (const ch of d) {
        if (ch === "\r") { if (line.current.trim()) cb.current.onCmd(line.current.trim()); line.current = ""; }
        else if (ch === "\x7f") line.current = line.current.slice(0, -1);
        else if (ch >= " ") line.current += ch;
      }
    });
    t.onResize(({ cols, rows }) => invoke("ssh_resize", { sid: conn.current.cid, cols, rows }).catch(() => {}));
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
      c.gen++;
      detach();
      if (c.cid) invoke("ssh_close", { sid: c.cid }).catch(() => {});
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

  useEffect(() => { if (term.current) term.current.options.theme = psycho ? LIGHT : DARK; }, [psycho]);
  useEffect(() => {
    if (!term.current) return;
    term.current.options.fontSize = fontSize;
    fit.current?.fit();
  }, [fontSize]);
  useEffect(() => { if (active) { fit.current?.fit(); term.current?.focus(); } }, [active]);

  return <div ref={el} className="term" style={{ display: active ? "block" : "none" }} />;
}

export default function App() {
  const [hosts, setHosts] = useState<Host[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [view, setView] = useState<"host" | "profile" | "sync">("host");
  const [scfg, setScfg] = useState<SyncCfg | null>(null);
  const [sstat, setSstat] = useState({ state: "off", msg: "" });
  const [draft, setDraft] = useState<Host | null>(null);
  const [pdraft, setPdraft] = useState<Profile | null>(null);
  const [pass, setPass] = useState(""); // password nuova del draft (host o profilo); vuoto = invariata
  const [query, setQuery] = useState("");
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeSid, setActiveSid] = useState<number | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [secret, setSecret] = useState("");
  const [remember, setRemember] = useState(true);
  const [wiz, setWiz] = useState<Wizard | null>(null);
  const [psycho, setPsycho] = useState(() => localStorage.getItem("psycho") === "1");
  const nextSid = useRef(1);
  const [ping, setPing] = useState<Record<number, number | null>>({}); // ms, null = KO
  const [busy, setBusy] = useState<number[]>([]); // host con controllo in corso
  const [tstate, setTstate] = useState<Record<number, string>>({});
  const [logs, setLogs] = useState<Record<number, { t: string; c: string }[]>>({});
  const [logOpen, setLogOpen] = useState(false);
  const hostsRef = useRef<Host[]>([]);
  hostsRef.current = hosts;
  const [sel, setSel] = useState<number | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; host?: Host; profile?: Profile } | null>(null);
  const [fontSize, setFontSize] = useState(() => Number(localStorage.getItem("fontSize")) || 14);
  const zoom = (d: number) => setFontSize((f) => {
    const n = Math.min(32, Math.max(8, f + d));
    localStorage.setItem("fontSize", String(n));
    return n;
  });
  const restart = (sid: number) => setTabs((t) => t.map((x) => (x.sid === sid ? { ...x, rc: x.rc + 1 } : x)));

  const reload = () => {
    invoke<Host[]>("list_hosts").then(setHosts);
    invoke<Profile[]>("list_profiles").then(setProfiles);
  };
  useEffect(() => { reload(); }, []);
  // Sync remoto: stato dal backend e ricarica quando arrivano modifiche da un altro dispositivo.
  useEffect(() => {
    const un = [
      listen<{ state: string; msg: string }>("sync-status", (e) => setSstat(e.payload)),
      listen("sync-changed", reload),
    ];
    invoke("sync_now"); // il primo stato può essere stato emesso prima che ascoltassimo
    return () => un.forEach((u) => u.then((f) => f()));
  }, []);
  useEffect(() => { if (view === "sync") invoke<SyncCfg>("sync_get").then(setScfg); }, [view]);
  const saveSync = async () => {
    if (!scfg) return;
    try {
      await invoke("sync_set", { cfg: { ...scfg, interval: Math.max(30, Number(scfg.interval) || 300) } });
      invoke<SyncCfg>("sync_get").then(setScfg);
    } catch (e) { alert(String(e)); }
  };
  // Controllo TCP di tutti gli host salvati all'avvio e ogni 15 s, in parallelo; un solo controllo per host alla volta.
  useEffect(() => {
    const inflight = new Set<number>();
    const check = () => hostsRef.current.forEach((h) => {
      if (h.id == null || inflight.has(h.id)) return;
      const id = h.id;
      inflight.add(id);
      setBusy((b) => [...b, id]);
      invoke<number>("ping_host", { host: h.host, port: h.port })
        .then((ms) => setPing((p) => ({ ...p, [id]: ms })), () => setPing((p) => ({ ...p, [id]: null })))
        .finally(() => { inflight.delete(id); setBusy((b) => b.filter((x) => x !== id)); });
    });
    const t = setInterval(check, 15000);
    check(); // subito: rilanciato anche quando la lista host cambia (primo caricamento incluso)
    return () => clearInterval(t);
  }, [hosts.length]);
  const dot = (h: Host) => {
    const mine = tabs.filter((t) => t.host.id === h.id).map((t) => tstate[t.sid]);
    const p = h.id == null ? undefined : ping[h.id];
    if (mine.includes("up")) return ["ok", p];
    if (mine.includes("connecting") || (h.id != null && busy.includes(h.id) && p === undefined)) return ["wait", p];
    return p === undefined ? ["wait", p] : p === null ? ["ko", p] : ["ok", p];
  };
  useEffect(() => {
    document.documentElement.dataset.theme = psycho ? "psycho" : "dark";
    localStorage.setItem("psycho", psycho ? "1" : "0");
  }, [psycho]);

  const groups = useMemo(() => {
    const q = query.toLowerCase();
    const m = new Map<string, Host[]>();
    for (const h of hosts) {
      if (q && !`${h.name} ${h.host} ${h.group} ${h.tags}`.toLowerCase().includes(q)) continue;
      const g = h.group || "Senza gruppo";
      m.set(g, [...(m.get(g) ?? []), h]);
    }
    return [...m.entries()];
  }, [hosts, query]);

  const openSession = (host: Host, sec = "", rem = false) => {
    const sid = nextSid.current++;
    setTabs((t) => [...t, { sid, host, secret: sec, remember: rem, rc: 0 }]);
    setActiveSid(sid);
  };
  const closeTab = (sid: number) => {
    setTabs((t) => t.filter((x) => x.sid !== sid));
    setActiveSid((a) => (a === sid ? null : a));
  };
  // Password mancante o rifiutata: chiudi la scheda e chiedila.
  const onAuth = (tab: Tab, msg: string) => {
    closeTab(tab.sid);
    setSecret("");
    setRemember(true);
    setAsking({ host: tab.host, msg: msg === "NEEDSECRET" ? "Nessuna password salvata." : msg.replace("AUTH:", "") });
  };

  const select = (h: Host) => { setPdraft(null); setPass(""); setDraft(h); };
  const selectProfile = (p: Profile) => { setDraft(null); setPass(""); setPdraft(p); };

  const saveHost = async () => {
    if (!draft || !draft.name || !draft.host || (!draft.profile_id && !draft.user)) return alert("Servono nome, host e user (o un profilo).");
    await invoke("save_host", { host: draft, secret: draft.profile_id || !pass ? null : pass });
    setDraft(null); setPass("");
    reload();
  };
  const removeHost = async () => {
    if (draft?.id == null || !confirm(`Eliminare "${draft.name}"?`)) return;
    await invoke("delete_host", { id: draft.id });
    setDraft(null);
    reload();
  };
  const saveProfile = async () => {
    if (!pdraft || !pdraft.name || !pdraft.user) return alert("Servono nome e user.");
    await invoke("save_profile", { profile: pdraft, secret: pass || null });
    setPdraft(null); setPass("");
    reload();
  };
  const removeProfile = async () => {
    if (pdraft?.id == null || !confirm(`Eliminare "${pdraft.name}"?`)) return;
    try {
      await invoke("delete_profile", { id: pdraft.id });
      setPdraft(null);
      reload();
    } catch (e) { alert(String(e)); }
  };

  const onSearchEnter = () => {
    const t = parseTarget(query);
    if (!t) return;
    const known = hosts.find((h) => h.host.toLowerCase() === t.host.toLowerCase() && h.port === t.port);
    setQuery("");
    if (known) return openSession(known);
    setWiz({ step: 1, host: t.host, port: t.port, name: t.host, profileId: null, user: t.user, pass: "", key: "" });
  };
  const finishWizard = async (w: Wizard) => {
    const manual = w.profileId == null;
    const saved = await invoke<Host>("save_host", {
      host: { ...emptyHost(), name: w.name, host: w.host, port: w.port, user: manual ? w.user : "", key_path: manual ? w.key : "", profile_id: w.profileId },
      secret: manual && w.pass ? w.pass : null,
    });
    setWiz(null);
    reload();
    openSession(saved);
  };
  const wizNext = (w: Wizard) => {
    if (!w.name.trim() || (w.profileId == null && !w.user.trim())) return;
    finishWizard(w);
  };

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

  return (
    <div className="app">
      <aside className="side">
        <div className="brand">RudeTermi <small>v1.0</small></div>
        <div className="seg">
          <button className={view === "host" ? "primary" : ""} onClick={() => setView("host")}>Host</button>
          <button className={view === "profile" ? "primary" : ""} onClick={() => setView("profile")}>Profili</button>
          <button className={view === "sync" ? "primary" : ""} onClick={() => setView("sync")}>Sync</button>
        </div>
        {view === "host" ? (
          <>
            <input
              className="search"
              placeholder="Cerca, oppure IP + Invio per connettersi…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && onSearchEnter()}
            />
            <button className="primary" onClick={() => select(emptyHost())}>+ Nuovo host</button>
            <div className="list">
              {groups.map(([g, hs]) => (
                <div key={g}>
                  <div className="group">{g}</div>
                  {hs.map((h) => (
                    <div key={h.id} className={"host" + (sel === h.id ? " sel" : "")}
                      onClick={() => setSel(h.id)} onDoubleClick={() => openSession(h)}
                      onContextMenu={(e) => { e.preventDefault(); setSel(h.id); setMenu({ x: e.clientX, y: e.clientY, host: h }); }}>
                      <b><i className={"dot " + dot(h)[0]} />{h.name}{typeof dot(h)[1] === "number" && <small className="ms">{dot(h)[1]} ms</small>}</b>
                      <span>{profileName(h.profile_id) ? `[${profileName(h.profile_id)}] ` : h.user ? `${h.user}@` : ""}{h.host}:{h.port}</span>
                      {h.tags && <em>{h.tags}</em>}
                    </div>
                  ))}
                </div>
              ))}
              {!hosts.length && <p className="muted">Nessun host salvato.</p>}
            </div>
          </>
        ) : view === "sync" ? (
          <div className="list">
            <p className="muted">Host e profili vengono cifrati con la passphrase e salvati nel bucket. Password e percorsi delle chiavi restano su questo dispositivo.</p>
          </div>
        ) : (
          <>
            <button className="primary" onClick={() => selectProfile(emptyProfile())}>+ Nuovo profilo</button>
            <div className="list">
              {profiles.map((p) => (
                <div key={p.id} className={"host" + (sel === p.id ? " sel" : "")} onClick={() => setSel(p.id)}
                  onContextMenu={(e) => { e.preventDefault(); setSel(p.id); setMenu({ x: e.clientX, y: e.clientY, profile: p }); }}>
                  <b>{p.name}</b>
                  <span>{p.user} · {p.key_path ? "chiave" : "password"}</span>
                </div>
              ))}
              {!profiles.length && <p className="muted">Nessun profilo.</p>}
            </div>
          </>
        )}
        <div className="syncstat" title={sstat.msg} onClick={() => setView("sync")}>
          <i className={"dot " + ({ ok: "ok", offline: "ko", error: "ko" } as Record<string, string>)[sstat.state]} />
          {{ off: "Sync disattivato", ok: "Sync ok", offline: "Sync remoto offline fino alla riconnessione", error: "Sync: errore" }[sstat.state]}
          {sstat.state === "error" && <small className="muted"> {sstat.msg}</small>}
        </div>
        <label className="switch">
          <input type="checkbox" checked={psycho} onChange={(e) => setPsycho(e.target.checked)} />
          Psycho mode
        </label>
      </aside>

      <main className="main">
        <div className="tabs">
          {tabs.map((t) => (
            <div key={t.sid} className={"tab" + (t.sid === activeSid ? " on" : "")} onClick={() => setActiveSid(t.sid)}>
              {t.host.name}
              <button title="Riavvia sessione" onClick={(e) => { e.stopPropagation(); restart(t.sid); }}>↻</button>
              <button onClick={(e) => { e.stopPropagation(); closeTab(t.sid); }}>×</button>
            </div>
          ))}
        </div>
        <div className="termwrap">
          {tabs.map((t) => (
            <TermView key={t.sid} tab={t} active={t.sid === activeSid} psycho={psycho} fontSize={fontSize}
              onAuth={(m) => onAuth(t, m)} onEnd={() => closeTab(t.sid)} onZoom={zoom}
              onState={(st) => setTstate((x) => ({ ...x, [t.sid]: st }))}
              onCmd={(c) => setLogs((l) => ({ ...l, [t.sid]: [{ t: new Date().toLocaleTimeString("it-IT"), c }, ...(l[t.sid] ?? [])].slice(0, 200) }))} />
          ))}
          {!tabs.length && <p className="muted empty">Doppio click su un host, o scrivi un IP e premi Invio.</p>}
          {logOpen && activeSid != null && (
            <div className="logwin">
              {(logs[activeSid] ?? []).map((l, i) => <div key={i}><span className="muted">{l.t}</span> {l.c}</div>)}
              {!(logs[activeSid] ?? []).length && <span className="muted">Nessun comando.</span>}
            </div>
          )}
        </div>
        {activeSid != null && (
          <StatusBar key={activeSid} sid={tabs.find((t) => t.sid === activeSid)!.sid} up={tstate[activeSid] === "up"}
            onLog={() => setLogOpen((o) => !o)} logOpen={logOpen} />
        )}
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
          {field(draft, setDraft, "group", "Gruppo")}
          {field(draft, setDraft, "tags", "Tag (separati da virgola)")}
          <div className="row">
            <button className="primary" onClick={saveHost}>Salva</button>
            {draft.id != null && <button onClick={() => openSession(draft)}>Connetti</button>}
            {draft.id != null && <button className="danger" onClick={removeHost}>Elimina</button>}
            <button onClick={() => setDraft(null)}>Chiudi</button>
          </div>
        </aside>
      )}

      {view === "sync" && scfg && (
        <aside className="detail">
          <h3>Sync remoto (MinIO / S3)</h3>
          {([["endpoint", "Endpoint (https://…)"], ["bucket", "Bucket"], ["region", "Regione"], ["access", "Access key"]] as const).map(([k, l]) => (
            <label key={k}>{l}<input value={scfg[k]} onChange={(e) => setScfg({ ...scfg, [k]: e.target.value })} /></label>
          ))}
          <label>Secret key<input type="password" value={scfg.secret} onChange={(e) => setScfg({ ...scfg, secret: e.target.value })} /></label>
          <label>Passphrase di cifratura<input type="password" value={scfg.pass} onChange={(e) => setScfg({ ...scfg, pass: e.target.value })} /></label>
          <p className="muted">Stessa passphrase su tutti i dispositivi. Se la perdi i dati nel bucket non sono recuperabili.</p>
          <label>Intervallo (secondi, minimo 30)<input type="number" min={30} value={scfg.interval} onChange={(e) => setScfg({ ...scfg, interval: Number(e.target.value) })} /></label>
          <p className="muted">Endpoint vuoto + Salva = sync disattivato.</p>
          <div className="row">
            <button className="primary" onClick={saveSync}>Salva</button>
            <button onClick={() => invoke("sync_now")}>Sincronizza ora</button>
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

      {menu && (
        <div className="ctx-bg" onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }}>
          <div className="ctx" style={{ left: menu.x, top: menu.y }}>
            {menu.host && <button onClick={() => openSession(menu.host!)}>Connetti</button>}
            <button onClick={() => (menu.host ? select(menu.host) : selectProfile(menu.profile!))}>Modifica</button>
            <button className="danger" onClick={async () => {
              const m = menu;
              if (m.host) {
                if (!confirm(`Eliminare "${m.host.name}"?`)) return;
                await invoke("delete_host", { id: m.host.id });
                setDraft(null);
              } else {
                if (!confirm(`Eliminare "${m.profile!.name}"?`)) return;
                try { await invoke("delete_profile", { id: m.profile!.id }); setPdraft(null); } catch (e) { alert(String(e)); }
              }
              reload();
            }}>Elimina</button>
          </div>
        </div>
      )}

      {wiz && (
        <div className="modal" onClick={() => setWiz(null)}>
          <form className="box" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); wizNext(wiz); }}>
            <h3>Nuovo host {wiz.host}:{wiz.port}</h3>
            <label>
              Nome
              <input autoFocus value={wiz.name} onChange={(e) => setWiz({ ...wiz, name: e.target.value })} />
            </label>
            <label>
              Profilo
              <select value={wiz.profileId ?? ""} onChange={(e) => setWiz({ ...wiz, profileId: e.target.value ? Number(e.target.value) : null })}>
                <option value="">Credenziali manuali</option>
                {profiles.map((p) => <option key={p.id} value={p.id!}>{p.name}</option>)}
              </select>
            </label>
            {wiz.profileId == null && (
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
                Salva e connetti
              </button>
              <button type="button" onClick={() => setWiz(null)}>Annulla</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
