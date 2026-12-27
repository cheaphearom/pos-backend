// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: the BROWN App calls (API key, scope brown:orders): checkout quote, orders, status in and out,
// and promotions marked "Sold on: BROWN App".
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
// The app's flow: checkout (POS gives the orderNo) then the paid order with that orderNo and the checkout total
const cartOnly = ({ orderNo, total, paymentMethod, paymentRef, pickupTime, note, ...cart }) => cart;
async function place(body, { total } = {}) {
  const q = await call('POST', '/brown/quote', { key, body: cartOnly(body) });
  if (q.s !== 200) return q;
  const o = await call('POST', '/brown/orders', { key, body: { ...body, orderNo: q.j.orderNo, total: total ?? q.j.total } });
  return Object.assign(o, { no: q.j.orderNo, q });
}

// access
ok((await call('POST', '/brown/orders', { key: other.j.key, body: order(`E2E-${run}-X`) })).s === 403, 'a key without brown:orders is refused');
ok((await call('POST', '/brown/orders', { token: cashier, body: order(`E2E-${run}-X`) })).s === 403, 'a cashier login is refused');
ok((await call('POST', '/brown/orders', { key, body: order('bad no!') })).s === 400, 'a bad order number is refused');

// first order: checkout, then the paid order
const before = (await call('GET', '/customers?search=012345678', { token: admin })).j;
const cust = (before.data ?? before)[0];
const a = await place(order());
const no1 = a.no;
const mins = (new Date(a.q.j.expiresAt).getTime() - Date.now()) / 60000;
ok(/^BRN-\d{6}-[A-HJ-NP-Z2-9]{6}$/.test(no1 ?? '') && mins > 28 && mins <= 30.1, `checkout gives a POS orderNo ${no1}, valid 30 minutes`);
ok(a.s === 200 && a.j.saleId && a.j.store.code === 'PP01', `order ${no1} becomes a sale in PP01 (receipt ${a.j.receiptNo})`);
ok(a.j.status === 'received' && !!a.j.queueNo, `café store: status "received" with queue number ${a.j.queueNo}`);
ok(a.j.priceMatches === true && Math.abs(a.j.checkoutTotal - a.q.j.total) < 0.005 && Math.abs(a.j.total - a.q.j.total) < 0.005, 'the order is charged the checkout total');
ok(a.j.warnings.some((w) => /Rainbow sprinkles/.test(w)), 'an option the POS does not know is kept as a note and reported');
ok(a.j.member === true, 'customer phone matches a member');

const sale = (await call('GET', `/sales/${a.j.saleId}`, { token: admin })).j;
const line = sale.items?.[0];
ok(sale.channel === 'BROWN' && sale.orderType === 'PICKUP', 'sale has channel BROWN and order type PICKUP');
ok(sale.payments?.[0]?.method === 'E_WALLET' && /BROWN .*ABA TX123/.test(sale.payments[0].reference ?? ''), 'paid as e-wallet with the BROWN order number and payment reference');
ok(new RegExp(`BROWN App #${no1}`).test(sale.note ?? '') && /pickup 09:30/.test(sale.note), 'sale note has the order number and pickup time');
ok(Number(line?.quantity) === 2, 'line quantity 2');
const mods = JSON.stringify(line?.modifiers ?? line?.options ?? '');
ok(/Large/.test(mods) && /50%/.test(mods) && /Extra shot/.test(mods), 'size Large, 50% sugar and Extra shot are on the line');
ok(/Rainbow sprinkles/.test(line?.note ?? '') && /hot/.test(line?.note ?? ''), 'line note keeps the customer note and the unknown option');
const after = (await call('GET', '/customers?search=012345678', { token: admin })).j;
ok(((after.data ?? after)[0]?.points ?? 0) > (cust?.points ?? 0), 'the member earned points');

// the same order again: same sale
const again = await call('POST', '/brown/orders', { key, body: order(no1, { total: a.j.total }) });
ok(again.s === 200 && again.j.repeated === true && again.j.saleId === a.j.saleId, 'sending the same orderNo again returns the same sale');

// delivery; and the order may send only orderNo and total (the checkout has the cart)
const qb = await call('POST', '/brown/quote', { key, body: cartOnly(order(undefined, { serviceType: 'delivery' })) });
const no2 = qb.j.orderNo;
const b = await call('POST', '/brown/orders', { key, body: { orderNo: no2, total: qb.j.total, paymentMethod: 'ABA' } });
ok(b.s === 200 && b.j.priceMatches === true && Math.abs(b.j.total - qb.j.total) < 0.005, `an order with only orderNo and total uses the checkout's cart (${b.j.total})`);

