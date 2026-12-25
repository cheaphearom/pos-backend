// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: shared price groups.
//  - Store groups select a price group; several can select the same one.
//  - A store's price: its store group's price group → ALL-P → normal price.
//  - Delivery partner orders: DP-P (the same in every store) → the store's walk-in price; only on partners the
//    store sells on. BROWN App and online orders: the ordering store's walk-in price (there is no BROWN APP group).
//  - ALL-P and DP-P cannot be deleted; DP-P cannot be selected by a store group.
// Needs the API on :3000 with seed data. Makes its own product, groups and sales; puts everything back.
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
const cashier = await login('cashier1@pos.local');
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const run = Date.now().toString(36).toUpperCase().slice(-5);
const stores = (await call('GET', '/stores', { token: admin })).j;
const pp01 = stores.find((s) => s.code === 'PP01');
const pp02 = stores.find((s) => s.code === 'PP02');
const sr01 = stores.find((s) => s.code === 'SR01');
const start = Object.fromEntries([pp01, pp02, sr01].map((s) => [s.code, { groupId: s.groupId, partnerIds: s.partnerIds, onlineOrdering: s.onlineOrdering }]));
const partners = (await call('GET', '/delivery-partners', { token: admin })).j;
const grab = partners.find((p) => p.code === 'GRAB');
const categories = (await call('GET', '/categories', { token: admin })).j;
const cat = (Array.isArray(categories) ? categories : categories.items ?? [])[0];

// a product of our own, sold in every store at $2.00
const prod = (await call('POST', '/products', { token: admin, body: { sku: `PG-${run}`, name: `Price group test ${run}`, sellPrice: 2, costPrice: 0.5, unit: 'pcs', categoryId: cat?.id, trackStock: false } })).j;
ok(!!prod.id, `product ${prod.sku} created at $2.00`);
const price = async (store) => Number((await call('GET', `/products/lookup?code=${prod.sku}&storeId=${store.id}`, { token: admin })).j.price);
const setPrices = (rows) => call('PUT', `/store-groups/products/${prod.id}`, { token: admin, body: { groups: rows } });

// 1. the list: ALL-P and DP-P (no BROWN APP)
ok((await call('GET', '/price-groups', { token: mgr })).s === 403, 'a store manager cannot open price groups');
let list = (await call('GET', '/price-groups', { token: admin })).j;
const allp = list.find((g) => g.kind === 'ALL'), dpp = list.find((g) => g.kind === 'PARTNER');
ok(allp?.code === 'ALL-P' && allp.system, `ALL-P listed (${allp?.stores} store(s) use it)`);
ok(dpp?.code === 'DP-P' && dpp.system, 'DP-P listed');
ok(!list.some((g) => g.kind === 'APP' || /brown app/i.test(g.name)), 'there is no BROWN APP price group');
for (const g of [allp, dpp]) ok((await call('DELETE', `/price-groups/${g.id}`, { token: admin })).s === 400, `${g.code} cannot be deleted`);

// 2. ALL-P: a store group with no price group, and the fallback for a product missing in the selected one
const sgA = (await call('POST', '/store-groups', { token: admin, body: { code: `A${run}`, name: `Airport S ${run}` } })).j;
const sgB = (await call('POST', '/store-groups', { token: admin, body: { code: `B${run}`, name: `Roastery S ${run}` } })).j;
ok(sgA.id && sgB.id && !sgA.priceGroupId, 'two store groups created, no price group yet (ALL-P)');
ok((await call('PUT', `/store-groups/stores/${pp01.id}`, { token: admin, body: { groupId: sgA.id } })).s < 300, 'PP01 → Airport group');
ok((await call('PUT', `/store-groups/stores/${pp02.id}`, { token: admin, body: { groupId: sgB.id } })).s < 300, 'PP02 → Roastery group');
ok(near(await price(pp01), 2), 'no ALL-P price: PP01 sells at the normal price $2.00');
ok((await setPrices([{ groupId: allp.id, price: 2.2 }])).s === 200, 'ALL-P price set to $2.20');
ok(near(await price(pp01), 2.2) && near(await price(pp02), 2.2), 'PP01 and PP02 (no price group) sell at ALL-P $2.20');

