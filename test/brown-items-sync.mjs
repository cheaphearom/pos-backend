// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: BROWN product sync from a BROWN items response ({ "@odata.count", value: [ { number, itemPrices, ... } ] }).
//  - one product per item number; the price is itemPrices[].unitPriceInclVAT (the row in effect today), saved in the
//    chosen price group only; unitPrice is not used
//  - no itemPrices row = not sold in that price group: nothing made; an earlier sync's price and store listing removed
//  - new products get the item category (FOOD); a product moved to another category keeps it on the next sync
//  - blocked items are synced as inactive; unblocked again = active
//  - item modifiers: free choices (Modify) and paid extras (Extra) with their price
//  - unitRedeem sets the redeem points; earn points set in the portal are kept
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
const run = Date.now().toString(36).toUpperCase();
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const list = (r) => r.data ?? r;
const pgs = list((await call('GET', '/price-groups', { token: admin })).j);
const all = pgs.find((g) => g.kind === 'ALL');
const dp = pgs.find((g) => g.kind === 'PARTNER');
const walk = pgs.find((g) => g.kind === 'STORE' && g.code === 'CITY') ?? pgs.find((g) => g.kind === 'STORE');
const A = `E2E-FF-${run}-1S`, B = `E2E-FB-${run}-1S`;

const sub = (description, codes) => ({ description, infocodePrompt: 'Select FOOD', infocodeSubCodes: codes.map((c) => ({ triggerFunction: 'Item', triggerCode: '', totalAmount: 0, ...c })) });
const ip = (price, startingDate = '2025-01-01', endingDate = '0001-01-01') => ({ sourceNo: 'ALL', unitPrice: price, unitPriceInclVAT: price, startingDate, endingDate });
const C = `E2E-FX-${run}-1S`;
const items = ({ price = 5.300000000000001, blocked = false, redeem = 83, aSold = true } = {}) => ({
  '@odata.count': 2,
  value: [
    { number: A, storeGroup: '', displayName: `E2E Rib Noodle ${run}-Small`, displayName2: 'E2E Rib Noodle', itemCategoryCode: 'FOOD', blocked, unitRedeem: redeem, unitPrice: 9.99, priceIncludesTax: true,
      itemPrices: aSold ? [ip(5.05, '2025-01-14', '2025-12-16'), ip(price, '2025-12-16')] : [],
      itemModifiers: [{ infocodeCode: 'E2E', itemSubModifiers: [
        sub('Modify', [{ description: 'No Cheese', triggerFunction: 'Text_x0020_Modifier' }, { description: 'Panini Bread\n', triggerFunction: 'Text_x0020_Modifier' }]),
        sub('Extra', [{ description: 'Extra French Fried', triggerCode: 'IR-00311', totalAmount: 1, priceType: 'Price' }]),
      ] }] },
    { number: B, storeGroup: 'ALL', displayName: `E2E Lava Salmon ${run}-Small`, itemCategoryCode: 'FOOD', blocked: true, unitRedeem: 50, unitPrice: 5.8, itemPrices: [ip(5.8)], itemModifiers: [] },
    { number: C, storeGroup: 'ALL', displayName: `E2E Not In Group ${run}-Small`, itemCategoryCode: 'FOOD', unitRedeem: 50, unitPrice: 4, itemPrices: [], itemModifiers: [] },
  ],
});
const findP = async (sku) => list((await call('GET', `/products?search=${encodeURIComponent(sku)}&includeInactive=true`, { token: admin })).j).find((p) => p.sku === sku);
const rows = async (pid) => (await call('GET', `/store-groups/products/${pid}`, { token: admin })).j;
const priceIn = (r, pgId) => r.groups?.find((g) => g.groupId === pgId)?.price ?? null;

// 1. preview
const pv = await call('POST', '/products/brown-sync/preview', { token: admin, body: { priceGroupId: all.id, response: items() } });
ok(pv.s === 201 && pv.j.preview && pv.j.items === 2 && pv.j.productsCreated === 2, `preview: 2 items, 2 new (${pv.j.message ?? pv.j.items})`);
ok(near(pv.j.newProducts.find((p) => p.sku === A)?.price, 5.3), 'the price is the current itemPrices unitPriceInclVAT, rounded to 5.30 (not unitPrice 9.99, not the old 5.05)');
ok(pv.j.notSold === 1 && !pv.j.newProducts.some((p) => p.sku === C), `the item with no itemPrices is not sold in ${all.code}: skipped (${pv.j.notSold})`);
ok(!(await findP(A)), 'the preview saved no product');

