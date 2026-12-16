// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: BROWN App members and the "Scan with BROWN App" member QR on the customer display.
// Needs the API on :3000 with seed data. The API keys it makes are removed; test members stay (inactive).
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, key, body } = {}) {
  const r = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...(key && { 'X-API-Key': key }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'Password@123' } })).j.accessToken;
const admin = await login('admin@pos.local');
const cashier = await login('cashier1@pos.local');
const pp01 = (await call('GET', '/stores', { token: admin })).j.find((s) => s.code === 'PP01');
const run = Date.now().toString(36).toUpperCase();
const k = await call('POST', '/api-keys', { token: admin, body: { name: 'E2E BROWN members', scopes: ['brown:orders'] } });
ok(k.s === 201, 'API key with scope brown:orders created');
const key = k.j.key;
const other = await call('POST', '/api-keys', { token: admin, body: { name: 'E2E other', scopes: ['products:read'] } });
const phone = '09' + String(Date.now()).slice(-7);
const id1 = `E2E-${run}-1`;

// member sync
ok((await call('PUT', `/brown/members/${id1}`, { key: other.j.key, body: { name: 'X' } })).s === 403, 'a key without brown:orders is refused');
ok((await call('PUT', `/brown/members/${id1}`, { token: cashier, body: { name: 'X' } })).s === 403, 'a cashier login is refused');
ok((await call('PUT', '/brown/members/bad id!', { key, body: { name: 'X' } })).s === 400, 'a bad member id is refused');
ok((await call('PUT', `/brown/members/${id1}`, { key, body: { name: 'X', type: 'NOPE' } })).s === 400, 'an unknown member type is refused');
const types = (await call('GET', '/customer-types', { token: admin })).j;
const staff = (types.data ?? types).find((t) => t.code === 'STAFF' && t.isActive);
const c1 = await call('PUT', `/brown/members/${id1}`, { key, body: { name: 'Sokha BROWN', phone, ...(staff && { type: 'STAFF' }) } });
ok(c1.s === 200 && c1.j.action === 'created' && c1.j.member.memberId === id1, 'a new BROWN member is created in the POS');
ok(c1.j.member.points === 0 && c1.j.member.walletBalance === 0, 'new member: 0 points, no wallet money');
if (staff) ok(c1.j.member.type?.code === 'STAFF', 'member type STAFF is saved');
const again = await call('PUT', `/brown/members/${id1}`, { key, body: { name: 'Sokha B.' } });
ok(again.s === 200 && again.j.action === 'updated' && again.j.member.name === 'Sokha B.' && again.j.member.phone === phone, 'the same member id updates the name and keeps the phone');
if (staff) ok(again.j.member.type?.code === 'STAFF', 'type kept when not sent');
const cleared = await call('PUT', `/brown/members/${id1}`, { key, body: { name: 'Sokha B.', type: null } });
ok(cleared.s === 200 && cleared.j.member.type === null, 'type null removes the member type');

// an existing POS member with the same phone is linked, and keeps points
const phone2 = '08' + String(Date.now()).slice(-7);
const pos = await call('POST', '/customers', { token: admin, body: { name: 'Till member', phone: phone2 } });
ok(pos.s === 201, 'a POS member made at the till');
await call('POST', `/customers/${pos.j.id}/points/adjust`, { token: admin, body: { points: 120, reason: 'E2E' } });
const id2 = `E2E-${run}-2`;
const l = await call('PUT', `/brown/members/${id2}`, { key, body: { name: 'Till member', phone: phone2 } });
ok(l.s === 200 && l.j.action === 'linked' && l.j.member.id === pos.j.id, 'BROWN member with the same phone is linked to the POS member');
ok(l.j.member.points === 120, 'linked member keeps their 120 points');
ok((await call('PUT', `/brown/members/E2E-${run}-3`, { key, body: { name: 'Other', phone: phone2 } })).s === 409, 'a phone already linked to another BROWN member is refused');

// balances for the app
const g = await call('GET', `/brown/members/${id2}`, { key });
ok(g.s === 200 && g.j.points === 120 && typeof g.j.pointsValue === 'number' && g.j.walletBalance === 0, 'GET returns points, their value and wallet money');
ok((await call('GET', `/brown/members/E2E-${run}-none`, { key })).s === 404, 'an unknown member id is 404');

