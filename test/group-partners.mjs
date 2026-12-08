// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: which delivery partners each store group works with, and products a partner does not sell in a group.
//  - store groups list their partners; untick one: the POS catalogue marks it unavailable and checkout refuses its
//    orders in that group's stores (an offline sale is kept)
//  - a product switched off for a partner in a group: the catalogue lists it, checkout refuses it on that partner's
//    orders (walk-in and the other partners still sell it), the product price table and the products filter show it
//  - bulk on / off, the price rules (no prices for a partner the group does not use), new groups and partners
// Needs the API on :3000 with seed data (PP01 is in the City group; GRAB, FOODPANDA, NHAM24).
// Puts everything back at the end and voids its sales.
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
const pp01 = (await call('GET', '/stores', { token: admin })).j.find((s) => s.code === 'PP01');
const bread = (await call('GET', `/products/lookup?code=SKU-0020&storeId=${pp01.id}`, { token: cashier })).j;
const beer = (await call('GET', `/products/lookup?code=SKU-0007&storeId=${pp01.id}`, { token: cashier })).j;
const partners = (await call('GET', '/delivery-partners', { token: admin })).j;
const grab = partners.find((p) => p.code === 'GRAB'), panda = partners.find((p) => p.code === 'FOODPANDA');
let sg = (await call('GET', '/store-groups', { token: admin })).j;
const city = sg.groups.find((g) => g.id === pp01.groupId);
const cityBody = (partnerIds) => ({ code: city.code, name: city.name, note: city.note, partnerIds });
const sold = [];

// 1. every group starts with every partner
ok(city && partners.every((p) => city.partnerIds.includes(p.id)), `${city?.name}: works with ${partners.map((p) => p.code).join(', ')}`);
ok(grab.groups?.some((g) => g.id === city.id), 'the partner list shows the store groups of each partner');

// a partner order at PP01 (the partner pays what is due: ask once, then pay it)
const order = async (partner, product, extra = {}) => {
  const body = { storeId: pp01.id, partnerId: partner.id, partnerOrderNo: `GP${Date.now().toString().slice(-7)}${Math.floor(Math.random() * 90 + 10)}`, items: [{ productId: product.id, quantity: 1 }], payments: [{ method: 'DELIVERY_PARTNER', amount: 0.01 }], ...extra };
  let r = await call('POST', '/sales', { token: cashier, body });
  const due = /amount due ([\d.]+)/.exec(JSON.stringify(r.j))?.[1];
  if (due) r = await call('POST', '/sales', { token: cashier, body: { ...body, payments: [{ method: 'DELIVERY_PARTNER', amount: Number(due) }] } });
  if (r.s < 300) sold.push(r.j.id);
  return r;
};
const msg = (r) => JSON.stringify(r.j.message ?? r.j);
const catalog = async () => (await call('GET', `/products/catalog?storeId=${pp01.id}`, { token: cashier })).j;

// 2. untick foodpanda on the City group
let r = await call('PATCH', `/store-groups/${city.id}`, { token: admin, body: cityBody(partners.filter((p) => p.id !== panda.id).map((p) => p.id)) });
ok(r.s < 300 && !r.j.partnerIds.includes(panda.id), `${city.name}: foodpanda unticked`);
let cat = await catalog();
ok(cat.partners.find((p) => p.id === panda.id)?.available === false && cat.partners.find((p) => p.id === grab.id)?.available === true, 'POS catalogue: foodpanda not available at PP01, Grab available');
r = await order(panda, beer);
ok(r.s === 400 && /does not take FOODPANDA/.test(msg(r)), `foodpanda order at PP01 refused: ${msg(r)}`);
r = await order(panda, beer, { offlineCreatedAt: new Date(Date.now() - 60_000).toISOString(), clientRef: `gp-${Date.now()}` });
ok(r.s < 300, `an offline foodpanda sale (made before the change) is kept${r.s < 300 ? '' : `: ${msg(r)}`}`);
r = await order(grab, beer);
ok(r.s < 300, `Grab order at PP01 still fine${r.s < 300 ? '' : `: ${msg(r)}`}`);
ok((await call('PUT', `/delivery-partners/products/${bread.id}`, { token: admin, body: { rows: [{ partnerId: panda.id, groupId: city.id, price: 9 }] } })).s === 400, 'no foodpanda prices in a group that does not use it');
ok((await call('POST', '/products/bulk-price/preview', { token: admin, body: { scope: 'PARTNER', partnerId: panda.id, groupId: city.id, productIds: [bread.id], change: { type: 'PERCENT', value: 10 } } })).s === 400, 'no bulk foodpanda prices in that group either');

