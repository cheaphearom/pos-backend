// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: the LOK Print app side. Pairing with a 6-digit code, the app's key, printer status, test print,
// POS slips routed to the right printer, long-poll, printed / failed / retries, reprint, unlinking.
// Needs the API on :3000 with seed data. Removes what it adds.
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, key, body } = {}) {
  const auth = token ? `Bearer ${token}` : key ? `Bearer ${key}` : undefined;
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(auth && { Authorization: auth }) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'Password@123' } })).j.accessToken;
const admin = await login('admin@pos.local');
const mgrSR = await login('manager.sr@pos.local');
const cashier = await login('cashier1@pos.local'); // PP01
const stores = (await call('GET', '/stores', { token: admin })).j;
const pp01 = stores.find((s) => s.code === 'PP01');
const oldStations = pp01.kitchenStations ?? [];
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { kitchenStations: [{ id: 'food', name: 'Food', categoryIds: [] }, { id: 'drinks', name: 'Drinks', categoryIds: [] }] } });
for (const pr of (await call('GET', `/printers?storeId=${pp01.id}`, { token: admin })).j) if (/^PA /.test(pr.name)) await call('DELETE', `/printers/${pr.id}`, { token: admin });
const mk = async (b) => (await call('POST', '/printers', { token: admin, body: { storeId: pp01.id, ...b } })).j;
const rcpt = await mk({ name: 'PA Receipt', host: '192.168.77.10', openDrawer: true, copies: 2 });
const food = await mk({ name: 'PA Food', host: '192.168.77.11', receipts: false, kitchen: true, stationIds: ['food'] });
const bar = await mk({ name: 'PA Bar', host: '192.168.77.12', receipts: false, kitchen: true, stationIds: ['drinks'] });
// a 1x1 PNG
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==';

// pairing
ok((await call('POST', '/printers/pair-code', { token: cashier, body: { storeId: pp01.id } })).s === 403, 'a cashier cannot make a pairing code');
ok((await call('POST', '/printers/pair-code', { token: mgrSR, body: { storeId: pp01.id } })).s === 403, 'the SR01 manager cannot make a code for PP01');
const pc = await call('POST', '/printers/pair-code', { token: admin, body: { storeId: pp01.id } });
ok(pc.s === 201 && /^\d{6}$/.test(pc.j.code) && pc.j.storeCode === 'PP01', `pairing code ${pc.j.code} made for PP01`);
ok((await call('POST', '/print-agent/pair', { body: { code: '000000', name: 'X' } })).s === 401, 'a wrong code is refused');
const pair = await call('POST', '/print-agent/pair', { body: { code: pc.j.code, name: 'COUNTER-PC', version: '0.1.0', os: 'windows' } });
ok(pair.s === 201 && pair.j.key?.startsWith('lp_') && pair.j.store.code === 'PP01', 'the app trades the code for its key, linked to PP01');
ok((await call('POST', '/print-agent/pair', { body: { code: pc.j.code, name: 'AGAIN' } })).s === 401, 'a code works once');
const key = pair.j.key;
ok((await call('GET', '/print-agent/config')).s === 401, 'no key: refused');
ok((await call('GET', '/print-agent/config', { key: 'lp_nope' })).s === 401, 'a wrong key: refused');
ok((await call('GET', '/print-agent/config', { token: admin })).s === 401, 'a staff token is not a print app key');
const cfg = await call('GET', '/print-agent/config', { key });
ok(cfg.s === 200 && cfg.j.store.code === 'PP01' && ['PA Receipt', 'PA Food', 'PA Bar'].every((n) => cfg.j.printers.some((p) => p.name === n)), 'config lists PP01 and its printers');

// online, printer status
const ag = await call('GET', `/printers/agents?storeId=${pp01.id}`, { token: admin });
ok(ag.j.some((a) => a.id === pair.j.agentId && a.online && a.name === 'COUNTER-PC'), 'the Printers page shows the app online');
const st = await call('POST', '/print-agent/status', { key, body: { version: '0.1.1', printers: [{ id: rcpt.id, reachable: true }, { id: food.id, reachable: false, error: 'connection refused' }] } });
ok(st.s === 201, 'the app reports printer status');
const prs = (await call('GET', `/printers?storeId=${pp01.id}`, { token: admin })).j;
ok(prs.find((p) => p.id === rcpt.id).reachable === true && prs.find((p) => p.id === food.id).lastError === 'connection refused', 'printers show reachable / the last error');

