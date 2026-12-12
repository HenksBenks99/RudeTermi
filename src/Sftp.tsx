import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { downloadDir } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import "./Sftp.css";

type Ent = { name: string; dir: boolean; size: number; mtime: number };
type Item = { rel: string; dir: boolean; size: number };
type St = "wait" | "run" | "ok" | "skip" | "cancel" | "err";
type Job = { tid: number; rel: string; down: boolean; rbase: string; base: string; dir: boolean; size: number; st: St; done: number; err?: string };
type Act = "over" | "skip" | "ren" | "merge";
type Ans = { act: Act; remember: boolean };

let TID = 1; // id globale: il backend tiene un solo set di annulli
const join = (a: string, b: string) => (a.endsWith("/") ? a + b : a + "/" + b);
const parentOf = (p: string) => p.replace(/\/[^/]*\/?$/, "") || "/";
const fmt = (n: number) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : n < 1 << 30 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${(n / (1 << 30)).toFixed(2)} GB`);
const mk = (down: boolean, rbase: string, base: string, rel: string, dir: boolean, size: number): Job =>
  ({ tid: TID++, rel, down, rbase, base, dir, size, st: "wait", done: 0 });
// mtime in secondi UTC; 0 = non disponibile. Ora locale del PC.
const when = (s: number) => (s ? `${new Date(s * 1000).toLocaleDateString("it-IT")} ${new Date(s * 1000).toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" })}` : "");
const LABEL: Record<St, string> = { wait: "In coda", run: "In corso", ok: "Fatto", skip: "Saltato", cancel: "Annullato", err: "Errore" };

// host presente = SFTP standalone (connessione dedicata); altrimenti usa il cid del terminale.
// onUp: segnala a App lo stato di connessione (serve alla barra statistiche).
export default function SftpPane({ getCid, label, host, sid, onUp }: { getCid: () => number | undefined; label: string; host?: object; sid: number; onUp: (up: boolean) => void }) {
  const [fid, setFid] = useState<number | null>(null);
  const [err, setErr] = useState("");
  const [path, setPath] = useState("");
  const [ents, setEnts] = useState<Ent[]>([]);
  const [hidden, setHidden] = useState(false);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [jobs, setJobs] = useState<Job[]>([]);
  const [ask, setAsk] = useState<{ name: string; dir: boolean; res: (a: Ans) => void } | null>(null);
  const [rem, setRem] = useState(false);
  const [delAsk, setDelAsk] = useState<{ msg: string; res: (ok: boolean) => void } | null>(null);
  const [drop, setDrop] = useState(false);
  const fidRef = useRef<number | null>(null);
  const pathRef = useRef("");
  const alive = useRef(true);
  const root = useRef<HTMLDivElement>(null);
  const remembered = useRef<Act | null>(null);
  // Decisioni sulle cartelle della coda: rel originale -> rel effettivo (null = saltata); overs = cartelle "Sovrascrivi".
  const folders = useRef(new Map<string, string | null>());
  const overs = useRef(new Set<string>());
  const busy = useRef(false);

  const load = async (p: string, f = fidRef.current) => {
    if (f == null) return;
    try {
      const list = await invoke<Ent[]>("sftp_list", { fid: f, path: p });
      pathRef.current = p;
      setPath(p);
      setEnts(list.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
      setSel(new Set());
      setErr("");
    } catch (e) {
      setErr(String(e));
    }
  };

  // Il terminale può essere ancora in connessione: aspetta il suo cid (max ~30 s).
  const connect = async (dir?: string) => {
    setErr("");
    try {
      let f: number;
      if (host) f = await invoke<number>("sftp_connect", { sid, host });
      else {
        let cid = getCid();
        for (let i = 0; cid == null && i < 100 && alive.current; i++) {
          await new Promise((r) => setTimeout(r, 300));
          cid = getCid();
        }
        if (cid == null) return setErr("Terminale non connesso");
        f = await invoke<number>("sftp_open", { sid: cid });
      }
      if (!alive.current) return invoke("sftp_close", { fid: f, sid });
      fidRef.current = f;
      setFid(f);
      await load(dir || (await invoke<string>("sftp_home", { fid: f })), f);
      onUp(true);
    } catch (e) {
      setErr(String(e));
      onUp(false);
    }
  };

  const enqueue = (items: Job[]) => setJobs((js) => [...js, ...items]);

  // Upload di percorsi locali (dialog o drag and drop dal sistema).
  const addLocal = async (paths: string[]) => {
    const f = fidRef.current;
    if (f == null) return;
    const items: Job[] = [];
    for (const P of paths) {
      const name = P.split(/[\\/]/).pop() ?? P;
      const base = P.slice(0, P.length - name.length).replace(/[\\/]$/, "");
      const st = await invoke<Item>("local_stat", { path: P });
      items.push(mk(false, pathRef.current, base, name, st.dir, st.size));
      if (st.dir) for (const i of await invoke<Item[]>("local_tree", { base, rel: name })) items.push(mk(false, pathRef.current, base, `${name}/${i.rel}`, i.dir, i.size));
    }
    enqueue(items);
  };

  const download = async (d: string) => {
    const f = fidRef.current;
    if (f == null) return;
    const items: Job[] = [];
    for (const e of ents.filter((x) => sel.has(x.name))) {
      items.push(mk(true, pathRef.current, d, e.name, e.dir, e.size));
      if (e.dir) for (const i of await invoke<Item[]>("sftp_tree", { fid: f, path: join(pathRef.current, e.name) })) items.push(mk(true, pathRef.current, d, `${e.name}/${i.rel}`, i.dir, i.size));
    }
    enqueue(items);
  };

  // Primo nome libero: "file (2).ext", "file (3).ext", ... (cartelle: "cartella (2)")
  const freeName = async (f: number, j: Job, rel: string) => {
    const dot = rel.lastIndexOf(".");
    const [stem, ext] = !j.dir && dot > rel.lastIndexOf("/") ? [rel.slice(0, dot), rel.slice(dot)] : [rel, ""];
    for (let n = 2; n < 1000; n++) {
      const c = `${stem} (${n})${ext}`;
      if (!(await invoke<boolean>("path_exists", { fid: f, down: j.down, rbase: j.rbase, base: j.base, rel: c }))) return c;
    }
    return rel;
  };

  const run = async (j: Job) => {
    const f = fidRef.current;
    const upd = (p: Partial<Job>) => setJobs((js) => js.map((x) => (x.tid === j.tid ? { ...x, ...p } : x)));
    if (f == null) return upd({ st: "err", err: "Non connesso" });
    // Figlio di una cartella già decisa: segue il suo nome effettivo, o viene saltato con lei.
    const cut = j.rel.lastIndexOf("/");
    const parent = cut < 0 ? null : j.rel.slice(0, cut);
    let rel = j.rel;
    const inOver = parent != null && overs.current.has(parent);
    if (parent != null && folders.current.has(parent)) {
      const pe = folders.current.get(parent);
      if (pe == null) { folders.current.set(j.rel, null); return upd({ st: "skip" }); }
      rel = pe + j.rel.slice(cut);
    }
    let act: Act | null = inOver ? "over" : null;
    if (!act && (await invoke<boolean>("path_exists", { fid: f, down: j.down, rbase: j.rbase, base: j.base, rel }))) {
      // "Unisci" ricordato vale solo per le cartelle: per i file si chiede.
      let a = remembered.current === "merge" && !j.dir ? null : remembered.current;
      if (!a) {
        const r = await new Promise<Ans>((res) => setAsk({ name: rel, dir: j.dir, res }));
        setAsk(null);
        if (r.remember) remembered.current = r.act;
        a = r.act;
      }
      act = a;
    }
    if (j.dir) {
      if (act === "skip") folders.current.set(j.rel, null);
      else {
        if (act === "ren") rel = await freeName(f, j, rel);
        folders.current.set(j.rel, rel);
        if (act === "over") overs.current.add(j.rel);
      }
    }
    if (act === "skip") return upd({ st: "skip" });
    if (act === "ren" && !j.dir) rel = await freeName(f, j, rel);
    upd({ st: "run", rel });
    try {
      await invoke("sftp_transfer", { fid: f, tid: j.tid, down: j.down, rbase: j.rbase, base: j.base, rel, dir: j.dir });
      upd({ st: "ok", done: j.size });
    } catch (e) {
      upd({ st: String(e) === "Annullato" ? "cancel" : "err", err: String(e) });
    }
  };

  // Coda sequenziale: parte il primo elemento in attesa, poi si ri-innesca a ogni cambio.
  useEffect(() => {
    // Coda vuota: "Ricorda" e le decisioni sulle cartelle si azzerano.
    if (!jobs.some((x) => x.st === "wait" || x.st === "run")) {
      remembered.current = null;
      folders.current.clear();
      overs.current.clear();
    }
    const j = jobs.find((x) => x.st === "wait");
    if (!j || busy.current) return;
    busy.current = true;
    run(j).finally(() => {
      busy.current = false;
      if (!j.down) load(pathRef.current);
      setJobs((js) => [...js]);
    });
  }, [jobs]);

  const cancel = (j: Job) => {
    if (j.st === "wait") setJobs((js) => js.map((x) => (x.tid === j.tid ? { ...x, st: "cancel" } : x)));
    else if (j.st === "run") invoke("sftp_cancel", { tid: j.tid });
  };

  useEffect(() => {
    alive.current = true;
    connect();
    let unProgress: (() => void) | undefined;
    let unDrop: (() => void) | undefined;
    listen<[number, number, number]>("sftp-progress", (e) => {
      const [tid, done] = e.payload;
      setJobs((js) => js.map((j) => (j.tid === tid ? { ...j, done } : j)));
    }).then((f) => (unProgress = f));
    const inside = (pos: { x: number; y: number }) => {
      const r = root.current?.getBoundingClientRect();
      const d = window.devicePixelRatio || 1;
      return !!r && pos.x / d >= r.left && pos.x / d <= r.right && pos.y / d >= r.top && pos.y / d <= r.bottom;
    };
    getCurrentWebview().onDragDropEvent((e) => {
      const p = e.payload;
      if (p.type === "leave") return setDrop(false);
      if (!("position" in p)) return;
      if (p.type === "drop") {
        setDrop(false);
        if (inside(p.position)) addLocal(p.paths);
      } else {
        setDrop(inside(p.position));
      }
    }).then((f) => (unDrop = f));
    return () => {
      alive.current = false;
      unProgress?.();
      unDrop?.();
      if (fidRef.current != null) invoke("sftp_close", { fid: fidRef.current, sid });
    };
  }, []);

  const pick = (n: string, multi: boolean) =>
    setSel((s) => {
      const x = new Set(multi ? s : []);
      if (x.has(n)) x.delete(n);
      else x.add(n);
      return x;
    });

  const upload = async (dirs: boolean) => {
    const r = await open({ multiple: true, directory: dirs });
    if (r) addLocal(Array.isArray(r) ? r : [r]);
  };
  const exportSel = async () => {
    const d = await open({ directory: true, defaultPath: await downloadDir() });
    if (typeof d === "string") download(d);
  };

  // Conferma interna, poi cancellazione sull'host (cartelle ricorsive, irreversibile).
  const delSel = async () => {
    const f = fidRef.current;
    if (f == null) return;
    const names = [...sel];
    const msg = `Sei sicuro di voler cancellare dall'host ${names.length === 1 ? "questo elemento" : `questi ${names.length} elementi`}?\n\n${names.join("\n")}\n\nL'operazione non si può annullare.`;
    const ok = await new Promise<boolean>((res) => setDelAsk({ msg, res }));
    setDelAsk(null);
    if (!ok) return;
    try {
      await invoke("sftp_delete", { fid: f, paths: names.map((n) => join(pathRef.current, n)) });
    } catch (e) {
      setErr(String(e));
    }
    load(pathRef.current);
  };

  const shown = ents.filter((e) => hidden || !e.name.startsWith("."));
  const hasDone = jobs.some((j) => j.st !== "wait" && j.st !== "run");

  return (
    <div className={"sftp" + (drop ? " drop" : "")} ref={root}>
      <div className="sftp-top">
        <button title="Cartella superiore" disabled={fid == null || path === "/"} onClick={() => load(parentOf(path))}>↑</button>
        <span className="sftp-path" title={path}>{path || label}</span>
      </div>
      {err && <div className="sftp-err">{err} <button onClick={() => connect(pathRef.current || undefined)}>Riconnetti</button></div>}
      <div className="sftp-list">
        {shown.map((e) => (
          <div key={e.name} className={"sftp-row" + (sel.has(e.name) ? " sel" : "")}
            onClick={(ev) => pick(e.name, ev.ctrlKey || ev.metaKey)}
            onDoubleClick={() => e.dir && load(join(path, e.name))}>
            <span className="sftp-ico">{e.dir ? "📁" : "📄"}</span>
            <span className="sftp-name">{e.name}</span>
            <span className="muted">{e.dir ? "" : fmt(e.size)}</span>
            <span className="muted sftp-date">{when(e.mtime)}</span>
          </div>
        ))}
        {fid != null && !shown.length && !err && <p className="muted">Cartella vuota.</p>}
      </div>
      <div className="sftp-act">
        <button disabled={fid == null} onClick={() => upload(false)}>Carica file</button>
        <button disabled={fid == null} onClick={() => upload(true)}>Carica cartella</button>
        <button disabled={fid == null || !sel.size} onClick={exportSel}>Esporta</button>
        <button disabled={fid == null || !sel.size} onClick={delSel}>Elimina</button>
        <button title="Mostra/nascondi file nascosti" className={hidden ? "primary" : ""} onClick={() => setHidden(!hidden)}>.*</button>
        <button title="Ricarica" disabled={fid == null} onClick={() => load(path)}>⟳</button>
      </div>
      {jobs.length > 0 && (
        <div className="sftp-jobs">
          <div className="sftp-jhead"><span>Trasferimenti</span>{hasDone && <button onClick={() => setJobs((js) => js.filter((j) => j.st === "wait" || j.st === "run"))}>Svuota</button>}</div>
          {jobs.map((j) => (
            <div key={j.tid} className={"sftp-job " + j.st}>
              <span className="sftp-jn" title={j.rel}>{j.down ? "↓" : "↑"} {j.rel.split("/").pop()}</span>
              <span className="muted">{j.st === "err" ? j.err : LABEL[j.st]}</span>
              {j.st === "run" && j.size > 0 && <progress value={j.done} max={j.size} />}
              {(j.st === "wait" || j.st === "run") && <button title="Annulla" onClick={() => cancel(j)}>✕</button>}
            </div>
          ))}
        </div>
      )}
      {ask && (
        <div className="sftp-ask">
          <p><b>{ask.name}</b> esiste già nella destinazione.{ask.dir && " Unisci entra nella cartella e chiede per i file che collidono."}</p>
          <div className="row">
            {ask.dir && <button onClick={() => ask.res({ act: "merge", remember: rem })}>Unisci</button>}
            <button onClick={() => ask.res({ act: "over", remember: rem })}>Sovrascrivi</button>
            <button onClick={() => ask.res({ act: "ren", remember: rem })}>Rinomina</button>
            <button onClick={() => ask.res({ act: "skip", remember: rem })}>Salta</button>
          </div>
          <label><input type="checkbox" checked={rem} onChange={(e) => setRem(e.target.checked)} /> Ricorda per questa coda</label>
        </div>
      )}
      {delAsk && (
        <div className="sftp-ask">
          <p style={{ whiteSpace: "pre-wrap" }}>{delAsk.msg}</p>
          <div className="row">
            <button className="danger" onClick={() => delAsk.res(true)}>Elimina</button>
            <button onClick={() => delAsk.res(false)}>Annulla</button>
          </div>
        </div>
      )}
    </div>
  );
}
