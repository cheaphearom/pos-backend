// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// API test: delivery partners. Partner prices (the DP-P price group), partner orders at the POS (order number, DP-P
// prices, "Paid by partner"), refunds through the partner, no promotions / coupons / points on partner orders, the catalogue, bulk by partner, the partners report,
// commission and payouts (balance per partner), X/Z report lines per partner, search by order number, the rider pickup
// on the kitchen screen and "sold out for delivery partners".
// Needs the API on :3000 with seed data (PP01 in a group). Cleans up the partner it adds and puts DP-P back.
const API = process.env.API_URL ?? 'http://localhost:3000/api/v1';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
async function call(method, path, { token, body } = {}) {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { s: r.status, j };
}
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'Password@123' } })).j.accessToken;
const admin = await login('admin@pos.local');
const mgr = await login('manager.pp@pos.local');
const cashier = await login('cashier1@pos.local');
const stores = (await call('GET', '/stores', { token: admin })).j;
const pp01 = stores.find((s) => s.code === 'PP01');
const groups = (await call('GET', '/store-groups', { token: admin })).j.groups;
const group = groups.find((g) => g.stores.some((s) => s.id === pp01.id));
ok(!!group && !!group.code, `PP01 is in "${group?.name}" (code ${group?.code})`);
const water = (await call('GET', `/products/lookup?code=SKU-0001&storeId=${pp01.id}`, { token: admin })).j;
const walkIn = Number(water.price);
const tax = Number(pp01.taxRate ?? 0);
const withTax = (n) => Math.round(n * (1 + tax) * 100) / 100;
const r2 = (n) => Math.round(n * 100) / 100;
const dpp = (await call('GET', '/price-groups', { token: admin })).j.find((g) => g.kind === 'PARTNER');
const dppPrice = async () => (await call('GET', `/store-groups/products/${water.id}`, { token: admin })).j.groups.find((g) => g.groupId === dpp.id)?.price ?? null;
const dppStart = await dppPrice();

// 1. partners
const code = 'TP' + Date.now().toString().slice(-5);
ok((await call('POST', '/delivery-partners', { token: mgr, body: { code, name: 'Test ' + code } })).s === 403, 'a store manager cannot add partners');
ok((await call('POST', '/delivery-partners', { token: admin, body: { code: 'bad code!', name: 'x' + code } })).s === 400, 'a code with spaces is refused');
ok((await call('POST', '/delivery-partners', { token: admin, body: { code: code + 'X', name: 'x' + code, commissionPercent: 101 } })).s === 400, 'a commission over 100% is refused');
const partner = (await call('POST', '/delivery-partners', { token: admin, body: { code: code.toLowerCase(), name: 'Test ' + code, commissionPercent: 30 } })).j;
ok(partner.code === code && partner.isActive && partner.commissionPercent === 30, `partner ${partner.code} added (code in capitals, commission ${partner.commissionPercent}%)`);
ok((await call('GET', '/stores', { token: admin })).j.find((s) => s.id === pp01.id).partnerIds.includes(partner.id), 'every active store sells on the new partner');
ok((await call('POST', '/delivery-partners', { token: admin, body: { code, name: 'Other ' + code } })).s === 409, 'same code again is refused');
const seen = (await call('GET', '/delivery-partners', { token: cashier })).j.find((p) => p.id === partner.id);
ok(!!seen && seen.commissionPercent === undefined, 'the POS (a cashier) sees the partner list, without the commission');

// 2. partner price for the water: DP-P, the same for every partner and store
const set = await call('PUT', `/store-groups/products/${water.id}`, { token: admin, body: { groups: [{ groupId: dpp.id, price: 1.35 }] } });
ok(set.s === 200 && set.j.groups.find((g) => g.groupId === dpp.id)?.price === 1.35, 'DP-P price set: 1.35');
const cat = (await call('GET', `/products/catalog?storeId=${pp01.id}`, { token: cashier })).j;
const cw = cat.products.find((p) => p.id === water.id);
ok(cat.partners.some((p) => p.id === partner.id), 'the catalogue lists the partners');
ok(Number(cw.partnerPrice?.price) === 1.35, 'the catalogue has the DP-P price (offline POS)');
ok(Number(cw.price) === walkIn, `walk-in price unchanged (${walkIn})`);

