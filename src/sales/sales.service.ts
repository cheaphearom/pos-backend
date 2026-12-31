// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { storePartnerIds, unlistedFor } from '../partners/group-partners';
import { channelPricesFor, mergeOptions } from '../partners/partner-pricing';
import { productOptionsFor } from '../modifiers/product-options';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { ApprovalsService, AuditService } from '../audit/audit.module';
import { changePoints, valueOfPoints } from '../customers/loyalty';
import { planPoints, sizeOfLine } from '../customers/item-points';
import { dateFilter } from '../common/date-range';
import { pageArgs, toPage } from '../common/pagination';
import { assertStoreAccess, Principal, storeScope, userIdOf } from '../common/principal';
import { InventoryService } from '../inventory/inventory.service';
import { MovementResult, StockService } from '../inventory/stock.service';
import { PrismaService } from '../prisma/prisma.service';
import { tillCode } from '../tills/tills.module';
import { WebhooksService } from '../webhooks/webhooks.service';
import { brownStatusEvent } from '../brown/brown-orders';
import { priceSale, PricingError } from './pricing';
import { applyPromotions, promosFor, promosForMember } from '../promotions/engine';
import { memberTypeId } from '../customer-types/customer-types.module';
import { PromotionsService } from '../promotions/promotions.module';
import { KhqrService } from '../payments/payments.module';
import { WalletService } from '../wallet/wallet.service';
import { CouponCheck, CouponsService } from '../coupons/coupons.module';
import { VouchersService } from '../vouchers/vouchers.module';
import { RecipesService } from '../recipes/recipes.module';
import { REPORT_TIMEZONE } from '../config';
import { khrToUsd, splitChange } from './cash';
import { CreateRefundDto, CreateSaleDto, SaleQueryDto, VoidSaleDto } from './sales.dto';
import { logEvent, rememberStoreName } from '../logging/logger';

/** A checkout error caused by the payment (KHQR, wallet, voucher, card, cash amount). */
export const PAYMENT_ERROR = /KHQR|wallet|voucher|card|wrong PIN|payment|riel|exchange rate/i;

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const ZERO = D(0);

/** Most sales in one Excel export */
export const SALES_EXPORT_MAX = 10_000;

const receiptInclude = {
  store: { select: { id: true, code: true, name: true, address: true, phone: true, currency: true, khrRate: true, receiptCompany: true, receiptCompanyKm: true, vatTin: true, receiptAddress: true, isFranchise: true } },
  cashier: { select: { id: true, fullName: true } },
  customer: { select: { id: true, code: true, name: true, phone: true, points: true } },
  items: { orderBy: { lineNo: 'asc' }, include: { promotion: { select: { id: true, name: true } } } },
  payments: true,
  refunds: { include: { items: true } },
  partner: { select: { id: true, code: true, name: true } },
} satisfies Prisma.SaleInclude;


/** The number printed on the till's offline receipt (OFF-7K2F-0002), for sales made offline. */
export const offlineNo = (s: { tillId?: string | null; offlineSeq?: number | null }) =>
  s.tillId && s.offlineSeq ? `OFF-${tillCode(s.tillId)}-${String(s.offlineSeq).padStart(4, '0')}` : null;
const withOfflineNo = <T extends { tillId?: string | null; offlineSeq?: number | null }>(s: T) => ({ ...s, offlineNo: offlineNo(s) });