// the order must match its checkout
const qm = await call('POST', '/brown/quote', { key, body: cartOnly(order()) });
const mm = (extra) => call('POST', '/brown/orders', { key, body: { ...order(qm.j.orderNo), total: qm.j.total, ...extra } });
const r404 = await call('POST', '/brown/orders', { key, body: order('BRN-000000-AAAAAA', { total: 1 }) });
ok(r404.s === 404 && /brown\/quote/.test(r404.j.message), `an orderNo without a checkout: 404 (${r404.j.message})`);
const rTot = await mm({ total: qm.j.total + 1 });
ok(rTot.s === 409 && /checkout: /.test(rTot.j.message), `a total different from the checkout: 409 (${rTot.j.message})`);
const rItems = await mm({ items: [{ ...order().items[0], quantity: 3 }] });
ok(rItems.s === 409 && /items/.test(rItems.j.message), 'items different from the checkout: 409');
ok((await mm({ storeCode: 'PP02', outletId: undefined })).s === 409, 'another store than the checkout: 409');
ok((await mm({ serviceType: 'delivery' })).s === 409, 'another service type than the checkout: 409');
const same = await mm({ items: [{ ...order().items[0], options: ['Rainbow sprinkles', 'Extra shot', '50%'], size: 'l', note: 'other note' }] });
ok(same.s === 200 && same.j.repeated === false, 'the same items in another order, size l and another note: accepted after the refusals');
try {
  const { PrismaClient } = await import('@prisma/client');
  const db = new PrismaClient();
  const qx = await call('POST', '/brown/quote', { key, body: cartOnly(order()) });
  await db.brownCheckout.update({ where: { orderNo: qx.j.orderNo }, data: { expiresAt: new Date(Date.now() - 1000) } });
  const rx = await call('POST', '/brown/orders', { key, body: order(qx.j.orderNo, { total: qx.j.total }) });
  ok(rx.s === 410 && /expired/.test(rx.j.message), `an expired checkout: 410 (${rx.j.message})`);
  await db.$disconnect();
} catch (e) { ok(false, `expired checkout check could not run: ${e.message}`); }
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
const bad1 = await place(order(undefined, { items: [{ sku: 'NO-SUCH', quantity: 1 }] }));
ok(bad1.s === 422 && /NO-SUCH/.test(bad1.j.message), 'unknown BROWN item id: 422 with the id');
const bad2 = await place(order(undefined, { outletId: 'NOT-AN-OUTLET' }));
ok(bad2.s === 422 && /outlet id/.test(bad2.j.message), 'unknown outlet: 422');
const byCode = await place(order(undefined, { outletId: undefined, storeCode: 'pp01' }));
ok(byCode.s === 200 && byCode.j.store.code === 'PP01', 'storeCode works instead of outletId');

// checkout quote: prices like the order, nothing saved
const qBody = { outletId: outlet, serviceType: 'pickup', items: [{ sku: 'CF-001', quantity: 2, size: 'Large', options: ['50%', 'Extra shot'] }] };
const q0 = await call('POST', '/brown/quote', { key, body: qBody });
ok(q0.s === 200 && q0.j.store.code === 'PP01' && q0.j.lines?.length === 1, `quote: 200 for PP01 (total ${q0.j.total})`);
ok(Math.abs(q0.j.total - b.j.total) < 0.005, 'quote total equals what the same order was charged');
ok(q0.j.subtotal >= q0.j.total - q0.j.taxTotal - 0.005 && q0.j.currency === 'USD', 'quote has subtotal, discount, tax, total and currency');
const salesBefore = (await call('GET', `/sales?storeId=${pp01.id}&limit=1`, { token: admin })).j;
await call('POST', '/brown/quote', { key, body: qBody });
const salesAfter = (await call('GET', `/sales?storeId=${pp01.id}&limit=1`, { token: admin })).j;
ok(JSON.stringify((salesBefore.data ?? salesBefore)[0]?.id) === JSON.stringify((salesAfter.data ?? salesAfter)[0]?.id), 'a quote does not create a sale');
ok((await call('POST', '/brown/quote', { key, body: { ...qBody, items: [{ sku: 'NO-SUCH', quantity: 1 }] } })).s === 422, 'quote with an unknown item: 422');
// BROWN's own size names and codes match the POS sizes: L = Large = 3
for (const size of ['L', ' l ', '3']) {
  const qs = await call('POST', '/brown/quote', { key, body: { ...qBody, items: [{ ...qBody.items[0], size }] } });
  ok(qs.s === 200 && Math.abs(qs.j.total - q0.j.total) < 0.005, `size "${size}" is priced as Large (${qs.j.total ?? qs.j.message})`);
}
// A required choice (Sugar) sent with a name the POS does not have: the store's default is used, never a refused order
const qSugar = await call('POST', '/brown/quote', { key, body: { ...qBody, items: [{ sku: 'CF-001', quantity: 1, size: 'L', options: ['Less Sweet-50%'] }] } });
ok(qSugar.s === 200 && (qSugar.j.warnings ?? []).some((w) => /no Sugar chosen/.test(w)) && (qSugar.j.warnings ?? []).some((w) => /Less Sweet-50%/.test(w)),
  `a required choice the POS does not know uses the default, with warnings (${qSugar.s} ${JSON.stringify(qSugar.j.warnings ?? qSugar.j.message)})`);
