// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: BROWN menu icons and item points.
//  - the menu sync saves the group image and the category icons (normal + selected) on the POS categories
//  - get_point / spend_point per size become the product's points, shown in the catalog for the tills
//  - an admin can upload a category icon (public picture) and set a product's points; a cashier cannot
//  - checkout: items with their own points earn them, other items earn by money; a member can pay for an item with points
//  - errors: no member, an item that cannot be paid with points, not enough points
//  - refunds: an item paid with points gives its points back and no money
// Needs the API on :3000 with seed data (PP01 in a store group). The products it makes are switched off at the end.
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, body, raw, type } = {}) {
  const r = await fetch(API + path, {
    method,
    headers: { 'Content-Type': type ?? 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j, h: r.headers };
}
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'Password@123' } })).j.accessToken;
const admin = await login('admin@pos.local');
const cashier = await login('cashier1@pos.local');
const run = Date.now().toString(36).toUpperCase();
const pp01 = (await call('GET', '/stores', { token: admin })).j.find((s) => s.code === 'PP01');
// the price group PP01 sells at: its store group's, else ALL-P
const pgOf = async (store) => {
  const groups = (await call('GET', '/store-groups', { token: admin })).j;
  const sg = groups.groups.find((g) => g.stores.some((s) => s.id === store.id));
  const pgs = (await call('GET', '/price-groups', { token: admin })).j;
  return sg?.priceGroup?.id ?? pgs.find((g) => g.kind === 'ALL').id;
};
const pgId = await pgOf(pp01);
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

// 1. a BROWN menu with images and points
const IMG = 'https://www.browncoffee.com.kh/uploads/ximg/item_menus/';
const price = (fcode, size, p, pts, def = '-1') => ({ price: String(p), get_point: String(pts), spend_point: String(pts), VAT: '10', fcode: String(fcode), size_name: ` ${size} `, default_size: def });
const item = (id, name, p, prices) => ({ item_id: id, item_name: name, item_picture: IMG + 'x.jpg', price: String(p), spend_point: '0', detail: { id_menu: id, menu_name: name, prices, modifiers: [], addons: [] } });
const A = `E2EP-${run}-A`, B = `E2EP-${run}-B`, C = `E2EP-${run}-C`;
const group = `E2E Drinks ${run}`, cat = `E2E Cold ${run}`;
const menu = { code: '100', name: 'success', function_name: 'list_item_menu_full', result: { groups: [
  { group_id: '1', group_name: 'Personal Menu', group_image: IMG + 'personal.png', categories: [{ category_id: '9', category_name: 'My Menu', category_icon: IMG + 'my.png', items: [item(A, 'Points Latte', 3, [price(1, 'S', 3, 45)])] }] },
  { group_id: '2', group_name: group, group_image: IMG + 'group.png', categories: [{
    category_id: '3', category_name: cat, category_icon: IMG + 'cold.png', category_active_icon: '/uploads/ximg/item_menus/cold-on.png',
    items: [
      item(A, 'Points Latte', 3, [price(1, 'S', 3, 45), price(2, 'M', 3.8, 56, '1')]),
      item(B, 'Points Croissant', 2, [price(1, 'S', 2, 30)]),
      item(C, 'No Points Water', 2.5, [{ ...price(1, 'S', 2.5, 0), get_point: '0', spend_point: '0' }]),
    ] }] },
] } };
const sync = await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: pgId, response: menu } });
ok(sync.s === 201 && sync.j.items === 3, `menu synced: ${sync.j.items ?? sync.j.message} items`);
ok(sync.j.pointsUpdated === 2, `points saved for the 2 items that have them (${sync.j.pointsUpdated})`);
ok((await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: pgId, response: menu } })).j.pointsUpdated === 0, 'a second sync changes no points');

const cats = (await call('GET', '/categories', { token: admin })).j;
const g = cats.find((c) => c.name === group && !c.parentId);
const k = cats.find((c) => c.name === cat && c.parentId === g?.id);
ok(g?.imageUrl === IMG + 'group.png', `the group gets its image (${g?.imageUrl})`);
ok(k?.imageUrl === IMG + 'cold.png' && k?.activeImageUrl === IMG + 'cold-on.png', 'the category gets its icon and selected icon (a /uploads path becomes a full address)');

const catalog = (await call('GET', `/products/catalog?storeId=${pp01.id}`, { token: cashier })).j.products;
const pA = catalog.find((p) => p.sku === A), pB = catalog.find((p) => p.sku === B), pC = catalog.find((p) => p.sku === C);
const pts = (p) => [...(p?.points ?? [])].sort((x, y) => x.size.localeCompare(y.size)).map((x) => `${x.size || '-'}:${x.earn}/${x.redeem}`).join(' ');
ok(pts(pA) === 'M:56/56 S:45/45', `the latte has points per size in the catalog (${pts(pA)})`);
ok(pts(pB) === '-:30/30' && pts(pC) === '', `the croissant has one row, the water none (${pts(pB)} | ${pts(pC)})`);
const sizeM = pA.optionPrices.find((o) => near(o.price, 0.8))?.optionId;
ok(!!sizeM, 'the latte offers size M (+0.80)');

