// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: kitchen station per product (by name, e.g. Hot Drink / Cold Drink): set on create, in bulk,
// in the till catalog, cleared back to the category's station.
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
const cashier = await login('cashier1@pos.local');
const pp01 = (await call('GET', '/stores', { token: admin })).j.find((s) => s.code === 'PP01');
const sku = `KS-${Date.now()}`;
const mk = async (n, b = {}) => (await call('POST', '/products', { token: admin, body: { sku: `${sku}-${n}`, name: `Station test ${n}`, sellPrice: 2, stores: [{ storeId: pp01.id }], ...b } })).j;
const a = await mk('A', { kitchenStation: 'Cold Drink' });
const b = await mk('B');
ok(a.kitchenStation === 'Cold Drink' && !b.kitchenStation, 'a product can be given a kitchen station when created');
ok((await call('PUT', '/products/kitchen-station', { token: cashier, body: { productIds: [a.id, b.id], station: 'Hot Drink' } })).s === 403, 'a cashier cannot set stations');
const set = await call('PUT', '/products/kitchen-station', { token: admin, body: { productIds: [a.id, b.id], station: ' Hot Drink ' } });
ok(set.s === 200 && set.j.changed === 2 && set.j.station === 'Hot Drink', 'bulk: both products to Hot Drink');
const cat = (await call('GET', `/products/catalog?storeId=${pp01.id}`, { token: cashier })).j.products;
ok(cat.find((p) => p.id === a.id)?.kitchenStation === 'Hot Drink' && cat.find((p) => p.id === b.id)?.kitchenStation === 'Hot Drink', 'the till catalog has each product\'s station');
await call('PUT', '/products/kitchen-station', { token: admin, body: { productIds: [b.id], station: '' } });
ok((await call('GET', `/products/${b.id}`, { token: admin })).j.kitchenStation === null, 'empty = back to the category\'s station');
ok((await call('PATCH', `/products/${a.id}`, { token: admin, body: { kitchenStation: 'Kitchen' } })).j.kitchenStation === 'Kitchen', 'the product form can change it');
for (const p of [a, b]) await call('PATCH', `/products/${p.id}`, { token: admin, body: { isActive: false } });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