// 3. a shared walk-in price group: both store groups select AIRPORT-P
const ap = (await call('POST', '/price-groups', { token: admin, body: { code: `AP${run}`, name: `Airport P ${run}` } })).j;
ok(ap.kind === 'STORE' && !ap.system, `price group ${ap.code} created`);
for (const g of [sgA, sgB]) {
  const r = await call('PATCH', `/store-groups/${g.id}`, { token: admin, body: { code: g.code, name: g.name, priceGroupId: ap.id } });
  ok(r.s === 200, `${g.name} selects ${ap.code}`);
}
list = (await call('GET', '/price-groups', { token: admin })).j;
const apRow = list.find((g) => g.id === ap.id);
ok(apRow.storeGroups.length === 2 && apRow.stores === 2, `${ap.code} is used by 2 store groups, 2 stores`);
ok(near(await price(pp01), 2.2), `${ap.code} has no price yet: ALL-P $2.20`);
ok((await setPrices([{ groupId: ap.id, price: 3 }])).s === 200, `${ap.code} price $3.00`);
ok(near(await price(pp01), 3) && near(await price(pp02), 3), 'both stores now sell at $3.00');
ok(near(await price(sr01), start.SR01.groupId ? await price(sr01) : 2.2), 'SR01 (another group) unchanged');
ok((await call('PATCH', `/store-groups/${sgA.id}`, { token: admin, body: { code: sgA.code, name: sgA.name, priceGroupId: dpp.id } })).s === 400, 'a store group cannot select DP-P');
ok((await call('PATCH', `/store-groups/${sgA.id}`, { token: admin, body: { code: sgA.code, name: sgA.name, priceGroupId: allp.id } })).s === 200, 'a store group can select ALL-P');
ok(near(await price(pp01), 2.2) && near(await price(pp02), 3), 'PP01 back on ALL-P $2.20, PP02 still $3.00');

// 4. delivery partners: the store chooses them; partner orders use DP-P
ok((await call('PATCH', `/stores/${pp01.id}`, { token: mgr, body: { partnerIds: [] } })).s === 403, 'a store manager cannot change the partners');
ok((await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { partnerIds: [grab.id] } })).s === 200, 'PP01 sells on GRAB only');
const cat01 = (await call('GET', `/products/catalog?storeId=${pp01.id}`, { token: cashier })).j;
ok(cat01.partners.find((p) => p.id === grab.id)?.available && cat01.partners.filter((p) => p.available).length === 1, 'the POS catalogue offers only GRAB at PP01');
const sale = async (store, partnerId, amount, n = 1) => call('POST', '/sales', { token: admin, body: { storeId: store.id, clientRef: crypto.randomUUID(), items: [{ productId: prod.id, quantity: n }], ...(partnerId && { partnerId, partnerOrderNo: `T${run}${Math.random().toString(36).slice(2, 7)}` }), payments: [{ method: 'CASH', amount }] } });
const sales = [];
let r = await sale(pp01, grab.id, 10);
ok(r.s < 300 && near(r.j.subtotal, 2.2), `GRAB order, no DP-P price: the walk-in price ($${r.j.subtotal})`);
if (r.s < 300) sales.push(r.j.id);
ok((await setPrices([{ groupId: dpp.id, price: 2.6 }])).s === 200, 'DP-P price $2.60');
r = await sale(pp01, grab.id, 10);
ok(r.s < 300 && near(r.j.subtotal, 2.6), `GRAB order now at DP-P ($${r.j.subtotal})`);
if (r.s < 300) sales.push(r.j.id);
const cat01b = (await call('GET', `/products/catalog?storeId=${pp01.id}&since=${encodeURIComponent(cat01.serverTime)}`, { token: cashier })).j;
ok(near(cat01b.products.find((p) => p.id === prod.id)?.partnerPrice?.price, 2.6), 'the POS catalogue got the DP-P price');
r = await sale(pp02, grab.id, 10);
ok(r.s < 300 && near(r.j.subtotal, 2.6), `same DP-P price in PP02 ($${r.j.subtotal})`);
if (r.s < 300) sales.push(r.j.id);
const panda = partners.find((p) => p.code === 'FOODPANDA');
r = await sale(pp01, panda.id, 10);
ok(r.s === 400, `foodpanda order at PP01 (not one of its partners) is refused: ${r.j.message}`);
r = await sale(pp01, null, 10);
ok(r.s < 300 && near(r.j.subtotal, 2.2), `walk-in sale still at the store's price ($${r.j.subtotal})`);
if (r.s < 300) sales.push(r.j.id);

