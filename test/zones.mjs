// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: zones. A store manager given a zone opens every store in it. Needs the API on :3000 with seed data.
// Leaves the zones as it found them.
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, body } = {}) {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'Password@123' } })).j.accessToken;
const admin = await login('admin@pos.local');
const mgrPP = await login('manager.pp@pos.local');
const mgrSR = await login('manager.sr@pos.local');
const cashier = await login('cashier1@pos.local'); // PP01
const stores = (await call('GET', '/stores', { token: admin })).j;
const byCode = (c) => stores.find((s) => s.code === c);
const [pp01, pp02, sr01] = ['PP01', 'PP02', 'SR01'].map(byCode);
const users = (await call('GET', '/users?limit=100', { token: admin })).j.data;
const sr = users.find((u) => u.email === 'manager.sr@pos.local');
const cash1 = users.find((u) => u.email === 'cashier1@pos.local');
const codesOf = async (token) => (await call('GET', '/stores', { token })).j.map((s) => s.code).sort().join(',');

ok((await call('GET', '/zones', { token: mgrPP })).s === 403, 'a store manager cannot open zones');
ok(await codesOf(mgrSR) === 'SR01', 'manager.sr starts with SR01 only');

const code = 'Z' + Date.now().toString().slice(-5);
const name = 'Zone ' + code.slice(1);
ok((await call('POST', '/zones', { token: admin, body: { name } })).s === 400, 'a zone needs a code');
const z = await call('POST', '/zones', { token: admin, body: { code: code.toLowerCase(), name, storeIds: [pp01.id, pp02.id] } });
ok(z.s === 201 && z.j.code === code && z.j.storeIds.length === 2, `zone "${name}" created with PP01 and PP02`);
ok((await call('POST', '/zones', { token: admin, body: { code: code + 'X', name } })).s === 409, 'same name again is refused');
ok((await call('POST', '/zones', { token: admin, body: { code, name: name + ' 2', storeIds: [] } })).s === 409, 'same code again is refused');
ok((await call('POST', '/zones', { token: mgrPP, body: { code: code + 'M', name: name + ' M' } })).s === 403, 'a store manager cannot create a zone');

const list = (await call('GET', '/zones', { token: admin })).j;
const mine = list.zones.find((x) => x.id === z.j.id);
ok(mine?.stores.map((s) => s.code).join(',') === 'PP01,PP02' && !list.unzoned.some((s) => s.id === pp01.id), 'zone list shows PP01 and PP02 in the zone');
ok((await call('GET', '/stores', { token: admin })).j.find((s) => s.id === pp01.id)?.zone?.code === code, 'store list shows the zone on PP01');

// give manager.sr the zone
ok((await call('PATCH', `/users/${cash1.id}`, { token: admin, body: { zoneIds: [z.j.id] } })).s === 400, 'a cashier cannot be given a zone');
const g = await call('PATCH', `/users/${sr.id}`, { token: admin, body: { zoneIds: [z.j.id] } });
ok(g.s === 200 && g.j.zones.map((x) => x.code).join() === code && g.j.stores.map((s) => s.code).join() === 'SR01', 'manager.sr given the zone, keeps SR01');
ok(await codesOf(mgrSR) === 'PP01,PP02,SR01', 'manager.sr now opens PP01, PP02 and SR01');
ok((await call('GET', `/stores/${pp02.id}`, { token: mgrSR })).s === 200, 'manager.sr opens PP02 details');
ok((await call('GET', '/auth/me', { token: mgrSR })).j.zones?.[0]?.code === code, '/auth/me lists the zone');
const pin = await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'DISCOUNT', percent: 20, pin: '1397' } });
ok(pin.s === 200 && !!pin.j.approvalId, `manager.sr's PIN now approves at PP01 (${pin.s})`);

// take PP02 out of the zone: manager.sr loses it
const u = await call('PATCH', `/zones/${z.j.id}`, { token: admin, body: { code, name, storeIds: [pp01.id] } });
ok(u.s === 200 && u.j.storeIds.length === 1, 'PP02 taken out of the zone');
ok(await codesOf(mgrSR) === 'PP01,SR01', 'manager.sr no longer opens PP02');
const keep = await call('PATCH', `/zones/${z.j.id}`, { token: admin, body: { code, name: name + ' (renamed)' } });
ok(keep.s === 200 && keep.j.storeIds.length === 1, 'renaming without storeIds keeps the stores');

// delete: back to how it was
const d = await call('DELETE', `/zones/${z.j.id}`, { token: admin });
ok(d.s === 200 && d.j.stores === 1 && d.j.managers === 1, 'zone deleted (1 store, 1 manager)');
ok(await codesOf(mgrSR) === 'SR01', 'manager.sr back to SR01 only');
ok((await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'DISCOUNT', percent: 20, pin: '1397' } })).s === 400, "manager.sr's PIN no longer approves at PP01");
ok((await call('GET', '/stores', { token: admin })).j.find((s) => s.id === pp01.id)?.zone === null, 'PP01 is in no zone again');
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
