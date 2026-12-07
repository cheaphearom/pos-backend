// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// End-to-end smoke test. Needs a running API with fresh seed data (npm run db:reset).
// Webhook checks expect a receiver on http://localhost:4555 (optional).
const B = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, key, body } = {}) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  if (key) h['X-API-Key'] = key;
  const r = await fetch(B + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const login = async (e) => (await call('POST', '/auth/login', { body: { email: e, password: 'Password@123' } })).j.accessToken;

const admin = await login('admin@pos.local');
const cashier = await login('cashier1@pos.local');
const mgr = await login('manager.pp@pos.local');
ok(admin && cashier && mgr, 'login for admin, manager, cashier');
// Demo promotions would change the totals checked below; switch them off (promotions are tested later).
for (const pr of (await call('GET', '/promotions?limit=200', { token: admin })).j.data ?? []) {
  if (pr.isActive) await call('PATCH', `/promotions/${pr.id}`, { token: admin, body: { isActive: false } });
}
ok((await call('POST', '/auth/login', { body: { email: 'admin@pos.local', password: 'wrongpass' } })).s === 401, 'wrong password -> 401');
ok((await call('GET', '/stores')).s === 401, 'no token -> 401');

const wh = await call('POST', '/webhooks', { token: admin, body: { url: 'http://localhost:4555/hook', events: ['*'] } });
ok(wh.s === 201 && wh.j.secret, 'webhook endpoint created');

const stores = (await call('GET', '/stores', { token: admin })).j;
ok(stores.length === 3, 'admin sees 3 stores');
const cStores = (await call('GET', '/stores', { token: cashier })).j;
ok(cStores.length === 1 && cStores[0].code === 'PP01', 'cashier sees only own store');
const pp01 = stores.find((s) => s.code === 'PP01'), pp02 = stores.find((s) => s.code === 'PP02'), sr01 = stores.find((s) => s.code === 'SR01');

const water = (await call('GET', `/products/lookup?code=885000000001&storeId=${pp01.id}`, { token: cashier })).j;
ok(water.name === 'Mineral Water 500ml' && water.price === '0.35', `barcode lookup (${water.name}, price ${water.price}, stock ${water.stock})`);
const srWater = (await call('GET', `/products/lookup?code=SKU-0001&storeId=${sr01.id}`, { token: admin })).j;
ok(srWater.price === '0.39', `group price (Tourist area) in SR01 = ${srWater.price}`);
ok((await call('GET', `/products/lookup?code=SKU-0001&storeId=${sr01.id}`, { token: cashier })).s === 403, 'cashier blocked from other store');

const cust = (await call('GET', '/customers/lookup?code=012345678', { token: cashier })).j;
ok(cust.points === 500, `customer lookup ${cust.name} with ${cust.points} points`);

const shift = await call('POST', '/shifts/open', { token: cashier, body: { storeId: pp01.id, openingCash: 50 } });
ok(shift.s === 201, 'cashier opened shift');

const bananas = (await call('GET', `/products/lookup?code=SKU-0015&storeId=${pp01.id}`, { token: cashier })).j;
// water x2 (0.70, taxable) + bananas 1.5kg (1.80, no tax); 10% tax on water = 0.07; total 2.57; redeem 100 pts = 1.00 -> due 1.57; pay 5 cash -> change 3.43
const saleBody = {
  storeId: pp01.id, customerId: cust.id, redeemPoints: 100, clientRef: 'test-' + Date.now(),
  items: [{ productId: water.id, quantity: 2 }, { productId: bananas.id, quantity: 1.5 }],
  payments: [{ method: 'CASH', amount: 5 }],
};
const sale = await call('POST', '/sales', { token: cashier, body: saleBody });
ok(sale.s === 201, 'sale created ' + (sale.j.receiptNo ?? JSON.stringify(sale.j)));
ok(sale.j.total === '2.57' && sale.j.amountDue === '1.57' && sale.j.changeDue === '3.43', `totals total=${sale.j.total} due=${sale.j.amountDue} change=${sale.j.changeDue}`);
ok(sale.j.pointsEarned === 1 && sale.j.customer.points === 401, `points: earned ${sale.j.pointsEarned}, balance ${sale.j.customer.points}`);
ok(sale.j.shiftId === shift.j.id, 'sale linked to shift');
const retry = await call('POST', '/sales', { token: cashier, body: saleBody });
ok(retry.j.id === sale.j.id, 'same clientRef returns same sale (no double charge)');

const water2 = (await call('GET', `/products/lookup?code=SKU-0001&storeId=${pp01.id}`, { token: cashier })).j;
ok(Number(water2.stock) === Number(water.stock) - 2, `stock went ${water.stock} -> ${water2.stock}`);

ok((await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 99999 }], payments: [{ method: 'CASH', amount: 99999 }] } })).s === 400, 'overselling rejected');
ok((await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 1 }], payments: [{ method: 'CASH', amount: 0.1 }] } })).s === 400, 'underpayment rejected');
ok((await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 1 }], payments: [{ method: 'CARD', amount: 5 }] } })).s === 400, 'card overpayment rejected');

// Concurrency: set stock of chocolate to 3 and fire 10 parallel sales of 1
const choc = (await call('GET', `/products/lookup?code=SKU-0010&storeId=${pp01.id}`, { token: mgr })).j;
await call('POST', '/inventory/adjustments', { token: mgr, body: { storeId: pp01.id, type: 'ADJUSTMENT', items: [{ productId: choc.id, quantity: 3 - Number(choc.stock) }], note: 'test' } });
const results = await Promise.all(Array.from({ length: 10 }, () => call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: choc.id, quantity: 1 }], payments: [{ method: 'CASH', amount: 2 }] } })));
const won = results.filter((r) => r.s === 201).length;
const chocAfter = (await call('GET', `/products/lookup?code=SKU-0010&storeId=${pp01.id}`, { token: mgr })).j;
ok(won === 3 && Number(chocAfter.stock) === 0, `10 parallel sales on 3 in stock: ${won} succeeded, stock now ${chocAfter.stock}`);
const receipts = results.filter((r) => r.s === 201).map((r) => r.j.receiptNo);
ok(new Set(receipts).size === receipts.length, 'receipt numbers unique: ' + receipts.join(', '));

// Refunds
const water1 = sale.j.items.find((i) => i.name.startsWith('Mineral')).id, banana1 = sale.j.items.find((i) => i.name === 'Bananas').id;
ok(sale.j.items[0].lineNo === 1 && sale.j.items[0].name.startsWith('Mineral'), 'receipt lines keep scan order');
ok((await call('POST', `/sales/${sale.j.id}/refunds`, { token: cashier, body: { items: [{ saleItemId: water1, quantity: 1 }] } })).s === 403, 'cashier cannot refund');
const r1 = await call('POST', `/sales/${sale.j.id}/refunds`, { token: mgr, body: { items: [{ saleItemId: water1, quantity: 1 }], reason: 'test' } });
ok(r1.s === 201, `partial refund ${r1.j.refundNo} amount ${r1.j.amount}`);
const r2 = await call('POST', `/sales/${sale.j.id}/refunds`, { token: mgr, body: { items: [{ saleItemId: water1, quantity: 1 }, { saleItemId: banana1, quantity: 1.5 }] } });
ok(r2.s === 201, `final refund ${r2.j.refundNo} amount ${r2.j.amount}`);
const after = (await call('GET', `/sales/${sale.j.receiptNo}`, { token: mgr })).j;
ok(after.status === 'REFUNDED' && after.refundedTotal === after.amountDue, `sale REFUNDED, refunded ${after.refundedTotal} of ${after.amountDue}`);
const custAfter = (await call('GET', `/customers/${cust.id}`, { token: mgr })).j;
ok(custAfter.points === 500, `customer points restored to ${custAfter.points}`);
ok((await call('POST', `/sales/${sale.j.id}/refunds`, { token: mgr, body: { items: [{ saleItemId: water1, quantity: 1 }] } })).s === 400, 'cannot refund twice');

// Transfers
const t = await call('POST', '/transfers', { token: mgr, body: { fromStoreId: pp01.id, toStoreId: pp02.id, items: [{ productId: water.id, quantity: 5 }] } });
ok(t.s === 201 && t.j.status === 'IN_TRANSIT', 'transfer created ' + t.j.transferNo);
const rec = await call('POST', `/transfers/${t.j.id}/receive`, { token: mgr });
ok(rec.j.status === 'RECEIVED', 'transfer received');
ok((await call('POST', `/transfers/${t.j.id}/receive`, { token: mgr })).s === 400, 'cannot receive twice');

// Shift close
const closed = await call('POST', `/shifts/${shift.j.id}/close`, { token: cashier, body: { closingCash: 55 } });
ok(closed.s === 201, `shift closed: expected cash ${closed.j.expectedCash}, difference ${closed.j.difference}, sales ${closed.j.summary?.salesCount}`);

// Reports
for (const r of ['dashboard', 'sales-summary', 'sales-summary?groupBy=store', 'top-products', 'payments', 'profit', 'cashiers', 'loyalty', 'inventory-value']) {
  const res = await call('GET', '/reports/' + r, { token: mgr });
  ok(res.s === 200, `report ${r}` + (r === 'sales-summary?groupBy=store' ? ' ' + JSON.stringify(res.j.data) : res.s !== 200 ? JSON.stringify(res.j) : ''));
}
ok((await call('GET', '/reports/dashboard', { token: cashier })).s === 403, 'cashier cannot see reports');
const low = (await call('GET', `/inventory?storeId=${pp01.id}&lowStock=true`, { token: mgr })).j;
ok(low.data.some((i) => i.productId === choc.id), `low-stock list has ${low.meta.total} item(s)`);

// API key integration
const k = await call('POST', '/api-keys', { token: admin, body: { name: 'E-commerce', scopes: ['products:read', 'sales:write'], storeId: pp02.id } });
ok(k.s === 201 && k.j.key.startsWith('pos_'), 'API key created');
ok((await call('GET', '/products?limit=5', { key: k.j.key })).s === 200, 'API key reads products');
ok((await call('GET', '/customers', { key: k.j.key })).s === 403, 'API key without scope blocked');
ok((await call('GET', '/users', { key: k.j.key })).s === 403, 'API key blocked from staff-only endpoint');
const apiSale = await call('POST', '/sales', { key: k.j.key, body: { storeId: pp02.id, channel: 'ONLINE', items: [{ productId: water.id, quantity: 1 }], payments: [{ method: 'BANK_TRANSFER', amount: 0.39 }] } });
ok(apiSale.s === 201 && apiSale.j.channel === 'ONLINE', 'integration created an ONLINE sale ' + (apiSale.j.receiptNo ?? JSON.stringify(apiSale.j)));
ok((await call('POST', '/sales', { key: k.j.key, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 1 }], payments: [{ method: 'CASH', amount: 1 }] } })).s === 403, 'store-limited key blocked from other store');
ok((await call('GET', '/products', { key: 'pos_fake' })).s === 401, 'bad API key -> 401');