// 3. a partner order
const body = (extra) => ({ storeId: pp01.id, clientRef: crypto.randomUUID(), items: [{ productId: water.id, quantity: 2 }], partnerId: partner.id, payments: [{ method: 'DELIVERY_PARTNER', amount: withTax(2.7) }], ...extra });
ok((await call('POST', '/sales', { token: cashier, body: body({}) })).s === 400, 'no order number: refused');
const orderNo = 'G-' + Date.now().toString().slice(-6);
const sale = await call('POST', '/sales', { token: cashier, body: body({ partnerOrderNo: orderNo }) });
ok(sale.s === 201 || sale.s === 200, `partner order saved (${sale.j.receiptNo ?? sale.j.message})`);
ok(Number(sale.j.items?.[0]?.unitPrice) === 1.35 && Number(sale.j.subtotal) === 2.7, `priced at the partner price: 2 × 1.35 = ${sale.j.subtotal}`);
ok(sale.j.orderType === 'DELIVERY' && sale.j.partner?.code === code && sale.j.partnerOrderNo === orderNo, 'the sale keeps DELIVERY, the partner and its order number');
ok((await call('POST', '/sales', { token: cashier, body: body({ partnerOrderNo: orderNo.toLowerCase() }) })).s === 409, 'the same order number twice is refused');

// 3b. no promotions, coupons or member points on partner orders (the partner sets the price)
const promo = (await call('POST', '/promotions', { token: admin, body: { name: 'Partner test 50%', type: 'PERCENT_OFF', value: 50, productIds: [water.id], storeIds: [pp01.id] } })).j;
const mem = (await call('GET', '/customers/lookup?code=012345678', { token: cashier })).j;
const pts0 = mem.points;
const ps = await call('POST', '/sales', { token: cashier, body: body({ partnerOrderNo: orderNo + 'P', customerId: mem.id }) });
ok(ps.s < 300 && Number(ps.j.discountTotal) === 0 && Number(ps.j.subtotal) === 2.7, `a 50% promotion is not applied to the partner order (discount ${ps.j.discountTotal ?? ps.j.message})`);
ok(ps.s < 300 && ps.j.pointsEarned === 0 && (await call('GET', '/customers/lookup?code=012345678', { token: cashier })).j.points === pts0, 'the member earns no points on a partner order');
const wp = await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 2 }], payments: [{ method: 'CASH', amount: 5 }] } });
ok(wp.s < 300 && Number(wp.j.discountTotal) > 0, `the promotion still applies to walk-in sales (discount ${wp.j.discountTotal})`);
ok((await call('POST', '/sales', { token: cashier, body: body({ partnerOrderNo: orderNo + 'C', couponCode: 'WELCOME10' }) })).s === 400, 'a coupon is refused on a partner order');
const rp = await call('POST', '/sales', { token: cashier, body: body({ partnerOrderNo: orderNo + 'R', customerId: mem.id, redeemPoints: 10 }) });
ok(rp.s === 400, 'points cannot be used on a partner order' + (rp.s === 400 ? `: "${rp.j.message}"` : ` (${rp.s})`));
await call('DELETE', `/promotions/${promo.id}`, { token: admin });
await call('POST', `/sales/${wp.j.id}/void`, { token: admin, body: { reason: 'partner test' } });
await call('POST', `/sales/${ps.j.id}/void`, { token: admin, body: { reason: 'partner test' } });
ok((await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 1 }], payments: [{ method: 'DELIVERY_PARTNER', amount: withTax(walkIn) }] } })).s === 400, '"Paid by partner" on a walk-in sale is refused');
const walk = await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 1 }], payments: [{ method: 'CASH', amount: 5 }] } });
ok(Number(walk.j.subtotal) === walkIn, `a walk-in sale still uses the walk-in price (${walk.j.subtotal})`);
const list = (await call('GET', `/sales?partnerId=${partner.id}`, { token: admin })).j;
ok(list.meta?.total >= 1 && list.data.every((x) => x.partner?.code === code) && list.data.some((x) => x.id === sale.j.id), `the sales list filters by partner (${list.meta?.total} sales, all ${code})`);

