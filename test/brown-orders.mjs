// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: orders from the BROWN App (POST /brown/orders with an API key, scope brown:orders).
// Needs the API on :3000 with seed data (PP01 in café mode, drink CF-001 Americano with Size / Sugar / Extras).
// Gives PP01 a test BROWN outlet id and puts the old one back; the API key and webhook it makes are removed.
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
const stores = (await call('GET', '/stores', { token: admin })).j;
const pp01 = stores.find((s) => s.code === 'PP01');
const oldOutlet = pp01.externalId ?? null;
const outlet = 'E2E' + Date.now();
const run = Date.now().toString(36).toUpperCase();
ok((await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { externalId: outlet } })).s === 200, 'PP01 gets a test BROWN outlet id');

const k = await call('POST', '/api-keys', { token: admin, body: { name: 'E2E BROWN App', scopes: ['brown:orders'] } });
ok(k.s === 201 && !!k.j.key, 'API key with scope brown:orders created');
const key = k.j.key;
const other = await call('POST', '/api-keys', { token: admin, body: { name: 'E2E other', scopes: ['products:read'] } });
const hook = await call('POST', '/webhooks', { token: admin, body: { url: 'https://example.invalid/brown', events: ['order.status'] } });
ok(hook.s === 201, 'webhook for order.status registered');

const order = (no, extra = {}) => ({
  orderNo: no, outletId: outlet, serviceType: 'pickup', total: 0.01, paymentMethod: 'ABA', paymentRef: 'TX123',
  customer: { name: 'Dara', phone: '012 345 678' }, pickupTime: '09:30', note: 'No straw',
  items: [{ sku: 'CF-001', quantity: 2, size: 'Large', options: ['50%', 'Extra shot', 'Rainbow sprinkles'], note: 'hot' }],
  ...extra,
});

// access
ok((await call('POST', '/brown/orders', { key: other.j.key, body: order(`E2E-${run}-X`) })).s === 403, 'a key without brown:orders is refused');
ok((await call('POST', '/brown/orders', { token: cashier, body: order(`E2E-${run}-X`) })).s === 403, 'a cashier login is refused');
ok((await call('POST', '/brown/orders', { key, body: order('bad no!') })).s === 400, 'a bad order number is refused');

// first order: total differs from the POS App price
const before = (await call('GET', '/customers?search=012345678', { token: admin })).j;
const cust = (before.data ?? before)[0];
const no1 = `E2E-${run}-1`;
const a = await call('POST', '/brown/orders', { key, body: order(no1) });
ok(a.s === 200 && a.j.saleId && a.j.store.code === 'PP01', `order ${no1} becomes a sale in PP01 (receipt ${a.j.receiptNo})`);
ok(a.j.status === 'received' && !!a.j.queueNo, `café store: status "received" with queue number ${a.j.queueNo}`);
ok(a.j.priceMatches === false && a.j.warnings.some((w) => /differs from the POS App price/.test(w)), 'a different app total is accepted and flagged');
ok(a.j.warnings.some((w) => /Rainbow sprinkles/.test(w)), 'an option the POS does not know is kept as a note and reported');
ok(a.j.member === true, 'customer phone matches a member');

