// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: BROWN's own checkout body on POST /brown/quote (foods, store_id, sizecode, isfree, coupon_n,
// customer_type, card_number, payment_option, idempotency_key, service...) and the order that follows:
// items paid with points, a POS coupon, payment option BROWN Card (BROWN's own wallet: the POS checks no card), and idempotency.
// Needs the API on :3000 with seed data (PP01 café, drink CF-001 with sizes, water SKU-0001).
// Gives PP01 a test BROWN outlet id and CF-001 test points, and puts both back; the key, card and coupon stay inactive.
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
async function login(email) {
  for (let i = 0; i < 4; i++) {
    const r = await call('POST', '/auth/login', { body: { email, password: 'Password@123' } });
    if (r.s === 200 || r.s === 201) return r.j.accessToken;
    await new Promise((res) => setTimeout(res, 20_000));
  }
  throw new Error('login failed (rate limit?)');
}
const admin = await login('admin@pos.local');
const cashier = await login('cashier1@pos.local');
const run = Date.now().toString(36).toUpperCase();

const pp01 = (await call('GET', '/stores', { token: admin })).j.find((s) => s.code === 'PP01');
const oldOutlet = pp01.externalId ?? null;
const outlet = String(Date.now()) + '0001';
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { externalId: outlet } });
const key = (await call('POST', '/api-keys', { token: admin, body: { name: 'E2E BROWN body', scopes: ['brown:orders'] } })).j;

const findProduct = async (sku) => { const r = (await call('GET', `/products?search=${sku}`, { token: admin })).j; return (r.data ?? r).find((p) => p.sku === sku); };
const latte = await findProduct('CF-001');
const oldPoints = (await call('GET', `/products/${latte.id}/points`, { token: admin })).j;
ok((await call('PUT', `/products/${latte.id}/points`, { token: admin, body: { points: [{ size: '', earn: 5, redeem: 40 }] } })).s === 200, 'CF-001 costs 40 points per cup (test)');

// A BROWN Card: a POS wallet card with a member and $20
const gen = (await call('POST', '/wallet/cards', { token: admin, body: { count: 1 } })).j.cards[0];
const card = (await call('GET', `/wallet/cards/lookup?code=${gen.cardNumber}`, { token: cashier })).j;
const act = await call('POST', `/wallet/cards/${card.id}/activate`, { token: cashier, body: { serialNumber: gen.serialNumber, name: 'E2E BROWN Card ' + run, phone: '097' + Date.now().toString().slice(-7), pin: '2468' } });
ok(act.s === 200 || act.s === 201, 'BROWN Card activated with a member (it has a PIN)');
await call('POST', `/wallet/cards/${card.id}/topup`, { token: cashier, body: { storeId: pp01.id, amount: 20, method: 'CASH', clientRef: crypto.randomUUID() } });
const memberId = (await call('GET', `/wallet/cards/lookup?code=${gen.cardNumber}`, { token: cashier })).j.customer?.id;
await call('POST', `/customers/${memberId}/points/adjust`, { token: admin, body: { points: 100, reason: 'BROWN body test' } });
const coupon = await call('POST', '/coupons', { token: admin, body: { name: 'E2E BROWN 50c', type: 'AMOUNT', value: 0.5, sharedCode: 'BRN' + run.slice(-6), usageLimit: 5 } });
const couponCode = coupon.j.sharedCode ?? coupon.j.codes?.[0]?.code ?? 'BRN' + run.slice(-6);

// BROWN's body, as its app sends it (its own sign-in fields included; the POS ignores them)
const body = (over = {}) => ({
  dev_kid: '000000000000000000', username: '', user_access_token: 'not-a-real-token', data_enc: 'not-real',
  store_id: outlet,
  foods: [
    { id: crypto.randomUUID(), foodcode: 'CF-001', foodname: 'Iced Latte', sizecode: '2', qty: '2', isfree: false, currency: '$', modifycode: [], addon: [], price: '3.95', DiscountP: 0, item_picture: null },
  ],
  coupon_n: '', customer_type: '', zone_id: '21', payment_option: 'ABA Pay', idempotency_key: `e2e-${run}-${Math.random().toString(36).slice(2)}`,
  service: 'pickup', card_number: '', address_type: '', address: '', ilat: 11.5532, ilong: 104.9248, source: 'Brown App', table_number: '',
  ...over,
});