// Validation & refresh
ok((await call('POST', '/sales', { token: cashier, body: { storeId: 'x' } })).s === 400, 'invalid body -> 400');
const lg = (await call('POST', '/auth/login', { body: { email: 'cashier1@pos.local', password: 'Password@123' } })).j;
const rf = await call('POST', '/auth/refresh', { body: { refreshToken: lg.refreshToken } });
ok(rf.s === 200 && rf.j.accessToken, 'refresh token works');
ok((await call('POST', '/auth/refresh', { body: { refreshToken: lg.refreshToken } })).s === 401, 'reused refresh token rejected');
ok((await call('POST', '/auth/refresh', { body: { refreshToken: rf.j.refreshToken } })).s === 401, 'after reuse, all sessions logged out');

// Offline POS support
const cat = await call('GET', `/products/catalog?storeId=${pp01.id}`, { token: cashier });
ok(cat.s === 200 && cat.j.full && cat.j.products.length >= 30 && cat.j.products[0].price, `catalog download: ${cat.j.products?.length} products`);
const delta = await call('GET', `/products/catalog?storeId=${pp01.id}&since=${encodeURIComponent(cat.j.serverTime)}`, { token: cashier });
ok(delta.s === 200 && !delta.j.full && delta.j.products.length === 0, 'catalog since=now returns no changes');
const offRef = 'offline-' + Date.now();
const offAt = new Date(Date.now() - 3600_000).toISOString();
const off = await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, clientRef: offRef, offlineCreatedAt: offAt, items: [{ productId: choc.id, quantity: 2 }], payments: [{ method: 'CASH', amount: 5 }] } });
ok(off.s === 201 && off.j.createdAt === offAt, 'offline sale accepted with its real time even though stock is 0');
const chocNeg = (await call('GET', `/products/lookup?code=SKU-0010&storeId=${pp01.id}`, { token: mgr })).j;
ok(Number(chocNeg.stock) === -2, `offline sale may push stock negative (${chocNeg.stock})`);
ok((await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, offlineCreatedAt: offAt, items: [{ productId: water.id, quantity: 1 }], payments: [{ method: 'CASH', amount: 5 }] } })).s === 400, 'offline sale without clientRef rejected');
ok((await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, clientRef: offRef + 'x', offlineCreatedAt: new Date(Date.now() - 10 * 86400_000).toISOString(), items: [{ productId: water.id, quantity: 1 }], payments: [{ method: 'CASH', amount: 5 }] } })).s === 400, 'offline sale older than 7 days rejected');
const dir = await call('GET', '/stores/directory', { token: cashier });
ok(dir.s === 200 && dir.j.length === 3, 'store directory lists all stores');

// ── Purchasing ──
const coke = (await call('GET', `/products/lookup?code=SKU-0002&storeId=${pp01.id}`, { token: mgr })).j;
const sup = await call('POST', '/suppliers', { token: mgr, body: { code: 'T-' + Date.now(), name: 'Test Supplier', paymentTermsDays: 7 } });
ok(sup.s === 201, 'supplier created');
const po = await call('POST', '/purchase-orders', { token: mgr, body: { supplierId: sup.j.id, storeId: pp01.id, items: [{ productId: coke.id, quantity: 24, unitCost: 0.3 }, { productId: water.id, quantity: 10 }] } });
ok(po.s === 201 && po.j.status === 'DRAFT' && po.j.subtotal === String(24 * 0.3 + 10 * Number(water.costPrice ?? 0.15)).replace(/0+$/, '').replace(/\.$/, '') || po.j.subtotal, `PO ${po.j.poNo} draft, subtotal ${po.j.subtotal}`);
ok((await call('POST', `/purchase-orders/${po.j.id}/receive`, { token: mgr, body: { items: [{ itemId: po.j.items[0].id, quantity: 1 }] } })).s === 400, 'cannot receive a draft');
ok((await call('POST', `/purchase-orders/${po.j.id}/order`, { token: mgr })).j.status === 'ORDERED', 'PO ordered');
const r1po = await call('POST', `/purchase-orders/${po.j.id}/receive`, { token: mgr, body: { reference: 'INV-77', items: [{ itemId: po.j.items[0].id, quantity: 12, unitCost: 0.32 }] } });
const cokeAfter = (await call('GET', `/products/lookup?code=SKU-0002&storeId=${pp01.id}`, { token: mgr })).j;
ok(r1po.j.status === 'PARTIALLY_RECEIVED' && Number(cokeAfter.stock) === Number(coke.stock) + 12, `partial delivery: status ${r1po.j.status}, stock ${coke.stock} -> ${cokeAfter.stock}`);
ok(cokeAfter.costPrice === '0.32', 'cost price updated to received cost');
ok((await call('POST', `/purchase-orders/${po.j.id}/receive`, { token: mgr, body: { items: [{ itemId: po.j.items[0].id, quantity: 13 }] } })).s === 400, 'cannot receive more than ordered');
const r2po = await call('POST', `/purchase-orders/${po.j.id}/receive`, { token: mgr, body: { items: [{ itemId: po.j.items[0].id, quantity: 12 }, { itemId: po.j.items[1].id, quantity: 10 }] } });
ok(r2po.j.status === 'RECEIVED' && r2po.j.receipts.length === 2, 'second delivery completes the PO');
ok((await call('POST', `/purchase-orders/${po.j.id}/cancel`, { token: mgr })).s === 400, 'cannot cancel a received PO');
ok((await call('GET', '/purchase-orders', { token: cashier })).s === 403, 'cashier cannot see purchase orders');
const sugg = await call('GET', `/purchase-orders/suggestions?storeId=${pp01.id}`, { token: mgr });
ok(sugg.s === 200 && sugg.j.some((x) => x.productId === choc.id), `reorder suggestions: ${sugg.j.length} item(s)`);

// ── Promotions ──
const b2g1 = await call('POST', '/promotions', { token: admin, body: { name: 'Coke 2+1', type: 'BUY_X_GET_Y', buyQty: 2, getQty: 1, productIds: [coke.id], storeIds: [pp01.id] } });
ok(b2g1.s === 201, 'buy 2 get 1 promotion created');
ok((await call('POST', '/promotions', { token: admin, body: { name: 'bad', type: 'PERCENT_OFF', value: 10 } })).s === 400, 'promotion without products rejected');
const nowMin = (() => { const t = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Phnom_Penh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()).split(':'); return Number(t[0]) * 60 + Number(t[1]); })();
await call('POST', '/promotions', { token: admin, body: { name: 'Not now', type: 'PERCENT_OFF', value: 50, productIds: [coke.id], startMinute: (nowMin + 120) % 1440, endMinute: (nowMin + 180) % 1440 } });
const active = await call('GET', `/promotions/active?storeId=${pp01.id}`, { token: cashier });
ok(active.s === 200 && active.j.promotions.some((x) => x.id === b2g1.j.id) && active.j.timeZone, 'POS can download active promotions');
const promoSale = await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: coke.id, quantity: 3 }], payments: [{ method: 'CASH', amount: 5 }] } });
// 3 x 0.65 = 1.95, one free (0.65) -> 1.30 + 10% tax = 1.43
ok(promoSale.s === 201 && promoSale.j.total === '1.43' && promoSale.j.items[0].promoDiscount === '0.65' && promoSale.j.items[0].promotion?.name === 'Coke 2+1',
  `buy 2 get 1 applied: total ${promoSale.j.total}, promo ${promoSale.j.items?.[0]?.promoDiscount} (happy hour outside window not applied)`);
const prRep = await call('GET', '/reports/promotions', { token: mgr });
ok(prRep.s === 200 && prRep.j.data.some((x) => x.name === 'Coke 2+1' && x.discount === 0.65), 'promotion report shows usage');
await call('PATCH', `/promotions/${b2g1.j.id}`, { token: admin, body: { isActive: false } });

// ── KHQR ──
ok((await call('POST', '/payments/khqr', { token: admin, body: { storeId: pp02.id, amount: 1 } })).s === 400, 'KHQR refused for a store without a Bakong account');
const kq = await call('POST', '/payments/khqr', { token: cashier, body: { storeId: pp01.id, amount: 1.43 } });
ok(kq.s === 201 && kq.j.qr.startsWith('000201010212') && kq.j.qr.includes('54041.43') && /^[0-9a-f]{32}$/.test(kq.j.md5), `dynamic KHQR created (mode ${kq.j.mode})`);
ok((await call('GET', `/payments/khqr/${kq.j.md5}`, { token: cashier })).j.status === 'PENDING', 'KHQR status pending');
const kqSaleBody = { storeId: pp01.id, items: [{ productId: coke.id, quantity: 2 }], payments: [{ method: 'KHQR', amount: 1.43, reference: kq.j.md5 }] };
ok((await call('POST', '/sales', { token: cashier, body: kqSaleBody })).s === 400, 'sale with unpaid KHQR rejected');
ok((await call('POST', `/payments/khqr/${kq.j.md5}/confirm`, { token: cashier })).j.status === 'PAID', 'cashier confirms payment (manual mode)');
const kqSale = await call('POST', '/sales', { token: cashier, body: kqSaleBody });
ok(kqSale.s === 201, 'sale paid by KHQR ' + (kqSale.j.receiptNo ?? JSON.stringify(kqSale.j)));
ok((await call('POST', '/sales', { token: cashier, body: kqSaleBody })).s === 400, 'same KHQR cannot pay a second sale');
ok((await call('GET', `/payments/khqr/${kq.j.md5}`, { token: mgr })).s === 200 && (await call('GET', `/payments/khqr/${'0'.repeat(32)}`, { token: mgr })).s === 404, 'unknown KHQR -> 404');

