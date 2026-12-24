// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: BROWN option codes.
//  - the menu sync saves each add-on's addon_code and each modifier's modifier_code on the POS option
//  - /brown/quote and /brown/orders match an option by its BROWN code as well as by its name
// Needs the API on :3000 with seed data (PP01). Gives PP01 a test BROWN outlet id and puts the old one back;
// the test products are switched off and the API key is removed.
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, key, body } = {}) {
  const r = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...(key && { 'X-API-Key': key }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j = null; try { j = await r.json(); } catch { /* empty */ }
  return { s: r.status, j };
}
const admin = (await call('POST', '/auth/login', { body: { email: 'admin@pos.local', password: 'Password@123' } })).j.accessToken;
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
const oldOutlet = pp01.externalId ?? null;
const outlet = `E2E-OC-${run}`;
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { externalId: outlet } });
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

// 1. a BROWN menu with a burger that has coded modifiers and add-ons (as in list_item_menu_full)
const ID = `E2E-OC-${run}`;
const tag = run.slice(-5);
const ADD1 = `IR-${tag}1`, ADD2 = `SK-${tag}2`, MOD1 = `1 MODIFIER ${tag}`, MOD2 = `2 MODIFIER ${tag}`;
const burger = {
  item_id: ID, item_name: `E2E Burger ${run}`, price: '4.95', spend_point: '0',
  detail: {
    id_menu: ID, menu_name: `E2E Burger ${run}`,
    prices: [{ price: '4.95', get_point: '0', spend_point: '0', VAT: '10', fcode: '1', size_name: ' S ', default_size: '-1' }],
    modifiers: [{ modifier_group: 'Modify', modifier_options: [
      { modifier_item: `No Vegetable ${tag}`, modify_group: 'Modify', modifier_code: MOD1 },
      { modifier_item: `No Cheese ${tag}`, modify_group: 'Modify', modifier_code: MOD2 },
    ] }],
    addons: [{ addon_group: 'Personalize', addon_options: [
      { addon_group: 'Personalize', addon_code: ADD1, addon_item: `Extra French Fried ${tag}`, min_qty: '0', max_qty: '100', addon_price: '1' },
      { addon_group: 'Personalize', addon_code: ADD2, addon_item: `Extra Cheddar Cheese ${tag}`, min_qty: '0', max_qty: '100', addon_price: '0.75' },
    ] }],
  },
};
const menu = { code: '100', name: 'success', function_name: 'list_item_menu_full', result: { groups: [
  { group_id: '1', group_name: `E2E Food ${run}`, categories: [{ category_id: '1', category_name: `E2E Sandwiches ${run}`, items: [burger] }] },
] } };
const sync = await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: pgId, response: menu } });
ok(sync.s === 201 && sync.j.items === 1, `menu synced: ${sync.j.items ?? sync.j.message} item`);

const findProducts = async () => { const r = (await call('GET', `/products?search=${encodeURIComponent(ID)}`, { token: admin })).j; return (r.data ?? r).filter((p) => p.sku === ID); };
for (const p of await findProducts()) await call('PATCH', `/products/${p.id}`, { token: admin, body: { onlineAvailable: true } });
const k = (await call('POST', '/api-keys', { token: admin, body: { name: 'E2E option codes', scopes: ['brown:orders'] } })).j;
const quote = (options) => call('POST', '/brown/quote', { key: k.key, body: { outletId: outlet, serviceType: 'pickup', items: [{ sku: ID, quantity: 2, size: '1', options }] } });

// 2. checkout by codes
const byCode = await quote([ADD1, ADD2, MOD1]);
const l = byCode.j.lines?.[0] ?? {};
ok(byCode.s === 200, `checkout with codes: 200 (${byCode.j.message ?? byCode.j.total})`);
ok(near(l.unitPrice, 4.95 + 1 + 0.75), `both add-ons are charged: unit price ${l.unitPrice} = 4.95 + 1 + 0.75`);
ok([`Extra French Fried ${tag}`, `Extra Cheddar Cheese ${tag}`, `No Vegetable ${tag}`].every((n) => l.options?.includes(n)),
  `the line shows the option names (${JSON.stringify(l.options)})`);
ok(!(byCode.j.warnings ?? []).some((w) => /not on the POS menu/.test(w)), `no "not on the POS menu" warning (${JSON.stringify(byCode.j.warnings)})`);

// 3. names still work, and give the same price
const byName = await quote([`Extra French Fried ${tag}`, `Extra Cheddar Cheese ${tag}`, `No Vegetable ${tag}`]);
ok(byName.s === 200 && near(byName.j.total, byCode.j.total), `checkout with names: same total (${byName.j.total})`);
ok(near((await quote([ADD1.toLowerCase(), ` ${MOD2} `])).j.lines?.[0]?.unitPrice, 4.95 + 1), 'codes match in any letter case and with spaces');

// 4. an unknown code is kept as a note and reported
const unk = await quote([ADD1, 'IR-NOPE']);
ok(unk.s === 200 && near(unk.j.lines[0].unitPrice, 5.95) && unk.j.warnings.some((w) => /IR-NOPE/.test(w)), 'an unknown code is not charged and is listed in warnings');

// 5. the paid order by codes: add-ons on the sale line
const ord = await call('POST', '/brown/orders', { key: k.key, body: { orderNo: byCode.j.orderNo, total: byCode.j.total, paymentMethod: 'ABA' } });
ok(ord.s === 200 && near(ord.j.total, byCode.j.total), `the order is charged the checkout total (${ord.j.total ?? ord.j.message})`);
const sale = (await call('GET', `/sales/${ord.j.saleId}`, { token: admin })).j;
const mods = JSON.stringify(sale.items?.[0]?.modifiers ?? '');
ok(mods.includes(`Extra French Fried ${tag}`) && mods.includes(`Extra Cheddar Cheese ${tag}`) && mods.includes(`No Vegetable ${tag}`), 'the sale line has the add-ons and the modifier');

// 6. a second sync keeps the codes (and does not duplicate the options)
await call('POST', '/products/brown-sync', { token: admin, body: { priceGroupId: pgId, response: menu } });
const again = await quote([ADD1]);
ok(again.s === 200 && near(again.j.lines[0].unitPrice, 5.95), 'after a second sync the codes still match');

// clean up
if (ord.j.saleId) await call('POST', `/sales/${ord.j.saleId}/void`, { token: admin, body: { reason: 'E2E option codes', restock: true } });
for (const p of await findProducts()) await call('PATCH', `/products/${p.id}`, { token: admin, body: { isActive: false } });
await call('DELETE', `/api-keys/${k.id}`, { token: admin });
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { externalId: oldOutlet } });

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