// 1. plain checkout in BROWN's format
const b1 = body();
const q1 = await call('POST', '/brown/quote', { key: key.key, body: b1 });
ok(q1.s === 200 && /^BRN-/.test(q1.j.orderNo ?? ''), `BROWN body accepted: checkout ${q1.j.orderNo} (${JSON.stringify(q1.j.message ?? '').slice(0, 120)})`);
ok(q1.j.store?.code === 'PP01' && q1.j.serviceType === 'pickup', 'store_id (BROWN outlet id) finds PP01; service pickup');
ok(q1.j.lines?.[0]?.quantity === 2 && q1.j.lines[0].options.some((o) => /medium|regular|^m$/i.test(o)), `sizecode 2 is the medium size (${q1.j.lines?.[0]?.options})`);
ok(q1.j.amountDue === q1.j.total && q1.j.pointsUsed === 0, 'no points: amountDue = total');
ok(!JSON.stringify(q1.j).includes('not-a-real-token'), 'BROWN sign-in fields are not echoed back');

// 2. idempotency: same key + same cart = same checkout; changed cart = same orderNo, new price
const again = await call('POST', '/brown/quote', { key: key.key, body: b1 });
ok(again.s === 200 && again.j.orderNo === q1.j.orderNo && again.j.repeated === true, 'same idempotency_key and cart: the same checkout again');
const changed = await call('POST', '/brown/quote', { key: key.key, body: { ...b1, foods: [{ ...b1.foods[0], qty: '3' }] } });
ok(changed.s === 200 && changed.j.orderNo === q1.j.orderNo && changed.j.repeated === false && changed.j.lines[0].quantity === 3, 'same key, changed cart: priced again, same orderNo');
ok(changed.j.total > q1.j.total, `3 cups cost more than 2 (${q1.j.total} → ${changed.j.total})`);

// 3. errors in BROWN's own field names
const noStore = await call('POST', '/brown/quote', { key: key.key, body: body({ store_id: '' }) });
ok(noStore.s === 400 && /store_id/.test(JSON.stringify(noStore.j.message)), 'missing store_id: 400 naming store_id');
const badQty = await call('POST', '/brown/quote', { key: key.key, body: body({ foods: [{ foodcode: 'CF-001', sizecode: '2', qty: 'two' }] }) });
ok(badQty.s === 400 && /foods\[0\]\.qty/.test(JSON.stringify(badQty.j.message)), 'bad qty: 400 naming foods[0].qty');
const badService = await call('POST', '/brown/quote', { key: key.key, body: body({ service: 'drone' }) });
ok(badService.s === 400, 'unknown service: 400');
const selfDine = await call('POST', '/brown/quote', { key: key.key, body: body({ service: 'selfdinein', table_number: '7' }) });
ok(selfDine.s === 200 && selfDine.j.serviceType === 'dine_in', 'service selfdinein = dine_in');
const pointsNoMember = await call('POST', '/brown/quote', { key: key.key, body: body({ foods: [{ foodcode: 'CF-001', sizecode: '2', qty: '1', isfree: true }] }) });
ok(pointsNoMember.s === 422 && /card_number|member/.test(pointsNoMember.j.message), 'isfree without a member: 422');

// 4. the full BROWN flow: STAFF type, coupon, one cup with points, paid with the BROWN Card
const b4 = body({
  card_number: gen.cardNumber, customer_type: 'STAFF', coupon_n: couponCode, payment_option: 'BROWN Card',
  foods: [
    { foodcode: 'CF-001', sizecode: '2', qty: '1', isfree: true, modifycode: [], addon: [] },
    { foodcode: 'CF-001', sizecode: '3', qty: '1', isfree: false, modifycode: [], addon: [] },
  ],
});
const q4 = await call('POST', '/brown/quote', { key: key.key, body: b4 });
ok(q4.s === 200, `checkout with points, coupon and BROWN Card (${q4.s} ${JSON.stringify(q4.j.message ?? '').slice(0, 160)})`);
ok(q4.j.member === true && q4.j.memberPoints >= 100, 'card_number finds the member and their points');
ok(q4.j.pointsUsed === 40 && q4.j.lines?.[0]?.payWithPoints === true && q4.j.discounts?.some((d) => d.type === 'points' && d.points === 40), 'the isfree cup costs 40 points and is listed in discounts');
ok(q4.j.discounts?.some((d) => d.type === 'coupon' && d.amount > 0), 'coupon_n is applied and listed in discounts');
ok(Math.abs(q4.j.amountDue - (q4.j.total - q4.j.pointsValue)) < 0.005 && q4.j.amountDue < q4.j.total, `amountDue ${q4.j.amountDue} = total ${q4.j.total} − points ${q4.j.pointsValue}`);
ok(q4.j.payment?.byCard === true && q4.j.payment.balance === undefined && q4.j.payment.card === undefined, 'BROWN Card: no POS wallet balance checked or shown');