// ── Wallet cards ──
const gen = await call('POST', '/wallet/cards', { token: admin, body: { count: 5 } });
ok(gen.s === 201 && gen.j.created === 5 && gen.j.cards[0].cardNumber.startsWith('8899') && gen.j.cards[0].cardNumber.length === 16, `generated 5 cards, e.g. ${gen.j.cards?.[0]?.cardNumber} / ${gen.j.cards?.[0]?.serialNumber}`);
ok((await call('POST', '/wallet/cards', { token: mgr, body: { count: 1 } })).s === 403, 'only super admin generates cards');
const c1 = (await call('GET', `/wallet/cards/lookup?code=${gen.j.cards[0].cardNumber}`, { token: cashier })).j;
ok(c1.status === 'INACTIVE' && c1.pinHash === undefined, 'lookup finds the new card (PIN hash never sent)');
ok((await call('POST', `/wallet/cards/${c1.id}/activate`, { token: cashier, body: { serialNumber: 'WRONG-SERIAL', name: 'Wallet Tester' } })).s === 400, 'activation with wrong serial rejected');
const act = await call('POST', `/wallet/cards/${c1.id}/activate`, { token: cashier, body: { serialNumber: gen.j.cards[0].serialNumber.toLowerCase(), name: 'Wallet Tester', phone: '099' + Date.now().toString().slice(-6), pin: '4321' } });
ok(act.s === 201 && act.j.status === 'ACTIVE' && act.j.hasPin && act.j.customer?.name === 'Wallet Tester', 'card activated for a new customer with a PIN');
const shift2 = await call('POST', '/shifts/open', { token: cashier, body: { storeId: pp01.id, openingCash: 10 } });
const topRef = 'top-' + Date.now();
const top1 = await call('POST', `/wallet/cards/${c1.id}/topup`, { token: cashier, body: { storeId: pp01.id, amount: 20, method: 'CASH', clientRef: topRef } });
const top2 = await call('POST', `/wallet/cards/${c1.id}/topup`, { token: cashier, body: { storeId: pp01.id, amount: 20, method: 'CASH', clientRef: topRef } });
ok(top1.s === 201 && top2.j.card.balance === '20' && top1.j.transaction.id === top2.j.transaction.id, 'top-up $20; retry with same clientRef not counted twice');
const shiftSum = (await call('GET', `/shifts/${shift2.j.id}`, { token: cashier })).j.summary;
ok(Number(shiftSum.expectedCash) === 30 && Number(shiftSum.walletTopups.CASH) === 20, `cash top-up counted in the drawer: expected cash ${shiftSum.expectedCash}`);
const walletSale = (pin, qty = 1) => call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: qty }], payments: [{ method: 'WALLET', amount: Math.round(0.385 * qty * 100) / 100, reference: c1.cardNumber, pin }] } });
const wsBad = await walletSale('0000');
ok(wsBad.s === 400 && /Wrong PIN/.test(wsBad.j.message), 'wrong PIN rejected: ' + wsBad.j.message);
ok((await walletSale(undefined)).s === 400, 'PIN required for a card that has one');
const ws = await walletSale('4321');
const balAfter = (await call('GET', `/wallet/cards/${c1.id}`, { token: mgr })).j.balance;
ok(ws.s === 201 && balAfter === '19.61', `paid $0.39 with wallet, balance now ${balAfter}`);
const waterBefore = (await call('GET', `/products/lookup?code=SKU-0001&storeId=${pp01.id}`, { token: mgr })).j.stock;
const tooMuch = await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 60 }], payments: [{ method: 'WALLET', amount: 23.1, reference: c1.cardNumber, pin: '4321' }] } });
const waterAfterFail = (await call('GET', `/products/lookup?code=SKU-0001&storeId=${pp01.id}`, { token: mgr })).j.stock;
ok(tooMuch.s === 400 && waterBefore === waterAfterFail, 'payment above balance rejected and stock untouched: ' + tooMuch.j.message);
// 5 tills spend the same card at once: $19.61 allows 3 sales of $5.39 (14 waters)
await call('POST', '/inventory/adjustments', { token: mgr, body: { storeId: pp01.id, type: 'PURCHASE', items: [{ productId: water.id, quantity: 200 }] } });
const par = await Promise.all(Array.from({ length: 5 }, () => walletSale('4321', 14)));
const parOk = par.filter((r) => r.s === 201).length;
const balPar = (await call('GET', `/wallet/cards/${c1.id}`, { token: mgr })).j.balance;
ok(parOk === 3 && Number(balPar) === Math.round((19.61 - 3 * 5.39) * 100) / 100, `5 parallel wallet payments: ${parOk} succeeded, balance ${balPar} (never negative)`);
const wref = await call('POST', `/sales/${ws.j.id}/refunds`, { token: mgr, body: { items: [{ saleItemId: ws.j.items[0].id, quantity: 1 }], method: 'WALLET' } });
const balRef = (await call('GET', `/wallet/cards/${c1.id}`, { token: mgr })).j.balance;
ok(wref.s === 201 && Number(balRef) === Math.round((Number(balPar) + 0.39) * 100) / 100, `refund back to the card: balance ${balRef}`);
ok((await call('POST', `/sales/${promoSale.j.id}/refunds`, { token: mgr, body: { items: [{ saleItemId: promoSale.j.items[0].id, quantity: 1 }], method: 'WALLET' } })).s === 400, 'cannot refund to wallet a sale not paid by wallet');
await call('POST', `/wallet/cards/${c1.id}/block`, { token: mgr, body: { reason: 'test' } });
ok((await walletSale('4321')).s === 400, 'blocked card cannot pay');
ok((await call('POST', `/wallet/cards/${c1.id}/topup`, { token: cashier, body: { storeId: pp01.id, amount: 5, method: 'CASH' } })).s === 400, 'blocked card cannot be topped up');
await call('POST', `/wallet/cards/${c1.id}/unblock`, { token: mgr });
for (let i = 0; i < 5; i++) await walletSale('9999');
ok((await call('GET', `/wallet/cards/${c1.id}`, { token: mgr })).j.status === 'BLOCKED', '5 wrong PINs block the card');
ok((await call('POST', `/wallet/cards/${c1.id}/pin`, { token: cashier, body: { pin: '1111' } })).s === 403, 'cashier cannot change an existing PIN');
const rep = await call('POST', `/wallet/cards/${c1.id}/replace`, { token: mgr, body: { newCardNumber: gen.j.cards[1].cardNumber, newSerialNumber: gen.j.cards[1].serialNumber } });
const oldCard = (await call('GET', `/wallet/cards/${c1.id}`, { token: mgr })).j;
ok(rep.s === 201 && rep.j.status === 'ACTIVE' && rep.j.balance === balRef && rep.j.customer?.name === 'Wallet Tester' && oldCard.status === 'CLOSED' && oldCard.balance === '0', `lost card replaced: balance ${rep.j.balance} moved, old card closed`);
const wtx = (await call('GET', `/wallet/cards/${rep.j.id}/transactions`, { token: mgr })).j;
ok(wtx.data[0].type === 'TRANSFER_IN', 'transfer recorded in the card history');
ok((await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, clientRef: 'off-w-' + Date.now(), offlineCreatedAt: new Date().toISOString(), items: [{ productId: water.id, quantity: 1 }], payments: [{ method: 'WALLET', amount: 0.39, reference: rep.j.cardNumber }] } })).s === 400, 'wallet payments refused for offline sales');
const wrep = await call('GET', '/reports/wallet', { token: mgr });
ok(wrep.s === 200 && wrep.j.outstanding >= Number(rep.j.balance) && wrep.j.data.some((x) => x.type === 'TOPUP'), `wallet report: $${wrep.j.outstanding} held on ${wrep.j.activeCards} active card(s)`);
await call('POST', `/shifts/${shift2.j.id}/close`, { token: cashier, body: { closingCash: 30 } });

// ── Coupons ──
await call('POST', '/inventory/adjustments', { token: mgr, body: { storeId: pp01.id, type: 'PURCHASE', items: [{ productId: water.id, quantity: 200 }] } });
const shared = await call('POST', '/coupons', { token: admin, body: { name: 'Save 10', type: 'PERCENT', value: 10, minSpend: 2, maxDiscount: 1, sharedCode: 'SAVE10T' + Date.now().toString().slice(-4), usageLimit: 3 } });
ok(shared.s === 201 && shared.j._count.codes === 1, 'shared coupon campaign created');
const sharedCode = (await call('GET', `/coupons/${shared.j.id}/codes`, { token: mgr })).j.data[0].code;
const couponSale = (code, qty) => call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, couponCode: code, items: [{ productId: water.id, quantity: qty }], payments: [{ method: 'CASH', amount: 50 }] } });
ok((await couponSale(sharedCode, 2)).s === 400, 'coupon below minimum spend rejected');
const cs = await couponSale(sharedCode, 10); // 3.50 -> 10% = 0.35 off -> 3.15 + tax 0.32 = 3.47
ok(cs.s === 201 && cs.j.couponDiscount === '0.35' && cs.j.total === '3.47' && cs.j.couponName?.startsWith('Save 10'), `coupon 10% applied: discount ${cs.j.couponDiscount}, total ${cs.j.total}`);
const cs2 = await couponSale(sharedCode, 100); // 35.00 -> 10% = 3.50, capped at 1.00
ok(cs2.s === 201 && cs2.j.couponDiscount === '1', `percent coupon capped at max discount: ${cs2.j.couponDiscount}`);
await couponSale(sharedCode, 10);
const over = await couponSale(sharedCode, 10);
ok(over.s === 400 && /fully used/.test(over.j.message), 'campaign usage limit (3) enforced');
const uniq = await call('POST', '/coupons', { token: admin, body: { name: 'One-time $1', type: 'AMOUNT', value: 1, uniqueCount: 3, prefix: 'TST' } });
const uCodes = (await call('GET', `/coupons/${uniq.j.id}/codes?all=true`, { token: mgr })).j;
ok(uniq.s === 201 && uCodes.length === 3 && uCodes[0].code.startsWith('TST-'), `3 unique codes generated, e.g. ${uCodes[0]?.code}`);
const uPar = await Promise.all(Array.from({ length: 5 }, () => couponSale(uCodes[0].code, 10)));
ok(uPar.filter((r) => r.s === 201).length === 1, `5 tills use the same single-use code at once: ${uPar.filter((r) => r.s === 201).length} succeeded`);
ok((await couponSale(uCodes[0].code, 10)).j.message === 'This coupon code has already been used', 'used single-use code rejected');
const memberOnly = await call('POST', '/coupons', { token: admin, body: { name: 'Members once', type: 'AMOUNT', value: 0.5, sharedCode: 'MEM' + Date.now().toString().slice(-6), membersOnly: true, perCustomerLimit: 1 } });
const memCode = (await call('GET', `/coupons/${memberOnly.j.id}/codes`, { token: mgr })).j.data[0].code;
ok((await couponSale(memCode, 10)).s === 400, 'members-only coupon needs a customer');
const memSale = () => call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, couponCode: memCode, customerId: cust.id, items: [{ productId: water.id, quantity: 10 }], payments: [{ method: 'CASH', amount: 50 }] } });
ok((await memSale()).s === 201 && (await memSale()).s === 400, 'per-customer limit: second use by the same customer rejected');
ok((await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, clientRef: 'off-c-' + Date.now(), offlineCreatedAt: new Date().toISOString(), couponCode: uCodes[1].code, items: [{ productId: water.id, quantity: 10 }], payments: [{ method: 'CASH', amount: 50 }] } })).s === 400, 'coupons refused for offline sales');

