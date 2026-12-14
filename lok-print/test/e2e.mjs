// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// End-to-end test of LOK Print against the real API, with fake network printers on 127.0.0.1.
//  - pairs with a code from the API, runs the app, sees it online and the printer checks (one printer unreachable)
//  - Test print, a receipt picture (2 copies + cash drawer), a kitchen ticket, a slip for an unreachable printer
//    (3 tries, then failed), the local status page, and unlinking
// Needs: the API on :3000 with seed data, Go. Run from lok-print: node test/e2e.mjs
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';

const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, path, { token, body } = {}) {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
async function until(fn, ms = 10000, step = 200) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(step); }
}

// a PNG (8-bit grey) with a black bar on white, built by hand
function png(w, h) {
  const crcT = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
  const crc = (b) => { let c = -1; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.alloc((w + 1) * h, 255);
  for (let y = 0; y < h; y++) { raw[y * (w + 1)] = 0; if (y >= 10 && y < 20) for (let x = 20; x < w - 20; x++) raw[y * (w + 1) + 1 + x] = 0; }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

// fake printers: collect what each connection sends
function fakePrinter(port) {
  const got = [];
  const srv = net.createServer((s) => { const parts = []; s.on('data', (d) => parts.push(d)); s.on('end', () => { const b = Buffer.concat(parts); if (b.length) got.push(b); /* the app's reachability checks send nothing */ }); });
  return new Promise((res) => srv.listen(port, '127.0.0.1', () => res({ got, close: () => srv.close() })));
}
const count = (buf, seq) => { let n = 0, i = 0; const s = Buffer.from(seq); while ((i = buf.indexOf(s, i)) !== -1) { n++; i += s.length; } return n; };
const CUT = [0x1d, 0x56, 0x42, 0x00], DRAWER = [0x1b, 0x70, 0x00, 0x19, 0xfa], RASTER80 = [0x1d, 0x76, 0x30, 0x00, 72, 0];

const dir = mkdtempSync(join(tmpdir(), 'lokprint-'));
const bin = join(dir, 'lokprint');
execFileSync('go', ['build', '-o', bin, '.'], { env: { ...process.env, GOTOOLCHAIN: 'local' }, stdio: 'inherit' });
const env = { ...process.env, LOKPRINT_DIR: join(dir, 'data') };

const admin = (await call('POST', '/auth/login', { body: { email: 'admin@pos.local', password: 'Password@123' } })).j.accessToken;
const pp01 = (await call('GET', '/stores', { token: admin })).j.find((s) => s.code === 'PP01');
const oldStations = pp01.kitchenStations ?? [];
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { kitchenStations: [{ id: 'drinks', name: 'Drinks', categoryIds: [] }] } });
for (const pr of (await call('GET', `/printers?storeId=${pp01.id}`, { token: admin })).j) if (/^E2E /.test(pr.name)) await call('DELETE', `/printers/${pr.id}`, { token: admin });
const A = await fakePrinter(19101), B = await fakePrinter(19102);
const mk = async (b) => (await call('POST', '/printers', { token: admin, body: { storeId: pp01.id, host: '127.0.0.1', ...b } })).j;
const pa = await mk({ name: 'E2E Front', port: 19101, openDrawer: true, copies: 2 });
const pb = await mk({ name: 'E2E Bar', port: 19102, receipts: false, kitchen: true, stationIds: ['drinks'], paperWidth: 58 });
const pc = await mk({ name: 'E2E Gone', port: 19109, receipts: false, kitchen: true, stationIds: [] }); // nothing listens here

// pair + run
const code = (await call('POST', '/printers/pair-code', { token: admin, body: { storeId: pp01.id } })).j.code;
const out = execFileSync(bin, ['pair', code, '--server', API, '--name', 'E2E-PC'], { env }).toString();
ok(out.includes('Linked to PP01'), 'lokprint pair links the PC to PP01');
const cfg = JSON.parse(readFileSync(join(dir, 'data', 'config.json'), 'utf8'));
ok(cfg.key.startsWith('lp_') && cfg.storeCode === 'PP01' && cfg.server === API, 'config.json keeps the server, store and key');
const app = spawn(bin, ['run'], { env });
let log = ''; app.stdout.on('data', (d) => { log += d; }); app.stderr.on('data', (d) => { log += d; });