// 3. Bread Loaf not sold on Grab in the City group
const PP = `/delivery-partners/products/${bread.id}`;
r = await call('PUT', PP, { token: admin, body: { rows: [{ partnerId: grab.id, groupId: city.id, sold: false }] } });
ok(r.s < 300 && r.j.unlisted?.some((u) => u.partnerId === grab.id && u.groupId === city.id), 'product price table: Bread Loaf switched off for Grab in City');
ok(r.j.groupPartners?.[city.id] && !r.j.groupPartners[city.id].includes(panda.id), 'price table knows each group\'s partners');
cat = await catalog();
ok(cat.products.find((p) => p.id === bread.id)?.partnerUnlisted?.includes(grab.id), 'POS catalogue: Bread Loaf lists Grab as not sold');
r = await order(grab, bread);
ok(r.s === 400 && /Not sold on this delivery partner: Bread Loaf/.test(msg(r)), `Grab order with Bread Loaf refused: ${msg(r)}`);
r = await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, orderType: 'TAKEAWAY', items: [{ productId: bread.id, quantity: 1 }], payments: [{ method: 'CASH', amount: 50 }] } });
if (r.s < 300) sold.push(r.j.id);
ok(r.s < 300, `walk-in still sells Bread Loaf${r.s < 300 ? '' : ` (${msg(r)})`}`);
const list = (await call('GET', `/products?notOnPartnerId=${grab.id}&limit=100`, { token: admin })).j;
ok(list.data?.some((p) => p.id === bread.id) && list.data.every((p) => p.partnerUnlisted.some((u) => u.partnerId === grab.id)), `products filter "not on Grab": ${list.data?.map((p) => p.name).join(', ')}`);

// 4. bulk: beer off for Grab in every group, then on again
r = await call('PUT', '/delivery-partners/items', { token: admin, body: { partnerId: grab.id, productIds: [beer.id], sold: false } });
ok(r.s < 300 && r.j.changed === 1 && r.j.groups.length >= 2, `bulk: beer not sold on Grab in ${r.j.groups?.join(', ')}`);
r = await order(grab, beer);
ok(r.s === 400, 'Grab order with beer refused');
r = await call('PUT', '/delivery-partners/items', { token: admin, body: { partnerId: grab.id, groupId: city.id, productIds: [beer.id, bread.id], sold: true } });
ok(r.s < 300 && r.j.changed === 2 && r.j.groups.join() === city.code, `bulk in ${city.code} only: beer and Bread Loaf sold again`);
r = await order(grab, bread);
ok(r.s < 300, `Grab order with Bread Loaf fine again${r.s < 300 ? '' : `: ${msg(r)}`}`);
ok((await call('PUT', '/delivery-partners/items', { token: admin, body: { partnerId: panda.id, groupId: city.id, productIds: [beer.id], sold: false } })).s === 400, `bulk refused for a group that does not use the partner`);
ok((await call('PUT', '/delivery-partners/items', { token: cashier, body: { partnerId: grab.id, productIds: [beer.id], sold: false } })).s === 403, 'a cashier cannot change it');

// 5. a new group starts with every partner; a new partner with every group
const code = `T${Date.now().toString().slice(-6)}`;
const ng = await call('POST', '/store-groups', { token: admin, body: { code, name: `Test group ${code}` } });
ok(ng.s < 300 && ng.j.partnerIds?.length === partners.length, 'a new store group works with every partner');
const np = await call('POST', '/delivery-partners', { token: admin, body: { code: `P${code}`, name: `Partner ${code}`, groupIds: [city.id] } });
const np2 = (await call('GET', '/delivery-partners', { token: admin })).j.find((p) => p.code === `P${code}`);
ok(np.s < 300 && np2?.groups.map((g) => g.id).join() === city.id, 'a new partner can start with some groups only');
await call('DELETE', `/delivery-partners/${np2?.id}`, { token: admin });
await call('DELETE', `/store-groups/${ng.j.id}`, { token: admin });

// 6. back as before: every partner on City; beer and Bread Loaf sold on Grab in every group
r = await call('PUT', '/delivery-partners/items', { token: admin, body: { partnerId: grab.id, productIds: [beer.id, bread.id], sold: true } });
ok(r.s < 300 && r.j.changed === 1, `bulk in every group: beer sold again on Grab in ${r.j.groups?.filter((g) => g !== city.code).join(', ')}`);
r = await call('PATCH', `/store-groups/${city.id}`, { token: admin, body: cityBody(partners.map((p) => p.id)) });
ok(r.s < 300 && r.j.partnerIds.length === partners.length, `${city.name}: every partner again`);
cat = await catalog();
ok(cat.partners.every((p) => p.available), 'every partner available again at PP01');
const audit = (await call('GET', '/audit?limit=20', { token: admin })).j;
const actions = (audit.data ?? audit).map((a) => a.action);
ok(actions.includes('PARTNER_ITEMS_CHANGED') && actions.includes('STORE_GROUP_CHANGED'), 'audit log records the changes');

for (const id of sold) await call('POST', `/sales/${id}/void`, { token: admin, body: { reason: 'group partners test' } });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