const sale = (await call('GET', `/sales/${a.j.saleId}`, { token: admin })).j;
const line = sale.items?.[0];
ok(sale.channel === 'BROWN' && sale.orderType === 'PICKUP', 'sale has channel BROWN and order type PICKUP');
ok(sale.payments?.[0]?.method === 'E_WALLET' && /BROWN .*ABA TX123/.test(sale.payments[0].reference ?? ''), 'paid as e-wallet with the BROWN order number and payment reference');
ok(/BROWN App #/.test(sale.note ?? '') && /pickup 09:30/.test(sale.note) && /app total 0\.01/.test(sale.note), 'sale note has the order number, pickup time and the app total');
ok(Number(line?.quantity) === 2, 'line quantity 2');
const mods = JSON.stringify(line?.modifiers ?? line?.options ?? '');
ok(/Large/.test(mods) && /50%/.test(mods) && /Extra shot/.test(mods), 'size Large, 50% sugar and Extra shot are on the line');
ok(/Rainbow sprinkles/.test(line?.note ?? '') && /hot/.test(line?.note ?? ''), 'line note keeps the customer note and the unknown option');
const after = (await call('GET', '/customers?search=012345678', { token: admin })).j;
ok(((after.data ?? after)[0]?.points ?? 0) > (cust?.points ?? 0), 'the member earned points');

// the same order again: same sale
const again = await call('POST', '/brown/orders', { key, body: order(no1) });
ok(again.s === 200 && again.j.repeated === true && again.j.saleId === a.j.saleId, 'sending the same orderNo again returns the same sale');

// a correct total
const no2 = `E2E-${run}-2`;
const b = await call('POST', '/brown/orders', { key, body: order(no2, { total: a.j.total, serviceType: 'delivery', items: order('x').items }) });
ok(b.s === 200 && b.j.priceMatches === true, `matching total: no price warning (${b.j.total})`);
ok((await call('GET', `/sales/${b.j.saleId}`, { token: admin })).j.orderType === 'DELIVERY', 'serviceType delivery → order type DELIVERY');

// status
const g = await call('GET', `/brown/orders/${no1}`, { key });
ok(g.s === 200 && g.j.status === 'received' && g.j.receiptNo === a.j.receiptNo, 'GET status: received');
await call('POST', `/kitchen/orders/${a.j.saleId}/status`, { token: admin, body: { status: 'PREPARING' } });
ok((await call('GET', `/brown/orders/${no1}`, { key })).j.status === 'preparing', 'barista starts it: preparing');
await call('POST', `/kitchen/orders/${a.j.saleId}/status`, { token: admin, body: { status: 'READY' } });
const r = await call('GET', `/brown/orders/${no1}`, { key });
ok(r.j.status === 'ready' && !!r.j.readyAt, 'barista marks it ready: ready');
await call('POST', `/kitchen/orders/${a.j.saleId}/status`, { token: admin, body: { status: 'COMPLETED' } });
ok((await call('GET', `/brown/orders/${no1}`, { key })).j.status === 'collected', 'handed over: collected');
ok((await call('GET', '/brown/orders/NOPE-404', { key })).s === 404, 'unknown order number: 404');

// webhooks queued for BROWN
const d = (await call('GET', `/webhooks/${hook.j.id}/deliveries`, { token: admin })).j;
const evs = (d.data ?? d).filter((x) => x.event === 'order.status').map((x) => x.payload?.data).filter((x) => x?.orderNo === no1);
const states = evs.map((x) => x.status);
ok(['received', 'preparing', 'ready', 'collected'].every((s) => states.includes(s)), `order.status webhooks queued: ${[...new Set(states)].join(', ')}`);

// errors that need a person on the POS side
const bad1 = await call('POST', '/brown/orders', { key, body: order(`E2E-${run}-3`, { items: [{ sku: 'NO-SUCH', quantity: 1 }] }) });
ok(bad1.s === 422 && /NO-SUCH/.test(bad1.j.message), 'unknown BROWN item id: 422 with the id');
const bad2 = await call('POST', '/brown/orders', { key, body: order(`E2E-${run}-4`, { outletId: 'NOT-AN-OUTLET' }) });
ok(bad2.s === 422 && /outlet id/.test(bad2.j.message), 'unknown outlet: 422');
const byCode = await call('POST', '/brown/orders', { key, body: order(`E2E-${run}-5`, { outletId: undefined, storeCode: 'pp01' }) });
ok(byCode.s === 200 && byCode.j.store.code === 'PP01', 'storeCode works instead of outletId');

// clean up
await call('DELETE', `/webhooks/${hook.j.id}`, { token: admin });
await call('DELETE', `/api-keys/${k.j.id}`, { token: admin });
await call('DELETE', `/api-keys/${other.j.id}`, { token: admin });
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { externalId: oldOutlet } });
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
