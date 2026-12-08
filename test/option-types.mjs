// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: drink option types. SIZE (the drink's size), MODIFIER (how it is made, never a price: sugar, ice) and
// ADDON (extras with a price: milk, extra shot). The rules when saving a group, the price at the till, the sale's
// snapshot and the options report.
// Needs the API on :3000 with seed data (PP01 sells the café drinks). Cleans up the groups and the sale it adds.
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

// 1. the seeded groups have their type
const all = (await call('GET', '/modifiers', { token: cashier })).j.filter((g) => g.isActive);
const byName = (n) => all.find((g) => g.name === n);
ok(byName('Size')?.type === 'SIZE', 'Size is the size group');
ok(byName('Sugar')?.type === 'MODIFIER' && byName('Ice')?.type === 'MODIFIER', 'Sugar and Ice are modifiers (no price)');
ok(byName('Milk')?.type === 'ADDON' && byName('Extras')?.type === 'ADDON', 'Milk and Extras are add-ons (with a price)');

// 2. the rules when saving a group
const tag = Date.now().toString().slice(-5);
const priced = await call('POST', '/modifiers', { token: admin, body: { name: `Temp ${tag}`, type: 'MODIFIER', minSelect: 0, maxSelect: 1, options: [{ name: 'Hot', priceDelta: 0 }, { name: 'Extra hot', priceDelta: 0.2 }] } });
ok(priced.s === 400 && /no price/.test(priced.j.message), 'a modifier with a price is refused' + (priced.s === 400 ? `: "${priced.j.message}"` : ` (${priced.s})`));
const mod = await call('POST', '/modifiers', { token: admin, body: { name: `Temp ${tag}`, minSelect: 0, maxSelect: 1, options: [{ name: 'Hot', priceDelta: 0 }, { name: 'Warm', priceDelta: 0 }] } });
ok(mod.s < 300 && mod.j.type === 'MODIFIER', 'a new group without prices and without a type is a modifier');
const add = await call('POST', '/modifiers', { token: admin, body: { name: `Topping ${tag}`, minSelect: 0, maxSelect: 3, options: [{ name: 'Pearls', priceDelta: 0.4 }] } });
ok(add.s < 300 && add.j.type === 'ADDON', 'a new group with a price and without a type is an add-on');
const size2 = await call('POST', '/modifiers', { token: admin, body: { name: `Cup ${tag}`, type: 'SIZE', minSelect: 1, maxSelect: 1, options: [{ name: 'S', priceDelta: 0 }] } });
ok(size2.s === 400 && /size group/.test(size2.j.message), 'a second size group is refused');
const milk = byName('Milk');
const toMod = await call('PUT', `/modifiers/${milk.id}`, { token: admin, body: { name: milk.name, type: 'MODIFIER', minSelect: milk.minSelect, maxSelect: milk.maxSelect, options: milk.options.map((o) => ({ id: o.id, name: o.name, priceDelta: Number(o.priceDelta), isDefault: o.isDefault })) } });
ok(toMod.s === 400, 'Milk (oat milk has a price) cannot become a modifier');
const keep = await call('PUT', `/modifiers/${add.j.id}`, { token: admin, body: { name: add.j.name, minSelect: 0, maxSelect: 3, options: [{ id: add.j.options[0].id, name: 'Pearls', priceDelta: 0 }] } });
ok(keep.s < 300 && keep.j.type === 'ADDON', 'editing without a type keeps the type (still an add-on, even at $0)');
ok((await call('POST', '/modifiers', { token: cashier, body: { name: `X ${tag}`, type: 'ADDON', minSelect: 0, maxSelect: 1, options: [{ name: 'x', priceDelta: 1 }] } })).s === 403, 'a cashier cannot add option groups');

// 3. at the till: a modifier is free, an add-on is charged; the sale keeps each option's type
const latte = (await call('GET', `/products/lookup?code=CF-003&storeId=${pp01.id}`, { token: cashier })).j;
const opt = (g, n) => byName(g).options.find((o) => o.name === n);
const pick = [opt('Size', 'Medium'), opt('Sugar', '50%'), opt('Ice', 'Less ice'), opt('Milk', 'Oat milk'), opt('Extras', 'Extra shot')];
ok(pick.every(Boolean), `Iced Latte with ${pick.map((o) => o?.name).join(', ')}`);
const sale = await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, orderType: 'TAKEAWAY', items: [{ productId: latte.id, quantity: 1, modifiers: pick.map((o) => o.id) }], payments: [{ method: 'CASH', amount: 20 }] } });
ok(sale.s < 300, 'sale rung up' + (sale.s < 300 ? '' : `: ${sale.s} ${JSON.stringify(sale.j).slice(0, 200)}`));
const line = sale.j.items?.[0];
const snap = line?.modifiers ?? [];
const t = (n) => snap.find((m) => m.option === n);
ok(t('50%')?.type === 'MODIFIER' && Number(t('50%').price) === 0 && t('Less ice')?.type === 'MODIFIER' && Number(t('Less ice').price) === 0, 'sugar and ice: modifiers, $0');
ok(t('Oat milk')?.type === 'ADDON' && Number(t('Oat milk').price) > 0 && t('Extra shot')?.type === 'ADDON' && Number(t('Extra shot').price) > 0, `oat milk +${t('Oat milk')?.price}, extra shot +${t('Extra shot')?.price}: add-ons, charged`);
ok(t('Medium')?.type === 'SIZE', `size Medium +${t('Medium')?.price}`);
const extra = snap.reduce((s, m) => s + Number(m.price), 0);
ok(Math.abs(Number(line?.unitPrice) - (Number(latte.price) + extra)) < 0.005, `unit price ${line?.unitPrice} = ${latte.price} + options ${extra.toFixed(2)}`);

// 4. the options report: each group's type, sizes first, add-ons total
const today = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
const rep = (await call('GET', `/reports/options?storeId=${pp01.id}&from=${today}&to=${today}`, { token: admin })).j;
const types = rep.data?.map((g) => g.type) ?? [];
ok(rep.data?.find((g) => g.group === 'Milk')?.type === 'ADDON' && rep.data?.find((g) => g.group === 'Sugar')?.type === 'MODIFIER', 'report: each group has its type');
ok(types.indexOf('SIZE') === 0 && types.lastIndexOf('MODIFIER') < types.indexOf('ADDON'), `report order: ${[...new Set(types)].join(' → ')}`);
ok(rep.addons?.quantity >= 2 && rep.addons?.extra > 0, `report: ${rep.addons?.quantity} add-ons sold, $${rep.addons?.extra} charged`);
ok(rep.data?.find((g) => g.group === 'Sugar')?.extra === 0, 'report: no extra charged for sugar');

// clean up
if (sale.s < 300) await call('POST', `/sales/${sale.j.id}/void`, { token: admin, body: { reason: 'option types test' } });
for (const g of [mod.j, add.j]) if (g?.id) await call('DELETE', `/modifiers/${g.id}`, { token: admin });

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