// nothing waiting: long-poll returns empty after the wait
let t0 = Date.now(); const empty = await call('GET', '/print-agent/jobs?wait=2', { key });
ok(empty.s === 200 && empty.j.length === 0 && Date.now() - t0 >= 1800, 'with no jobs the app waits, then gets an empty list');

// long-poll wakes up at once for a test print
t0 = Date.now();
const waiting = call('GET', '/print-agent/jobs?wait=20', { key });
await new Promise((r) => setTimeout(r, 400));
const test = await call('POST', `/printers/${rcpt.id}/test`, { token: admin });
ok(test.s === 201 && test.j.kind === 'TEST' && test.j.agentOnline === true, 'Test print queued (app online)');
const got = await waiting;
ok(got.j.length === 1 && got.j[0].kind === 'TEST' && got.j[0].printerId === rcpt.id && got.j[0].image === null && Date.now() - t0 < 5000, 'the waiting app gets the test print at once');
ok((await call('POST', `/print-agent/jobs/${got.j[0].id}/result`, { key, body: { ok: true } })).s === 201, 'app reports printed');
ok((await call('GET', `/printers/jobs/${test.j.id}`, { token: admin })).j.status === 'PRINTED', 'job is PRINTED');

// POS slips: receipt goes to the receipt printer with its copies and drawer; kitchen to the station's printer
ok((await call('POST', '/printers/jobs', { token: cashier, body: { storeId: pp01.id, kind: 'RECEIPT', image: 'bm90IGEgcG5nIGF0IGFsbA==' } })).s === 400, 'a slip that is not a PNG is refused');
const r1 = await call('POST', '/printers/jobs', { token: cashier, body: { storeId: pp01.id, kind: 'RECEIPT', image: PNG, openDrawer: true, clientKey: 'sale-123', title: 'Receipt PP01-000123' } });
ok(r1.s === 201 && r1.j.jobs.length === 1 && r1.j.jobs[0].printerId === rcpt.id && r1.j.jobs[0].copies === 2 && r1.j.jobs[0].openDrawer, 'a cashier\'s receipt goes to PA Receipt: 2 copies, opens the drawer');
const r1b = await call('POST', '/printers/jobs', { token: cashier, body: { storeId: pp01.id, kind: 'RECEIPT', image: PNG, openDrawer: true, clientKey: 'sale-123' } });
ok(r1b.j.repeated && r1b.j.jobs[0].id === r1.j.jobs[0].id, 'sending the same slip again (same key) does not print it twice');
const k1 = await call('POST', '/printers/jobs', { token: cashier, body: { storeId: pp01.id, kind: 'KITCHEN', image: PNG, stationId: 'drinks', openDrawer: true } });
ok(k1.s === 201 && k1.j.jobs.length === 1 && k1.j.jobs[0].printerId === bar.id && !k1.j.jobs[0].openDrawer, 'a Drinks ticket goes to PA Bar only, no drawer');
await call('PATCH', `/printers/${rcpt.id}`, { token: admin, body: { isActive: false } });
const noRc = await call('POST', '/printers/jobs', { token: cashier, body: { storeId: pp01.id, kind: 'RECEIPT', image: PNG } });
ok(noRc.s === 409, 'no receipt printer switched on: 409 (the POS prints in the browser)');
await call('PATCH', `/printers/${rcpt.id}`, { token: admin, body: { isActive: true } });
ok((await call('POST', '/printers/jobs', { token: mgrSR, body: { storeId: pp01.id, kind: 'RECEIPT', image: PNG } })).s === 403, 'another store\'s manager cannot print in PP01');