// 2. icons and points in the portal
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
ok((await call('POST', `/categories/${k.id}/image/active`, { token: cashier, raw: PNG, type: 'image/png' })).s === 403, 'a cashier cannot upload a category icon');
const up = await call('POST', `/categories/${k.id}/image/active`, { token: admin, raw: PNG, type: 'image/png' });
ok(up.s === 200 && /^\/api\/v1\/categories\/.+\/image\/active\?v=\d+$/.test(up.j.activeImageUrl ?? ''), `admin uploads the selected icon (${up.j.activeImageUrl ?? up.j.message})`);
const pic = await fetch(API.replace(/\/api\/v1$/, '') + up.j.activeImageUrl);
ok(pic.status === 200 && pic.headers.get('content-type') === 'image/png', 'the uploaded icon is a public picture');
ok((await call('PATCH', `/categories/${k.id}`, { token: admin, body: { imageUrl: 'javascript:alert(1)' } })).s === 400, 'an icon must be an https:// address');
ok((await call('DELETE', `/categories/${k.id}/image/active`, { token: admin })).j.activeImageUrl === null, 'the selected icon can be removed');
ok((await call('PUT', `/products/${pC.id}/points`, { token: cashier, body: { points: [{ size: '', earn: 5, redeem: 100 }] } })).s === 403, 'a cashier cannot set points');

// 3. checkout
const member = (await call('POST', '/customers', { token: admin, body: { name: 'E2E Points ' + run } })).j;
await call('POST', `/customers/${member.id}/points/adjust`, { token: admin, body: { points: 100, reason: 'item points test' } });
const sell = (body) => call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, clientRef: crypto.randomUUID(), payments: [{ method: 'CASH', amount: 50 }], ...body } });
const latteM = { productId: pA.id, quantity: 1, modifiers: [sizeM] };

ok((await sell({ items: [{ ...latteM, payWithPoints: true }] })).s === 400, 'paying with points needs a member');
const noPay = await sell({ customerId: member.id, items: [{ productId: pC.id, quantity: 1, payWithPoints: true }] });
ok(noPay.s === 400, `an item without redeem points cannot be paid with points: "${noPay.j.message}"`);

const s1 = await sell({ customerId: member.id, items: [{ ...latteM, payWithPoints: true }, { productId: pB.id, quantity: 2 }, { productId: pC.id, quantity: 1 }] });
ok(s1.s === 201, `sale: latte M paid with points, 2 croissants, 1 water (${s1.s} ${s1.j.message ?? ''})`);
const line = (sale, id) => sale.items.find((i) => i.productId === id);
const lA = line(s1.j, pA.id), lC = line(s1.j, pC.id);
ok(s1.j.pointsRedeemed === 56 && lA.pointsRedeemed === 56, `the latte costs 56 points (${s1.j.pointsRedeemed})`);
ok(near(s1.j.pointsDiscount, lA.lineTotal) && near(s1.j.amountDue, Number(s1.j.total) - Number(lA.lineTotal)), `the latte (${lA.lineTotal}) is taken off the bill: due ${s1.j.amountDue} of ${s1.j.total}`);
const earn1 = 60 + Math.floor(Number(lC.lineTotal));
ok(s1.j.pointsEarned === earn1, `earned 2 x 30 for the croissants + ${Math.floor(Number(lC.lineTotal))} for the water's $${lC.lineTotal} = ${s1.j.pointsEarned} (want ${earn1})`);
const bal = async () => (await call('GET', `/customers/${member.id}`, { token: admin })).j.points;
ok(await bal() === 100 - 56 + earn1, `member balance ${await bal()}`);

const poor = (await call('POST', '/customers', { token: admin, body: { name: 'E2E Poor ' + run } })).j;
const tooFew = await sell({ customerId: poor.id, items: [{ ...latteM, payWithPoints: true }] });
ok(tooFew.s === 400 && /only 0 points/.test(tooFew.j.message), `not enough points is refused: "${tooFew.j.message}"`);

const s2 = await sell({ customerId: member.id, items: [{ productId: pC.id, quantity: 2 }] });
ok(s2.j.pointsEarned === Math.floor(Number(s2.j.amountDue)), `items without points earn by money as before (${s2.j.pointsEarned} for ${s2.j.amountDue})`);

// 4. refunds
const before = await bal();
const r1 = await call('POST', `/sales/${s1.j.id}/refunds`, { token: admin, body: { items: [{ saleItemId: lA.id, quantity: 1 }], reason: 'points test' } });
ok(r1.s < 300 && near(r1.j.amount, 0) && r1.j.pointsReturned === 56, `refund of the latte: no money, 56 points back (${r1.j.amount} / ${r1.j.pointsReturned} ${r1.j.message ?? ''})`);
const r2 = await call('POST', `/sales/${s1.j.id}/refunds`, { token: admin, body: { items: [{ saleItemId: lC.id, quantity: 1 }], reason: 'points test' } });
ok(r2.s < 300 && near(r2.j.amount, lC.lineTotal) && r2.j.pointsReturned === 0, `refund of the water: its money back, no points back (${r2.j.amount})`);
ok(await bal() === before + 56 - r1.j.pointsReversed - r2.j.pointsReversed, `balance after refunds ${await bal()}`);

// 5. points set in the portal
const set = await call('PUT', `/products/${pC.id}/points`, { token: admin, body: { points: [{ size: '', earn: 5, redeem: 100 }, { size: 'L', earn: 0, redeem: 0 }] } });
ok(set.s === 200 && set.j.length === 1 && set.j[0].earn === 5, 'admin sets the water to earn 5 (a 0 / 0 row is dropped)');
const s3 = await sell({ customerId: member.id, items: [{ productId: pC.id, quantity: 2 }] });
ok(s3.j.pointsEarned === 10, `the water now earns 2 x 5 = ${s3.j.pointsEarned}`);

// clean up: switch the products off, remove the test categories
for (const p of [pA, pB, pC]) await call('PATCH', `/products/${p.id}`, { token: admin, body: { isActive: false } });
await call('DELETE', `/categories/${k.id}`, { token: admin });
await call('DELETE', `/categories/${g.id}`, { token: admin });

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
