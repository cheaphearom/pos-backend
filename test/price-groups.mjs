// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: price groups. A store group sells at its price group (one store group per price group); BROWN APP prices
// every BROWN App checkout in every store. Needs the API on :3000 with seed data. Puts everything back as it was.
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, key, body } = {}) {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...(key && { 'X-API-Key': key }) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'Password@123' } })).j.accessToken;
const admin = await login('admin@pos.local');
const mgr = await login('manager.pp@pos.local');
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const stores = (await call('GET', '/stores', { token: admin })).j;
const pp02 = stores.find((s) => s.code === 'PP02');
const oldOutlet = pp02.externalId ?? null;
const water = (await call('GET', `/products/lookup?code=SKU-0001&storeId=${pp02.id}`, { token: admin })).j;
const tillPrice = async () => Number((await call('GET', `/products/lookup?code=SKU-0001&storeId=${pp02.id}`, { token: admin })).j.price);
const startGroups = (await call('GET', '/store-groups', { token: admin })).j;
const pp02Group = startGroups.groups.find((g) => g.stores.some((s) => s.id === pp02.id))?.id ?? null;
const pp02Start = await tillPrice();
const run = Date.now().toString(36).toUpperCase().slice(-5);

// 1. the list: each store group has its own price group (moved by the migration), and BROWN APP
ok((await call('GET', '/price-groups', { token: mgr })).s === 403, 'a store manager cannot open price groups');
let list = (await call('GET', '/price-groups', { token: admin })).j;
const app = list.find((g) => g.kind === 'APP');
ok(!!app && app.storeGroup === null, `BROWN APP price group: ${app?.name} (${app?.code}), no store group`);
ok(startGroups.groups.every((g) => g.priceGroup && list.some((x) => x.id === g.priceGroup.id && x.storeGroup?.id === g.id)), 'every store group has its own price group');

// 2. a new price group, given to a new store group
const pg = (await call('POST', '/price-groups', { token: admin, body: { code: `rp${run}`, name: `Roastery Park ${run}` } })).j;
ok(!!pg.id && pg.code === `RP${run}` && pg.kind === 'STORE' && pg.storeGroup === null, `price group ${pg.code} created`);
ok((await call('POST', '/price-groups', { token: admin, body: { code: `X${run}`, name: pg.name } })).s === 409, 'same name again is refused');
const sg = (await call('POST', '/store-groups', { token: admin, body: { code: `RG${run}`, name: `Roastery Park Group ${run}`, priceGroupId: pg.id } })).j;
ok(sg.priceGroupId === pg.id, 'store group created with that price group');
const city = startGroups.groups.find((g) => g.code === 'CITY');
ok((await call('PATCH', `/store-groups/${city.id}`, { token: admin, body: { code: city.code, name: city.name, priceGroupId: pg.id } })).s === 409, 'another store group cannot use the same price group');
ok((await call('PATCH', `/store-groups/${city.id}`, { token: admin, body: { code: city.code, name: city.name, priceGroupId: app.id } })).s === 400, 'BROWN APP cannot be given to a store group');
ok((await call('PATCH', `/price-groups/${app.id}`, { token: admin, body: { code: app.code, name: app.name, storeGroupId: city.id } })).s === 400, '... from the price group side either');
ok((await call('DELETE', `/price-groups/${app.id}`, { token: admin })).s === 400, 'BROWN APP cannot be deleted');

// 3. a price in the price group; PP02 joins the store group and sells at it
const set = await call('PUT', `/store-groups/products/${water.id}`, { token: admin, body: { groups: [{ groupId: pg.id, price: 0.77 }] } });
ok(set.s === 200 && set.j.groups.find((x) => x.groupId === pg.id)?.price === 0.77, 'water $0.77 in the price group');
ok(set.j.groups.some((x) => x.groupId === app.id), 'the product price list shows BROWN APP too');
ok((await call('PUT', `/store-groups/stores/${pp02.id}`, { token: admin, body: { groupId: sg.id } })).s === 200, 'PP02 put in the store group');
ok(near(await tillPrice(), 0.77), `PP02 till price: $${await tillPrice()}`);