// member QR on the customer display: the till makes it, BROWN's server claims it
const pp02 = (await call('GET', '/stores', { token: admin })).j.find((s) => s.code !== 'PP01' && s.isActive);
const mk = () => call('POST', '/member-links', { token: cashier, body: { storeId: pp01.id } });
const L = await mk();
ok(L.s === 201 && /^LOKPOS-M1\.[A-Za-z0-9_-]{24}$/.test(L.j.qr) && L.j.seconds > 0, 'the till gets a one-time member QR');
ok((await call('GET', `/member-links/${L.j.id}`, { token: cashier })).j.status === 'WAITING', 'before the scan: WAITING');
if (pp02) ok((await call('POST', '/member-links', { token: cashier, body: { storeId: pp02.id } })).s === 403, "a cashier cannot make a QR for another store");
ok((await call('POST', '/member-links', { key, body: { storeId: pp01.id } })).s === 403, 'an API key cannot make a till QR');
const claim = (code, member, kk = key) => call('POST', '/brown/member-links/claim', { key: kk, body: { code, member } });
ok((await claim(L.j.qr, { memberId: id2, name: 'Till member' }, other.j.key)).s === 403, 'a key without brown:orders cannot claim');
ok((await call('POST', '/brown/member-links/claim', { token: cashier, body: { code: L.j.qr, member: { memberId: id2, name: 'X' } } })).s === 403, 'a cashier login cannot claim');
ok((await claim('LOKPOS-M1.nope', { memberId: id2, name: 'X' })).s === 400, 'a code that is not a LOK POS QR: 400');
ok((await claim('LOKPOS-M1.' + 'A'.repeat(24), { memberId: id2, name: 'X' })).s === 404, 'an unknown code: 404');
ok((await claim(L.j.qr, { memberId: id2, name: 'Till member', type: 'NOPE' })).s === 400, 'an unknown member type is refused and the code stays usable');
const cl = await claim(L.j.qr, { memberId: id2, name: 'Till member', phone: phone2 });
ok(cl.s === 200 && cl.j.status === 'LINKED' && cl.j.member.id === pos.j.id && cl.j.store.code === 'PP01', 'BROWN claims the code: member linked, store returned');
ok(cl.j.member.points === 120, 'the claim reply has the member points');
const after = await call('GET', `/member-links/${L.j.id}`, { token: cashier });
ok(after.j.status === 'LINKED' && after.j.customer?.id === pos.j.id && after.j.customer.points === 120, 'the till sees LINKED with the member, points and wallet');
const twice = await claim(L.j.qr, { memberId: id1, name: 'Sokha B.' });
ok(twice.s === 409, 'a used code cannot be claimed again');
const L2 = await mk();
const fresh = await claim(L2.j.qr.slice('LOKPOS-M1.'.length), { memberId: `E2E-${run}-4`, name: 'New from scan', ...(staff && { type: 'STAFF' }) });
ok(fresh.s === 200 && fresh.j.action === 'created' && fresh.j.member.memberId === `E2E-${run}-4`, 'a member BROWN never sent is created by the scan (code without prefix works)');
if (staff) ok(fresh.j.member.type?.code === 'STAFF', 'the scan sets the member type');
const L3 = await mk();
ok((await call('DELETE', `/member-links/${L3.j.id}`, { token: cashier })).j.status === 'CANCELLED', 'the cashier cancels a QR');
ok((await claim(L3.j.qr, { memberId: id2, name: 'Till member' })).s === 410, 'a cancelled code: 410');
if (pp02) {
  const k2 = await call('POST', '/api-keys', { token: admin, body: { name: 'E2E PP02 key', scopes: ['brown:orders'], storeId: pp02.id } });
  const L4 = await mk();
  ok((await claim(L4.j.qr, { memberId: id2, name: 'Till member' }, k2.j.key)).s === 403, "a key for another store cannot claim this store's code");
  if (k2.j?.id) await call('DELETE', `/api-keys/${k2.j.id}`, { token: admin });
}
ok((await call('GET', '/codes/lookup?code=' + encodeURIComponent('BRN1.x.1.y') + `&storeId=${pp01.id}`, { token: cashier })).s === 404, 'the old phone QR (BRN1...) is no longer read');

// orders and quotes find the member by BROWN member id
const orders = await call('POST', '/brown/quote', { key, body: { storeCode: 'PP01', serviceType: 'pickup', items: [{ sku: 'CF-001', quantity: 1, size: 'Large', options: ['50%'] }], customer: { memberId: id2 } } });
ok(orders.s === 200 && orders.j.member === true, 'checkout quote finds the member by memberId');

// tidy up
for (const c of [c1.j.member.id, fresh.j?.member?.id].filter(Boolean)) await call('PATCH', `/customers/${c}`, { token: admin, body: { isActive: false } });
for (const kk of [k.j, other.j]) if (kk?.id) await call('DELETE', `/api-keys/${kk.id}`, { token: admin });
console.log(fails ? `\n${fails} FAILED` : '\nAll passed');
process.exit(fails ? 1 : 0);
