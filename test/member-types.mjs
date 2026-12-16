// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: member types (STAFF, GSTAFF, ISI, GISI, …) and deals limited to them.
//  - the four types exist; super admin adds one; cashiers cannot set a member's type, managers can; import by phone / card
//  - a promotion for STAFF only applies to a STAFF member's sale; a coupon and a free voucher batch for ISI refuse others
//  - BROWN can send the type: the quote uses it, the order saves it on the member
// Needs the API on :3000 with seed data (PP01, SKU-0001 water, CF-001). Everything it makes is removed or switched off.
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, key, body } = {}) {
  const r = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...(key && { 'X-API-Key': key }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'Password@123' } })).j.accessToken;
const admin = await login('admin@pos.local');
const cashier = await login('cashier1@pos.local');
const manager = await login('manager.pp@pos.local');
const run = Date.now().toString(36).toUpperCase();
const pp01 = (await call('GET', '/stores', { token: admin })).j.find((s) => s.code === 'PP01');
const water = (await call('GET', `/products/lookup?code=SKU-0001&storeId=${pp01.id}`, { token: admin })).j;
await call('POST', '/inventory/adjustments', { token: manager, body: { storeId: pp01.id, type: 'PURCHASE', items: [{ productId: water.id, quantity: 40 }], note: 'member types test' } });

// the list
const types = (await call('GET', '/customer-types', { token: cashier })).j;
const T = Object.fromEntries(types.map((t) => [t.code, t]));
ok(['STAFF', 'GSTAFF', 'ISI', 'GISI'].every((c) => T[c]), `the four member types exist (${types.map((t) => t.code).join(', ')})`);
ok((await call('POST', '/customer-types', { token: cashier, body: { code: 'X' + run.slice(-5), name: 'x' } })).s === 403, 'a cashier cannot add a member type');
const extra = await call('POST', '/customer-types', { token: admin, body: { code: 'vip' + run.slice(-5), name: 'VIP test' } });
ok(extra.s === 201 && extra.j.code === ('VIP' + run.slice(-5)), `super admin adds a type (code saved in capitals: ${extra.j.code})`);
ok((await call('POST', '/customer-types', { token: admin, body: { code: extra.j.code, name: 'again' } })).s === 409, 'the same code twice is refused');

// members get a type
const phone = '097' + String(Date.now()).slice(-7);
const m1 = (await call('POST', '/customers', { token: admin, body: { name: 'E2E Staff ' + run, phone } })).j;
const m2 = (await call('POST', '/customers', { token: admin, body: { name: 'E2E Other ' + run } })).j;
ok((await call('PATCH', `/customers/${m1.id}`, { token: cashier, body: { typeId: T.STAFF.id } })).s === 403, 'a cashier cannot set the member type');
ok((await call('POST', '/customers', { token: cashier, body: { name: 'E2E x', typeId: T.STAFF.id } })).s === 403, 'a cashier cannot register a member with a type');
const set = await call('PATCH', `/customers/${m1.id}`, { token: manager, body: { typeId: T.STAFF.id } });
ok(set.s === 200 && set.j.type?.code === 'STAFF', 'a store manager sets the type: STAFF');
ok((await call('GET', `/customers/lookup?code=${phone}`, { token: cashier })).j.type?.code === 'STAFF', 'the POS lookup shows the type');
const imp = await call('POST', '/customer-types/import', { token: manager, body: { rows: [
  { member: m2.code, type: 'isi' }, { member: phone, type: 'STAFF' }, { member: '0000000', type: 'STAFF' }, { member: m2.code, type: 'NOPE' },
] } });
ok(imp.s === 201 && imp.j.updated === 1 && imp.j.unchanged === 1 && imp.j.notFound.length === 1 && imp.j.unknownType.length === 1, `import: ${JSON.stringify(imp.j)}`);
ok((await call('GET', `/customers/${m2.id}`, { token: admin })).j.type?.code === 'ISI', 'import set the card-number member to ISI');
const staffList = (await call('GET', `/customers?typeId=${T.STAFF.id}&limit=200`, { token: admin })).j;
ok((staffList.data ?? staffList).some((c) => c.id === m1.id) && !(staffList.data ?? staffList).some((c) => c.id === m2.id), 'Customers can be filtered by type');