try {
  const online = await until(async () => (await call('GET', `/printers/agents?storeId=${pp01.id}`, { token: admin })).j.find((a) => a.name === 'E2E-PC' && a.online));
  ok(!!online && online.version, 'the Printers page shows E2E-PC online with its version');
  const checked = await until(async () => { const l = (await call('GET', `/printers?storeId=${pp01.id}`, { token: admin })).j; const a = l.find((p) => p.id === pa.id), c = l.find((p) => p.id === pc.id); return a?.reachable === true && c?.reachable === false ? c : null; });
  ok(!!checked && /cannot reach 127\.0\.0\.1:19109/.test(checked.lastError), 'printer checks: E2E Front reachable, E2E Gone "cannot reach"');

  // test print
  let t0 = Date.now();
  const tp = await call('POST', `/printers/${pa.id}/test`, { token: admin });
  const tdata = await until(() => A.got.find((b) => b.includes('LOK Print')));
  ok(!!tdata && Date.now() - t0 < 4000 && count(tdata, CUT) === 1 && tdata.includes('127.0.0.1:19101'), `test page printed on E2E Front in ${Date.now() - t0} ms, one cut`);
  ok(await until(async () => (await call('GET', `/printers/jobs/${tp.j.id}`, { token: admin })).j.status === 'PRINTED'), 'test job is PRINTED');

  // a receipt picture: 2 copies, cash drawer
  A.got.length = 0; t0 = Date.now();
  const r = await call('POST', '/printers/jobs', { token: admin, body: { storeId: pp01.id, kind: 'RECEIPT', image: png(576, 40), openDrawer: true, title: 'Receipt E2E-1' } });
  ok(r.s === 201 && r.j.agentOnline, 'receipt job queued, app online');
  const rdata = await until(() => A.got[0]);
  ok(!!rdata && count(rdata, RASTER80) === 2 && count(rdata, CUT) === 2 && count(rdata, DRAWER) === 1, `receipt printed in ${Date.now() - t0} ms: picture 576 dots wide x2, 2 cuts, drawer opened once`);
  const rowBytes = rdata.subarray(rdata.indexOf(Buffer.from(RASTER80)) + 8, rdata.indexOf(Buffer.from(RASTER80)) + 8 + 72 * 40);
  ok(rowBytes[15 * 72 + 5] === 0xff && rowBytes[2 * 72 + 5] === 0x00, 'the black bar is black dots, the rest white');

  // kitchen ticket to the 58 mm bar printer
  await call('POST', '/printers/jobs', { token: admin, body: { storeId: pp01.id, kind: 'KITCHEN', stationId: 'drinks', image: png(576, 20) } });
  const kdata = await until(() => B.got[0]);
  ok(!!kdata && count(kdata, [0x1d, 0x76, 0x30, 0x00, 48, 0]) === 1 && count(kdata, DRAWER) === 0, 'Drinks ticket on E2E Bar, shrunk to 384 dots (58 mm), no drawer');

  // unreachable printer: 3 tries then FAILED
  const g = await call('POST', '/printers/jobs', { token: admin, body: { storeId: pp01.id, kind: 'KITCHEN', printerId: pc.id, image: png(100, 10) } });
  const failed = await until(async () => { const j = (await call('GET', `/printers/jobs/${g.j.jobs[0].id}`, { token: admin })).j; return j.status === 'FAILED' ? j : null; }, 20000, 500);
  ok(!!failed && failed.attempts === 3 && /cannot reach/.test(failed.error), 'slip for an unreachable printer: tried 3 times, then FAILED with the reason');

  // local status page
  const st = await (await fetch('http://127.0.0.1:17800/status')).json();
  ok(st.connected && st.printed >= 3 && st.failed >= 3 && st.printers.some((p) => p.name === 'E2E Gone' && p.reachable === false), 'status page: connected, printed/failed counts, E2E Gone unreachable');
  const page = await (await fetch('http://127.0.0.1:17800/')).text();
  ok(page.includes('LOK Print') && page.includes('E2E Front') && page.includes('Connected'), 'status page HTML shows the store printers');

  // unlink
  await call('DELETE', `/printers/agents/${online.id}`, { token: admin });
  await call('POST', `/printers/${pa.id}/test`, { token: admin }); // wakes the app's next call
  ok(await until(() => /no longer linked/.test(log), 40000, 500), 'after unlinking, the app notices and stops printing');
} finally {
  app.kill(); A.close(); B.close();
  for (const p of [pa, pb, pc]) await call('DELETE', `/printers/${p.id}`, { token: admin });
  for (const a of (await call('GET', `/printers/agents?storeId=${pp01.id}`, { token: admin })).j) if (a.name === 'E2E-PC') await call('DELETE', `/printers/agents/${a.id}`, { token: admin });
  await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { kitchenStations: oldStations } });
  rmSync(dir, { recursive: true, force: true });
}
if (fails) console.log('\n--- app log ---\n' + log);
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