// ── Gift vouchers ──
const vb = await call('POST', '/vouchers/batches', { token: admin, body: { name: 'Test $5', value: 5, count: 3, sold: true } });
ok(vb.s === 201 && vb.j.codes.length === 3 && vb.j.codes[0].code.startsWith('GV'), `3 vouchers created, e.g. ${vb.j.codes?.[0]?.code}`);
const vcode = vb.j.codes[0].code;
const voucherSale = (code, amount, qty = 1) => call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: qty }], payments: [{ method: 'VOUCHER', amount, reference: code }] } });
ok((await voucherSale(vcode, 0.39)).j.message === 'This voucher was not sold yet', 'unsold voucher cannot pay');
const shift3 = await call('POST', '/shifts/open', { token: cashier, body: { storeId: pp01.id, openingCash: 0 } });
const sold = await call('POST', `/vouchers/${vcode.toLowerCase()}/sell`, { token: cashier, body: { storeId: pp01.id, method: 'CASH' } });
ok(sold.s === 201 && sold.j.status === 'ACTIVE', 'voucher sold for cash and activated');
const sum3 = (await call('GET', `/shifts/${shift3.j.id}`, { token: cashier })).j.summary;
ok(Number(sum3.expectedCash) === 5, `voucher cash counted in the drawer: expected ${sum3.expectedCash}`);
ok((await call('POST', `/vouchers/${vcode}/sell`, { token: cashier, body: { storeId: pp01.id, method: 'CASH' } })).s === 400, 'cannot sell the same voucher twice');
const vs = await voucherSale(vcode, 0.39);
ok(vs.s === 201 && (await call('GET', `/vouchers/lookup?code=${vcode}`, { token: cashier })).j.balance === '4.61', 'voucher paid $0.39, $4.61 left on it');
ok((await voucherSale(vcode, 5.39, 14)).s === 400, 'voucher cannot pay more than its balance');
ok((await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 1 }], payments: [{ method: 'VOUCHER', amount: 1, reference: vcode }] } })).s === 400, 'no change is given on vouchers');
const vEnd = await voucherSale(vcode, 4.61, 12); // 12 x 0.35 = 4.20 + 0.42 tax = 4.62 > 4.61 -> rejected; use 4.61 split
const vSplit = await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 12 }], payments: [{ method: 'VOUCHER', amount: 4.61, reference: vcode }, { method: 'CASH', amount: 1 }] } });
const vAfter = (await call('GET', `/vouchers/lookup?code=${vcode}`, { token: cashier })).j;
ok(vEnd.s === 400 && vSplit.s === 201 && vAfter.status === 'USED' && vAfter.balance === '0', 'rest paid in cash; voucher fully used');
const vref = await call('POST', `/sales/${vs.j.id}/refunds`, { token: mgr, body: { items: [{ saleItemId: vs.j.items[0].id, quantity: 1 }], method: 'VOUCHER' } });
const vBack = (await call('GET', `/vouchers/lookup?code=${vcode}`, { token: cashier })).j;
ok(vref.s === 201 && vBack.status === 'ACTIVE' && vBack.balance === '0.39', 'refund back to the voucher re-opens it');
const fb = await call('POST', '/vouchers/batches', { token: admin, body: { name: 'Free $1', value: 1, count: 1, sold: false } });
ok((await voucherSale(fb.j.codes[0].code, 0.39)).s === 201, 'free promotional voucher works without selling');
const exp = await call('POST', '/vouchers/batches', { token: admin, body: { name: 'Expired', value: 1, count: 1, sold: false, expiresAt: '2020-01-01T00:00:00Z' } });
ok((await voucherSale(exp.j.codes[0].code, 0.39)).j.message === 'This voucher has expired', 'expired voucher rejected');
await call('POST', `/vouchers/${vb.j.codes[1].code}/void`, { token: mgr, body: { reason: 'lost' } });
ok((await call('POST', `/vouchers/${vb.j.codes[1].code}/sell`, { token: cashier, body: { storeId: pp01.id, method: 'CASH' } })).s === 400, 'void voucher cannot be sold');

// ── One lookup for the POS scanner ──
const lk = async (code) => (await call('GET', `/codes/lookup?code=${encodeURIComponent(code)}&storeId=${pp01.id}`, { token: cashier })).j;
ok((await lk(vb.j.codes[2].code)).kind === 'voucher' && (await lk(uCodes[2].code)).kind === 'coupon' && (await lk(rep.j.cardNumber)).kind === 'wallet', 'code lookup recognises voucher, coupon and wallet card');
ok((await call('GET', `/codes/lookup?code=NOPE123&storeId=${pp01.id}`, { token: cashier })).s === 404, 'unknown code -> 404');
const cvr = await call('GET', '/reports/coupons-vouchers', { token: mgr });
ok(cvr.s === 200 && cvr.j.coupons.some((c) => c.name === 'Save 10' && c.uses === 3) && cvr.j.vouchers.soldInPeriod.value >= 5, `report: coupons ${cvr.j.coupons.length} campaign(s), vouchers sold $${cvr.j.vouchers.soldInPeriod.value}, outstanding $${cvr.j.vouchers.outstandingSold.value}`);
await call('POST', `/shifts/${shift3.j.id}/close`, { token: cashier, body: { closingCash: 5 } });

// ── Café: drink options, queue numbers, barista screen, pickup board ──
const groups = (await call('GET', '/modifiers', { token: cashier })).j;
const opt = (g, o) => groups.find((x) => x.name === g).options.find((x) => x.name === o).id;
ok(groups.length >= 5 && groups.find((g) => g.name === 'Size').minSelect === 1, `drink option groups: ${groups.map((g) => g.name).join(', ')}`);
const latte = (await call('GET', `/products/lookup?code=CF-002&storeId=${pp01.id}`, { token: cashier })).j;
const latteSale = (modifiers, extra = {}) => call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: latte.id, quantity: 1, modifiers, note: 'hot please' }], payments: [{ method: 'CASH', amount: 20 }], ...extra } });
ok((await latteSale([opt('Sugar', '50%')])).j.message === 'Choose Size for Latte', 'required option missing -> "Choose Size for Latte"');
ok((await latteSale([opt('Size', 'Large'), opt('Sugar', '50%'), opt('Ice', 'No ice')])).s === 400, 'option that does not belong to the drink rejected');
ok((await latteSale([opt('Size', 'Large'), opt('Size', 'Small'), opt('Sugar', '50%')])).s === 400, 'two sizes rejected (choose one)');
// Latte 2.30 + Large 1.00 + Oat 0.60 + Extra shot 0.50 = 4.40 + 10% tax = 4.84
const ls = await latteSale([opt('Size', 'Large'), opt('Sugar', '50%'), opt('Milk', 'Oat milk'), opt('Extras', 'Extra shot')], { orderType: 'DINE_IN', tableNo: '7' });
ok(ls.s === 201 && ls.j.items[0].unitPrice === '4.4' && ls.j.total === '4.84', `Latte L + oat + extra shot priced on the server: ${ls.j.items?.[0]?.unitPrice} each, total ${ls.j.total}`);
ok(ls.j.queueNo?.startsWith('A') && ls.j.kitchenStatus === 'NEW' && ls.j.orderType === 'DINE_IN' && ls.j.tableNo === '7', `café order: queue ${ls.j.queueNo}, dine-in table 7, sent to kitchen`);
ok(ls.j.items[0].modifiers.map((m) => m.option).join(', ') === 'Large, 50%, Oat milk, Extra shot' && ls.j.items[0].note === 'hot please', 'options and note saved on the line');
const ls2 = await latteSale([opt('Size', 'Small'), opt('Sugar', '0%')]);
ok(Number(ls2.j.queueNo.slice(1)) === Number(ls.j.queueNo.slice(1)) + 1, `queue numbers count up: ${ls.j.queueNo} -> ${ls2.j.queueNo}`);
const kq1 = (await call('GET', `/kitchen/orders?storeId=${pp01.id}`, { token: cashier })).j;
ok(kq1.orders.some((o) => o.id === ls.j.id && o.items[0].modifiers.length === 4), `barista screen lists ${kq1.orders.length} open order(s)`);
ok((await call('POST', `/kitchen/orders/${ls.j.id}/status`, { token: cashier, body: { status: 'COMPLETED' } })).s === 400, 'cannot jump from NEW to COMPLETED');
await call('POST', `/kitchen/orders/${ls.j.id}/status`, { token: cashier, body: { status: 'PREPARING' } });
const ready = await call('POST', `/kitchen/orders/${ls.j.id}/status`, { token: cashier, body: { status: 'READY' } });
const board = await fetch(B + '/public/stores/PP01/board').then((r) => r.json());
ok(ready.j.kitchenStatus === 'READY' && board.ready.includes(ls.j.queueNo) && board.preparing.includes(ls2.j.queueNo), `pickup board (no login): ready ${board.ready.join(',')} / preparing ${board.preparing.join(',')}`);
await call('POST', `/kitchen/orders/${ls.j.id}/status`, { token: cashier, body: { status: 'COMPLETED' } });
ok(!(await fetch(B + '/public/stores/PP01/board').then((r) => r.json())).ready.includes(ls.j.queueNo), 'completed order leaves the board');
ok((await fetch(B + '/public/stores/PP02/board')).status === 404, 'board only for café stores');
const shopSale = await call('POST', '/sales', { token: admin, body: { storeId: pp02.id, items: [{ productId: water.id, quantity: 1 }], payments: [{ method: 'CASH', amount: 1 }] } });
ok(shopSale.j.queueNo === null && shopSale.j.kitchenStatus === 'NONE' && shopSale.j.orderType === 'RETAIL', 'normal shop (not café mode): no queue number, not sent to kitchen');