@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stock: StockService,
    private readonly inventory: InventoryService,
    private readonly webhooks: WebhooksService,
    private readonly promotions: PromotionsService,
    private readonly khqr: KhqrService,
    private readonly wallet: WalletService,
    private readonly coupons: CouponsService,
    private readonly vouchers: VouchersService,
    private readonly recipes: RecipesService,
    private readonly audit: AuditService,
    private readonly approvals: ApprovalsService,
  ) {}

  /**
   * Checkout. Everything (stock, points, receipt number, payments) happens in ONE
   * database transaction: either the whole sale is saved or nothing is.
   */
  /**
   * @param opts.walletVerified the wallet owner already proved who they are (member app login),
   *        so the card PIN is not asked again.
   */
  async create(p: Principal, dto: CreateSaleDto, opts: { walletVerified?: boolean; appOrder?: boolean; brown?: boolean; memberTypeId?: string | null } = {}) {
    const start = Date.now();
    const methods = [...new Set((dto.payments ?? []).map((x) => x.method))].join(',');
    try {
      const sale = await this.createSale(p, dto, opts);
      rememberStoreName(sale.storeId, sale.store.name);
      logEvent('info', 'sale_completed', 'Sale completed', {
        storeId: sale.storeId, storeName: sale.store.name, channel: sale.channel, amount: sale.amountDue,
        items: sale.items.length, paymentMethod: methods, durationMs: Date.now() - start,
      });
      return sale;
    } catch (e) {
      const err = e as Error & { status?: number };
      const payment = err.status !== undefined && err.status < 500 && PAYMENT_ERROR.test(err.message);
      logEvent('warn', payment ? 'payment_failed' : 'sale_failed', payment ? 'Payment failed' : 'Sale failed', {
        storeId: dto.storeId, channel: dto.channel ?? 'POS', paymentMethod: methods,
        exception: err.constructor?.name, status: err.status ?? 500, reason: err.message, durationMs: Date.now() - start,
      });
      throw e;
    }
  }

  private async createSale(p: Principal, dto: CreateSaleDto, opts: { walletVerified?: boolean; appOrder?: boolean; brown?: boolean; memberTypeId?: string | null } = {}) {
    assertStoreAccess(p, dto.storeId);

    if (dto.clientRef) {
      const existing = await this.prisma.sale.findUnique({ where: { clientRef: dto.clientRef }, include: receiptInclude });
      if (existing) return existing; // already processed (retry / offline re-sync)
    }

    let offlineAt: Date | undefined;
    if (dto.offlineCreatedAt) {
      if (!dto.clientRef) throw new BadRequestException('Offline sales need a clientRef');
      offlineAt = new Date(dto.offlineCreatedAt);
      const now = Date.now();
      if (offlineAt.getTime() > now + 5 * 60_000 || offlineAt.getTime() < now - 7 * 86_400_000) {
        throw new BadRequestException('offlineCreatedAt must be within the last 7 days');
      }
    }

    const store = await this.prisma.store.findUniqueOrThrow({ where: { id: dto.storeId } });
    if (!store.isActive) throw new BadRequestException('Store is inactive');

    // Delivery partner order: the partner's order number is required, and the partner pays (settled later).
    const partner = dto.partnerId ? await this.prisma.deliveryPartner.findUnique({ where: { id: dto.partnerId }, select: { id: true, code: true, isActive: true, commissionPercent: true } }) : null;
    const partnerOrderNo = dto.partnerOrderNo?.trim() || undefined;
    if (dto.partnerId) {
      if (!partner) throw new BadRequestException('Delivery partner not found');
      // an offline sale already happened: keep it even if the partner was turned off since
      if (!partner.isActive && !offlineAt) throw new BadRequestException(`${partner.code} is turned off`);
      if (!partnerOrderNo) throw new BadRequestException(`Enter the ${partner.code} order number`);
      // the store must sell on the partner (an offline sale already happened: kept)
      const allowed = await storePartnerIds(this.prisma, store.id);
      if (!allowed.has(partner.id) && !offlineAt) throw new BadRequestException(`This store does not take ${partner.code} orders`);
      if (dto.onlineOrderId) throw new BadRequestException('An online order cannot be a delivery partner order');
      if (!offlineAt) {
        const dup = await this.prisma.sale.findFirst({ where: { partnerId: partner.id, partnerOrderNo: { equals: partnerOrderNo, mode: 'insensitive' }, status: { not: 'VOIDED' } }, select: { receiptNo: true } });
        if (dup) throw new ConflictException(`${partner.code} order ${partnerOrderNo} is already on receipt ${dup.receiptNo}`);
      }
    }
    if (!partner && dto.payments.some((x) => x.method === 'DELIVERY_PARTNER')) throw new BadRequestException('"Paid by partner" is only for delivery partner orders');

    // the sale type sets the price: dine-in, take-away or app (online order); a partner order uses the partner's prices
    // partner orders: DP-P; otherwise (BROWN App and online orders too) the store's walk-in price
    const app = !partner && (!!dto.onlineOrderId || !!opts.appOrder);
    const { lines, usage, coupon, priced } = await this.buildPricing({ ...dto, partnerId: partner?.id }, store, offlineAt, { online: app, brown: opts.brown, memberTypeId: opts.memberTypeId });

    // Cashier controls: a manual discount above the store's limit needs a manager PIN (promotions,
    // coupons and points do not count: they follow their own rules).
    const promoTotal = lines.reduce((t, l) => t.plus(l.promo), ZERO);
    const manualDiscount = priced.discountTotal.minus(promoTotal).minus(coupon?.discount ?? 0);
    const discountBase = priced.subtotal.minus(promoTotal);
    const manualPercent = discountBase.gt(0) && manualDiscount.gt(0) ? manualDiscount.div(discountBase).mul(100).toDecimalPlaces(2).toNumber() : 0;
    const discountLimit = Number(store.cashierMaxDiscountPercent);
    const discountNeedsPin = p.kind === 'user' && p.role === Role.CASHIER && manualPercent > discountLimit;
    if (discountNeedsPin && offlineAt) throw new ForbiddenException(`Discounts above ${discountLimit}% need a manager PIN and cannot be given offline`);

    // Loyalty redemption reduces the amount the customer has to pay: points off the bill, and items paid with points.
    const wholeRedeem = dto.redeemPoints ?? 0;
    const payItems = dto.items.some((i) => i.payWithPoints);
    if ((wholeRedeem || payItems) && !dto.customerId) throw new BadRequestException('Select a customer to redeem points');
    if ((wholeRedeem || payItems) && partner) throw new BadRequestException(`Points cannot be used on a ${partner.code} order`);
    if (payItems && offlineAt) throw new BadRequestException('Paying with points needs a connection and cannot be done offline');
    const pointRows = await this.prisma.productPoints.findMany({ where: { productId: { in: [...new Set(lines.map((l) => l.prod.id))] } } });
    const plan = planPoints(
      lines.map((l, i) => ({ productId: l.prod.id, name: l.prod.name, size: sizeOfLine(l.modifiers), quantity: Number(l.item.quantity), total: priced.lines[i].total, payWithPoints: !!l.item.payWithPoints })),
      pointRows,
      { total: priced.total, wholeSaleValue: valueOfPoints(wholeRedeem) },
    );
    const redeem = wholeRedeem + plan.itemRedeem;
    const pointsDiscount = plan.pointsDiscount;
    if (pointsDiscount.gt(priced.total)) throw new BadRequestException(`Points are worth ${pointsDiscount}, more than the total ${priced.total}`);
    const amountDue = plan.amountDue;

    // Payments: cash can be more than due (change is given), other methods cannot.
    const paid = dto.payments.reduce((s, x) => s.plus(x.amount), ZERO);
    const nonCash = dto.payments.filter((x) => x.method !== 'CASH').reduce((s, x) => s.plus(x.amount), ZERO);
    if (paid.lt(amountDue)) throw new BadRequestException(`Payment ${paid} is less than amount due ${amountDue}`);
    if (nonCash.gt(amountDue)) throw new BadRequestException('Card / KHQR / transfer payments cannot be more than the amount due');
    const changeDue = paid.minus(amountDue);

    // Dual currency: riel cash is checked against the store rate (5% leeway for offline tills with an older rate).
    for (const pay of dto.payments) {
      if ((pay.currency ?? 'USD') !== 'KHR') continue;
      if (pay.method !== 'CASH') throw new BadRequestException('Only cash can be paid in riel');
      if (!store.khrRate) throw new BadRequestException('Riel cash is not set up for this store');
      if (!pay.tendered || pay.tendered % 100 !== 0) throw new BadRequestException('Riel cash must be in steps of 100');
      if (!pay.rate || Math.abs(pay.rate - store.khrRate) > store.khrRate * 0.05) throw new BadRequestException(`The exchange rate is now ${store.khrRate} riel per dollar; enter the riel again`);
      if (Math.abs(khrToUsd(pay.tendered, pay.rate) - pay.amount) > 0.005) throw new BadRequestException(`${pay.tendered} riel at ${pay.rate} is ${khrToUsd(pay.tendered, pay.rate)} dollars, not ${pay.amount}`);
    }
    const change = splitChange(changeDue.toNumber(), store.khrRate, dto.changeIn);

    const userId = userIdOf(p);
    if (offlineAt && dto.payments.some((x) => x.method === 'VOUCHER')) throw new BadRequestException('Vouchers need a connection and cannot be used offline');
    const usesWallet = dto.payments.some((x) => x.method === 'WALLET');
    if (usesWallet && offlineAt) throw new BadRequestException('Wallet card payments need a connection and cannot be made offline');
    if (usesWallet && !opts.walletVerified) await this.wallet.verifyForPayment(dto.payments); // PIN checks, outside the transaction

    const shift = userId
      ? await this.prisma.shift.findFirst({ where: { storeId: dto.storeId, userId, status: 'OPEN' }, select: { id: true } })
      : null;

    let stockResults: MovementResult[] = [];
    let sale;
    try {
      sale = await this.prisma.$transaction(
        async (tx) => {
          // 1. Receipt number (locks the store row briefly so numbers never repeat).
          const [{ receipt_seq: seq }] = await tx.$queryRaw<{ receipt_seq: number }[]>`
            UPDATE stores SET receipt_seq = receipt_seq + 1 WHERE id = ${dto.storeId}::uuid RETURNING receipt_seq`;
          const receiptNo = `${store.code}-${String(seq).padStart(8, '0')}`;

          // Manager approval for a big discount: checked and used up in this transaction.
          const approvedBy = discountNeedsPin
            ? await this.approvals.consume(tx, p, dto.approvalId, { storeId: dto.storeId, action: 'DISCOUNT', percent: manualPercent, usedFor: receiptNo })
            : null;
          if (manualPercent > 0) {
            await this.audit.record(tx, p, {
              action: approvedBy ? 'DISCOUNT_APPROVED' : 'DISCOUNT', storeId: dto.storeId, entityType: 'sale', entityId: receiptNo, approvedBy,
              summary: `Manual discount ${manualPercent}% (${manualDiscount.toFixed(2)}) on ${receiptNo}${approvedBy ? `, approved by ${approvedBy.name}` : ''}`,
              details: { percent: manualPercent, amount: manualDiscount.toFixed(2), limit: discountLimit, offline: !!offlineAt },
            });
          }

          // Café mode: daily queue number (A001, A002...) in the store's time zone.
          let queueNo: string | undefined;
          if (store.hasKitchen) {
            const day = new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TIMEZONE }).format(offlineAt ?? new Date());
            const [{ seq: q }] = await tx.$queryRaw<{ seq: number }[]>`
              INSERT INTO store_day_counters (store_id, day, seq) VALUES (${dto.storeId}::uuid, ${day}::date, 1)
              ON CONFLICT (store_id, day) DO UPDATE SET seq = store_day_counters.seq + 1 RETURNING seq`;
            queueNo = 'A' + String(q).padStart(3, '0');
          }

          // 2. Save the sale.
          const created = await tx.sale.create({
            data: {
              receiptNo,
              clientRef: dto.clientRef,
              ...(offlineAt && dto.tillId && dto.offlineSeq && { tillId: dto.tillId, offlineSeq: dto.offlineSeq }),
              storeId: dto.storeId,
              shiftId: shift?.id,
              cashierId: userId,
              customerId: dto.customerId,
              channel: dto.channel ?? (p.kind === 'api_key' ? 'API' : 'POS'),
              orderType: partner ? 'DELIVERY' : dto.orderType ?? (store.hasKitchen ? 'TAKEAWAY' : 'RETAIL'),
              partnerId: partner?.id,
              partnerOrderNo: partner ? partnerOrderNo : undefined,
              partnerCommissionPct: partner?.commissionPercent, // the commission % at the time of the order
              tableNo: dto.tableNo,
              queueNo,
              kitchenStatus: store.hasKitchen ? 'NEW' : 'NONE',
              subtotal: priced.subtotal,
              discountTotal: priced.discountTotal,
              taxTotal: priced.taxTotal,
              total: priced.total,
              pointsRedeemed: redeem,
              couponCodeId: coupon?.code.id,
              couponDiscount: coupon?.discount ?? 0,
              couponName: coupon ? `${coupon.campaign.name} (${coupon.code.code})` : undefined,
              pointsDiscount,
              amountDue,
              amountPaid: paid,
              changeDue,
              changeUsd: change.usd,
              changeKhr: change.khr,
              note: dto.note,
              ...(offlineAt && { createdAt: offlineAt }),
              items: {
                create: lines.map((l, i) => ({
                  lineNo: i + 1,
                  modifiers: l.modifiers.length ? l.modifiers : undefined,
                  note: l.item.note,
                  productId: l.prod.id,
                  sku: l.prod.sku,
                  name: l.prod.name,
                  nameKm: l.prod.nameKm,
                  quantity: l.item.quantity,
                  unitPrice: l.unitPrice,
                  costPrice: usage[i].unitCost !== null ? D(usage[i].unitCost!).toDecimalPlaces(6) : l.prod.costPrice,
                  discount: priced.lines[i].discount,
                  promotionId: l.promotionId,
                  promoDiscount: l.promo,
                  taxRate: priced.lines[i].taxRate,
                  netAmount: priced.lines[i].net,
                  taxAmount: priced.lines[i].tax,
                  lineTotal: priced.lines[i].total,
                  pointsRedeemed: plan.perLine[i],
                })),
              },
              payments: {
                create: dto.payments.map((x) => ({
                  method: x.method, amount: x.amount, reference: x.reference,
                  ...(x.currency === 'KHR' && { currency: 'KHR', tendered: x.tendered, rate: x.rate }),
                })),
              },
            },
          });

          // KHQR payments must really be paid and can pay for one sale only.
          await this.khqr.claimForSale(tx, created.id, dto.storeId, dto.payments);

          if (dto.onlineOrderId) {
            const done = await tx.onlineOrder.updateMany({
              where: { id: dto.onlineOrderId, storeId: dto.storeId, status: { in: ['PAY_AT_COUNTER', 'PENDING_PAYMENT', 'FAILED'] } },
              data: { status: 'PAID', saleId: created.id, paidAt: new Date(), error: null },
            });
            if (!done.count) throw new BadRequestException('This online order was already paid or cancelled');
          }
          if (coupon) await this.coupons.redeem(tx, coupon, { saleId: created.id, storeId: dto.storeId, customerId: dto.customerId, discount: coupon.discount });
          for (const pay of dto.payments.filter((x) => x.method === 'VOUCHER')) {
            if (!pay.reference) throw new BadRequestException('Scan the voucher code');
            await this.vouchers.spend(tx, pay.reference, pay.amount, { saleId: created.id, storeId: dto.storeId, customerId: dto.customerId });
          }

          // Wallet cards: take the money off the balance (fails the whole sale if not enough).
          for (const pay of dto.payments.filter((x) => x.method === 'WALLET')) {
            await this.wallet.debitForSale(tx, pay.reference!, pay.amount, { saleId: created.id, storeId: dto.storeId, shiftId: shift?.id, userId, receiptNo });
          }

          // Last sale of each product in this store (Slow movers): kept on the store's product row, so the report
          // does not have to search the whole sales history.
          const soldAt = offlineAt ?? new Date();
          await tx.$executeRaw`
            UPDATE inventory SET last_sold_at = GREATEST(coalesce(last_sold_at, ${soldAt}), ${soldAt})
             WHERE store_id = ${dto.storeId}::uuid AND product_id IN (${Prisma.join([...new Set(lines.map((l) => l.prod.id))].map((id) => Prisma.sql`${id}::uuid`))})`;

          // 3. Take items and recipe ingredients out of stock, one change per product, sorted by
          //    product id so concurrent sales lock rows in the same order (no deadlocks).
          //    A missing ingredient never blocks a sale: its stock may go below zero (and shows as low).
          const deduct = new Map<string, { qty: Prisma.Decimal; sold: boolean; recipe: boolean }>();
          const bump = (id: string, q: Prisma.Decimal.Value, kind: 'sold' | 'recipe') => {
            const e = deduct.get(id) ?? { qty: D(0), sold: false, recipe: false };
            e.qty = e.qty.plus(q);
            e[kind] = true;
            deduct.set(id, e);
          };
          lines.forEach((l, i) => {
            if (l.prod.trackStock) bump(l.prod.id, l.item.quantity, 'sold');
            for (const [ingId, perUnit] of usage[i].perUnit) bump(ingId, D(perUnit).mul(l.item.quantity).toDecimalPlaces(3), 'recipe');
          });
          stockResults = [];
          for (const [productId, d] of [...deduct].sort(([a], [b]) => a.localeCompare(b))) {
            if (d.qty.isZero()) continue;
            stockResults.push(
              await this.stock.apply(tx, {
                storeId: dto.storeId,
                productId,
                delta: d.qty.neg(),
                type: d.sold ? 'SALE' : 'RECIPE',
                referenceType: 'SALE',
                referenceId: queueNo ? `${receiptNo} (${queueNo})` : receiptNo,
                userId,
                // Offline sales already happened in the real world, and ingredients never block a sale.
                ...((offlineAt || !d.sold) && { allowNegative: true }),
                ...(offlineAt && { note: 'Offline sale' }),
              }),
            );
          }

          // 4. Loyalty: use points, then earn points on the money actually paid.
          let pointsEarned = 0;
          if (dto.customerId) {
            if (redeem) await changePoints(tx, dto.customerId, -redeem, 'REDEEM', created.id);
            // delivery partner orders earn no points (the partner sets the price); items with their own points earn those
            pointsEarned = partner ? 0 : plan.earned;
            if (pointsEarned) await changePoints(tx, dto.customerId, pointsEarned, 'EARN', created.id);
            await tx.customer.update({
              where: { id: dto.customerId },
              data: { totalSpent: { increment: amountDue }, visitCount: { increment: 1 } },
            });
          }

          return tx.sale.update({ where: { id: created.id }, data: { pointsEarned }, include: receiptInclude });
        },
        { maxWait: 10_000, timeout: 15_000 }, // wait up to 10 s for a free database connection at busy times (Prisma default 2 s)
      );
    } catch (e) {
      // Two requests with the same clientRef at the same moment: return the one that won.
      if (dto.clientRef && e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const existing = await this.prisma.sale.findUnique({ where: { clientRef: dto.clientRef }, include: receiptInclude });
        if (existing) return existing;
      }
      throw e;
    }

    await this.webhooks.emit('sale.created', sale);
    await this.inventory.emitLowStock(stockResults);
    return sale;
  }

  /**
   * Prices a basket exactly like checkout does: store prices, drink options, recipes,
   * promotions, coupon and tax. Used by checkout and by the online-order quote.
   * `online` = only products available for online ordering.
   */
  private async buildPricing(
    dto: Pick<CreateSaleDto, 'storeId' | 'items' | 'couponCode' | 'customerId' | 'discount' | 'discountPercent' | 'partnerId'>,
    store: { taxRate: Prisma.Decimal; groupId?: string | null },
    offlineAt?: Date,
    opts: { online?: boolean; brown?: boolean; memberTypeId?: string | null } = {},
  ) {
    // Member type (STAFF, ISI…): deals limited to types apply only for the sale's member. BROWN may send the type itself.
    const typeId = opts.memberTypeId !== undefined ? opts.memberTypeId : await memberTypeId(this.prisma, dto.customerId);
    // Load products with this store's price.
    const productIds = [...new Set(dto.items.map((i) => i.productId))];
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds } },
      include: { inventory: { where: { storeId: dto.storeId }, select: { priceOverride: true, isListed: true, partnerSoldOut: true } } },
    });
    const byId = new Map(products.map((x) => [x.id, x]));
    for (const id of productIds) {
      const prod = byId.get(id);
      if (!prod) throw new BadRequestException(`Product ${id} not found`);
      if (!prod.isActive || prod.isIngredient) throw new BadRequestException(`Product ${prod.name} is not for sale`);
      if (opts.online && !prod.onlineAvailable) throw new BadRequestException(`${prod.name} cannot be ordered online`);
      // A sale made offline has already happened at the till: keep it even if the store stopped selling the product since.
      if (!offlineAt && !prod.inventory[0]?.isListed) throw new BadRequestException(`${prod.name} is not sold in this store`);
      if (dto.partnerId && !offlineAt && prod.inventory[0]?.partnerSoldOut) throw new BadRequestException(`${prod.name} is sold out for delivery partners in this store`);
    }
    // products the partner does not sell in this store's group (an offline sale already happened: kept)
    if (dto.partnerId && !offlineAt) {
      const off = await unlistedFor(this.prisma, dto.partnerId, store.groupId, productIds);
      if (off.size) throw new BadRequestException(`Not sold on this delivery partner: ${[...off].map((id) => byId.get(id)!.name).join(', ')}`);
    }

    // Drink options: check them against the product's option groups and add their prices.
    const optionIds = [...new Set(dto.items.flatMap((i) => i.modifiers ?? []))];
    const options = optionIds.length
      ? await this.prisma.modifierOption.findMany({ where: { id: { in: optionIds } }, include: { group: true } })
      : [];
    const optionById = new Map(options.map((o) => [o.id, o]));
    const groupsByProduct = new Map<string, { groupId: string; group: { name: string; minSelect: number; maxSelect: number; isActive: boolean } }[]>();
    const links = await this.prisma.productModifierGroup.findMany({ where: { productId: { in: productIds } }, include: { group: true } });
    for (const l of links) groupsByProduct.set(l.productId, [...(groupsByProduct.get(l.productId) ?? []), l]);

    // This store's own options per product (sizes with their price, the BROWN options a drink offers)
    const ownOptions = await productOptionsFor(this.prisma, dto.storeId, productIds);
    // Delivery partner order: DP-P (the same in every store). A product without a price there, and every other sale
    // (BROWN App and online orders too): the store's walk-in price (its price group, ALL-P, normal price).
    const partnerSets = dto.partnerId ? await channelPricesFor(this.prisma, 'PARTNER', productIds) : new Map();

    const baseLines = dto.items.map((i) => {
      const prod = byId.get(i.productId)!;
      const allowed = (groupsByProduct.get(prod.id) ?? []).filter((g) => g.group.isActive);
      const own = mergeOptions(ownOptions.get(prod.id) ?? [], partnerSets.get(prod.id)?.options);
      const chosen = (i.modifiers ?? []).map((id) => {
        const o = optionById.get(id);
        if (!o || !o.isActive) throw new BadRequestException(`Option ${id} is not available`);
        if (!allowed.some((g) => g.groupId === o.groupId)) throw new BadRequestException(`"${o.name}" is not an option of ${prod.name}`);
        const mine = own.find((r) => r.optionId === o.id);
        if (!mine && own.some((r) => r.groupId === o.groupId)) throw new BadRequestException(`"${o.name}" is not an option of ${prod.name} in this store`);
        // a modifier (sugar, ice) never changes the price
        if (o.group.type === 'MODIFIER') return { ...o, priceDelta: D(0) };
        return mine ? { ...o, priceDelta: mine.price } : o;
      });
      for (const g of allowed) {
        const n = chosen.filter((o) => o.groupId === g.groupId).length;
        if (n < g.group.minSelect) throw new BadRequestException(`Choose ${g.group.name} for ${prod.name}`);
        if (n > g.group.maxSelect) throw new BadRequestException(`Choose at most ${g.group.maxSelect} for ${g.group.name} (${prod.name})`);
      }
      const extra = chosen.reduce((t, o) => t.plus(o.priceDelta), D(0));
      const unitPrice = (partnerSets.get(prod.id)?.price ?? prod.inventory[0]?.priceOverride ?? prod.sellPrice).plus(extra);
      if (unitPrice.isNegative()) throw new BadRequestException(`Options make ${prod.name} cost less than zero`);
      const modifiers = chosen.map((o) => ({ id: o.id, group: o.group.name, type: o.group.type, option: o.name, price: o.priceDelta.toString() }));
      return { item: i, prod, unitPrice, modifiers };
    });

    // Recipes: what each line uses up (beans, milk, cups...) and its real cost per unit.
    const usage = await this.recipes.usageForLines(baseLines.map((l) => ({ productId: l.prod.id, optionIds: l.modifiers.map((m) => m.id) })));

    // Promotions: same engine as the POS, evaluated at the time of sale (offline sales: when they happened).
    // Delivery partner orders get none: the partner sets the price (same rule on the POS).
    const promoResults = applyPromotions(
      baseLines.map((l) => ({ productId: l.prod.id, categoryId: l.prod.categoryId, price: l.unitPrice.toString(), quantity: l.item.quantity })),
      dto.partnerId ? [] : promosForMember(promosFor(await this.promotions.forStore(dto.storeId), opts.brown ? 'BROWN' : 'TILL'), typeId),
      dto.storeId,
      offlineAt ?? new Date(),
      REPORT_TIMEZONE,
    );
    const lines = baseLines.map((l, i) => {
      const promo = D(promoResults[i].discount);
      const gross = l.unitPrice.mul(l.item.quantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      // Manual line discount on top of a promotion can never make the line negative.
      const manual = Prisma.Decimal.min(D(l.item.discount ?? 0), gross.minus(promo));
      return { ...l, promo, promotionId: promoResults[i].promotionId, lineDiscount: promo.plus(manual) };
    });

    // Coupon: checked here (clear errors), counted inside the transaction.
    let coupon: (CouponCheck & { discount: number }) | null = null;
    if (dto.couponCode) {
      if (dto.partnerId) throw new BadRequestException('Coupons cannot be used on delivery partner orders');
      if (offlineAt) throw new BadRequestException('Coupons need a connection and cannot be used offline');
      const couponLines = lines.map((l) => ({
        productId: l.prod.id, categoryId: l.prod.categoryId,
        net: l.unitPrice.mul(l.item.quantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).minus(l.lineDiscount).toNumber(),
      }));
      coupon = await this.coupons.check(dto.couponCode, { storeId: dto.storeId, customerId: dto.customerId, memberTypeId: typeId, lines: couponLines });
    }

    let priced;
    try {
      priced = priceSale(
        lines.map((l) => ({ unitPrice: l.unitPrice, quantity: l.item.quantity, discount: l.lineDiscount, taxable: l.prod.taxable })),
        store.taxRate,
        { amount: D(dto.discount ?? 0).plus(coupon?.discount ?? 0).toNumber() || undefined, percent: dto.discountPercent },
      );
    } catch (e) {
      if (e instanceof PricingError) throw new BadRequestException(e.message);
      throw e;
    }

    return { lines, usage, coupon, priced: priced! };
  }

  /** Price a basket without saving anything (online ordering shows this before payment). */
  async quote(dto: Pick<CreateSaleDto, 'storeId' | 'items' | 'couponCode' | 'customerId'>, opts: { online?: boolean; brown?: boolean; memberTypeId?: string | null } = {}) {
    const store = await this.prisma.store.findUniqueOrThrow({ where: { id: dto.storeId } });
    const { lines, priced, coupon } = await this.buildPricing(dto, store, undefined, opts);
    return {
      lines: lines.map((l, i) => ({
        productId: l.prod.id, name: l.prod.name, nameKm: l.prod.nameKm, quantity: l.item.quantity, unitPrice: l.unitPrice, modifiers: l.modifiers, note: l.item.note ?? null,
        promotion: l.promotionId ? { id: l.promotionId, discount: l.promo } : null, total: priced.lines[i].total,
      })),
      subtotal: priced.subtotal, discountTotal: priced.discountTotal, taxTotal: priced.taxTotal, total: priced.total,
      coupon: coupon ? { code: coupon.code.code, name: coupon.campaign.name, discount: coupon.discount } : null,
    };
  }

  /** The Sales page filters as a query (list and Excel export use the same). */
  private async listWhere(p: Principal, q: SaleQueryDto): Promise<Prisma.SaleWhereInput> {
    return {
      ...storeScope(p, q.storeId),
      status: q.status,
      customerId: q.customerId,
      cashierId: q.cashierId,
      shiftId: q.shiftId,
      partnerId: q.partnerId,
      createdAt: dateFilter(q.from, q.to),
      ...(q.offline && { tillId: { not: null }, offlineSeq: { not: null } }),
      ...(q.search && (await this.searchWhere(q.search.trim()))),
    };
  }

  async list(p: Principal, q: SaleQueryDto) {
    const where = await this.listWhere(p, q);
    const [rows, total] = await Promise.all([
      this.prisma.sale.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: {
          store: { select: { code: true, name: true } },
          cashier: { select: { fullName: true } },
          customer: { select: { name: true, code: true } },
          partner: { select: { code: true, name: true } },
        },
        ...pageArgs(q),
      }),
      this.prisma.sale.count({ where }),
    ]);
    // Item counts for this page only: an `_count` include makes Prisma count the items of every sale ever made.
    const counts = rows.length
      ? await this.prisma.saleItem.groupBy({ by: ['saleId'], where: { saleId: { in: rows.map((r) => r.id) } }, _count: { _all: true } })
      : [];
    const items = new Map(counts.map((c) => [c.saleId, c._count._all]));
    return toPage(rows.map((r) => withOfflineNo({ ...r, _count: { items: items.get(r.id) ?? 0 } })), total, q);
  }

  /**
   * Every sale matching the Sales page filters (no paging), with its lines and payments, for the Excel export.
   * At most SALES_EXPORT_MAX sales: more is refused, so the admin narrows the dates. Dates are in the business timezone.
   */
  async exportRows(p: Principal, q: SaleQueryDto) {
    const where = await this.listWhere(p, q);
    const count = await this.prisma.sale.count({ where });
    if (count > SALES_EXPORT_MAX) {
      throw new BadRequestException(`${count.toLocaleString('en-US')} sales match: export at most ${SALES_EXPORT_MAX.toLocaleString('en-US')} at a time. Choose fewer days or one store.`);
    }
    const rows = await this.prisma.sale.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, receiptNo: true, createdAt: true, channel: true, orderType: true, tableNo: true, queueNo: true, status: true,
        subtotal: true, discountTotal: true, couponDiscount: true, couponName: true, pointsDiscount: true, taxTotal: true, total: true,
        amountDue: true, changeDue: true, refundedTotal: true, partnerOrderNo: true, tillId: true, offlineSeq: true,
        store: { select: { code: true, name: true } },
        cashier: { select: { fullName: true } },
        customer: { select: { name: true, code: true, phone: true } },
        partner: { select: { code: true } },
        payments: { select: { method: true, amount: true } },
        items: {
          orderBy: { lineNo: 'asc' },
          select: {
            sku: true, name: true, quantity: true, unitPrice: true, discount: true, promoDiscount: true, taxAmount: true, lineTotal: true,
            refundedQty: true, modifiers: true, pointsRedeemed: true, promotion: { select: { name: true } },
          },
        },
      },
    });
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: REPORT_TIMEZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    const n = (v: Prisma.Decimal | number | null | undefined) => Number(v ?? 0);
    const opts = (m: unknown) => (Array.isArray(m) ? m.map((o: any) => o?.option ?? o?.name).filter(Boolean).join(', ') : '');
    const sales = rows.map((r) => {
      const paid = new Map<string, number>();
      for (const x of r.payments) paid.set(x.method, (paid.get(x.method) ?? 0) + n(x.amount));
      // the money kept: change goes back in cash (else out of the biggest payment)
      if (n(r.changeDue)) {
        const m = paid.has('CASH') ? 'CASH' : [...paid.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
        if (m) paid.set(m, Math.round((paid.get(m)! - n(r.changeDue)) * 100) / 100);
      }
      return {
        receiptNo: r.receiptNo, offlineNo: offlineNo(r) ?? null,
        date: day.format(r.createdAt), time: time.format(r.createdAt),
        storeCode: r.store.code, storeName: r.store.name, cashier: r.cashier?.fullName ?? null,
        channel: r.partner ? r.partner.code : r.channel, partnerOrderNo: r.partnerOrderNo, orderType: r.orderType,
        table: r.tableNo, queueNo: r.queueNo,
        member: r.customer?.name ?? null, memberCode: r.customer?.code ?? null, memberPhone: r.customer?.phone ?? null,
        items: r.items.reduce((t, i) => t + n(i.quantity), 0),
        subtotal: n(r.subtotal), discount: n(r.discountTotal), coupon: r.couponName, couponDiscount: n(r.couponDiscount),
        pointsDiscount: n(r.pointsDiscount), tax: n(r.taxTotal), total: n(r.total), amountDue: n(r.amountDue),
        refunded: n(r.refundedTotal), net: n(r.amountDue) - n(r.refundedTotal),
        payments: Object.fromEntries(paid), status: r.status,
      };
    });
    const items = rows.flatMap((r) => r.items.map((i) => ({
      receiptNo: r.receiptNo, date: day.format(r.createdAt), storeCode: r.store.code, status: r.status,
      sku: i.sku, name: i.name, options: opts(i.modifiers), quantity: n(i.quantity), unitPrice: n(i.unitPrice),
      discount: n(i.discount), promotion: i.promotion?.name ?? (n(i.promoDiscount) ? 'Promotion' : null), promoDiscount: n(i.promoDiscount),
      tax: n(i.taxAmount), lineTotal: n(i.lineTotal), refundedQty: n(i.refundedQty), paidWithPoints: i.pointsRedeemed || 0,
    })));
    return { timezone: REPORT_TIMEZONE, count, sales, items };
  }

  /**
   * Search text: a receipt number (partial), or an offline number printed on the till's receipt:
   * "OFF-7K2F-0002" (that sale), "OFF-7K2F" (all from that till), "OFF" (all offline sales).
   */
  private async searchWhere(text: string): Promise<Prisma.SaleWhereInput> {
    const m = /^OFF(?:-([0-9A-F]{1,4}))?(?:-0*(\d{1,9}))?-?$/i.exec(text.replace(/\s+/g, ''));
    // a receipt number, or a delivery partner's order number (a partner complaint gives theirs)
    if (!m) return { OR: [{ receiptNo: { contains: text, mode: 'insensitive' } }, { partnerOrderNo: { contains: text, mode: 'insensitive' } }] };
    const code = m[1]?.toUpperCase();
    const seq = m[2] ? Number(m[2]) : undefined;
    let tillIds: string[] | undefined;
    if (code) {
      // the till code is the start of the till id: match it against the tills that have offline sales
      const tills = await this.prisma.sale.findMany({ where: { tillId: { not: null } }, distinct: ['tillId'], select: { tillId: true } });
      tillIds = tills.map((t) => t.tillId!).filter((id) => tillCode(id).startsWith(code));
    }
    return { tillId: tillIds ? { in: tillIds } : { not: null }, offlineSeq: seq ?? { not: null } };
  }

  /** Full receipt by sale id or receipt number. */
  async get(p: Principal, idOrReceipt: string) {
    const isUuid = /^[0-9a-f-]{36}$/i.test(idOrReceipt);
    const sale = await this.prisma.sale.findUnique({
      where: isUuid ? { id: idOrReceipt } : { receiptNo: idOrReceipt },
      include: receiptInclude,
    });
    if (!sale) throw new NotFoundException('Sale not found');
    assertStoreAccess(p, sale.storeId);
    return withOfflineNo(sale);
  }

  /** Refund some or all items of a sale. Money, points and stock are reversed proportionally. */
  async refund(p: Principal, saleId: string, dto: CreateRefundDto, opts: { voidReason?: string; approvedBy?: { id: string; name: string } | null } = {}) {
    const start = Date.now();
    const result = await this.refundSale(p, saleId, dto, opts);
    const sale = await this.prisma.sale.findUnique({ where: { id: saleId }, select: { storeId: true } }).catch(() => null);
    logEvent('info', 'sale_refunded', opts.voidReason ? 'Sale voided' : 'Sale refunded', {
      storeId: sale?.storeId, amount: result.amount, method: result.method, voided: !!opts.voidReason, durationMs: Date.now() - start,
    });
    // BROWN App orders: tell BROWN the sale was voided (cancelled) or refunded, like kitchen moves do
    const ev = await brownStatusEvent(this.prisma, saleId).catch(() => null);
    if (ev) await this.webhooks.emit('order.status', ev).catch(() => undefined);
    return result;
  }

  private async refundSale(p: Principal, saleId: string, dto: CreateRefundDto, opts: { voidReason?: string; approvedBy?: { id: string; name: string } | null } = {}) {
    const userId = userIdOf(p);
    let stockResults: MovementResult[] = [];

    const result = await this.prisma.$transaction(
      async (tx) => {
        // Lock the sale so two refunds cannot run at the same time.
        await tx.$queryRaw`SELECT id FROM sales WHERE id = ${saleId}::uuid FOR UPDATE`;
        const sale = await tx.sale.findUnique({
          where: { id: saleId },
          include: {
            items: { orderBy: { lineNo: 'asc' }, include: { refundItems: true, product: { select: { trackStock: true } } } },
            refunds: true,
            payments: true,
            partner: { select: { code: true } },
          },
        });
        if (!sale) throw new NotFoundException('Sale not found');
        assertStoreAccess(p, sale.storeId);
        if (sale.status === 'REFUNDED' || sale.status === 'VOIDED') throw new BadRequestException(`Sale is already ${sale.status}`);
        // A delivery partner order is refunded through the partner (it refunds the customer and pays the shop less),
        // never with cash from the drawer; "Paid by partner" is only for those orders.
        const method = dto.method ?? (sale.partner ? 'DELIVERY_PARTNER' : 'CASH');
        if (sale.partner && method !== 'DELIVERY_PARTNER') throw new BadRequestException(`A ${sale.partner.code} order is refunded by ${sale.partner.code}: use "Paid by partner", not ${method.toLowerCase().replace('_', ' ')}`);
        if (!sale.partner && method === 'DELIVERY_PARTNER') throw new BadRequestException('"Paid by partner" is only for delivery partner orders');
        const refundNo = `${sale.receiptNo}-R${sale.refunds.length + 1}`;

        // Cashier controls: cashiers refund with a manager PIN (if the store says so). Voids are approved by void().
        let approvedBy = opts.approvedBy ?? null;
        if (!opts.voidReason && p.kind === 'user' && p.role === Role.CASHIER) {
          const store = await tx.store.findUniqueOrThrow({ where: { id: sale.storeId }, select: { refundNeedsApproval: true } });
          if (store.refundNeedsApproval) approvedBy = await this.approvals.consume(tx, p, dto.approvalId, { storeId: sale.storeId, action: 'REFUND', saleId, usedFor: refundNo });
        }

        const itemsById = new Map(sale.items.map((i) => [i.id, i]));
        const requested = new Map<string, Prisma.Decimal>();
        for (const r of dto.items) {
          requested.set(r.saleItemId, (requested.get(r.saleItemId) ?? ZERO).plus(r.quantity));
        }

        let lineSum = ZERO;
        const refundItems: { saleItemId: string; quantity: Prisma.Decimal; amount: Prisma.Decimal }[] = [];
        for (const [saleItemId, qty] of requested) {
          const item = itemsById.get(saleItemId);
          if (!item) throw new BadRequestException(`Item ${saleItemId} is not part of this sale`);
          const left = item.quantity.minus(item.refundedQty);
          if (qty.gt(left)) throw new BadRequestException(`Only ${left} of ${item.name} can still be refunded`);
          // Last units of a line get the exact remaining amount, avoiding rounding drift.
          const alreadyAmount = item.refundItems.reduce((s, x) => s.plus(x.amount), ZERO);
          const amount = qty.eq(left)
            ? item.lineTotal.minus(alreadyAmount)
            : item.lineTotal.mul(qty).div(item.quantity).toDecimalPlaces(2);
          lineSum = lineSum.plus(amount);
          refundItems.push({ saleItemId, quantity: qty, amount });
        }

        const fullyRefunded = sale.items.every((i) => i.quantity.minus(i.refundedQty).eq(requested.get(i.id) ?? ZERO));
        const ratio = sale.total.gt(0) ? lineSum.div(sale.total) : ZERO;
        const prevReturned = sale.refunds.reduce((s, r) => s + r.pointsReturned, 0);
        const prevReversed = sale.refunds.reduce((s, r) => s + r.pointsReversed, 0);

        // Items paid with points give their points back and no money; the points taken off the whole bill come off
        // the other items in proportion.
        const pointItems = sale.items.filter((i) => i.pointsRedeemed > 0);
        const itemPointsValue = pointItems.reduce((t, i) => t.plus(i.lineTotal), ZERO);
        const wholeValue = sale.pointsDiscount.minus(itemPointsValue);
        const wholePoints = sale.pointsRedeemed - pointItems.reduce((t, i) => t + i.pointsRedeemed, 0);
        let pointsBackForItems = 0;
        let paidLineSum = ZERO;
        for (const r of refundItems) {
          const item = itemsById.get(r.saleItemId)!;
          if (item.pointsRedeemed > 0) {
            const left = item.quantity.minus(item.refundedQty);
            const back = item.pointsRedeemed * r.quantity.toNumber() / item.quantity.toNumber();
            pointsBackForItems += r.quantity.eq(left) ? Math.ceil(back) : Math.floor(back);
          } else paidLineSum = paidLineSum.plus(r.amount);
        }
        const paidBase = sale.total.minus(itemPointsValue);
        const paidRatio = paidBase.gt(0) ? paidLineSum.div(paidBase) : ZERO;

        // Money back = items value minus the part that was paid with points.
        const amount = fullyRefunded
          ? sale.amountDue.minus(sale.refundedTotal)
          : paidLineSum.minus(wholeValue.mul(paidRatio)).toDecimalPlaces(2);
        let pointsReturned = fullyRefunded ? sale.pointsRedeemed - prevReturned : Math.min(sale.pointsRedeemed - prevReturned, pointsBackForItems + Math.floor(wholePoints * paidRatio.toNumber()));
        let pointsReversed = fullyRefunded ? sale.pointsEarned - prevReversed : Math.floor(sale.pointsEarned * ratio.toNumber());

        const refund = await tx.refund.create({
          data: {
            refundNo,
            saleId,
            userId,
            method,
            amount,
            restock: dto.restock ?? true,
            reason: opts.voidReason ? `Void: ${opts.voidReason}`.slice(0, 500) : dto.reason,
            items: { create: refundItems },
          },
        });

        if (method === 'VOUCHER') {
          const vPay = sale.payments.find((x) => x.method === 'VOUCHER');
          if (!vPay?.reference) throw new BadRequestException('This sale was not paid with a voucher');
          await this.vouchers.refund(tx, vPay.reference, amount, { saleId, storeId: sale.storeId });
        }
        if (method === 'WALLET') {
          const walletPay = sale.payments.find((x) => x.method === 'WALLET');
          if (!walletPay?.reference) throw new BadRequestException('This sale was not paid with a wallet card');
          await this.wallet.creditRefund(tx, walletPay.reference, amount, { saleId, storeId: sale.storeId, userId, reference: refund.refundNo });
        }

        for (const ri of refundItems) {
          await tx.saleItem.update({ where: { id: ri.saleItemId }, data: { refundedQty: { increment: ri.quantity } } });
        }

        if (dto.restock ?? true) {
          const restockable = refundItems
            .filter((ri) => itemsById.get(ri.saleItemId)!.product.trackStock)
            .sort((a, b) => itemsById.get(a.saleItemId)!.productId.localeCompare(itemsById.get(b.saleItemId)!.productId));
          stockResults = [];
          for (const ri of restockable) {
            stockResults.push(
              await this.stock.apply(tx, {
                storeId: sale.storeId,
                productId: itemsById.get(ri.saleItemId)!.productId,
                delta: ri.quantity,
                type: 'REFUND',
                referenceType: 'REFUND',
                referenceId: refund.refundNo,
                userId,
              }),
            );
          }
        }

        if (sale.customerId) {
          if (pointsReturned > 0) await changePoints(tx, sale.customerId, pointsReturned, 'RETURN', saleId);
          // Never push the balance below zero if the customer already spent the points.
          const c = await tx.customer.findUniqueOrThrow({ where: { id: sale.customerId }, select: { points: true } });
          pointsReversed = Math.min(pointsReversed, c.points);
          if (pointsReversed > 0) await changePoints(tx, sale.customerId, -pointsReversed, 'REVERSE', saleId);
          await tx.customer.update({ where: { id: sale.customerId }, data: { totalSpent: { decrement: amount } } });
        } else {
          pointsReturned = 0;
          pointsReversed = 0;
        }

        await tx.refund.update({ where: { id: refund.id }, data: { pointsReturned, pointsReversed } });
        await tx.sale.update({
          where: { id: saleId },
          data: { status: opts.voidReason ? 'VOIDED' : fullyRefunded ? 'REFUNDED' : 'PARTIALLY_REFUNDED', refundedTotal: { increment: amount } },
        });
        // A voided order is not made: take it off the barista / kitchen screen
        if (opts.voidReason) {
          await tx.sale.updateMany({ where: { id: saleId, kitchenStatus: { in: ['NEW', 'PREPARING', 'READY'] } }, data: { kitchenStatus: 'CANCELLED' } });
        }
        await this.audit.record(tx, p, {
          action: opts.voidReason ? 'VOID' : 'REFUND', storeId: sale.storeId, entityType: 'sale', entityId: sale.receiptNo, approvedBy,
          summary: opts.voidReason
            ? `Voided ${sale.receiptNo} (${amount.toFixed(2)}): ${opts.voidReason}${approvedBy ? `, approved by ${approvedBy.name}` : ''}`
            : `Refund ${refundNo}: ${amount.toFixed(2)} by ${method}${dto.reason ? ` (${dto.reason})` : ''}${approvedBy ? `, approved by ${approvedBy.name}` : ''}`,
          details: { refundNo, amount: amount.toFixed(2), method, restock: dto.restock ?? true, items: refundItems.map((r) => ({ name: itemsById.get(r.saleItemId)!.name, quantity: r.quantity.toString() })) },
        });

        return tx.refund.findUniqueOrThrow({ where: { id: refund.id }, include: { items: true } });
      },
      { maxWait: 10_000, timeout: 15_000 }, // wait up to 10 s for a free database connection at busy times (Prisma default 2 s)
    );

    await this.webhooks.emit('sale.refunded', result);
    return result;
  }

  /**
   * Void: cancel a whole sale from today (wrong order, customer changed their mind) and give everything
   * back the way it was paid. Older or part-refunded sales use Refund.
   */
  async void(p: Principal, saleId: string, dto: VoidSaleDto) {
    const sale = await this.prisma.sale.findUnique({ where: { id: saleId }, include: { items: true, payments: true, refunds: { select: { id: true } }, store: { select: { voidNeedsApproval: true } } } });
    if (!sale) throw new NotFoundException('Sale not found');
    assertStoreAccess(p, sale.storeId);
    if (sale.status !== 'COMPLETED' || sale.refunds.length) throw new BadRequestException(`Only untouched sales can be voided (this one is ${sale.status.toLowerCase().replace('_', ' ')}); use Refund`);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TIMEZONE }).format(new Date());
    if (new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TIMEZONE }).format(sale.createdAt) !== today) throw new BadRequestException('Only sales from today can be voided; use Refund');
    const methods = [...new Set(sale.payments.map((x) => x.method))];
    if (methods.length > 1) throw new BadRequestException('This sale was paid in more than one way; use Refund');
    let approvedBy: { id: string; name: string } | null = null;
    if (p.kind === 'user' && p.role === Role.CASHIER && sale.store.voidNeedsApproval) {
      approvedBy = await this.prisma.$transaction((tx) => this.approvals.consume(tx, p, dto.approvalId, { storeId: sale.storeId, action: 'VOID', saleId, usedFor: sale.receiptNo }));
    }
    await this.refund(
      p, saleId,
      { items: sale.items.map((i) => ({ saleItemId: i.id, quantity: Number(i.quantity) })), method: methods[0] ?? 'CASH', restock: dto.restock ?? true },
      { voidReason: dto.reason, approvedBy },
    );
    return this.get(p, saleId);
  }
}
