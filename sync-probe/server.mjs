// Sonda per il sync remoto: pagina locale per provare un bucket MinIO/S3. Le credenziali restano in memoria.
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { NodeHttpHandler } from "@smithy/node-http-handler";

const PORT = 3939;
const HTML = readFileSync(new URL("./index.html", import.meta.url));

const client = (c) =>
  new S3Client({
    endpoint: c.endpoint,
    region: c.region || "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: c.accessKey, secretAccessKey: c.secretKey },
    requestHandler: new NodeHttpHandler({
      httpsAgent: new https.Agent({ rejectUnauthorized: !c.insecure }),
      connectionTimeout: 8000,
    }),
  });

const body = async (r) => Buffer.from(await r.Body.transformToByteArray());

// AES-256-GCM, chiave da scrypt(passphrase, salt). Formato: salt(16) | iv(12) | tag(16) | cifrato.
const encrypt = (pass, data) => {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const k = crypto.scryptSync(pass, salt, 32);
  const ci = crypto.createCipheriv("aes-256-gcm", k, iv);
  const enc = Buffer.concat([ci.update(data), ci.final()]);
  return Buffer.concat([salt, iv, ci.getAuthTag(), enc]);
};
const decrypt = (pass, buf) => {
  const k = crypto.scryptSync(pass, buf.subarray(0, 16), 32);
  const d = crypto.createDecipheriv("aes-256-gcm", k, buf.subarray(16, 28));
  d.setAuthTag(buf.subarray(28, 44));
  return Buffer.concat([d.update(buf.subarray(44)), d.final()]);
};

async function test(c) {
  const s3 = client(c), out = [];
  const step = async (name, fn) => {
    try { out.push({ step: name, ok: true, detail: (await fn()) || "" }); return true; }
    catch (e) { out.push({ step: name, ok: false, detail: `${e.name}: ${e.message}` }); return false; }
  };
  const Bucket = c.bucket;
  const plain = Buffer.from(JSON.stringify({ probe: true, at: new Date().toISOString() }));
  const roundtrip = (Key, data, check) => async () => {
    await s3.send(new PutObjectCommand({ Bucket, Key, Body: data }));
    const got = await body(await s3.send(new GetObjectCommand({ Bucket, Key })));
    await s3.send(new DeleteObjectCommand({ Bucket, Key }));
    return check(got);
  };
  if (!(await step("Scrittura, lettura e cancellazione (in chiaro)", roundtrip("probe/plain.json", plain, (g) => {
    if (!g.equals(plain)) throw new Error("il contenuto letto è diverso da quello scritto");
    return `${g.length} byte`;
  })))) return out;
  if (!c.passphrase) { out.push({ step: "Cifratura", ok: false, detail: "passphrase vuota: test saltato" }); return out; }
  await step("Cifratura: scrittura, lettura, decifratura", roundtrip("probe/enc.bin", encrypt(c.passphrase, plain), (g) => {
    if (!decrypt(c.passphrase, g).equals(plain)) throw new Error("decifratura diversa dall'originale");
    return `oggetto cifrato da ${g.length} byte, decifrato correttamente`;
  }));
  return out;
}

async function list(c) {
  const s3 = client(c), items = [];
  let ContinuationToken;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: c.bucket, ContinuationToken }));
    for (const o of r.Contents || []) items.push({ key: o.Key, size: o.Size, modified: o.LastModified });
    ContinuationToken = r.NextContinuationToken;
  } while (ContinuationToken && items.length < 5000);
  return items;
}

const routes = { "/api/test": test, "/api/list": list };

http.createServer(async (req, res) => {
  // Blocca DNS rebinding: accetta solo richieste dirette a localhost.
  if (req.headers.host !== `127.0.0.1:${PORT}` && req.headers.host !== `localhost:${PORT}`) { res.writeHead(403).end(); return; }
  if (req.method === "GET" && req.url === "/") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(HTML); return; }
  const fn = req.method === "POST" && routes[req.url];
  if (!fn) { res.writeHead(404).end(); return; }
  let raw = "";
  for await (const ch of req) raw += ch;
  try {
    const result = await fn(JSON.parse(raw));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  } catch (e) {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ error: `${e.name}: ${e.message}` }));
  }
}).listen(PORT, "127.0.0.1", () => console.log(`Sonda attiva: http://127.0.0.1:${PORT}`));
