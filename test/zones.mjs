// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: zones, a plain name on each store. A store manager given a zone name opens every store in it.
// Needs the API on :3000 with seed data. Leaves the zones as it found them.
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
const [pp01, pp02] = ['PP01', 'PP02'].map(byCode);
const users = (await call('GET', '/users?limit=100', { token: admin })).j.data;
const sr = users.find((u) => u.email === 'manager.sr@pos.local');
const cash1 = users.find((u) => u.email === 'cashier1@pos.local');
const codesOf = async (token) => (await call('GET', '/stores', { token })).j.map((s) => s.code).sort().join(',');
const zoneOf = async (id) => (await call('GET', '/stores', { token: admin })).j.find((s) => s.id === id)?.zone ?? null;

ok((await call('GET', '/zones', { token: mgrPP })).s === 403, 'a store manager cannot open zones');
ok(await codesOf(mgrSR) === 'SR01', 'manager.sr starts with SR01 only');

const name = 'Zone ' + Date.now().toString().slice(-5);
ok((await call('PUT', '/zones', { token: admin, body: { name, storeIds: [] } })).s === 400, 'a zone needs at least one store');
ok((await call('PUT', '/zones', { token: mgrPP, body: { name, storeIds: [pp01.id] } })).s === 403, 'a store manager cannot make a zone');
const z = await call('PUT', '/zones', { token: admin, body: { name: `  ${name}  `, storeIds: [pp01.id, pp02.id] } });
ok(z.s === 200 && z.j.name === name && z.j.storeIds.length === 2, `zone "${name}" made with PP01 and PP02 (spaces trimmed)`);
ok(await zoneOf(pp01.id) === name, 'GET /stores shows the zone name on PP01');
const list = (await call('GET', '/zones', { token: admin })).j;
ok(list.zones.find((x) => x.name === name)?.stores.map((s) => s.code).join(',') === 'PP01,PP02' && !list.unzoned.some((s) => s.id === pp01.id), 'zone list shows PP01 and PP02 in the zone');

// manager zones by name: other capitals are matched, unknown names refused
ok((await call('PATCH', `/users/${cash1.id}`, { token: admin, body: { zones: [name] } })).s === 400, 'a cashier cannot be given a zone');
ok((await call('PATCH', `/users/${sr.id}`, { token: admin, body: { zones: [name + 'x'] } })).s === 400, 'a zone name no store has is refused (typo)');
const g = await call('PATCH', `/users/${sr.id}`, { token: admin, body: { zones: [name.toLowerCase()] } });
ok(g.s === 200 && g.j.zones.join() === name && g.j.stores.map((s) => s.code).join() === 'SR01', `manager.sr given "${name.toLowerCase()}", saved as "${g.j.zones?.join()}", keeps SR01`);
ok(await codesOf(mgrSR) === 'PP01,PP02,SR01', 'manager.sr now opens PP01, PP02 and SR01');
ok((await call('GET', `/stores/${pp02.id}`, { token: mgrSR })).s === 200, 'manager.sr opens PP02 details');
ok((await call('GET', '/auth/me', { token: mgrSR })).j.zones?.[0] === name, '/auth/me lists the zone');
const pin = await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'DISCOUNT', percent: 20, pin: '1397' } });
ok(pin.s === 200 && !!pin.j.approvalId, `manager.sr's PIN now approves at PP01 (${pin.s})`);

// the same name in other capitals joins the zone
const same = await call('PUT', '/zones', { token: admin, body: { name: name.toUpperCase(), storeIds: [pp01.id, pp02.id] } });
ok(same.s === 200 && same.j.name === name, `"${name.toUpperCase()}" is the same zone: kept as "${same.j.name}"`);

// take PP02 out: manager.sr loses it
ok((await call('PUT', '/zones', { token: admin, body: { name, storeIds: [pp01.id] } })).s === 200, 'PP02 taken out of the zone');
ok(await codesOf(mgrSR) === 'PP01,SR01' && await zoneOf(pp02.id) === null, 'manager.sr no longer opens PP02; PP02 in no zone');

// rename: stores and managers follow
const renamed = name + ' North';
const rn = await call('PUT', '/zones', { token: admin, body: { name: renamed, oldName: name, storeIds: [pp01.id] } });
ok(rn.s === 200 && await zoneOf(pp01.id) === renamed, `zone renamed to "${renamed}"`);
ok((await call('GET', `/users/${sr.id}`, { token: admin })).j.zones.join() === renamed, 'manager.sr follows the new name');
ok(await codesOf(mgrSR) === 'PP01,SR01', 'manager.sr still opens PP01 after the rename');

// delete: back to how it was
const d = await call('DELETE', `/zones?name=${encodeURIComponent(renamed)}`, { token: admin });
ok(d.s === 200 && d.j.stores === 1 && d.j.managers === 1, 'zone removed (1 store, 1 manager)');
ok(await codesOf(mgrSR) === 'SR01', 'manager.sr back to SR01 only');
ok((await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'DISCOUNT', percent: 20, pin: '1397' } })).s === 400, "manager.sr's PIN no longer approves at PP01");
ok(await zoneOf(pp01.id) === null, 'PP01 is in no zone again');
ok((await call('DELETE', `/zones?name=${encodeURIComponent(renamed)}`, { token: admin })).s === 400, 'removing a zone that no longer exists is refused');
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
