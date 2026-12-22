// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: a store group selects a price group; a store joining a group takes its prices. Needs the API on :3000
// with seed data. Leaves the groups as it found them.
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, body } = {}) {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'Password@123' } })).j.accessToken;
const admin = await login('admin@pos.local');
const mgr = await login('manager.pp@pos.local');
const stores = (await call('GET', '/stores', { token: admin })).j;
const byCode = (c) => stores.find((s) => s.code === c);
const pp02 = byCode('PP02');
const water = (await call('GET', `/products/lookup?code=SKU-0001&storeId=${pp02.id}`, { token: admin })).j;
const price = async (storeId) => Number((await call('GET', `/products/lookup?code=SKU-0001&storeId=${storeId}`, { token: admin })).j.price);
const start = (await call('GET', '/store-groups', { token: admin })).j;
const pp02Start = await price(pp02.id);
const pp02Group = [...start.groups].find((g) => g.stores.some((s) => s.id === pp02.id))?.id ?? null;

ok((await call('GET', '/store-groups', { token: mgr })).s === 403, 'a store manager cannot open store groups');
const name = 'Delivery partner ' + Date.now().toString().slice(-5);
const code = 'T' + Date.now().toString().slice(-5);
ok((await call('POST', '/store-groups', { token: admin, body: { name } })).s === 400, 'a group needs a code');
const g = (await call('POST', '/store-groups', { token: admin, body: { code: code.toLowerCase(), name } })).j;
ok(!!g.id && g.code === code, `group "${name}" created with the code ${g.code}`);
ok((await call('POST', '/store-groups', { token: admin, body: { code: code + 'X', name } })).s === 409, 'same name again is refused');
ok((await call('POST', '/store-groups', { token: admin, body: { code, name: name + ' 2' } })).s === 409, 'same code again is refused');

// a price group for the group, with a price; then PP02 joins and takes it
const pgRow = (await call('POST', '/price-groups', { token: admin, body: { code: code + 'P', name: name + ' prices' } })).j;
ok((await call('PATCH', `/store-groups/${g.id}`, { token: admin, body: { code, name, priceGroupId: pgRow.id } })).s === 200, `the group selects price group ${pgRow.code}`);
const set = await call('PUT', `/store-groups/products/${water.id}`, { token: admin, body: { groups: [{ groupId: pgRow.id, price: 0.95 }] } });
const pg = set.j.groups?.find((x) => x.groupId === pgRow.id);
ok(set.s === 200 && pg?.price === 0.95, `price 0.95 in ${pg?.code}`);
ok(await price(pp02.id) !== 0.95, 'PP02 not in the group yet: price unchanged');
const prev = (await call('GET', `/store-groups/${g.id}/join-preview?storeId=${pp02.id}`, { token: admin })).j;
ok(prev.differences.some((d) => d.productId === water.id), `join preview lists the water (${prev.differences.length} difference(s))`);
ok((await call('PUT', `/store-groups/stores/${pp02.id}`, { token: admin, body: { groupId: g.id } })).s === 200, 'PP02 put in the group');
ok(await price(pp02.id) === 0.95, 'PP02 now sells the water at the group price 0.95');
ok((await call('PUT', `/inventory/${pp02.id}/${water.id}`, { token: admin, body: { priceOverride: 1.5 } })).s === 400, 'a store price is refused');

// bulk change for the group only
const bulk = await call('POST', '/products/bulk-price', { token: admin, body: { productIds: [water.id], scope: 'GROUP', groupId: pgRow.id, change: { type: 'AMOUNT', value: 0.05 } } });
ok(bulk.s === 200 && bulk.j.rows[0].groups[0].after === 1, `bulk +$0.05 for the group: 0.95 -> ${bulk.j.rows?.[0]?.groups?.[0]?.after}`);
ok(await price(pp02.id) === 1, 'PP02 price follows: 1.00');

// history and audit
const hist = (await call('GET', `/price-history?productId=${water.id}`, { token: admin })).j.data;
ok(hist.some((h) => h.source === 'STORE_GROUP' && h.store?.code === 'PP02') && hist.some((h) => h.source === 'BULK' && h.store?.code === 'PP02'), 'price history has the group join and the bulk change for PP02');

// back to how it was
ok((await call('PUT', `/store-groups/stores/${pp02.id}`, { token: admin, body: { groupId: pp02Group } })).s === 200, 'PP02 back in its old group');
ok((await call('DELETE', `/store-groups/${g.id}`, { token: admin })).s === 200, 'group deleted');
ok((await call('GET', '/price-groups', { token: admin })).j.find((x) => x.id === pgRow.id)?.storeGroups.length === 0, 'its price group stays, used by no store group');
ok((await call('DELETE', `/price-groups/${pg?.groupId}`, { token: admin })).s === 200, 'price group deleted');
ok(await price(pp02.id) === pp02Start, `PP02 price back to ${pp02Start}`);
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
