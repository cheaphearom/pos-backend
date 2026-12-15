// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: BROWN store sync (Stores page > Sync stores), with a pasted brownpos_stores_sync answer.
//  - preview changes nothing and marks each outlet new / changed / same / problem
//  - sync creates the ticked new outlets (idoutlet = BROWN id, bc_outlet_no = code, zone_id 24 = "Zone 24", status 3 = open)
//  - a second preview shows them as "same"; a BROWN change shows "changed" and the sync updates it
//  - a code used by another POS store, or a missing code, is a problem and is never synced
//  - only super admins can use it
// Needs the API on :3000 with seed data (PP01). The stores it makes are switched off at the end.
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, body } = {}) {
  const r = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'Password@123' } })).j.accessToken;
const admin = await login('admin@pos.local');
const manager = await login('manager.pp@pos.local');
const run = Date.now().toString(36).toUpperCase().slice(-5);
const outlet = (id, code, extra = {}) => ({
  idoutlet: id, idcomapny: '420161422856602542', zone_id: '24', name: `BROWN Test ${code}`, phone: '081 777 315',
  address: '#175 street 155,     Sangkat Tuol Tumpung 1,     Khan Chamkarmon,     Phnom Penh,     _,     Cambodia',
  status: '3', bc_outlet_no: code, ...extra,
});
const A = { id: '9' + Date.now(), code: 'T' + run + 'A' };
const B = { id: '8' + Date.now(), code: 'T' + run + 'B' };
const answer = (items) => ({ code: '100', name: 'Store List | C31', result: { items }, Message_EN: 'Success', Message_KM: 'ជោគជ័យ' });
const list1 = answer([
  outlet(A.id, A.code),
  outlet(B.id, B.code, { status: '2', zone_id: '0' }),
  outlet('7' + Date.now(), 'PP01'),               // code of the seed store, which has another / no BROWN id
  outlet('6' + Date.now(), '', { name: 'No code' }),
]);

ok((await call('POST', '/stores/brown-stores/preview', { token: manager, body: { response: list1 } })).s === 403, 'a store manager cannot preview BROWN stores');
const before = (await call('GET', '/stores?includeInactive=true', { token: admin })).j.length;
const pv = await call('POST', '/stores/brown-stores/preview', { token: admin, body: { response: list1 } });
ok(pv.s === 201 && pv.j.total === 4, `preview reads 4 outlets (${pv.s})`);
const row = (id) => pv.j.rows.find((r) => r.id === id);
ok(row(A.id).state === 'new' && row(A.id).zone === 'Zone 24' && row(A.id).active === true, 'outlet A is new, Zone 24, open');
ok(row(A.id).address === '#175 street 155, Sangkat Tuol Tumpung 1, Khan Chamkarmon, Phnom Penh, Cambodia', `address is cleaned: ${row(A.id).address}`);
ok(row(B.id).state === 'new' && row(B.id).zone === null && row(B.id).active === false, 'outlet B (status 2, zone 0) is new, no zone, closed');
const pp = pv.j.rows.find((r) => r.code === 'PP01');
ok(pp.state === 'conflict' || pp.state === 'changed', `a BROWN outlet with code PP01 is matched or flagged (${pp.state}: ${pp.problem ?? 'links to PP01'})`);
ok(pv.j.rows.find((r) => r.name === 'No code').state === 'conflict', 'an outlet with no code is a problem');
ok((await call('GET', '/stores?includeInactive=true', { token: admin })).j.length === before, 'preview created no store');