const o4 = await call('POST', '/brown/orders', { key: key.key, body: { orderNo: q4.j.orderNo, total: q4.j.amountDue } });
ok(o4.s === 200 && o4.j.pointsUsed === 40 && o4.j.paidBy === 'BROWN Card', `order ${q4.j.orderNo}: 40 points used, paid by BROWN Card (${o4.s} ${JSON.stringify(o4.j.message ?? '').slice(0, 160)})`);
const sale = (await call('GET', `/sales/${o4.j.saleId}`, { token: admin })).j;
ok(sale.payments?.some((p) => p.method === 'E_WALLET' && /BROWN Card/.test(p.reference ?? '') && Math.abs(Number(p.amount) - q4.j.amountDue) < 0.005), 'the sale is recorded as paid in the app (e-wallet, BROWN Card)');
const cardAfter = (await call('GET', `/wallet/cards/lookup?code=${gen.cardNumber}`, { token: cashier })).j;
ok(Math.abs(Number(cardAfter.balance) - 20) < 0.005, `the POS wallet card is not charged (balance ${cardAfter.balance})`);
const memberAfter = (await call('GET', `/customers/${memberId}`, { token: admin })).j;
ok(memberAfter.points < q4.j.memberPoints, `member points ${q4.j.memberPoints} → ${memberAfter.points} (40 spent, some earned)`);
ok(/BROWN App #/.test(sale.note ?? ''), 'sale note has the BROWN order number');

// the key of an ordered checkout: same cart again = the same orderNo (ordered); another cart = 409
const replay = await call('POST', '/brown/quote', { key: key.key, body: b4 });
ok(replay.s === 200 && replay.j.orderNo === q4.j.orderNo && replay.j.ordered === true, 'same key after ordering: the same checkout, marked ordered');
const reuse = await call('POST', '/brown/quote', { key: key.key, body: { ...b4, foods: [b4.foods[1]] } });
ok(reuse.s === 409, 'same key with another cart after ordering: 409');

// BROWN Card is BROWN's wallet: more than the POS card holds, or a card the POS does not know, is still priced
const big = await call('POST', '/brown/quote', { key: key.key, body: body({ card_number: gen.cardNumber, payment_option: 'BROWN Card', foods: [{ foodcode: 'CF-001', sizecode: '3', qty: '20' }] }) });
ok(big.s === 200 && big.j.amountDue > 20, `BROWN Card for more than the POS card balance: priced (${big.s} ${JSON.stringify(big.j.message ?? '').slice(0, 120)})`);
const unknown = await call('POST', '/brown/quote', { key: key.key, body: body({ card_number: '9999000011112222', payment_option: 'BROWN Card', foods: [{ foodcode: 'CF-001', sizecode: '3', qty: '1' }] }) });
ok(unknown.s === 200 && unknown.j.payment?.byCard === true, `BROWN Card the POS does not know: priced (${unknown.s} ${JSON.stringify(unknown.j.message ?? '').slice(0, 120)})`);

// the POS body still works
const posBody = await call('POST', '/brown/quote', { key: key.key, body: { outletId: outlet, serviceType: 'pickup', items: [{ sku: 'CF-001', quantity: 1, size: 'M' }] } });
ok(posBody.s === 200 && /^BRN-/.test(posBody.j.orderNo), 'the POS body still works');
const posExtra = await call('POST', '/brown/quote', { key: key.key, body: { outletId: outlet, serviceType: 'pickup', items: [{ sku: 'CF-001', quantity: 1 }], foo: 1 } });
ok(posExtra.s === 400, 'the POS body still refuses unknown fields');

// clean up
await call('PUT', `/products/${latte.id}/points`, { token: admin, body: { points: Array.isArray(oldPoints) ? oldPoints : (oldPoints.points ?? []) } });
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { externalId: oldOutlet } });
if (key.id) await call('DELETE', `/api-keys/${key.id}`, { token: admin });
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