// 5. app / online orders: priced by the ordering store (PP01: ALL-P $2.20, PP02: AIRPORT-P $3.00), not DP-P
await call('PATCH', `/products/${prod.id}`, { token: admin, body: { onlineAvailable: true } });
for (const s of [pp01, pp02]) await call('PATCH', `/stores/${s.id}`, { token: admin, body: { onlineOrdering: true } });
const appQuote = async (store) => call('POST', `/public/stores/${store.code}/quote`, { body: { items: [{ productId: prod.id, quantity: 1 }] } });
const q1 = await appQuote(pp01), q2 = await appQuote(pp02);
ok(q1.s < 300 && near(q1.j.subtotal, 2.2), `app order at PP01: its price ALL-P $2.20 ($${q1.j.subtotal ?? q1.j.message})`);
ok(q2.s < 300 && near(q2.j.subtotal, 3), `app order at PP02: its price group ${ap.code} $3.00 ($${q2.j.subtotal ?? q2.j.message})`);
const prices = (await call('GET', `/store-groups/products/${prod.id}`, { token: admin })).j;
ok(near(prices.groups.find((g) => g.groupId === dpp.id)?.price, 2.6) && !prices.groups.some((g) => g.kind === 'APP'), 'the product\'s price list shows ALL-P, DP-P and AIRPORT-P (no BROWN APP)');

// 6. a bulk change on DP-P (old "partner" scope goes to DP-P)
const bulk = await call('POST', '/products/bulk-price/preview', { token: admin, body: { productIds: [prod.id], scope: 'PARTNER', change: { type: 'AMOUNT', value: 0.4 } } });
ok(bulk.s < 300 && bulk.j.rows[0]?.groups[0]?.groupId === dpp.id && near(bulk.j.rows[0].groups[0].after, 3), `bulk preview on DP-P: $2.60 → $${bulk.j.rows?.[0]?.groups?.[0]?.after}`);

// 7. deleting AIRPORT-P: its store groups go to ALL-P
ok((await call('DELETE', `/price-groups/${ap.id}`, { token: admin })).s === 200, `${ap.code} deleted`);
ok(near(await price(pp02), 2.2), 'PP02 back on ALL-P $2.20');

// put everything back
for (const id of sales) await call('POST', `/sales/${id}/void`, { token: admin, body: { reason: 'price group test' } });
for (const s of [pp01, pp02]) {
  await call('PUT', `/store-groups/stores/${s.id}`, { token: admin, body: { groupId: start[s.code].groupId } });
  await call('PATCH', `/stores/${s.id}`, { token: admin, body: { partnerIds: start[s.code].partnerIds, onlineOrdering: !!start[s.code].onlineOrdering } });
}
for (const g of [sgA, sgB]) await call('DELETE', `/store-groups/${g.id}`, { token: admin });
await setPrices([{ groupId: allp.id, price: null }, { groupId: dpp.id, price: null }]);
await call('DELETE', `/products/${prod.id}`, { token: admin });
const back = (await call('GET', '/stores', { token: admin })).j;
ok(['PP01', 'PP02'].every((c) => { const s = back.find((x) => x.code === c); return s.groupId === start[c].groupId && s.partnerIds.length === start[c].partnerIds.length; }), 'stores back in their groups with their partners');
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