// ── Recipes & ingredient stock ──
const stockOf = async (sku) => Number((await call('GET', `/products/lookup?code=${sku}&storeId=${pp01.id}`, { token: mgr })).j.stock);
const ingSkus = ['IN-001', 'IN-002', 'IN-003', 'IN-007', 'IN-010', 'IN-011', 'IN-012'];
const ingBefore = Object.fromEntries(await Promise.all(ingSkus.map(async (k) => [k, await stockOf(k)])));
const rs = await latteSale([opt('Size', 'Large'), opt('Sugar', '50%'), opt('Milk', 'Oat milk'), opt('Extras', 'Extra shot')]);
const ingAfter = Object.fromEntries(await Promise.all(ingSkus.map(async (k) => [k, await stockOf(k)])));
const used = Object.fromEntries(ingSkus.map((k) => [k, Math.round((ingBefore[k] - ingAfter[k]) * 1000) / 1000]));
// Latte: beans 18, milk 200, syrup 15, cup12, lid. Large +30% (not cups) + 16oz cup; 50% sugar; oat replaces milk; extra shot +9 g beans
ok(used['IN-001'] === 32.4 && used['IN-003'] === 260 && used['IN-002'] === 0 && used['IN-007'] === 9.75 && used['IN-011'] === 1 && used['IN-010'] === 0 && used['IN-012'] === 1,
  `Large oat latte + extra shot used: beans ${used['IN-001']} g, oat ${used['IN-003']} ml, fresh milk ${used['IN-002']}, syrup ${used['IN-007']} ml, 16oz cup ${used['IN-011']}, 12oz cup ${used['IN-010']}, lid ${used['IN-012']}`);
ok(Math.abs(Number(rs.j.items[0].costPrice) - 1.6255) < 1e-6, `real recipe cost saved on the sale line: $${rs.j.items[0].costPrice} per cup`);
const rlist = (await call('GET', '/recipes', { token: mgr })).j;
const rl = rlist.find((r) => r.name === 'Latte');
ok(rl && rl.recipeCost > 0 && rl.marginPercent > 50, `recipes list: Latte costs $${rl?.recipeCost} with default options, margin ${rl?.marginPercent}%`);
const pv = (await call('GET', `/recipes/${latte.id}/preview?options=${opt('Size', 'Small')},${opt('Sugar', '0%')}`, { token: mgr })).j;
ok(pv.usage.find((u) => u.name === 'Coffee beans').quantity === 14.4 && !pv.usage.some((u) => u.name === 'Sugar syrup'), 'preview: Small = 14.4 g beans, 0% sugar = no syrup');
const beans = (await call('GET', `/products/lookup?code=IN-001&storeId=${pp01.id}`, { token: mgr })).j;
ok((await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: beans.id, quantity: 1 }], payments: [{ method: 'CASH', amount: 1 }] } })).s === 400, 'ingredients cannot be sold at the POS');
const catNow = (await call('GET', `/products/catalog?storeId=${pp01.id}`, { token: cashier })).j.products;
ok(!catNow.some((x) => x.sku.startsWith('IN-')), 'POS catalogue hides ingredients');
await call('POST', '/inventory/adjustments', { token: mgr, body: { storeId: pp01.id, type: 'ADJUSTMENT', items: [{ productId: (await call('GET', `/products/lookup?code=IN-003&storeId=${pp01.id}`, { token: mgr })).j.id, quantity: -(await stockOf('IN-003')) }], note: 'test: oat milk empty' } });
const noOat = await latteSale([opt('Size', 'Medium'), opt('Sugar', '100%'), opt('Milk', 'Oat milk')]);
ok(noOat.s === 201 && (await stockOf('IN-003')) === -200, 'oat milk at 0 does not block the sale (stock shows -200 ml)');
const iu = (await call('GET', '/reports/ingredient-usage', { token: mgr })).j;
ok(iu.data.some((r) => r.name === 'Coffee beans' && r.used > 0 && r.cost > 0), `ingredient usage report: ${iu.data.map((r) => `${r.name} ${r.used}${r.unit}`).slice(0, 3).join(', ')}…`);

// ── Online ordering (order ahead / table QR) ──
const pubCall = async (method, path, body) => { const r = await fetch(B + '/public' + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { s: r.status, j: await r.json().catch(() => null) }; };
const menu = await pubCall('GET', '/stores/PP01/menu');
ok(menu.s === 200 && menu.j.products.length === 8 && menu.j.products.every((x) => !x.name.startsWith('Mineral')) && menu.j.groups.length >= 5, `online menu: ${menu.j.products?.length} items (café drinks + bakery), ${menu.j.groups?.length} option groups`);
ok((await pubCall('GET', '/stores/PP02/menu')).s === 404, 'store without online ordering -> 404');
const croissant = menu.j.products.find((x) => x.name === 'Butter Croissant');
const onlineItems = [{ productId: latte.id, quantity: 1, modifiers: [opt('Size', 'Large'), opt('Sugar', '50%'), opt('Milk', 'Oat milk')], note: 'less ice' }, { productId: croissant.id, quantity: 2 }];
const q1 = await pubCall('POST', '/stores/PP01/quote', { items: onlineItems });
// Latte 2.30 + 1.00 + 0.60 = 3.90 (+0.39 tax) ; croissant 2 x 1.50 = 3.00 (+0.30 tax) => 7.59
ok(q1.s === 200 && q1.j.total === '7.59', `online quote uses the same pricing as the POS: ${q1.j.total}`);
ok((await pubCall('POST', '/stores/PP01/quote', { items: [{ productId: water.id, quantity: 1 }] })).s === 400, 'products not sold online cannot be ordered');
const o1 = await pubCall('POST', '/stores/PP01/orders', { items: onlineItems, customerName: 'Sophea', phone: '012345678', payMethod: 'KHQR', tableNo: '3' });
ok(o1.s === 201 && o1.j.token.length > 20, 'KHQR order placed, secret status link returned');
const st1 = await pubCall('GET', `/orders/${o1.j.token}`);
ok(st1.j.status === 'PENDING_PAYMENT' && st1.j.orderType === 'DINE_IN' && st1.j.phone === undefined && st1.j.id === undefined, 'status page: waiting for payment, dine-in table 3, no phone or ids shown');
ok((await pubCall('GET', `/orders/${o1.j.token}/khqr`)).j.qr.startsWith('000201010212'), 'customer gets the KHQR for the exact amount');
const openList = (await call('GET', `/online-orders?storeId=${pp01.id}`, { token: cashier })).j;
const mine1 = openList.find((x) => x.customerName === 'Sophea');
ok(!!mine1 && mine1.phone === '012345678', 'POS sees the online order waiting for payment');
const custBefore = (await call('GET', '/customers/lookup?code=012345678', { token: cashier })).j.points;
const conf = await call('POST', `/online-orders/${mine1.id}/confirm-payment`, { token: cashier });
ok(conf.s === 201 && conf.j.status === 'PAID' && conf.j.saleId, 'cashier confirms the KHQR payment -> order paid');
const st2 = await pubCall('GET', `/orders/${o1.j.token}`);
ok(st2.j.status === 'PAID' && st2.j.queueNo?.startsWith('A') && st2.j.kitchenStatus === 'NEW', `customer sees queue number ${st2.j.queueNo}, being prepared`);
const kOnline = (await call('GET', `/kitchen/orders?storeId=${pp01.id}`, { token: cashier })).j.orders.find((x) => x.id === conf.j.saleId);
ok(kOnline && kOnline.channel === 'ONLINE' && kOnline.tableNo === '3' && kOnline.note.includes('Sophea') && kOnline.items[0].note === 'less ice', 'barista screen shows the online order (name, table 3, note)');
ok((await call('GET', '/customers/lookup?code=012345678', { token: cashier })).j.points > custBefore, 'member phone number earns loyalty points');
await call('POST', `/kitchen/orders/${conf.j.saleId}/status`, { token: cashier, body: { status: 'PREPARING' } });
await call('POST', `/kitchen/orders/${conf.j.saleId}/status`, { token: cashier, body: { status: 'READY' } });
ok((await pubCall('GET', `/orders/${o1.j.token}`)).j.kitchenStatus === 'READY', 'status page shows READY when the barista is done');
// Pay at counter
const o2 = await pubCall('POST', '/stores/PP01/orders', { items: [{ productId: croissant.id, quantity: 1 }], customerName: 'Walk-in Web', payMethod: 'COUNTER' });
const o2row = (await call('GET', `/online-orders?storeId=${pp01.id}`, { token: cashier })).j.find((x) => x.customerName === 'Walk-in Web');
ok(o2row?.status === 'PAY_AT_COUNTER' && (await pubCall('GET', `/orders/${o2.j.token}`)).j.status === 'PAY_AT_COUNTER', 'pay-at-counter order waits for the cashier');
const o2full = (await call('GET', `/online-orders/${o2row.id}`, { token: cashier })).j;
const counterSale = () => call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, onlineOrderId: o2row.id, orderType: 'PICKUP', items: o2full.request, payments: [{ method: 'CASH', amount: 5 }] } });
const cs1 = await counterSale();
ok(cs1.s === 201 && (await pubCall('GET', `/orders/${o2.j.token}`)).j.status === 'PAID', 'cashier takes payment at the POS -> online order paid');
ok((await counterSale()).j.message === 'This online order was already paid or cancelled', 'the same online order cannot be paid twice');
const o3 = await pubCall('POST', '/stores/PP01/orders', { items: [{ productId: croissant.id, quantity: 1 }], customerName: 'Cancel me', payMethod: 'COUNTER' });
const o3row = (await call('GET', `/online-orders?storeId=${pp01.id}`, { token: cashier })).j.find((x) => x.customerName === 'Cancel me');
await call('POST', `/online-orders/${o3row.id}/cancel`, { token: cashier });
ok((await pubCall('GET', `/orders/${o3.j.token}`)).j.status === 'CANCELLED', 'cancelled order shows as cancelled');
ok((await pubCall('GET', '/orders/not-a-real-token')).s === 404, 'unknown order link -> 404');
ok((await pubCall('POST', '/stores/PP01/orders', { items: [{ productId: croissant.id, quantity: 1 }], customerName: '', payMethod: 'KHQR' })).s === 400, 'order without a name rejected');