// 4. bulk +10% for partners (DP-P): 1.35 -> 1.49 / rounded 1.50
const bulk = await call('POST', '/products/bulk-price', { token: admin, body: { productIds: [water.id], scope: 'PARTNER', change: { type: 'PERCENT', value: 10 }, round: 0.05 } });
ok(bulk.s === 200 && bulk.j.rows[0].groups[0].before === 1.35 && bulk.j.rows[0].groups[0].after === 1.5, `bulk +10% for partners: 1.35 -> ${bulk.j.rows?.[0]?.groups?.[0]?.after}`);
ok(await dppPrice() === 1.5, 'the DP-P price is now 1.50');
ok(Number((await call('GET', `/products/lookup?code=SKU-0001&storeId=${pp01.id}`, { token: admin })).j.price) === walkIn, 'walk-in price still unchanged');

// 5. the report: what the partner owes
const today = new Date().toISOString().slice(0, 10);
const rep = (await call('GET', `/reports/partners?from=${today}&to=${today}&storeId=${pp01.id}`, { token: admin })).j;
const t = rep.totals?.find((x) => x.partner === code);
ok(t && t.orders === 1 && t.owed === withTax(2.7), `partners report: ${t?.orders} order, owes ${t?.owed}`);

// 5b. a refund of a partner order goes through the partner: never cash from the drawer
const one = (x) => x.j.items.map((i) => ({ saleItemId: i.id, quantity: 1 }));
const cashRf = await call('POST', `/sales/${sale.j.id}/refunds`, { token: admin, body: { items: one(sale), method: 'CASH' } });
ok(cashRf.s === 400, 'a partner order cannot be refunded in cash' + (cashRf.s === 400 ? `: "${cashRf.j.message}"` : ` (${cashRf.s})`));
ok((await call('POST', `/sales/${walk.j.id}/refunds`, { token: admin, body: { items: one(walk), method: 'DELIVERY_PARTNER' } })).s === 400, '"Paid by partner" is refused on a walk-in refund');
const rf = await call('POST', `/sales/${sale.j.id}/refunds`, { token: admin, body: { items: one(sale), reason: 'partner test' } });
ok(rf.s < 300 && rf.j.method === 'DELIVERY_PARTNER', `refund without a method: by the partner (${rf.j.method ?? rf.j.message})`);
const t2 = (await call('GET', `/reports/partners?from=${today}&to=${today}&storeId=${pp01.id}`, { token: admin })).j.totals?.find((x) => x.partner === code);
ok(t2 && Math.abs(t2.owed - (withTax(2.7) - Number(rf.j.amount))) < 0.011, `the partner now owes ${t2?.owed} (refund ${rf.j.amount})`);

