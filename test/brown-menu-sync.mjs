// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: BROWN product sync from a pasted list_item_menu_full response into a chosen price group.
//  - preview: counts, new products, price changes and the price group's stores; nothing is saved
//  - sync: products created, prices saved in the chosen price group only, sold in the price group's stores
//  - a second sync with a new price: only that price changes (old -> new)
//  - BROWN APP: prices saved, no store lists the items
//  - errors: unknown price group, empty menu, a cashier
// Needs the API on :3000 with seed data. The products it makes are switched off at the end.
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, body } = {}) {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'Password@123' } })).j.accessToken;
const admin = await login('admin@pos.local');
const cashier = await login('cashier1@pos.local');
const run = Date.now().toString(36).toUpperCase();
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const list = (r) => r.data ?? r;

const pgs = list((await call('GET', '/price-groups', { token: admin })).j);
const all = pgs.find((g) => g.kind === 'ALL');
const app = pgs.find((g) => g.kind === 'APP');
const stores = list((await call('GET', '/stores', { token: admin })).j);
const groups = (await call('GET', '/store-groups', { token: admin })).j.groups;
// a walk-in price group that a store group selects, with its stores
const sg = groups.find((g) => g.priceGroup?.kind === 'STORE' && g.stores.length);
const walkIn = pgs.find((g) => g.id === sg?.priceGroup?.id);
ok(!!all && !!app && !!walkIn, `price groups found: ALL-P, BROWN APP and ${walkIn?.code ?? 'no walk-in price group (put a store group on one)'}`);
// every store group that selects it
const walkStores = groups.filter((g) => g.priceGroup?.id === walkIn?.id).flatMap((g) => g.stores.map((s) => s.code)).sort();

const price = (fcode, p) => ({ price: String(p), get_point: '0', spend_point: '0', VAT: '10', fcode: String(fcode), size_name: '', default_size: fcode === 1 ? '1' : '-1' });
const item = (id, name, prices) => ({ item_id: id, item_name: name, price: prices[0].price, spend_point: '0', detail: { id_menu: id, menu_name: name, prices, modifiers: [], addons: [] } });
const A = `E2EM-${run}-A`, B = `E2EM-${run}-B`;
const menu = (aPrice) => ({ code: '100', name: 'success', function_name: 'list_item_menu_full', result: { groups: [
  { group_id: '1', group_name: `E2E Menu ${run}`, categories: [{ category_id: '1', category_name: `E2E Cat ${run}`, items: [
    item(A, `E2E Latte ${run}`, [price(1, aPrice), price(2, aPrice + 0.5)]),
    item(B, `E2E Muffin ${run}`, [price(1, 2.25)]),
  ] }] },
] } });

// 1. preview: nothing saved
const pv = await call('POST', '/products/brown-sync/preview', { token: admin, body: { priceGroupId: walkIn.id, response: menu(3) } });
ok(pv.s === 201 && pv.j.preview === true && pv.j.items === 2 && pv.j.productsCreated === 2, `preview: 2 items, 2 new (${pv.j.message ?? pv.j.productsCreated})`);
ok(pv.j.pricesChanged === 2 && pv.j.priceChanges?.every((c) => c.old === null), 'preview lists 2 new prices in the price group');
ok(JSON.stringify(pv.j.stores?.map((s) => s.code).sort()) === JSON.stringify(walkStores), `preview names the price group's stores (${pv.j.stores?.map((s) => s.code).join(', ')})`);
const findP = async (sku) => list((await call('GET', `/products?search=${encodeURIComponent(sku)}`, { token: admin })).j).find((p) => p.sku === sku);
ok(!(await findP(A)), 'the preview saved no product');

// 2. sync into the walk-in price group
const s1 = await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: walkIn.id, response: menu(3) } });
ok(s1.s === 201 && s1.j.preview === false && s1.j.productsCreated === 2 && s1.j.pricesChanged === 2, `sync: 2 new products, 2 prices (${s1.j.message ?? s1.j.pricesChanged})`);
const pA = await findP(A);
const rows = async (pid) => (await call('GET', `/store-groups/products/${pid}`, { token: admin })).j;
const priceIn = (r, pgId) => r.groups?.find((g) => g.groupId === pgId)?.price ?? null;
const r1 = await rows(pA.id);
ok(near(priceIn(r1, walkIn.id), 3), `the price is saved in ${walkIn.code} (${priceIn(r1, walkIn.id)})`);
ok(priceIn(r1, all.id) === null && priceIn(r1, app.id) === null, 'ALL-P and BROWN APP get no price');
if (walkStores[0]) {
  const st = stores.find((s) => s.code === walkStores[0]);
  const cat = (await call('GET', `/products/catalog?storeId=${st.id}`, { token: cashier })).j.products ?? [];
  const c = cat.find((p) => p.sku === A);
  ok(!!c && near(c.price ?? c.sellPrice, 3), `${st.code} sells the latte at 3 (${c?.price ?? c?.sellPrice})`);
}

// 3. second sync, latte price changed: one change, old -> new
const s2 = await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: walkIn.id, response: menu(3.4) } });
ok(s2.j.productsCreated === 0 && s2.j.pricesChanged === 1 && s2.j.pricesSame === 1, `second sync: 1 price changed, 1 the same (${s2.j.pricesChanged}/${s2.j.pricesSame})`);
ok(near(s2.j.priceChanges?.[0]?.old, 3) && near(s2.j.priceChanges?.[0]?.new, 3.4), 'the change shows 3 -> 3.4');

// 4. BROWN APP: prices, no stores
const s3 = await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: app.id, response: menu(3.9) } });
ok(s3.s === 201 && s3.j.stores.length === 0 && s3.j.addedToStores === 0, 'BROWN APP: no store lists the items');
ok(near(priceIn(await rows(pA.id), app.id), 3.9), 'BROWN APP has its own price');
ok(near(priceIn(await rows(pA.id), walkIn.id), 3.4), `${walkIn.code} keeps its price`);

// 5. errors
ok((await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: '00000000-0000-4000-8000-000000000000', response: menu(3) } })).s === 404, 'unknown price group: 404');
ok((await call('POST', '/products/brown-sync/preview', { token: admin, body: { priceGroupId: all.id, response: { code: '100', result: { groups: [] } } } })).s === 422, 'empty menu: 422');
ok((await call('POST', '/products/brown-sync', { token: admin, body: { response: menu(3) } })).s === 400, 'no price group: 400');
ok((await call('POST', '/products/brown-sync', { token: cashier, body: { priceGroupId: all.id, response: menu(3) } })).s === 403, 'a cashier cannot sync');
ok((await call('POST', `/stores/${stores[0].id}/brown-sync`, { token: admin, body: { response: menu(3) } })).s === 404, 'the old per-store sync is gone');

// clean up
for (const sku of [A, B]) { const p = await findP(sku); if (p) await call('PATCH', `/products/${p.id}`, { token: admin, body: { isActive: false } }); }
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