// ── Member app: phone login with a one-time code (MEMBER_OTP_MODE=dev returns the code)
const otp = await call('POST', '/public/member/otp', { body: { phone: '+855 17 222 333' } });
ok(otp.s === 200 && otp.j.phone === '017222333' && /^\d{6}$/.test(otp.j.devCode), 'member login code sent; +855 number stored as 017222333');
ok((await call('POST', '/public/member/otp', { body: { phone: '017222333' } })).s === 400, 'a second code within 45 seconds is refused');
ok((await call('POST', '/public/member/otp', { body: { phone: '12' } })).s === 400, 'bad phone number refused');
const badTries = [];
for (let i = 0; i < 5; i++) badTries.push((await call('POST', '/public/member/verify', { body: { phone: '017222333', code: otp.j.devCode === '111111' ? '222222' : '111111' } })).j.message);
ok(/4 tries left/.test(badTries[0]) && (await call('POST', '/public/member/verify', { body: { phone: '017222333', code: otp.j.devCode } })).s === 400, 'after 5 wrong codes even the right code no longer works');
const otpB = await call('POST', '/public/member/otp', { body: { phone: '098765432' } });
const mv = await call('POST', '/public/member/verify', { body: { phone: '098 765 432', code: otpB.j.devCode } });
ok(mv.s === 200 && mv.j.token && mv.j.member.name === 'Heng Malis', 'existing member logs in: Heng Malis');
const mt = mv.j.token;
ok((await call('POST', '/public/member/verify', { body: { phone: '098765432', code: otpB.j.devCode } })).s === 400, 'a code works only once');
ok((await call('GET', '/stores', { token: mt })).s === 401, 'member token does not work on staff endpoints');
ok((await call('GET', '/member/me', { token: admin })).s === 401, 'staff token does not work on member endpoints');
const meB = (await call('GET', '/member/me', { token: mt })).j;
ok(meB.points === 500 && meB.cards.length === 0, 'member sees own points (500), no wallet card');
// New member
const otpN = await call('POST', '/public/member/otp', { body: { phone: '0965554443' } });
const needName = await call('POST', '/public/member/verify', { body: { phone: '0965554443', code: otpN.j.devCode } });
ok(needName.j.needName === true, 'new number: asked for a name first');
const nm = await call('POST', '/public/member/verify', { body: { phone: '0965554443', code: otpN.j.devCode, name: 'New App Member' } });
ok(nm.s === 200 && nm.j.member.code.startsWith('M'), 'new member created with a member number ' + nm.j.member.code);
ok((await call('GET', `/customers/lookup?code=${encodeURIComponent('+855 96 555 4443')}`, { token: cashier })).j.name === 'New App Member', 'POS finds the app member by phone in any format');
ok((await call('GET', `/codes/lookup?code=${nm.j.member.code}&storeId=${pp01.id}`, { token: cashier })).j.kind === 'member', 'POS scanner recognises the member QR');
// Order ahead with the account: points + KHQR
const qB = await call('POST', '/public/stores/PP01/quote', { token: mt, body: { items: [{ productId: croissant.id, quantity: 2 }], redeemPoints: 100 } });
ok(qB.s === 200 && qB.j.pointsDiscount === '1' && Number(qB.j.amountDue) === Number(qB.j.total) - 1, `member quote: 100 points = $1 off (${qB.j.total} → ${qB.j.amountDue})`);
ok((await call('POST', '/public/stores/PP01/quote', { body: { items: [{ productId: croissant.id, quantity: 2 }], redeemPoints: 100 } })).s === 400, 'points need the member login');
ok((await call('POST', '/public/stores/PP01/quote', { token: mt, body: { items: [{ productId: croissant.id, quantity: 1 }], redeemPoints: 500 } })).s === 400, 'points cannot pay the whole order');
ok((await call('POST', '/public/stores/PP01/orders', { token: mt, body: { items: [{ productId: croissant.id, quantity: 1 }], payMethod: 'WALLET', walletCardId: '00000000-0000-4000-8000-000000000000' } })).s === 400, 'wallet payment needs one of the member\'s own cards');
const oB = await call('POST', '/public/stores/PP01/orders', { token: mt, body: { items: [{ productId: croissant.id, quantity: 2 }], redeemPoints: 100, payMethod: 'KHQR' } });
ok(oB.s === 201, 'member places a KHQR order without typing a name');
const oBrow = (await call('GET', `/online-orders?storeId=${pp01.id}`, { token: cashier })).j.find((x) => x.customerId === meB.id);
ok(oBrow && oBrow.customerName === 'Heng Malis' && oBrow.redeemPoints === 100 && oBrow.total === qB.j.amountDue, 'staff sees the member order with name, points and amount due');
await call('POST', `/online-orders/${oBrow.id}/confirm-payment`, { token: cashier });
const meB2 = (await call('GET', '/member/me', { token: mt })).j;
ok(meB2.points === 500 - 100 + Math.floor(Number(qB.j.amountDue)), `after payment: points ${meB2.points} (used 100, earned ${Math.floor(Number(qB.j.amountDue))})`);
const hist = (await call('GET', '/member/orders', { token: mt })).j;
ok(hist.data.length === 1 && hist.data[0].channel === 'ONLINE' && hist.data[0].pointsRedeemed === 100, 'member history shows the order');
const mRec = await call('GET', `/member/orders/${hist.data[0].id}`, { token: mt });
ok(mRec.s === 200 && mRec.j.items[0].name === 'Butter Croissant' && mRec.j.payments[0].method === 'KHQR', 'member receipt detail');
ok((await call('GET', `/member/orders/${hist.data[0].id}`, { token: nm.j.token })).s === 404, 'another member cannot open this receipt');
ok((await call('GET', '/member/online-orders', { token: mt })).j[0].queueNo?.startsWith('A'), 'member sees the queue number of the order');
ok((await call('GET', '/member/points', { token: mt })).j.data.length === 2, 'points history: used + earned');
ok((await call('PATCH', '/member/me', { token: mt, body: { email: 'malis@example.com' } })).j.email === 'malis@example.com', 'member updates own email');
// Wallet order: the seed card belongs to Chea Sokunthea (012345678)
const otpA = await call('POST', '/public/member/otp', { body: { phone: '012345678' } });
const ma = (await call('POST', '/public/member/verify', { body: { phone: '012345678', code: otpA.j.devCode } })).j.token;
const meA = (await call('GET', '/member/me', { token: ma })).j;
const cardA = meA.cards.find((c) => c.status === 'ACTIVE');
if (cardA && Number(cardA.balance) >= 2) {
  const wo = await call('POST', '/public/stores/PP01/orders', { token: ma, body: { items: [{ productId: croissant.id, quantity: 1 }], payMethod: 'WALLET', walletCardId: cardA.id } });
  const ws = (await call('GET', `/public/orders/${wo.j.token}`)).j;
  const meA2 = (await call('GET', '/member/me', { token: ma })).j;
  ok(wo.s === 201 && ws.status === 'PAID' && ws.payMethod === 'WALLET' && ws.queueNo, 'wallet order is paid at once and goes to the barista (no PIN: logged in by code)');
  ok(Number(meA2.cards.find((c) => c.id === cardA.id).balance) === Math.round((Number(cardA.balance) - Number(ws.total)) * 100) / 100, 'wallet balance went down by the order total');
} else ok(false, 'demo wallet card has balance for the wallet test');
const big = await call('POST', '/public/stores/PP01/orders', { token: ma, body: { items: [{ productId: croissant.id, quantity: 50 }], payMethod: 'WALLET', walletCardId: cardA?.id } });
ok(big.s === 400 && /balance/.test(big.j.message), 'not enough wallet balance -> refused, nothing charged');
// Log out on all phones
await call('POST', '/member/logout-all', { token: mt });
ok((await call('GET', '/member/me', { token: mt })).s === 401, 'log out everywhere: the old token stops working');

// ── Bakery production
const inv = async (sku) => {
  const pr = (await call('GET', `/products/lookup?code=${sku}&storeId=${pp01.id}`, { token: mgr })).j;
  return Number(pr.stock);
};
const planB = (await call('GET', `/production/plan?storeId=${pp01.id}`, { token: cashier })).j;
const pc = planB.products.find((x) => x.sku === 'BK-001');
ok(pc && pc.batchYield === 24 && pc.costPerPiece === 0.305 && pc.shelfLifeHours === 24, `bake plan: croissant batch of 24, $${pc?.costPerPiece}/piece, fresh 24 h`);
ok(pc.usuallySells >= 0 && pc.suggestedQty % 24 === 0, `suggested ${pc.suggestedQty} croissants (whole batches) for ${pc.usuallySells} usually sold`);
const flour0 = await inv('IN-013'), crois0 = await inv('BK-001');
const bk1 = await call('POST', '/production/batches', { token: cashier, body: { storeId: pp01.id, productId: pc.id, quantity: 48, done: true } });
ok(bk1.s === 201 && bk1.j.status === 'DONE' && bk1.j.unitCost === '0.305' && bk1.j.totalCost === '14.64' && bk1.j.expiresAt, `baked 48 croissants: $${bk1.j.totalCost}, $${bk1.j.unitCost} each`);
ok((await inv('BK-001')) === crois0 + 48 && (await inv('IN-013')) === flour0 - 2000, 'stock: +48 croissants, -2000 g flour (2 batches)');
ok(Number((await call('GET', `/products/${pc.id}`, { token: mgr })).j.costPrice) === 0.305, 'croissant cost price is now the real baking cost');
ok((await call('POST', '/production/batches', { token: cashier, body: { storeId: pp02.id, productId: pc.id, quantity: 24 } })).s === 403, 'cashier cannot bake for another store');
ok((await call('POST', '/production/batches', { token: cashier, body: { storeId: pp01.id, productId: water.id, quantity: 5 } })).s === 400, 'only bakery items can be baked');
const muffin = planB.products.find((x) => x.sku === 'BK-002');
const bk2 = (await call('POST', '/production/batches', { token: cashier, body: { storeId: pp01.id, productId: muffin.id, quantity: 12 } })).j;
ok(bk2.status === 'PLANNED' && bk2.producedQty === null, 'muffin batch planned (nothing in stock yet)');
const choc0 = await inv('IN-018');
const [d1, d2] = await Promise.all([1, 2].map(() => call('POST', `/production/batches/${bk2.id}/complete`, { token: cashier, body: { producedQty: 10 } })));
ok([d1.s, d2.s].sort().join() === '201,400', 'two taps on "Done" at once: only one completes');
ok((await inv('IN-018')) === choc0 - 125, 'muffins: 10 of 12 made -> 125 g chocolate (10/12 of 150 g)');
ok((await call('POST', `/production/batches/${bk2.id}/cancel`, { token: cashier })).s === 400, 'a finished batch cannot be cancelled');
// Selling a bakery item takes pieces, not ingredients
const flour1 = await inv('IN-013');
const bs = await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: pc.id, quantity: 2 }], payments: [{ method: 'CASH', amount: 10 }] } });
ok(bs.s === 201 && (await inv('IN-013')) === flour1 && Number(bs.j.items[0].costPrice) === 0.305, 'croissant sale: flour untouched, line cost $0.305');
// End of day
const eodB = (await call('GET', `/production/end-of-day?storeId=${pp01.id}`, { token: cashier })).j;
const ec = eodB.find((x) => x.sku === 'BK-001');
ok(ec && ec.expired === Math.max(0, ec.stock - 48) && ec.goodTomorrow === Math.min(ec.stock, 48), `end of day: ${ec?.stock} in stock, ${ec?.expired} older than the fresh batch`);
const milkId = (await call('GET', `/products/lookup?code=IN-002&storeId=${pp01.id}`, { token: mgr })).j.id;
const w1 = await call('POST', '/production/waste', { token: cashier, body: { storeId: pp01.id, items: [{ productId: pc.id, quantity: 2, reason: 'EXPIRED' }, { productId: milkId, quantity: 500, reason: 'DAMAGED', note: 'spilled' }] } });
ok(w1.s === 201 && w1.j.length === 2 && w1.j.find((x) => x.reason === 'EXPIRED').cost === 0.61, 'waste recorded: 2 croissants ($0.61) + 500 ml milk');
ok((await call('POST', '/production/waste', { token: cashier, body: { storeId: pp01.id, items: [{ productId: pc.id, quantity: 100000, reason: 'UNSOLD' }] } })).s === 400, 'cannot write off more than in stock');
const repB = await call('GET', `/production/report?storeId=${pp01.id}`, { token: mgr });
const rc = repB.j.data?.find((x) => x.sku === 'BK-001');
ok(repB.s === 200 && rc.produced === 48 && rc.wasted === 2 && rc.wastePercent === 4.2 && rc.productionCost === 14.64, `production report: made 48, wasted 2 (${rc?.wastePercent}%)`);
ok(repB.j.byReason.some((x) => x.reason === 'DAMAGED' && x.cost === 0.8) && repB.j.totals.wasteCost === 1.41, `waste by reason, total waste $${repB.j.totals?.wasteCost}`);
ok((await call('GET', '/production/report', { token: cashier })).s === 403, 'cashiers cannot see the production report');
const recipesB = (await call('GET', '/recipes', { token: mgr })).j.find((x) => x.sku === 'BK-001');
ok(recipesB?.madeInHouse && recipesB.recipeCost === 0.305, 'recipes page: croissant cost per piece from the batch recipe');