// 2. sync into ALL-P
const s1 = await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: all.id, response: items() } });
ok(s1.s === 201 && s1.j.productsCreated === 2 && s1.j.pricesChanged === 2 && s1.j.optionsUpdated >= 1, `sync: 2 new, 2 prices, options (${s1.j.message ?? s1.j.optionsUpdated})`);
const pA = await findP(A), pB = await findP(B);
ok(pA?.name === `E2E Rib Noodle ${run}-Small`, `name is displayName (${pA?.name})`);
const cats = (await call('GET', '/categories', { token: admin })).j;
const food = cats.find((c) => c.name.toLowerCase() === 'food');
ok(!!food && pA.categoryId === food.id, 'a new product goes into category FOOD');
ok(pA.isActive === true && pB?.isActive === false, `blocked item is inactive (${pA?.isActive}/${pB?.isActive})`);
ok(!(await findP(C)), 'no product is made for the item with no itemPrices');
const r1 = await rows(pA.id);
ok(near(priceIn(r1, all.id), 5.3), `price saved in ${all.code} (${priceIn(r1, all.id)})`);
ok(!dp || priceIn(r1, dp.id) === null, 'DP-P gets no price from itemPrices');
// ALL-P is every store's fallback price: syncing it lists the items in every store, also stores whose group has its own price group
const allStores = list((await call('GET', '/stores?limit=500', { token: admin })).j);
const walkStores = walk ? (await call('POST', '/products/brown-sync/preview', { token: admin, body: { priceGroupId: walk.id, response: items() } })).j.stores ?? [] : [];
const st = allStores.find((x) => s1.j.stores.some((y) => y.code === x.code) && !walkStores.some((y) => y.code === x.code));
const ws = allStores.find((x) => walkStores.some((y) => y.code === x.code));
const everyStore = list((await call('GET', '/stores?limit=500&includeInactive=true', { token: admin })).j);
ok(s1.j.stores.length === everyStore.length, `syncing ${all.code} lists the items in every store, closed ones too (${s1.j.stores.length}/${everyStore.length})`);
const catW = ws ? (await call('GET', `/products/catalog?storeId=${ws.id}`, { token: admin })).j.products ?? [] : [];
ok(!ws || catW.some((x) => x.sku === A), `${ws?.code} (store group price ${walk?.code}, no ${walk?.code} price for A) sells A at the ${all.code} price`);
const cat = st ? (await call('GET', `/products/catalog?storeId=${st.id}`, { token: admin })).j : {};
const cA = (cat.products ?? []).find((p) => p.sku === A);
const mg = list((await call('GET', '/modifiers', { token: admin })).j);
const ids = new Set((cA?.optionPrices ?? []).map((o) => o.optionId));
const optNames = (Array.isArray(mg) ? mg : []).flatMap((g) => g.options ?? []).filter((o) => ids.has(o.id)).map((o) => o.name);
const txt = JSON.stringify(optNames);
ok(txt.includes('"Panini Bread"') && !txt.includes('Panini Bread\\n') && txt.includes('No Cheese') && txt.includes('Extra French Fried'), `free choices and the paid extra are in ${st?.code}'s catalog (names trimmed)`);
ok((cA?.optionPrices ?? []).some((o) => near(o.price, 1)), 'Extra French Fried costs 1.00 there');

// 3. second sync: moved category is kept, blocked -> active, new price, earn points kept
const other = cats.find((c) => c.id !== food.id && !c.parentId);
await call('PATCH', `/products/${pA.id}`, { token: admin, body: { categoryId: other.id } });
await call('PUT', `/products/${pA.id}/points`, { token: admin, body: { points: [{ size: '', earn: 40, redeem: 83 }] } });
ok(pA.onlineAvailable === true, `a product the sync creates is sold online by default (${pA.onlineAvailable})`);
// staff turn Sell online off: later syncs keep it off
await call('PATCH', `/products/${pA.id}`, { token: admin, body: { onlineAvailable: false } });
const s2 = await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: all.id, response: items({ price: 5.4, redeem: 90 }) } });
ok((await findP(A)).onlineAvailable === false, 'the next sync keeps Sell online off when staff turned it off');
await call('PATCH', `/products/${pA.id}`, { token: admin, body: { onlineAvailable: true } });
ok(s2.s === 201 && s2.j.pricesChanged === 1 && s2.j.priceChanges[0]?.sku === A && near(s2.j.priceChanges[0].old, 5.3), `second sync: 1 price change 5.30 -> 5.40 (${s2.j.pricesChanged})`);
ok(s2.j.pointsUpdated === 1, `redeem points updated (${s2.j.pointsUpdated})`);
const pA2 = await findP(A);
ok(pA2.categoryId === other.id, 'the product keeps the category it was moved to');
const pts = (await call('GET', `/products/${pA.id}`, { token: admin })).j.points ?? [];
ok(pts.length === 1 && pts[0].earn === 40 && pts[0].redeem === 90, `earn kept, redeem from BROWN (${JSON.stringify(pts)})`);
const s3 = await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: all.id, response: items({ price: 5.4, redeem: 90, blocked: true }) } });
ok(s3.s === 201 && (await findP(A)).isActive === false && s3.j.pointsUpdated === 0 && s3.j.pricesChanged === 0, 'blocked in BROWN = inactive; nothing else changes');
// no longer in the price group: its price goes and the group's stores stop selling it
await call('PATCH', `/products/${pA.id}`, { token: admin, body: { isActive: true } });
const s5 = await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: all.id, response: items({ aSold: false }) } });
ok(s5.s === 201 && s5.j.notSold === 2 && s5.j.removed.some((x) => x.sku === A) && s5.j.unlistedFromStores === s5.j.stores.length, `A without itemPrices: removed from ${all.code} (${s5.j.removed?.length} removed, ${s5.j.unlistedFromStores} store listings)`);
ok(priceIn(await rows(pA.id), all.id) === null, `A has no ${all.code} price any more`);
const cat5 = st ? (await call('GET', `/products/catalog?storeId=${st.id}`, { token: admin })).j.products ?? [] : [];
ok(!cat5.some((x) => x.sku === A), `${st?.code} no longer sells A`);
ok(!ws || !((await call('GET', `/products/catalog?storeId=${ws.id}`, { token: admin })).j.products ?? []).some((x) => x.sku === A), `${ws?.code} stops selling A too: no ${walk?.code} price for it`);
// back in the group: priced and listed again
const s6 = await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: all.id, response: items({ price: 5.4 }) } });
ok(s6.s === 201 && near(priceIn(await rows(pA.id), all.id), 5.4) && s6.j.addedToStores >= 1, `A back in ${all.code} at 5.40 and listed again (${s6.j.addedToStores})`);
// A store whose own price group still prices an item keeps it when ALL-P drops it
if (walk && ws && st) {
  await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: walk.id, response: items({ price: 6 }) } });
  const s7 = await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: all.id, response: items({ aSold: false }) } });
  const catWs = (await call('GET', `/products/catalog?storeId=${ws.id}`, { token: admin })).j.products ?? [];
  const catSt = (await call('GET', `/products/catalog?storeId=${st.id}`, { token: admin })).j.products ?? [];
  ok(s7.s === 201 && near(catWs.find((x) => x.sku === A)?.price, 6) && !catSt.some((x) => x.sku === A), `${all.code} drops A: ${ws.code} keeps it at its ${walk.code} price 6.00, ${st.code} stops selling it`);
  await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: walk.id, response: items({ aSold: false }) } });
}