// 5c. commission and payouts: one balance per partner (all stores) at head office
const c2 = r2(t2.owed * 0.3);
ok(Math.abs(t2.commission - c2) < 0.011 && Math.abs(t2.netDue - (t2.owed - t2.commission)) < 0.011, `report: commission 30% = ${t2.commission}, net due ${t2.netDue}`);
ok((await call('GET', '/delivery-partners/balances', { token: mgr })).s === 403, 'a store manager cannot see partner balances');
const bal = async () => (await call('GET', '/delivery-partners/balances', { token: admin })).j.find((b) => b.partnerId === partner.id);
const b1 = await bal();
ok(b1 && b1.owed === t2.owed && b1.commission === t2.commission && b1.netDue === t2.netDue && b1.paid === 0 && b1.balance === b1.netDue, `balance: owes ${b1?.owed} - commission ${b1?.commission} = ${b1?.balance}`);
await call('PATCH', `/delivery-partners/${partner.id}`, { token: admin, body: { commissionPercent: 10 } });
const b2 = await bal();
ok(b2.commissionPercent === 10 && b2.commission === b1.commission, 'a new commission % does not change orders already made (they keep 30%)');
ok((await call('POST', `/delivery-partners/${partner.id}/payouts`, { token: mgr, body: { amount: 1, paidOn: today } })).s === 403, 'a store manager cannot record payouts');
ok((await call('POST', `/delivery-partners/${partner.id}/payouts`, { token: admin, body: { amount: 0, paidOn: today } })).s === 400, 'a payout of 0 is refused');
ok((await call('POST', `/delivery-partners/${partner.id}/payouts`, { token: admin, body: { amount: 1, paidOn: '2999-01-01' } })).s === 400, 'a payout in the future is refused');
ok((await call('POST', `/delivery-partners/${partner.id}/payouts`, { token: admin, body: { amount: 1, paidOn: '2026-02-30' } })).s === 400, 'a date that does not exist is refused');
const po = await call('POST', `/delivery-partners/${partner.id}/payouts`, { token: admin, body: { amount: 1.25, paidOn: today, reference: ' TR-001 ', note: 'test' } });
ok(po.s < 300 && po.j.amount === 1.25 && po.j.paidOn === today && po.j.reference === 'TR-001' && !!po.j.createdBy, `payout recorded: ${po.j.amount} on ${po.j.paidOn}, ref ${po.j.reference}, by ${po.j.createdBy}`);
const b3 = await bal();
ok(b3.paid === 1.25 && b3.balance === r2(b1.netDue - 1.25) && b3.payouts === 1 && b3.lastPaidOn === today, `balance after the payout: ${b3.balance}`);
const pl = (await call('GET', `/delivery-partners/${partner.id}/payouts`, { token: admin })).j;
ok(Array.isArray(pl) && pl.length === 1 && pl[0].id === po.j.id, 'the payouts list has it');
ok((await call('DELETE', `/delivery-partners/payouts/${po.j.id}`, { token: admin })).s < 300 && (await bal()).paid === 0, 'a payout recorded by mistake can be deleted');
const pa = ((await call('GET', '/audit?limit=30', { token: admin })).j.data ?? []).map((a) => a.action);
ok(pa.includes('PARTNER_PAYOUT_RECORDED') && pa.includes('PARTNER_PAYOUT_DELETED'), 'audit log: payout recorded, payout deleted');

