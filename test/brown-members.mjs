// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: BROWN App members and the signed member QR.
// Needs the API on :3000 with seed data, started with BROWN_QR_SECRET set to the same value as here
// (default: e2e-brown-qr-secret-not-for-production). The API key it makes is removed; test members stay (inactive).
import { createHmac } from 'crypto';
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
const SECRET = process.env.BROWN_QR_SECRET ?? 'e2e-brown-qr-secret-not-for-production';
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
const qr = (id, exp, secret = SECRET) => { const k = createHmac('sha256', secret).update(`member:${id}`).digest(); const b = `BRN1.${id}.${exp}`; return `${b}.${createHmac('sha256', k).update(b).digest('base64url')}`; };
const now = () => Math.floor(Date.now() / 1000);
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

// signed QR at the till
const look = (code) => call('GET', `/codes/lookup?code=${encodeURIComponent(code)}&storeId=${pp01.id}`, { token: cashier });
const s1 = await look(qr(id2, now() + 60));
ok(s1.s === 200 && s1.j.kind === 'member' && s1.j.via === 'brown' && s1.j.customer.id === pos.j.id, 'the till scans a fresh BROWN QR and gets the member');
ok(s1.j.customer.points === 120 && s1.j.customer.walletBalance === 0, 'scan shows points and wallet money');
const exp = await look(qr(id2, now() - 120));
ok(exp.s === 400 && /expired/.test(exp.j.message), 'an expired QR is refused: "expired"');
ok((await look(qr(id2, now() - 10))).s === 200, 'a QR a few seconds past expiry still works (phone clock)');
const fake = await look(qr(id2, now() + 60, 'wrong-secret'));
ok(fake.s === 400 && /not genuine/.test(fake.j.message), 'a QR signed with another secret is refused');
const edited = qr(id2, now() + 60).replace(id2, id1);
// a phone holds only its own member's key: signing another member's id with it fails
const ownKey = createHmac('sha256', SECRET).update(`member:${id1}`).digest();
const b2 = `BRN1.${id2}.${now() + 60}`;
ok((await look(`${b2}.${createHmac('sha256', ownKey).update(b2).digest('base64url')}`)).s === 400, "a code for member 2 signed with member 1's key is refused");
ok((await look((() => { const b = `BRN1.${id2}.${now() + 60}`; return `${b}.${createHmac('sha256', SECRET).update(b).digest('base64url')}`; })())).s === 400, 'a code signed with the shared secret itself (not the member key) is refused');
ok((await look(edited)).s === 400, 'changing the member id in a QR breaks it');
ok((await look(qr(id2, now() + 3600))).s === 400, 'a QR valid for an hour is refused');
ok((await look('BRN1.garbage')).s === 400, 'an unreadable BROWN QR is refused');
const unk = await look(qr(`E2E-${run}-none`, now() + 60));
ok(unk.s === 404 && /not a POS member/.test(unk.j.message), 'a genuine QR for an unknown member: not a POS member yet');

// orders and quotes find the member by BROWN member id
const orders = await call('POST', '/brown/quote', { key, body: { storeCode: 'PP01', serviceType: 'pickup', items: [{ sku: 'CF-001', quantity: 1, size: 'Large', options: ['50%'] }], customer: { memberId: id2 } } });
ok(orders.s === 200 && orders.j.member === true, 'checkout quote finds the member by memberId');

// tidy up
for (const c of [c1.j.member.id]) await call('PATCH', `/customers/${c}`, { token: admin, body: { isActive: false } });
for (const kk of [k.j, other.j]) if (kk?.id) await call('DELETE', `/api-keys/${kk.id}`, { token: admin });
console.log(fails ? `\n${fails} FAILED` : '\nAll passed');
process.exit(fails ? 1 : 0);