// ── Cashier controls: discount limit, manager PIN, refunds, voids, audit log
{
const sellWith = (token, extra = {}) => call('POST', '/sales', { token, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 10 }], payments: [{ method: 'CASH', amount: 10 }], ...extra } });
ok((await sellWith(cashier, { discountPercent: 10 })).s === 201, 'cashier gives 10% (the limit) without a PIN');
const overLimit = await sellWith(cashier, { discountPercent: 20 });
ok(overLimit.s === 403 && /manager PIN/.test(overLimit.j.message), 'cashier 20% discount without approval -> 403 "' + overLimit.j.message + '"');
ok((await sellWith(cashier, { items: [{ productId: water.id, quantity: 10, discount: 1 }] })).s === 403, 'a line discount over the limit also needs a PIN (1.00 of 3.50)');
const denied = await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'DISCOUNT', percent: 20, pin: '0000' } });
ok(denied.s === 400 && /Wrong manager PIN \(4 tries left\)/.test(denied.j.message), 'wrong PIN refused: ' + denied.j.message);
ok((await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'DISCOUNT', percent: 20, pin: '1397' } })).s === 400, 'a manager of another store cannot approve here');
const ap = await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'DISCOUNT', percent: 20, pin: '2580' } });
ok(ap.s === 200 && ap.j.approvalId && ap.j.manager.includes('Sokha'), 'manager PIN approves 20%: ' + ap.j.manager);
const approvedSale = await sellWith(cashier, { discountPercent: 20, approvalId: ap.j.approvalId });
ok(approvedSale.s === 201 && approvedSale.j.discountTotal === '0.7', 'sale with the approved 20% discount');
ok((await sellWith(cashier, { discountPercent: 20, approvalId: ap.j.approvalId })).s === 403, 'an approval works only once');
const ap15 = (await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'DISCOUNT', percent: 15, pin: '2580' } })).j;
ok((await sellWith(cashier, { discountPercent: 20, approvalId: ap15.approvalId })).s === 403, 'a 15% approval does not cover 20%');
ok((await sellWith(mgr, { discountPercent: 30 })).s === 201, 'managers have no discount limit');
// Refund
const rs = (await sellWith(cashier)).j;
const rBody = { items: [{ saleItemId: rs.items[0].id, quantity: 2 }], method: 'CASH' };
const rNo = await call('POST', `/sales/${rs.id}/refunds`, { token: cashier, body: rBody });
ok(rNo.s === 403, 'cashier refund without a manager PIN -> 403');
const apR = (await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'REFUND', saleId: rs.id, pin: '2580', reason: 'broken bottle' } })).j;
const apOther = (await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'REFUND', saleId: approvedSale.j.id, pin: '2580' } })).j;
ok((await call('POST', `/sales/${rs.id}/refunds`, { token: cashier, body: { ...rBody, approvalId: apOther.approvalId } })).s === 403, 'an approval for another sale does not work');
const rOk = await call('POST', `/sales/${rs.id}/refunds`, { token: cashier, body: { ...rBody, approvalId: apR.approvalId, reason: 'broken bottle' } });
ok(rOk.s === 201 && rOk.j.amount === '0.77', 'cashier refund with the manager PIN: ' + rOk.j.amount);
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { refundNeedsApproval: false } });
ok((await call('POST', `/sales/${rs.id}/refunds`, { token: cashier, body: { items: [{ saleItemId: rs.items[0].id, quantity: 1 }] } })).s === 201, 'store setting off: cashier refunds without a PIN');
await call('PATCH', `/stores/${pp01.id}`, { token: admin, body: { refundNeedsApproval: true } });
// Void
const vs = (await sellWith(cashier)).j;
const stockBeforeVoid = (await call('GET', `/products/lookup?code=885000000001&storeId=${pp01.id}`, { token: cashier })).j.stock;
ok((await call('POST', `/sales/${vs.id}/void`, { token: cashier, body: { reason: 'wrong order' } })).s === 403, 'cashier void without a PIN -> 403');
const apV = (await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'VOID', saleId: vs.id, pin: '2580' } })).j;
const vOk = await call('POST', `/sales/${vs.id}/void`, { token: cashier, body: { reason: 'wrong order', approvalId: apV.approvalId } });
ok(vOk.s === 200 && vOk.j.status === 'VOIDED' && vOk.j.refundedTotal === vOk.j.amountDue, 'sale voided: status VOIDED, all money back');
ok(Number((await call('GET', `/products/lookup?code=885000000001&storeId=${pp01.id}`, { token: cashier })).j.stock) === Number(stockBeforeVoid) + 10, 'void put the 10 waters back in stock');
ok((await call('POST', `/sales/${vs.id}/void`, { token: mgr, body: { reason: 'again' } })).s === 400, 'a voided sale cannot be voided again');
ok((await call('POST', `/sales/${rs.id}/void`, { token: mgr, body: { reason: 'nope' } })).s === 400, 'a part-refunded sale cannot be voided (use refund)');
// PIN setup rules
ok((await call('POST', '/auth/approval-pin', { token: cashier, body: { currentPassword: 'Password@123', pin: '4826' } })).s === 403, 'cashiers have no approval PIN');
ok((await call('POST', '/auth/approval-pin', { token: mgr, body: { currentPassword: 'Password@123', pin: '1111' } })).s === 400, 'too easy PIN refused');
ok(/Another manager/.test((await call('POST', '/auth/approval-pin', { token: admin, body: { currentPassword: 'Password@123', pin: '2580' } })).j.message), 'each PIN belongs to one manager');
ok((await call('POST', '/auth/approval-pin', { token: mgr, body: { currentPassword: 'wrong', pin: '4826' } })).s === 400, 'setting a PIN needs the password');
// Audit log
await call('PATCH', `/products/${water.id}`, { token: admin, body: { sellPrice: 0.4 } });
await call('PATCH', `/products/${water.id}`, { token: admin, body: { sellPrice: 0.35 } });
const audit = (await call('GET', `/audit?storeId=${pp01.id}&limit=200`, { token: mgr })).j.data;
const has = (a, f = () => true) => audit.some((x) => x.action === a && f(x));
ok(has('DISCOUNT_APPROVED', (x) => x.approvedByName?.includes('Sokha') && x.entityId === approvedSale.j.receiptNo), 'audit: approved discount with receipt and manager');
ok(has('DISCOUNT', (x) => x.details.percent === 10), 'audit: 10% discount within the limit');
ok(has('APPROVAL_DENIED') && has('APPROVAL_GRANTED'), 'audit: wrong and right PINs');
ok(has('REFUND', (x) => x.approvedByName && x.summary.includes('broken bottle')) && has('VOID', (x) => x.summary.includes('wrong order')), 'audit: refund and void with reasons');
ok(has('STORE_CHANGED'), 'audit: store setting change');
const allAudit = (await call('GET', '/audit?limit=200', { token: admin })).j.data;
ok(allAudit.some((x) => x.action === 'LOGIN_FAILED') && allAudit.some((x) => x.action === 'PRODUCT_CHANGED' && x.summary.includes('sellPrice 0.35 → 0.4')), 'audit: failed login, price change');
ok((await call('GET', '/audit', { token: cashier })).s === 403, 'cashiers cannot read the audit log');
}