const qBad = await call('POST', '/brown/quote', { key, body: { ...qBody, items: [{ ...qBody.items[0], size: 'XXL' }] } });
ok(qBad.s === 422 && /XXL/.test(qBad.j.message) && /Large/.test(qBad.j.message), `an unknown size: 422 listing the sizes (${qBad.j.message})`);
ok((await call('POST', '/brown/quote', { key: other.j.key, body: qBody })).s === 403, 'quote needs brown:orders');

// promotions: Sold on POS tills only / BROWN App
const cf = (await call('GET', '/products?search=CF-001', { token: admin })).j;
const cf001 = (cf.data ?? cf).find((x) => x.sku === 'CF-001');
const tillPromo = (await call('POST', '/promotions', { token: admin, body: { name: `E2E till only ${run}`, type: 'PERCENT_OFF', value: 80, productIds: [cf001.id], storeIds: [pp01.id] } })).j;
ok(tillPromo.onTill === true && tillPromo.onBrown === false, 'a new promotion is sold on POS tills only by default');
const q1 = await call('POST', '/brown/quote', { key, body: qBody });
ok(Math.abs(q1.j.total - q0.j.total) < 0.005, 'a tills-only promotion does not change the BROWN quote');
const brownPromo = (await call('POST', '/promotions', { token: admin, body: { name: `E2E BROWN 50 ${run}`, type: 'PERCENT_OFF', value: 50, productIds: [cf001.id], storeIds: [pp01.id], onTill: false, onBrown: true } })).j;
ok(brownPromo.onTill === false && brownPromo.onBrown === true, 'a promotion can be BROWN App only');
const q2 = await call('POST', '/brown/quote', { key, body: qBody });
ok(q2.j.total < q1.j.total - 0.005 && q2.j.discountTotal > 0, `a BROWN App promotion lowers the quote (${q1.j.total} → ${q2.j.total})`);
ok(q2.j.lines[0].promotion?.name === brownPromo.name, 'the quote line names the promotion');
const l0 = q2.j.lines[0];
ok(l0.lineNo === 1 && Math.abs(l0.amount - l0.unitPrice * l0.quantity) < 0.005 && Math.abs(l0.discount - l0.promotion.discount) < 0.005 && Math.abs(l0.net - (l0.amount - l0.discount)) < 0.005 && Math.abs(l0.total - (l0.net + l0.tax)) < 0.005,
  `the item line has amount - discount = net, + tax = total (${l0.amount} - ${l0.discount} = ${l0.net}, + ${l0.tax} = ${l0.total})`);
const dl = q2.j.discounts ?? [];
ok(dl.length === 1 && dl[0].name === brownPromo.name && dl[0].type === 'promotion' && JSON.stringify(dl[0].lines) === '[1]' && Math.abs(dl[0].amount - q2.j.discountTotal) < 0.005,
  `the bill's discount list has the promotion, its amount and lines (${JSON.stringify(dl)})`);
ok(Array.isArray(q0.j.discounts) && q0.j.discounts.length === 0, 'no promotion: an empty discount list');
const act = (await call('GET', `/promotions/active?storeId=${pp01.id}`, { token: cashier })).j.promotions ?? [];
ok(act.some((x) => x.id === tillPromo.id) && !act.some((x) => x.id === brownPromo.id), 'the tills get the tills-only promotion, not the BROWN-only one');
const pOrder = await call('POST', '/brown/orders', { key, body: order(q2.j.orderNo, { total: q2.j.total, items: qBody.items }) });
ok(pOrder.s === 200 && pOrder.j.priceMatches === true && Math.abs(pOrder.j.total - q2.j.total) < 0.005, 'an order at the quoted total is charged the same, promotion included');
ok((await call('POST', '/promotions', { token: admin, body: { name: 'E2E nowhere', type: 'PERCENT_OFF', value: 5, allProducts: true, onTill: false, onBrown: false } })).s === 400, 'a promotion sold nowhere is refused');
await call('DELETE', `/promotions/${tillPromo.id}`, { token: admin });
await call('DELETE', `/promotions/${brownPromo.id}`, { token: admin });