// clean up
for (const sku of [A, B, C]) { const p = await findP(sku); if (p) await call('PATCH', `/products/${p.id}`, { token: admin, body: { isActive: false } }); }
// 4. sizes of one drink: base code, tile name and size; one-size items too
const base = `E2E-FD-${run}`;
const sized = { value: [
  { number: `${base}-1S`, displayName: `E2E Frappe ${run}-Small`, itemCategoryCode: 'DRINK', itemPrices: [ip(3.35)], unitRedeem: 45, lastModifiedDateTime: '2026-01-01T00:00:00Z', itemModifiers: [] },
  { number: `${base}-2S`, displayName: `E2E Frappe ${run}-Meduim`, itemCategoryCode: 'DRINK', itemPrices: [ip(4.15)], unitRedeem: 56, lastModifiedDateTime: '2026-01-01T00:00:00Z', itemModifiers: [] },
  { number: `${base}-3S`, displayName: `E2E Frappe ${run}-Large`, itemCategoryCode: 'DRINK', itemPrices: [ip(4.75)], unitRedeem: 65, lastModifiedDateTime: '2026-01-01T00:00:00Z', itemModifiers: [] },
] };
const s4 = await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: all.id, response: sized } });
ok(s4.s === 201 && s4.j.productsCreated === 3, `sizes: 3 new products (${s4.j.message ?? s4.j.productsCreated})`);
const sz = await Promise.all(['1S', '2S', '3S'].map((x) => findP(`${base}-${x}`)));
ok(sz.every((p) => p?.baseCode === base && p?.baseName === `E2E Frappe ${run}`), `the 3 sizes share base code ${base} and tile name (${sz.map((p) => p?.baseName).join(' / ')})`);
ok(sz.map((p) => p?.sizeName).join(',') === 'Small,Medium,Large', `sizes are Small, Medium, Large (${sz.map((p) => p?.sizeName)})`);
ok(pA.baseCode === `E2E-FF-${run}` && pA.sizeName === 'Small', `a one-size item gets its base code and size too (${pA.baseCode} ${pA.sizeName})`);
const cat4 = st ? (await call('GET', `/products/catalog?storeId=${st.id}`, { token: admin })).j : {};
const c4 = (cat4.products ?? []).filter((p) => p.baseCode === base);
ok(c4.length === 3 && c4.every((p) => p.baseName && p.sizeName), `the till catalog carries base code, tile name and size (${c4.length})`);
// the portal can change the size fields; a later sync puts BROWN's back
const ed = await call('PATCH', `/products/${sz[0].id}`, { token: admin, body: { baseName: 'Hand named', sizeName: 'Kid' } });
ok(ed.s === 200 && ed.j.baseName === 'Hand named' && ed.j.sizeName === 'Kid', 'the size fields can be edited in the portal');
await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: all.id, response: sized } });
const back = await findP(`${base}-1S`);
ok(back.baseName === `E2E Frappe ${run}` && back.sizeName === 'Small', 'the next sync puts BROWN\'s size back');

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