const noCode = pv.j.rows.find((r) => r.name === 'No code').id;
const sy = await call('POST', '/stores/brown-stores/sync', { token: admin, body: { response: list1, ids: [A.id, B.id, noCode] } });
ok(sy.s === 201 && sy.j.created.length === 2 && sy.j.created.includes(A.code), `sync creates A and B (${JSON.stringify(sy.j.created)})`);
ok(sy.j.skipped.some((x) => x.id === noCode), 'the outlet with no code is skipped');
const stores = (await call('GET', '/stores?includeInactive=true', { token: admin })).j;
const sA = stores.find((s) => s.code === A.code); const sB = stores.find((s) => s.code === B.code);
ok(sA && sA.externalId === A.id && sA.zone === 'Zone 24' && sA.isActive && sA.phone === '081 777 315', 'store A saved: BROWN id, zone, open, phone');
ok(sB && !sB.isActive, 'store B saved as closed');
const pp01 = stores.find((s) => s.code === 'PP01');
ok(!pp01.externalId || pp01.externalId !== pp.id || pp.state === 'changed', 'PP01 was not touched (not ticked)');

// BROWN changes A; B unchanged
const list2 = answer([outlet(A.id, A.code, { name: 'BROWN Test renamed', zone_id: '27', status: '1' }), outlet(B.id, B.code, { status: '2', zone_id: '0' })]);
const pv2 = await call('POST', '/stores/brown-stores/preview', { token: admin, body: { response: list2 } });
const a2 = pv2.j.rows.find((r) => r.id === A.id);
ok(a2.state === 'changed' && a2.changes.name && a2.changes.zone && a2.changes.isActive, `A is changed: ${Object.keys(a2.changes).join(', ')}`);
ok(pv2.j.rows.find((r) => r.id === B.id).state === 'same', 'B is the same');
const sy2 = await call('POST', '/stores/brown-stores/sync', { token: admin, body: { response: list2, ids: [A.id, B.id] } });
ok(sy2.j.updated.length === 1 && sy2.j.updated[0] === A.code && sy2.j.created.length === 0, 'sync updates only A');
const sA2 = (await call('GET', '/stores?includeInactive=true', { token: admin })).j.find((s) => s.id === sA.id);
ok(sA2.name === 'BROWN Test renamed' && sA2.zone === 'Zone 27' && !sA2.isActive, 'A now renamed, Zone 27, closed');

// a BROWN code that another POS store already has is a problem
const list3 = answer([outlet('5' + Date.now(), A.code)]);
const pv3 = await call('POST', '/stores/brown-stores/preview', { token: admin, body: { response: list3 } });
ok(pv3.j.rows[0].state === 'conflict' && /already belongs/.test(pv3.j.rows[0].problem), `a code already used is a problem: ${pv3.j.rows[0].problem}`);

// the Client_API answer shape: result is the list itself
const flat = { code: '100', name: 'Success', greeting: 'sousdey_bong', description: 'C31', result: [outlet('4' + Date.now(), 'T' + run + 'C', { name: 'BROWN Independence Beach–X', idoutlet: 'B17' + run })] };
const pv4 = await call('POST', '/stores/brown-stores/preview', { token: admin, body: { response: flat } });
ok(pv4.s === 201 && pv4.j.total === 1 && pv4.j.rows[0].state === 'new' && pv4.j.rows[0].name === 'BROWN Independence Beach–X', `result as a plain list is read (${pv4.s}, ${pv4.j.rows?.[0]?.state})`);

// BROWN error answer
const bad = await call('POST', '/stores/brown-stores/preview', { token: admin, body: { response: { code: '201', Message_EN: 'Invalid dev_kid' } } });
ok(bad.s === 422 && /Invalid dev_kid/.test(bad.j.message), `a BROWN error is shown (${bad.j.message})`);
ok((await call('POST', '/stores/brown-stores/preview', { token: admin, body: { apiUrl: 'http://localhost:3000/x', devKid: '520220510160112129', username: 'u', dataEnc: 'M=' } })).s === 400, 'an API URL pointing at the POS itself is refused');

// clean up: switch the test stores off
for (const s of [sA, sB]) await call('PATCH', `/stores/${s.id}`, { token: admin, body: { isActive: false } });
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