// 4. BROWN APP: its own price for every BROWN checkout; the till keeps the walk-in price
await call('PATCH', `/products/${water.id}`, { token: admin, body: { onlineAvailable: true } });
await call('PATCH', `/stores/${pp02.id}`, { token: admin, body: { externalId: `E2E-PG-${run}` } });
const k = (await call('POST', '/api-keys', { token: admin, body: { name: 'E2E price groups', scopes: ['brown:orders'] } })).j;
const quote = async () => (await call('POST', '/brown/quote', { key: k.key, body: { storeCode: 'PP02', serviceType: 'pickup', items: [{ sku: water.sku, quantity: 1 }] } })).j;
ok(near((await quote()).lines?.[0]?.unitPrice, 0.77), 'no BROWN APP price: the checkout uses the store\'s price group');
ok((await call('PUT', `/store-groups/products/${water.id}`, { token: admin, body: { groups: [{ groupId: app.id, price: 1.23 }] } })).s === 200, 'water $1.23 in BROWN APP');
const q = await quote();
ok(near(q.lines?.[0]?.unitPrice, 1.23), `BROWN checkout at PP02: $${q.lines?.[0]?.unitPrice ?? q.message}`);
ok(near(await tillPrice(), 0.77), 'the till still sells at $0.77');
const q1 = (await call('POST', '/brown/quote', { key: k.key, body: { storeCode: 'PP01', serviceType: 'delivery', items: [{ sku: water.sku, quantity: 1 }] } })).j;
ok(near(q1.lines?.[0]?.unitPrice, 1.23) || /not|online/i.test(q1.message ?? ''), `the same BROWN APP price in another store (PP01: ${q1.lines?.[0]?.unitPrice ?? q1.message})`);
await call('PUT', `/store-groups/products/${water.id}`, { token: admin, body: { groups: [{ groupId: app.id, price: null }] } });
ok(near((await quote()).lines?.[0]?.unitPrice, 0.77), 'BROWN APP price removed: back to the store\'s price');

// 5. the price group taken off the store group: PP02 goes to the normal price
ok((await call('PATCH', `/price-groups/${pg.id}`, { token: admin, body: { code: pg.code, name: `${pg.name} renamed`, storeGroupId: null } })).j.storeGroup === null, 'price group renamed and taken off the store group');
ok(near(await tillPrice(), Number(water.sellPrice ?? (await call('GET', `/products/${water.id}`, { token: admin })).j.sellPrice)), `PP02 at the normal price: $${await tillPrice()}`);
ok((await call('PATCH', `/price-groups/${pg.id}`, { token: admin, body: { code: pg.code, name: pg.name, storeGroupId: sg.id } })).j.storeGroup?.id === sg.id, 'given back from the price group page');
ok(near(await tillPrice(), 0.77), 'PP02 at $0.77 again');
const audit = (await call('GET', '/audit?limit=20', { token: admin })).j;
ok(JSON.stringify(audit).includes('PRICE_GROUP_CHANGED'), 'price group changes are in the audit log');

// back to how it was
await call('PUT', `/store-groups/stores/${pp02.id}`, { token: admin, body: { groupId: pp02Group } });
await call('DELETE', `/store-groups/${sg.id}`, { token: admin });
ok((await call('DELETE', `/price-groups/${pg.id}`, { token: admin })).s === 200, 'price group deleted');
await call('DELETE', `/api-keys/${k.id}`, { token: admin });
await call('PATCH', `/stores/${pp02.id}`, { token: admin, body: { externalId: oldOutlet } });
await call('PATCH', `/products/${water.id}`, { token: admin, body: { onlineAvailable: !!water.onlineAvailable } });
ok(near(await tillPrice(), pp02Start), `PP02 back to $${pp02Start}`);
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
