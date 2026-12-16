// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: prices per sale type. In a store group, a product (and its sizes and add-ons) can have its own price for
// dine-in, take-away and app orders; without one, the walk-in price. Checks the admin API, the price at checkout for
// each sale type, the app menu and quote, delivery partner orders (partner price, not the sale type's), the POS
// catalogue and the rules when saving.
// Needs the API on :3000 with seed data (PP01 is in the City group, has a kitchen and takes online orders).
// Puts the Iced Latte's sale type prices back to none at the end and voids its sales.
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
const latte = (await call('GET', `/products/lookup?code=CF-003&storeId=${pp01.id}`, { token: cashier })).j;
const groups = (await call('GET', '/modifiers', { token: cashier })).j.filter((g) => g.isActive);
const opt = (g, n) => groups.find((x) => x.name === g).options.find((o) => o.name === n);
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const PATH = `/sale-type-prices/products/${latte.id}`;

// 1. the admin view: every group, its walk-in prices, sizes and add-ons (no modifiers)
let view = (await call('GET', PATH, { token: admin })).j;
const city = view.groups?.find((g) => g.groupId === pp01.groupId);
ok(view.saleTypes?.map((t) => t.id).join() === 'DINE_IN,TAKEAWAY', `sale types: ${view.saleTypes?.map((t) => t.name).join(', ')}`);
ok(view.app?.name && view.app.walkIn && near(view.app.walkIn.price, latte.sellPrice ?? view.app.walkIn.price), `app prices: the ${view.app?.name} price group, one row for every store`);
ok(city && near(city.walkIn.price, latte.price), `${city?.name}: walk-in price $${city?.walkIn.price}`);
ok(view.sizes?.length >= 2 && view.addons?.map((g) => g.name).join() === 'Milk,Extras', `sizes ${view.sizes?.map((s) => s.name).join('/')}, add-ons ${view.addons?.map((g) => g.name).join(', ')} (no sugar or ice)`);
const large = view.sizes.find((s) => s.name === 'Large'), small = view.sizes[0];
const oat = opt('Milk', 'Oat milk'), shot = opt('Extras', 'Extra shot');
const wLarge = city.walkIn.sizes[large.id], wOat = city.walkIn.addons[oat.id], wShot = city.walkIn.addons[shot.id];
ok(wLarge > latte.price && wOat > 0, `walk-in: Large $${wLarge}, oat milk +${wOat}, extra shot +${wShot}`);

// 2. set prices: take-away Large 10 cents less; BROWN APP every size 10 cents more than City's walk-in and oat milk +0.80
const appSizes = view.sizes.map((s) => ({ optionId: s.id, price: city.walkIn.sizes[s.id] === null ? null : +(city.walkIn.sizes[s.id] + 0.1).toFixed(2) }));
const put = await call('PUT', PATH, { token: admin, body: { rows: [
  { saleType: 'TAKEAWAY', groupId: city.groupId, sizes: [{ optionId: large.id, price: +(wLarge - 0.1).toFixed(2) }] },
  { saleType: 'APP', sizes: appSizes, addons: [{ optionId: oat.id, price: 0.8 }] },
] } });
ok(put.s < 300, 'saved' + (put.s < 300 ? '' : `: ${put.s} ${JSON.stringify(put.j).slice(0, 200)}`));
view = put.j;
const c2 = view.groups.find((g) => g.groupId === city.groupId);
const app = view.app.row;
ok(c2.rows.DINE_IN === null, 'dine-in: none (walk-in prices)');
ok(near(c2.rows.TAKEAWAY?.sizes?.[large.id], wLarge - 0.1) && near(c2.rows.TAKEAWAY?.sizes?.[small.id], city.walkIn.sizes[small.id]), `take-away: Large $${c2.rows.TAKEAWAY?.sizes?.[large.id]}, the other sizes keep the walk-in price`);
ok(near(app?.sizes?.[large.id], wLarge + 0.1) && near(app?.addons?.[oat.id], 0.8), `BROWN APP: Large $${app?.sizes?.[large.id]}, oat milk +${app?.addons?.[oat.id]}`);
ok(app?.addons?.[shot.id] === undefined, 'BROWN APP: Extras not set (the store\'s walk-in prices)');
ok(c2.rows.APP === undefined, 'no App row per store group any more');
const pgs = (await call('GET', '/price-groups', { token: admin })).j;
ok(pgs.find((g) => g.kind === 'APP')?.priceCount >= 1, 'the prices are in the BROWN APP price group');
const other = view.groups.find((g) => g.groupId !== city.groupId);
ok(!other || Object.values(other.rows).every((r) => r === null), `${other?.name ?? 'other group'}: unchanged`);

// 3. at the till: each sale type its own price
const sale = async (orderType, extra = {}) => call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, orderType, items: [{ productId: latte.id, quantity: 1, modifiers: [large.id, opt('Sugar', '50%').id, opt('Ice', 'Less ice').id, oat.id, shot.id] }], payments: [{ method: 'CASH', amount: 50 }], ...extra } });
const sold = [];
const unit = (r) => { if (r.s < 300) sold.push(r.j.id); return Number(r.j.items?.[0]?.unitPrice); };
const walkInLine = wLarge + wOat + wShot;
const tw = await sale('TAKEAWAY');
ok(near(unit(tw), walkInLine - 0.1), `take-away: $${unit(tw)} = Large $${(wLarge - 0.1).toFixed(2)} + oat milk ${wOat} + extra shot ${wShot}`);
const di = await sale('DINE_IN');
ok(near(unit(di), walkInLine), `dine-in: $${unit(di)} (walk-in prices)`);
const snap = tw.j.items?.[0]?.modifiers ?? [];
ok(near(snap.find((m) => m.option === 'Large')?.price, wLarge - 0.1 - Number((await call('GET', PATH, { token: admin })).j.groups.find((g) => g.groupId === city.groupId).rows.TAKEAWAY.price)), 'take-away receipt: Large priced from the take-away base');