// status updates from BROWN
const c6 = await place(order());
const no6 = c6.no;
const cx = await call('POST', `/brown/orders/${no6}/status`, { key, body: { status: 'cancelled', reason: 'customer changed mind' } });
ok(cx.s === 200 && cx.j.status === 'cancelled' && cx.j.changed === true, 'cancelled before the barista starts: 200, cancelled');
const s6 = (await call('GET', `/sales/${c6.j.saleId}`, { token: admin })).j;
ok(s6.status === 'VOIDED' && s6.kitchenStatus === 'CANCELLED', `the sale is voided and leaves the barista screen (${s6.status}, ${s6.kitchenStatus})`);
ok((await call('POST', `/brown/orders/${no6}/status`, { key, body: { status: 'cancelled' } })).j.changed === false, 'cancelling twice changes nothing');
ok((await call('POST', `/brown/orders/${no6}/status`, { key, body: { status: 'picked_up' } })).s === 409, 'a cancelled order cannot be picked up: 409');
await call('POST', `/kitchen/orders/${b.j.saleId}/status`, { token: admin, body: { status: 'PREPARING' } });
ok((await call('POST', `/brown/orders/${no2}/status`, { key, body: { status: 'cancelled' } })).s === 409, 'cancelling after the barista started: 409');
ok((await call('POST', `/brown/orders/${no2}/status`, { key, body: { status: 'picked_up' } })).s === 409, 'picked up before it is ready: 409');
await call('POST', `/kitchen/orders/${b.j.saleId}/status`, { token: admin, body: { status: 'READY' } });
const pu = await call('POST', `/brown/orders/${no2}/status`, { key, body: { status: 'picked_up' } });
ok(pu.s === 200 && pu.j.status === 'collected' && pu.j.changed === true, 'picked up when ready: collected');
ok((await call('POST', `/brown/orders/${no2}/status`, { key, body: { status: 'refunded' } })).s === 400, 'an unknown status is refused: 400');
ok((await call('POST', '/brown/orders/NOPE-404/status', { key, body: { status: 'cancelled' } })).s === 404, 'status for an unknown order: 404');
// staff void / refund a BROWN sale in Sales: BROWN is told too (order.status cancelled / refunded)
const c7 = await place(order());
const vd = await call('POST', `/sales/${c7.j.saleId}/void`, { token: admin, body: { reason: 'E2E void from Sales' } });
ok(vd.s === 200 && vd.j.status === 'VOIDED', `staff void a BROWN sale in Sales (${vd.s} ${vd.j.status ?? JSON.stringify(vd.j.message ?? '')})`);
ok((await call('GET', `/brown/orders/${c7.no}`, { key })).j.status === 'cancelled', 'BROWN reads the voided order as cancelled');
const ks = (await call('GET', `/kitchen/orders?storeId=${pp01.id}`, { token: admin })).j;
ok(!(ks.orders ?? ks).some((o) => o.id === c7.j.saleId), 'the voided order leaves the barista screen');
const s2 = (await call('GET', `/sales/${b.j.saleId}`, { token: admin })).j;
const rf = await call('POST', `/sales/${b.j.saleId}/refunds`, { token: admin, body: { items: s2.items.map((i) => ({ saleItemId: i.id, quantity: Number(i.quantity) })), method: s2.payments?.[0]?.method ?? 'E_WALLET', restock: false } });
ok(rf.s === 201 || rf.s === 200, `staff refund a collected BROWN sale in Sales (${rf.s} ${JSON.stringify(rf.j.message ?? '')})`);
ok((await call('GET', `/brown/orders/${no2}`, { key })).j.status === 'refunded', 'BROWN reads the refunded order as refunded');
const d2 = (await call('GET', `/webhooks/${hook.j.id}/deliveries`, { token: admin })).j;
const ev2 = (d2.data ?? d2).filter((x) => x.event === 'order.status').map((x) => x.payload?.data);
ok(ev2.some((x) => x?.orderNo === no6 && x.status === 'cancelled') && ev2.some((x) => x?.orderNo === no2 && x.status === 'collected'), 'cancelled and collected are sent to BROWN as order.status webhooks');
ok(ev2.some((x) => x?.orderNo === c7.no && x.status === 'cancelled'), 'a void in Sales is sent to BROWN as order.status cancelled');
ok(ev2.some((x) => x?.orderNo === no2 && x.status === 'refunded'), 'a refund in Sales is sent to BROWN as order.status refunded');

// clean up
await call('DELETE', `/webhooks/${hook.j.id}`, { token: admin });
await call('DELETE', `/api-keys/${k.j.id}`, { token: admin });
await call('DELETE', `/api-keys/${other.j.id}`, { token: admin });
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { externalId: oldOutlet } });
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
