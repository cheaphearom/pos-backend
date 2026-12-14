// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: network printers of a store (by IP). Needs the API on :3000 with seed data. Removes what it adds.
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, body } = {}) {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'Password@123' } })).j.accessToken;
const admin = await login('admin@pos.local');
const mgrSR = await login('manager.sr@pos.local');
const cashier = await login('cashier1@pos.local'); // PP01
const stores = (await call('GET', '/stores', { token: admin })).j;
const pp01 = stores.find((s) => s.code === 'PP01');
const sr01 = stores.find((s) => s.code === 'SR01');
const oldStations = pp01.kitchenStations ?? [];
const made = [];

// kitchen stations on PP01 for the test
const st = await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { kitchenStations: [{ id: 'food', name: 'Food', categoryIds: [] }, { id: 'drinks', name: 'Drinks', categoryIds: [] }] } });
ok(st.s === 200, 'PP01 has kitchen stations Food and Drinks');

const base = { storeId: pp01.id, name: 'Front receipt', host: '192.168.1.50' };
const a = await call('POST', '/printers', { token: admin, body: { ...base, openDrawer: true } });
ok(a.s === 201 && a.j.port === 9100 && a.j.paperWidth === 80 && a.j.receipts && !a.j.kitchen && a.j.openDrawer && a.j.copies === 1 && a.j.store.code === 'PP01', 'receipt printer added with defaults: port 9100, 80 mm, 1 copy, opens drawer');
if (a.j.id) made.push(a.j.id);

ok((await call('POST', '/printers', { token: admin, body: { ...base, host: '192.168.1.51' } })).s === 409, 'same name in the same store is refused');
ok((await call('POST', '/printers', { token: admin, body: { ...base, name: 'Other' } })).s === 409, 'same IP and port in the same store is refused');
for (const bad of ['192.168.1.256', '192.168.1', '10.0.0.1.5', 'http://192.168.1.9', 'bad host']) {
  ok((await call('POST', '/printers', { token: admin, body: { ...base, name: 'X', host: bad } })).s === 400, `bad IP "${bad}" refused`);
}
ok((await call('POST', '/printers', { token: admin, body: { ...base, name: 'X', host: '192.168.1.60', port: 70000 } })).s === 400, 'port above 65535 refused');
ok((await call('POST', '/printers', { token: admin, body: { ...base, name: 'X', host: '192.168.1.60', paperWidth: 72 } })).s === 400, 'paper other than 58/80 refused');
ok((await call('POST', '/printers', { token: admin, body: { ...base, name: 'X', host: '192.168.1.60', receipts: false, kitchen: false } })).s === 400, 'a printer must print something');
ok((await call('POST', '/printers', { token: admin, body: { ...base, name: 'X', host: '192.168.1.60', kitchen: true, stationIds: ['nope'] } })).s === 400, 'an unknown kitchen station is refused');

const k = await call('POST', '/printers', { token: admin, body: { storeId: pp01.id, name: '  Kitchen  ', host: 'Kitchen-Printer.local', port: 9101, paperWidth: 58, receipts: false, kitchen: true, stationIds: ['food'], openDrawer: true, copies: 2 } });
ok(k.s === 201 && k.j.name === 'Kitchen' && k.j.host === 'kitchen-printer.local' && k.j.stationIds.join() === 'food' && !k.j.openDrawer && k.j.copies === 2, 'kitchen printer by host name: name trimmed, host lower-case, no drawer, station Food, 2 copies');
if (k.j.id) made.push(k.j.id);

// a printer with the same IP is allowed in another store
const s2 = await call('POST', '/printers', { token: admin, body: { ...base, storeId: sr01.id } });
ok(s2.s === 201, 'another store may use the same name and IP');
if (s2.j.id) made.push(s2.j.id);

// who sees and changes what
const cashList = await call('GET', '/printers', { token: cashier });
ok(cashList.s === 200 && cashList.j.every((p) => p.store.code === 'PP01') && cashList.j.length === 2, 'a PP01 cashier reads only PP01 printers');
ok((await call('POST', '/printers', { token: cashier, body: { ...base, name: 'Y', host: '192.168.1.70' } })).s === 403, 'a cashier cannot add a printer');
ok((await call('GET', `/printers?storeId=${pp01.id}`, { token: mgrSR })).s === 403, 'the SR01 manager cannot read PP01 printers');
ok((await call('PATCH', `/printers/${a.j.id}`, { token: mgrSR, body: { name: 'Z' } })).s === 403, 'the SR01 manager cannot change a PP01 printer');
ok((await call('GET', '/printers?storeId=xyz', { token: admin })).s === 400, 'a bad storeId is refused');
const srOwn = await call('PATCH', `/printers/${s2.j.id}`, { token: mgrSR, body: { host: '192.168.20.5', paperWidth: 58 } });
ok(srOwn.s === 200 && srOwn.j.host === '192.168.20.5' && srOwn.j.paperWidth === 58 && srOwn.j.openDrawer === false, 'the SR01 manager changes their own printer');

// updates keep the rules
const u1 = await call('PATCH', `/printers/${a.j.id}`, { token: admin, body: { receipts: false, kitchen: true } });
ok(u1.s === 200 && !u1.j.receipts && u1.j.kitchen && !u1.j.openDrawer && u1.j.stationIds.length === 0, 'switching to kitchen only drops the cash drawer; no stations = every kitchen ticket');
ok((await call('PATCH', `/printers/${a.j.id}`, { token: admin, body: { name: 'Kitchen' } })).s === 409, 'renaming to a name the store has is refused');
ok((await call('PATCH', `/printers/${a.j.id}`, { token: admin, body: { storeId: sr01.id } })).s === 400, 'a printer cannot move store');
const off = await call('PATCH', `/printers/${a.j.id}`, { token: admin, body: { isActive: false, note: 'Paper jam' } });
ok(off.s === 200 && off.j.isActive === false && off.j.note === 'Paper jam', 'printer switched off with a note');

// clean up
for (const id of made) ok((await call('DELETE', `/printers/${id}`, { token: admin })).s === 200, 'printer removed');
ok((await call('DELETE', `/printers/${made[0]}`, { token: admin })).s === 404, 'removing it again says not found');
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { kitchenStations: oldStations } });
const audit = await call('GET', '/audit?limit=50', { token: admin });
ok(JSON.stringify(audit.j).includes('PRINTER_ADDED') && JSON.stringify(audit.j).includes('PRINTER_DELETED'), 'changes are in the audit log');

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