// the app takes both; fails the receipt twice, then prints it
const take1 = (await call('GET', '/print-agent/jobs?wait=0', { key })).j;
ok(take1.length === 2 && take1.find((j) => j.kind === 'RECEIPT').image === PNG, 'the app gets the receipt (with its picture) and the kitchen ticket');
ok((await call('GET', '/print-agent/jobs?wait=0', { key })).j.length === 0, 'jobs handed over are not handed out again at once');
const rid = r1.j.jobs[0].id;
await call('POST', `/print-agent/jobs/${rid}/result`, { key, body: { ok: false, error: 'paper out' } });
let j = (await call('GET', `/printers/jobs/${rid}`, { token: admin })).j;
ok(j.status === 'QUEUED' && j.error === 'paper out' && j.attempts === 1, 'a failed slip goes back in the queue with the error');
ok((await call('GET', `/printers?storeId=${pp01.id}`, { token: admin })).j.find((p) => p.id === rcpt.id).lastError === 'paper out', 'the printer shows "paper out"');
ok((await call('GET', '/print-agent/jobs?wait=0', { key })).j.length === 0, 'a failed slip is not offered again at once (5 s pause)');
t0 = Date.now(); const again = (await call('GET', '/print-agent/jobs?wait=10', { key })).j;
ok(again.length === 1 && again[0].id === rid && Date.now() - t0 >= 3500, `offered again after the pause (${Date.now() - t0} ms)`);
await call('POST', `/print-agent/jobs/${rid}/result`, { key, body: { ok: true } });
j = (await call('GET', `/printers/jobs/${rid}`, { token: admin })).j;
ok(j.status === 'PRINTED' && j.attempts === 2, 'printed on the second try');
const kid = k1.j.jobs[0].id;
for (let i = 0; i < 3; i++) {
  if (i) await call('GET', '/print-agent/jobs?wait=10', { key });
  await call('POST', `/print-agent/jobs/${kid}/result`, { key, body: { ok: false, error: 'cannot reach 192.168.77.12' } });
}
j = (await call('GET', `/printers/jobs/${kid}`, { token: admin })).j;
ok(j.status === 'FAILED' && j.attempts === 3, 'after 3 tries the slip is FAILED');
const rp = await call('POST', `/printers/jobs/${kid}/reprint`, { token: admin });
ok(rp.s === 201 && rp.j.status === 'QUEUED' && rp.j.printerId === bar.id, 'Reprint queues it again');
const list = (await call('GET', `/printers/jobs?storeId=${pp01.id}`, { token: admin })).j;
ok(list.length >= 4 && !('image' in list[0]), 'job list (no pictures) for the Printers page');

// two counters: a second print app, and each till sends its receipts to its own cashier printer
const pc2 = await call('POST', '/printers/pair-code', { token: admin, body: { storeId: pp01.id } });
const pair2 = await call('POST', '/print-agent/pair', { body: { code: pc2.j.code, name: 'COUNTER-2', version: '0.1.0', os: 'windows' } });
const key2 = pair2.j.key;
ok(pair2.s === 201 && (await call('GET', `/printers/agents?storeId=${pp01.id}`, { token: admin })).j.length === 2, 'a second print app is connected to the same store');
const cash2 = await mk({ name: 'PA Cashier 2', host: '192.168.77.13', openDrawer: true });
const r2 = await call('POST', '/printers/jobs', { token: cashier, body: { storeId: pp01.id, kind: 'RECEIPT', image: PNG, printerId: cash2.id, openDrawer: true } });
ok(r2.s === 201 && r2.j.jobs.length === 1 && r2.j.jobs[0].printerId === cash2.id && r2.j.jobs[0].openDrawer, 'POS 2 sends its receipt to PA Cashier 2 (its own drawer)');
const r3 = await call('POST', '/printers/jobs', { token: cashier, body: { storeId: pp01.id, kind: 'RECEIPT', image: PNG } });
ok(r3.j.jobs[0].printerId === cash2.id, 'a till that chose no printer uses the first receipt printer by name (PA Cashier 2)');
for (let i = 0; i < 6; i++) await call('POST', '/printers/jobs', { token: cashier, body: { storeId: pp01.id, kind: 'KITCHEN', image: PNG, stationId: 'food' } });
const both = await Promise.all([call('GET', '/print-agent/jobs?wait=0', { key }), call('GET', '/print-agent/jobs?wait=0', { key: key2 }), call('GET', '/print-agent/jobs?wait=0', { key }), call('GET', '/print-agent/jobs?wait=0', { key: key2 })]);
const ids = both.flatMap((x) => x.j.map((y) => y.id));
ok(ids.length === 9 && new Set(ids).size === 9, `two print apps asking at once share the 9 slips, none twice (${ids.length} handed out, ${new Set(ids).size} different)`);