// promotion for STAFF only
const promo = (await call('POST', '/promotions', { token: admin, body: { name: `E2E STAFF 50% ${run}`, type: 'PERCENT_OFF', value: 50, productIds: [water.id], storeIds: [pp01.id], customerTypeIds: [T.STAFF.id] } })).j;
ok(Array.isArray(promo.customerTypeIds) && promo.customerTypeIds[0] === T.STAFF.id, 'a promotion can be limited to STAFF');
const sale = (customerId) => call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, clientRef: crypto.randomUUID(), customerId, items: [{ productId: water.id, quantity: 4 }], payments: [{ method: 'CASH', amount: 50 }] } });
const plain = await sale(undefined);
const other = await sale(m2.id);
const staff = await sale(m1.id);
ok(plain.s === 201 && other.s === 201 && staff.s === 201, 'three sales made');
const promoOn = (s) => (s.j.items ?? []).some((l) => l.promotionId === promo.id);
ok(!promoOn(plain) && !promoOn(other) && Number(other.j.total) === Number(plain.j.total), `no member or an ISI member: no STAFF promotion (${plain.j.total})`);
ok(promoOn(staff) && Number(staff.j.total) < Number(plain.j.total), `a STAFF member gets it (${plain.j.total} → ${staff.j.total})`);
ok((await call('DELETE', `/customer-types/${T.STAFF.id}`, { token: admin })).s === 400, 'a type in use cannot be deleted');

// coupon for ISI only
const cc = 'ISI' + run.slice(-6);
const camp = await call('POST', '/coupons', { token: admin, body: { name: `E2E ISI $1 ${run}`, type: 'AMOUNT', value: 1, sharedCode: cc, customerTypeIds: [T.ISI.id] } });
ok(camp.s === 201, 'a coupon campaign limited to ISI');
const cs = (customerId) => call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, clientRef: crypto.randomUUID(), customerId, couponCode: cc, items: [{ productId: water.id, quantity: 4 }], payments: [{ method: 'CASH', amount: 50 }] } });
const c0 = await cs(undefined);
ok(c0.s === 400 && /only for ISI members: add the member/.test(c0.j.message), `no member: "${c0.j.message}"`);
const c1 = await cs(m1.id);
ok(c1.s === 400 && /only for ISI members/.test(c1.j.message), 'a STAFF member is refused');
const c2 = await cs(m2.id);
if (c2.s !== 201) console.log('coupon:', c2.s, JSON.stringify(c2.j).slice(0, 300));
ok(c2.s === 201 && Number(c2.j.couponDiscount ?? c2.j.coupon?.discount ?? 1) > 0, 'an ISI member uses it');
const chk = await call('GET', `/coupons/check?code=${cc}&storeId=${pp01.id}&customerId=${m1.id}`, { token: cashier });
ok(chk.s === 400, 'the POS coupon check also refuses a STAFF member');

// free voucher batch for ISI only
const vb = (await call('POST', '/vouchers/batches', { token: admin, body: { name: `E2E ISI voucher ${run}`, value: 5, count: 1, sold: false, customerTypeIds: [T.ISI.id] } })).j;
const vcode = vb.codes[0].code;
ok((await call('GET', `/vouchers/lookup?code=${vcode}`, { token: cashier })).j.batch?.customerTypeIds?.[0] === T.ISI.id, 'the voucher shows its member types');
const vs = (customerId, amount) => call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, clientRef: crypto.randomUUID(), customerId, items: [{ productId: water.id, quantity: 4 }], payments: [{ method: 'VOUCHER', amount, reference: vcode }] } });
const v0 = await vs(m1.id, Number(staff.j.total));
ok(v0.s === 400 && /only for ISI members/.test(v0.j.message), 'a STAFF member cannot spend an ISI voucher');
ok((await call('GET', `/vouchers/lookup?code=${vcode}`, { token: cashier })).j.balance === '5', 'the voucher keeps its balance');
const v1 = await vs(m2.id, Number(other.j.total));
ok(v1.s === 201, `an ISI member spends it${v1.s !== 201 ? ': ' + v1.j.message : ''}`);