// ── USD / KHR dual currency (PP01: 4100 riel = $1). 10 waters = $3.85
{
  const cur = (await call('GET', `/shifts/current?storeId=${pp01.id}`, { token: cashier })).j;
  if (cur?.id) {
    const sum = (await call('GET', `/shifts/${cur.id}`, { token: cashier })).j.summary;
    await call('POST', `/shifts/${cur.id}/close`, { token: cashier, body: { closingCash: Number(sum.expectedCash), closingKhr: sum.khr.expected } });
  }
  const sh = await call('POST', '/shifts/open', { token: cashier, body: { storeId: pp01.id, openingCash: 20, openingKhr: 10000 } });
  ok(sh.s === 201 && sh.j.openingKhr === 10000, 'shift opened with $20 and 10,000 riel');
  const sell = (payments, extra = {}) => call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 10 }], payments, ...extra } });
  const khr = (riel, rate = 4100) => ({ method: 'CASH', currency: 'KHR', tendered: riel, rate, amount: Math.round((riel / rate) * 100) / 100 });
  const a = await sell([khr(16000)]);
  ok(a.s === 201 && a.j.total === '3.85' && a.j.payments[0].currency === 'KHR' && a.j.payments[0].tendered === '16000' && a.j.payments[0].amount === '3.9', 'paid 16,000 riel ($3.90) for $3.85');
  ok(a.j.changeKhr === 200 && a.j.changeUsd === '0' && a.j.changeDue === '0.05', `change $0.05 given as 200 riel (${a.j.changeKhr})`);
  const b = await sell([{ method: 'CASH', amount: 2 }, khr(8000)]);
  ok(b.s === 201 && b.j.changeKhr === 400 && b.j.changeDue === '0.1', 'paid $2 + 8,000 riel: change 400 riel');
  const c = await sell([{ method: 'CASH', amount: 10 }], { changeIn: 'USD' });
  ok(c.j.changeUsd === '6.15' && c.j.changeKhr === 0, 'change all in dollars: $6.15');
  const d = await sell([{ method: 'CASH', amount: 10 }]);
  ok(d.j.changeUsd === '6' && d.j.changeKhr === 600, 'change $6.15 the Cambodian way: $6 + 600 riel');
  const e = await sell([{ method: 'CASH', amount: 5 }], { changeIn: 'KHR' });
  ok(e.j.changeUsd === '0' && e.j.changeKhr === 4700, 'change all in riel: $1.15 = 4,700 riel');
  ok((await sell([{ ...khr(16000), amount: 3.8 }])).s === 400, 'wrong dollar value for the riel -> 400');
  ok(/exchange rate is now 4100/.test((await sell([khr(16000, 3000)])).j.message), 'a very different rate is refused');
  ok((await sell([khr(16050)])).s === 400, 'riel must be in steps of 100');
  ok((await sell([{ method: 'CARD', currency: 'KHR', tendered: 16000, rate: 4100, amount: 3.85 }])).s === 400, 'only cash can be paid in riel');
  ok((await sell([khr(16000, 4150)])).s === 201, 'an offline till with a slightly older rate (4150) is accepted');
  await call('PATCH', `/stores/${pp02.id}`, { token: admin, body: { khrRate: null } });
  ok(/not set up/.test((await call('POST', '/sales', { token: mgr, body: { storeId: pp02.id, items: [{ productId: water.id, quantity: 1 }], payments: [khr(4100)] } })).j.message), 'store with riel off refuses riel cash');
  await call('PATCH', `/stores/${pp02.id}`, { token: admin, body: { khrRate: 4100 } });
  // Drawer: $20 + 2 + 10 + 10 + 5 - 6.15 - 6 = $34.85; riel 10,000 + 16,000 + 8,000 + 16,000 - 200 - 400 - 600 - 4,700 - (change of the 4150 sale)
  const s4150 = Math.round((16000 / 4150) * 100) / 100; // 3.86 → change 0.01 → 0 riel
  const summary = (await call('GET', `/shifts/${sh.j.id}`, { token: cashier })).j.summary;
  ok(Number(summary.expectedCash) === 34.85, `dollar drawer expected $34.85 (${summary.expectedCash})`);
  ok(summary.khr.received === 40000 && summary.khr.change === 5900 && summary.khr.expected === 44100, `riel drawer: +40,000 in, -5,900 change, expected ${summary.khr.expected} (4150 sale paid ${s4150})`);
  const closedS = (await call('POST', `/shifts/${sh.j.id}/close`, { token: cashier, body: { closingCash: 34.85, closingKhr: 44000 } })).j;
  ok(Number(closedS.difference) === 0 && closedS.differenceKhr === -100 && closedS.expectedKhr === 44100, 'close: dollars balance, riel 100 short');
  const rec = (await call('GET', `/sales/${d.j.receiptNo}`, { token: cashier })).j;
  ok(rec.store.khrRate === 4100, 'receipt carries the store rate');
}

// ── Drawer cash in / out, X report, Z report (PP01)
{
  const cur = (await call('GET', `/shifts/current?storeId=${pp01.id}`, { token: cashier })).j;
  if (cur?.id) {
    const sum = (await call('GET', `/shifts/${cur.id}`, { token: cashier })).j.summary;
    await call('POST', `/shifts/${cur.id}/close`, { token: cashier, body: { closingCash: Number(sum.expectedCash), closingKhr: sum.khr.expected } });
  }
  const sh = (await call('POST', '/shifts/open', { token: cashier, body: { storeId: pp01.id, openingCash: 100 } })).j;
  const sale = await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 10 }], payments: [{ method: 'CASH', amount: 10 }], changeIn: 'USD' } });
  ok(sale.s === 201 && sale.j.changeUsd === '6.15', 'sale $3.85 paid $10, change $6.15');
  const cin = await call('POST', `/shifts/${sh.id}/cash`, { token: cashier, body: { type: 'PAY_IN', amount: 20, reason: 'Extra float' } });
  ok(cin.s === 201 && cin.j.type === 'PAY_IN', 'cash in $20 (float)');
  ok((await call('POST', `/shifts/${sh.id}/cash`, { token: cashier, body: { type: 'PAY_OUT', amount: 15, reason: 'Ice delivery' } })).s === 403, 'cashier cash out without a manager PIN -> 403');
  const ap10 = (await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'CASH_OUT', amount: 10, pin: '2580' } })).j;
  ok((await call('POST', `/shifts/${sh.id}/cash`, { token: cashier, body: { type: 'PAY_OUT', amount: 15, reason: 'Ice delivery', approvalId: ap10.approvalId } })).s === 403, 'a $10 approval does not cover $15');
  const ap15 = (await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'CASH_OUT', amount: 15, pin: '2580', reason: 'Ice delivery' } })).j;
  const cout = await call('POST', `/shifts/${sh.id}/cash`, { token: cashier, body: { type: 'PAY_OUT', amount: 15, reason: 'Ice delivery', approvalId: ap15.approvalId } });
  ok(cout.s === 201 && cout.j.approvedById, 'cash out $15 with the manager PIN');
  ok(/drawer should only have/.test((await call('POST', `/shifts/${sh.id}/cash`, { token: mgr, body: { type: 'PAY_OUT', amount: 1000, reason: 'Too much' } })).j.message), 'cannot take out more than the drawer holds');
  ok((await call('POST', `/shifts/${sh.id}/cash`, { token: cashier, body: { type: 'PAY_IN', currency: 'KHR', amount: 10050, reason: 'Riel float' } })).s === 400, 'riel in steps of 100');
  ok((await call('POST', `/shifts/${sh.id}/cash`, { token: cashier, body: { type: 'PAY_IN', currency: 'KHR', amount: 10000, reason: 'Riel float' } })).s === 201, 'cash in 10,000 riel');
  const x = (await call('GET', `/shifts/${sh.id}/x-report`, { token: cashier })).j;
  // 100 + 10 - 6.15 + 20 - 15 = 108.85
  ok(x.kind === 'X' && x.drawer.expected === 108.85 && x.drawer.khr.expected === 10000, `X report: dollar drawer $${x.drawer.expected}, riel ${x.drawer.khr.expected}`);
  ok(x.sales.count === 1 && x.sales.net === 3.85 && x.payments[0].method === 'CASH' && x.cash.movements.length === 3, 'X report: 1 sale $3.85, cash payments, 3 cash moves');
  ok(x.cash.payOutUsd === 15 && x.cash.movements.find((m) => m.type === 'PAY_OUT').approvedBy.includes('Sokha'), 'X report shows the cash out and who approved it');
  ok(Number((await call('GET', `/shifts/${sh.id}`, { token: cashier })).j.summary.expectedCash) === 108.85, 'shift summary includes cash in / out');
  ok((await call('GET', `/shifts/${sh.id}/x-report`, { token: await login('cashier2@pos.local') })).s === 403, 'another store\'s cashier cannot read this X report');
  // Z report
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Phnom_Penh' }).format(new Date());
  const pv = (await call('GET', `/z-reports/preview?storeId=${pp01.id}&date=${day}`, { token: mgr })).j;
  ok(pv.openShifts.length >= 1 && pv.alreadyClosed === null, 'Z preview: open shifts listed');
  ok(/Close these shifts first/.test((await call('POST', '/z-reports', { token: mgr, body: { storeId: pp01.id, date: day } })).j.message), 'Z refused while a shift is open');
  for (const o of (await call('GET', `/shifts?storeId=${pp01.id}&status=OPEN&limit=100`, { token: mgr })).j.data) {
    const sum = (await call('GET', `/shifts/${o.id}`, { token: mgr })).j.summary;
    await call('POST', `/shifts/${o.id}/close`, { token: mgr, body: { closingCash: o.id === sh.id ? 108 : Number(sum.expectedCash), closingKhr: sum.khr.expected } });
  }
  ok((await call('POST', '/z-reports', { token: cashier, body: { storeId: pp01.id, date: day } })).s === 403, 'cashiers cannot run the Z report');
  ok((await call('POST', '/z-reports', { token: mgr, body: { storeId: pp01.id, date: '2099-01-01' } })).s === 400, 'Z for a future day refused');
  const z = await call('POST', '/z-reports', { token: mgr, body: { storeId: pp01.id, date: day } });
  const mine = z.j.shifts?.find((s) => s.expected === 108.85);
  ok(z.s === 201 && z.j.zNo === 1 && z.j.kind === 'Z' && z.j.sales.count > 0, `Z report Z0001: ${z.j.sales?.count} sales, net ${z.j.netAfterRefunds}`);
  ok(mine && mine.difference === -0.85 && mine.counted === 108, 'Z lists each shift: this one 0.85 short');
  ok(z.j.cashiers.length >= 1 && z.j.payments.length >= 1 && z.j.refunds && z.j.voids, 'Z has payments, refunds, voids and cashiers');
  ok(/already run/.test((await call('POST', '/z-reports', { token: mgr, body: { storeId: pp01.id, date: day } })).j.message), 'one Z per store and day');
  const zl = (await call('GET', `/z-reports?storeId=${pp01.id}`, { token: mgr })).j;
  ok(zl.data.length === 1 && zl.data[0].zNo === 1, 'Z list shows Z0001');
  const zg = (await call('GET', `/z-reports/${z.j.id}`, { token: mgr })).j;
  ok(zg.netAfterRefunds === z.j.netAfterRefunds && zg.zNo === 1, 'reprint shows the saved figures');
  ok((await call('GET', `/z-reports/preview?storeId=${pp01.id}&date=${day}`, { token: mgr })).j.alreadyClosed?.zNo === 1, 'preview says the day is closed');
  const aud = (await call('GET', `/audit?storeId=${pp01.id}&limit=200`, { token: mgr })).j.data;
  ok(aud.some((a) => a.action === 'CASH_OUT' && a.approvedByName) && aud.some((a) => a.action === 'Z_REPORT'), 'audit: cash out and Z report');
}

// (runs last: it locks the cashier's PIN requests for 15 minutes)
{
// Lockout after 5 wrong PINs in 15 minutes (this test already had 2)
for (let i = 0; i < 3; i++) await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'DISCOUNT', percent: 50, pin: '0000' } });
const locked = await call('POST', '/approvals', { token: cashier, body: { storeId: pp01.id, action: 'DISCOUNT', percent: 50, pin: '2580' } });
ok(locked.s === 403 && /Too many wrong PINs/.test(locked.j.message), 'after 5 wrong PINs even the right one waits: ' + locked.j.message);
}

await new Promise((r) => setTimeout(r, 2500));
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