// 5d. at the till: X/Z report lines per partner, find by order number, rider pickup, sold out for partners
const zp = (await call('GET', `/z-reports/preview?storeId=${pp01.id}`, { token: admin })).j;
const zl = zp.partners?.find((x) => x.code === code);
ok(zl && zl.count >= 1 && zl.amount >= withTax(2.7) && zl.refunded >= Number(rf.j.amount) && Math.abs(zl.net - (zl.amount - zl.refunded)) < 0.011, `Z report: ${code} ${zl?.count} order(s) ${zl?.amount}, refunds ${zl?.refunded}`);
if (sale.j.shiftId) {
  const xr = (await call('GET', `/shifts/${sale.j.shiftId}/x-report`, { token: admin })).j;
  ok(xr.partners?.some((x) => x.code === code && x.count >= 1), `X report of the shift lists ${code}`);
}
const found = (await call('GET', `/sales?storeId=${pp01.id}&search=${encodeURIComponent(orderNo.toLowerCase())}`, { token: cashier })).j;
ok(found.data?.some((x) => x.id === sale.j.id), `a cashier finds the sale by the partner's order number (${orderNo})`);
const kq = (await call('GET', `/kitchen/orders?storeId=${pp01.id}`, { token: cashier })).j;
const ko = kq.orders?.find((o) => o.id === sale.j.id);
ok(ko && ko.partner?.code === code && ko.partnerOrderNo === orderNo, 'the kitchen screen gets the partner and its order number');
if (ko) {
  for (const st of ko.kitchenStatus === 'NEW' ? ['PREPARING', 'READY'] : ko.kitchenStatus === 'PREPARING' ? ['READY'] : []) await call('POST', `/kitchen/orders/${ko.id}/status`, { token: cashier, body: { status: st } });
  const picked = await call('POST', `/kitchen/orders/${ko.id}/status`, { token: cashier, body: { status: 'COMPLETED' } });
  ok(picked.s < 300 && picked.j.kitchenStatus === 'COMPLETED' && !!picked.j.readyAt && !!picked.j.completedAt, 'ready for the rider, then picked up (times kept)');
}
ok((await call('PUT', '/products/partner-sold-out', { token: cashier, body: { storeId: pp01.id, productId: crypto.randomUUID(), soldOut: true } })).s === 404, 'sold out: a product the store does not sell is refused');
const so = await call('PUT', '/products/partner-sold-out', { token: cashier, body: { storeId: pp01.id, productId: water.id, soldOut: true } });
ok(so.s === 200 && so.j.soldOut === true, 'a cashier marks the water sold out for delivery partners');
ok((await call('GET', `/products/partner-sold-out?storeId=${pp01.id}`, { token: cashier })).j.some((x) => x.id === water.id), 'the sold-out list has it');
ok((await call('GET', `/products/catalog?storeId=${pp01.id}`, { token: cashier })).j.products.find((x) => x.id === water.id)?.partnerSoldOut === true, 'the POS catalogue says partnerSoldOut');
const sp = await call('POST', '/sales', { token: cashier, body: body({ partnerOrderNo: orderNo + 'S' }) });
ok(sp.s === 400 && /sold out for delivery partners/.test(sp.j.message), 'a partner order with it is refused' + (sp.s === 400 ? `: "${sp.j.message}"` : ` (${sp.s})`));
const sw = await call('POST', '/sales', { token: cashier, body: { storeId: pp01.id, items: [{ productId: water.id, quantity: 1 }], payments: [{ method: 'CASH', amount: 5 }] } });
ok(sw.s < 300, 'walk-in customers can still buy it');
if (sw.s < 300) await call('POST', `/sales/${sw.j.id}/void`, { token: admin, body: { reason: 'partner test' } });
await call('PUT', '/products/partner-sold-out', { token: cashier, body: { storeId: pp01.id, productId: water.id, soldOut: false } });
ok((await call('GET', `/products/catalog?storeId=${pp01.id}`, { token: cashier })).j.products.find((x) => x.id === water.id)?.partnerSoldOut === false, 'back on delivery orders');
ok(((await call('GET', '/audit?limit=40', { token: admin })).j.data ?? []).some((a) => a.action === 'PARTNER_SOLD_OUT'), 'audit log: sold out for partners');

// 6. turn off, cannot delete with sales; the audit log has the changes
ok((await call('DELETE', `/delivery-partners/${partner.id}`, { token: admin })).s === 409, 'a partner with sales cannot be deleted');
const off = await call('PATCH', `/delivery-partners/${partner.id}`, { token: admin, body: { isActive: false } });
ok(off.j.isActive === false, 'partner turned off' + (off.s >= 400 ? ': ' + JSON.stringify(off.j) : ''));
ok((await call('POST', '/sales', { token: cashier, body: body({ partnerOrderNo: orderNo + '2', payments: [{ method: 'DELIVERY_PARTNER', amount: 3 }] }) })).s === 400, 'a turned-off partner takes no new orders');
const audit = (await call('GET', '/audit?limit=30', { token: admin })).j;
const actions = (audit.data ?? audit).map((a) => a.action);
ok(actions.includes('PARTNER_CREATED'), 'audit log: partner added');

// clean up: refund the rest of the partner order and void the walk-in sale (keeps local data tidy)
const v = await call('POST', `/sales/${sale.j.id}/refunds`, { token: admin, body: { items: one(sale), reason: 'partner test' } });
await call('POST', `/sales/${walk.j.id}/void`, { token: admin, body: { reason: 'partner test' } });
if (v.s < 300) console.log('(test sales refunded / voided)');
// its prices go too, so the turned-off test partner does not show on the product screen
await call('PUT', `/delivery-partners/products/${water.id}`, { token: admin, body: { rows: [{ partnerId: partner.id, groupId: group.id, price: null }] } });
await call('PUT', `/store-groups/products/${water.id}`, { token: admin, body: { groups: [{ groupId: dpp.id, price: dppStart }] } });
ok(await dppPrice() === dppStart, `DP-P price of the water back to ${dppStart ?? 'none'}`);
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