// BROWN sends the type
const outlet = 'E2EMT' + run;
const oldOutlet = pp01.externalId ?? null;
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { externalId: outlet } });
const k = (await call('POST', '/api-keys', { token: admin, body: { name: 'E2E member types', scopes: ['brown:orders'] } })).j;
const cf = (await call('GET', '/products?search=CF-001', { token: admin })).j;
const cf001 = (cf.data ?? cf).find((x) => x.sku === 'CF-001');
const bp = (await call('POST', '/promotions', { token: admin, body: { name: `E2E GSTAFF app ${run}`, type: 'PERCENT_OFF', value: 30, productIds: [cf001.id], storeIds: [pp01.id], onTill: false, onBrown: true, customerTypeIds: [T.GSTAFF.id] } })).j;
const qb = (customer) => ({ outletId: outlet, serviceType: 'pickup', items: [{ sku: 'CF-001', quantity: 1, size: 'Large', options: ['50%'] }], ...(customer && { customer }) });
const q0 = await call('POST', '/brown/quote', { key: k.key, body: qb() });
const q1 = await call('POST', '/brown/quote', { key: k.key, body: qb({ type: 'GSTAFF' }) });
if (q1.s !== 200) console.log('quote:', q1.s, JSON.stringify(q1.j));
ok(q0.s === 200 && q1.s === 200 && q1.j.memberType === 'GSTAFF' && q1.j.total < q0.j.total, `BROWN quote with type GSTAFF gets the GSTAFF promotion (${q0.j.total} → ${q1.j.total})`);
const q2 = await call('POST', '/brown/quote', { key: k.key, body: qb({ type: 'NOPE' }) });
ok(q2.s === 200 && q2.j.total === q0.j.total && q2.j.warnings.some((w) => /NOPE/.test(w)), 'an unknown type is ignored with a warning');
const q3 = await call('POST', '/brown/quote', { key: k.key, body: qb({ phone }) });
ok(q3.j.member === true && q3.j.memberType === 'STAFF' && q3.j.total === q0.j.total, 'a member found by phone is priced as their own type (STAFF: no GSTAFF deal)');
const qo = await call('POST', '/brown/quote', { key: k.key, body: qb({ name: 'E2E', phone, type: 'GSTAFF' }) });
const ord = await call('POST', '/brown/orders', { key: k.key, body: { ...qb({ name: 'E2E', phone, type: 'GSTAFF' }), orderNo: qo.j.orderNo, total: qo.j.total } });
ok(ord.s === 200 && ord.j.priceMatches === true && ord.j.memberType === 'GSTAFF', 'an order with type GSTAFF is charged the GSTAFF price');
ok((await call('GET', `/customers/${m1.id}`, { token: admin })).j.type?.code === 'GSTAFF', 'BROWN\'s type is saved on the member');

// clean up
for (const id of [promo.id, bp.id]) await call('DELETE', `/promotions/${id}`, { token: admin });
await call('PATCH', `/coupons/${camp.j.id}`, { token: admin, body: { isActive: false } });
await call('DELETE', `/api-keys/${k.id}`, { token: admin });
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { externalId: oldOutlet } });
await call('PATCH', `/customers/${m1.id}`, { token: admin, body: { typeId: null, isActive: false } });
await call('PATCH', `/customers/${m2.id}`, { token: admin, body: { typeId: null, isActive: false } });
ok((await call('DELETE', `/customer-types/${extra.j.id}`, { token: admin })).s === 200, 'an unused type can be deleted');
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