// 4. the app: menu and quote at the app price
const menu = (await call('GET', '/public/stores/PP01/menu')).j;
const m = menu.products?.find((p) => p.id === latte.id);
ok(m && near(m.price, app.price), `app menu: Iced Latte from $${m?.price}`);
const mOat = m?.optionPrices?.find((o) => o.optionId === oat.id);
ok(near(mOat?.price, 0.8), `app menu: oat milk +${mOat?.price}`);
const q = (await call('POST', '/public/stores/PP01/quote', { body: { items: [{ productId: latte.id, quantity: 1, modifiers: [large.id, opt('Sugar', '50%').id, opt('Ice', 'Less ice').id, oat.id, shot.id] }] } })).j;
ok(near(q.lines?.[0]?.unitPrice, wLarge + 0.1 + 0.8 + wShot), `app quote: $${q.lines?.[0]?.unitPrice} = Large $${(wLarge + 0.1).toFixed(2)} + oat milk 0.80 + extra shot ${wShot}`);

// 5. a delivery partner order keeps the partner's price (or walk-in), never the sale type's
const partner = (await call('GET', '/delivery-partners', { token: admin })).j.find((p) => p.isActive);
if (partner) {
  // the partner's Large in this group (its own price, else the walk-in one) + the walk-in add-ons
  const pp = (await call('GET', `/delivery-partners/products/${latte.id}`, { token: admin })).j.rows?.find((r) => r.partnerId === partner.id && r.groupId === city.groupId);
  const pLarge = pp?.sizes?.[large.id] ?? (pp?.price != null ? pp.price + (wLarge - city.walkIn.price) : wLarge);
  const expect = +(pLarge + wOat + wShot).toFixed(2);
  // the partner pays the amount due (with tax): ask once, then pay it
  const order = { partnerId: partner.id, partnerOrderNo: `ST${Date.now().toString().slice(-6)}` };
  let pr = await sale(undefined, { ...order, payments: [{ method: 'DELIVERY_PARTNER', amount: 0.01 }] });
  const due = Number(/amount due ([\d.]+)/.exec(pr.j?.message ?? '')?.[1]);
  pr = await sale(undefined, { ...order, payments: [{ method: 'DELIVERY_PARTNER', amount: due }] });
  ok(pr.s < 300 && near(unit(pr), expect), `${partner.code} order: $${unit(pr)} = the partner's price (not take-away or app)` + (pr.s < 300 ? '' : ` ${pr.s} ${JSON.stringify(pr.j).slice(0, 160)}`));
}

// 6. the POS catalogue carries the sale type prices
const cat = (await call('GET', `/products/catalog?storeId=${pp01.id}`, { token: cashier })).j;
const ci = cat.products?.find((p) => p.id === latte.id);
ok(ci?.saleTypePrices?.map((x) => x.saleType).sort().join() === 'TAKEAWAY', `catalogue: ${ci?.saleTypePrices?.map((x) => `${x.saleType} $${x.price} (${x.optionPrices.length} option rows)`).join(', ')}`);

// 7. the rules
ok((await call('PUT', PATH, { token: admin, body: { rows: [{ saleType: 'DINE_IN', groupId: city.groupId, addons: [{ optionId: opt('Sugar', '50%').id, price: 0.2 }] }] } })).s === 400, 'a modifier (sugar) cannot get a sale type price');
ok((await call('PUT', PATH, { token: admin, body: { rows: [{ saleType: 'DINE_IN', groupId: city.groupId, price: 3 }] } })).s === 400, 'a sized drink needs a price per size');
ok((await call('PUT', PATH, { token: admin, body: { rows: [{ saleType: 'RETAIL', groupId: city.groupId, sizes: [] }] } })).s === 400, 'unknown sale type refused');
ok((await call('PUT', PATH, { token: cashier, body: { rows: [] } })).s === 403, 'a cashier cannot change prices');
ok((await call('GET', PATH, { token: cashier })).s === 403, 'a cashier cannot see the price table');

// 8. back to the walk-in prices
const clear = await call('PUT', PATH, { token: admin, body: { rows: ['TAKEAWAY', 'APP'].map((t) => ({ saleType: t, ...(t !== 'APP' && { groupId: city.groupId }), sizes: view.sizes.map((s) => ({ optionId: s.id, price: null })), addons: [{ optionId: oat.id, price: null }] })) } });
ok(clear.s < 300 && Object.values(clear.j.groups.find((g) => g.groupId === city.groupId).rows).every((r) => r === null) && clear.j.app.row === null, 'empty boxes: back to the walk-in prices');
const tw2 = await sale('TAKEAWAY');
ok(near(unit(tw2), walkInLine), `take-away again at the walk-in price: $${unit(tw2)}`);

for (const id of sold) await call('POST', `/sales/${id}/void`, { token: admin, body: { reason: 'sale type prices test' } });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