// the Printers page sets each PC's cashier printer; the till on that PC sends its agentId and prints there
ok((await call('PATCH', `/printers/agents/${pair2.j.agentId}`, { token: cashier, body: { receiptPrinterId: cash2.id } })).s === 403, 'a cashier cannot set a PC\'s cashier printer');
ok((await call('PATCH', `/printers/agents/${pair2.j.agentId}`, { token: admin, body: { receiptPrinterId: bar.id } })).s === 400, 'a printer without Receipts cannot be a cashier printer');
const setp = await call('PATCH', `/printers/agents/${pair2.j.agentId}`, { token: admin, body: { receiptPrinterId: rcpt.id } });
ok(setp.s === 200 && setp.j.receiptPrinterId === rcpt.id, 'admin sets COUNTER-2 → PA Receipt');
ok((await call('GET', `/printers/agents?storeId=${pp01.id}`, { token: admin })).j.find((a) => a.id === pair2.j.agentId).receiptPrinterId === rcpt.id, 'the Printers page shows it');
const till2 = await call('GET', `/printers/agents/${pair2.j.agentId}/till`, { token: cashier });
ok(till2.s === 200 && till2.j.name === 'COUNTER-2' && till2.j.receiptPrinter?.id === rcpt.id && !('keyHash' in till2.j), 'the till on COUNTER-2 finds its cashier printer (no key shown)');
ok((await call('GET', `/printers/agents/${pair2.j.agentId}/till`, { token: mgrSR })).s === 403, 'another store cannot look it up');
const r4 = await call('POST', '/printers/jobs', { token: cashier, body: { storeId: pp01.id, kind: 'RECEIPT', image: PNG, agentId: pair2.j.agentId, openDrawer: true } });
ok(r4.s === 201 && r4.j.jobs[0].printerId === rcpt.id, 'a receipt from the till on COUNTER-2 goes to PA Receipt');
const r5 = await call('POST', '/printers/jobs', { token: cashier, body: { storeId: pp01.id, kind: 'RECEIPT', image: PNG, agentId: pair.j.agentId } });
ok(r5.s === 201 && r5.j.jobs[0].printerId === cash2.id, 'a PC with no cashier printer set falls back to the store\'s first (PA Cashier 2)');
const k2 = await call('POST', '/printers/jobs', { token: cashier, body: { storeId: pp01.id, kind: 'KITCHEN', image: PNG, stationId: 'drinks', agentId: pair2.j.agentId } });
ok(k2.s === 201 && k2.j.jobs.every((j) => j.printerId === bar.id), 'kitchen tickets ignore the PC: they go to the station printer');
await call('PATCH', `/printers/agents/${pair2.j.agentId}`, { token: admin, body: { receiptPrinterId: cash2.id } });
await call('DELETE', `/printers/${cash2.id}`, { token: admin });
ok((await call('GET', `/printers/agents?storeId=${pp01.id}`, { token: admin })).j.find((a) => a.id === pair2.j.agentId).receiptPrinterId === null, 'deleting the printer clears the PC\'s cashier printer');
await call('DELETE', `/printers/agents/${pair2.j.agentId}`, { token: admin });

// unlink: the key stops working
ok((await call('DELETE', `/printers/agents/${pair.j.agentId}`, { token: mgrSR })).s === 403, 'the SR01 manager cannot unlink a PP01 app');
ok((await call('DELETE', `/printers/agents/${pair.j.agentId}`, { token: admin })).s === 200, 'admin unlinks the app');
ok((await call('GET', '/print-agent/config', { key })).s === 401, 'its key no longer works');

// clean up (deleting printers deletes their jobs)
for (const p of [rcpt, food, bar]) await call('DELETE', `/printers/${p.id}`, { token: admin });
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { kitchenStations: oldStations } });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
