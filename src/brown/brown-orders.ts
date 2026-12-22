// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Orders from the BROWN App. BROWN's server sends each paid order here with an API key (scope brown:orders).
 * The POS finds the store by its BROWN outlet id (stores.external_id), the items by their BROWN item id (product SKU,
 * the same ids the menu sync uses) and the options by name, then records a paid sale at the store's App prices:
 * it reaches the barista / kitchen screen, deducts stock and counts in reports with channel BROWN.
 * Sending the same orderNo again is safe: the first sale is returned.
 * Status goes back to BROWN with GET /brown/orders/:orderNo and the order.status webhook.
 *
 * POST /brown/quote prices a BROWN cart for the app's checkout (item lines with their discounts, a list of the bill's
 * discounts, tax, total) and saves it as a checkout with a POS-made orderNo, valid BROWN_CHECKOUT_MIN minutes (30).
 * POST /brown/orders must send that orderNo with the same total (and, if sent, the same store, service type and
 * items): no checkout 404, expired 410, anything different 409. Only promotions marked "Sold on: BROWN App" apply.
 * POST /brown/orders/:orderNo/status lets BROWN cancel an order the barista has not started, or mark it picked up.
 */
import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, GoneException, HttpCode, Injectable, Logger, NotFoundException, Param, Post, UnprocessableEntityException, UseInterceptors } from '@nestjs/common';
import { ApiBody, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { KitchenStatus, OrderType, Prisma, Role, SaleStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { randomInt } from 'crypto';
import { UNORDERED_CHECKOUT_DAYS } from './brown-checkouts';
import { brownConfig, config } from '../config';
import { CurrentPrincipal, Roles, Scopes } from '../common/decorators';
import { assertStoreAccess, Principal } from '../common/principal';
import { normalizePhone } from '../customers/phone';
import { logEvent } from '../logging/logger';
import { ApiLogInterceptor } from '../api-log/api-log';
import { PrismaService } from '../prisma/prisma.service';
import { SalesService } from '../sales/sales.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { planPoints, sizeOfLine } from '../customers/item-points';
import { isBrownBody, paysByCard, quoteFromBrown, requestHash, validateQuote } from './brown-body';

type QuoteResult = Awaited<ReturnType<SalesService['quote']>>;
/** A card number shown back: only its last 4 digits */
const maskCard = (n: string) => `****${n.slice(-4)}`;

const ORDER_NO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

export class BrownOrderItemDto {
  /** BROWN item id (item_id), the product SKU in the POS */
  @IsString() @MaxLength(50)
  sku: string;

  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 0 }) @Min(1) @Max(50)
  quantity: number;

  /** S, M or L (or the size name the menu sync used) */
  @IsOptional() @IsString() @MaxLength(60)
  size?: string;

  /** Option and add-on names as on the BROWN menu, e.g. "Less Sweet-50%", "Extra Caramel Syrup". "Group: Option" also works. */
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(120, { each: true })
  options?: string[];

  @IsOptional() @IsString() @MaxLength(200)
  note?: string;

  /** Paid with the member's points (BROWN isfree): the item's spend points per unit, set on the product */
  @IsOptional() @IsBoolean()
  payWithPoints?: boolean;
}

export class BrownCustomerDto {
  /** BROWN member id (as sent to PUT /brown/members/:memberId). Found first; phone is used when it is not given or not known. */
  @IsOptional() @Matches(/^[A-Za-z0-9_-]{1,40}$/, { message: 'customer.memberId: letters, digits, _ or -, up to 40' })
  memberId?: string;

  @IsOptional() @IsString() @MaxLength(80)
  name?: string;

  @IsOptional() @Matches(/^[0-9+ ]{6,20}$/, { message: 'customer.phone looks wrong' })
  phone?: string;

  /** Member type code from BROWN, e.g. STAFF. Used for member-type deals, and saved on the member with this phone. */
  @IsOptional() @IsString() @MaxLength(20)
  type?: string;

  /** BROWN Card number = the member's POS wallet card: finds the member, and pays when the payment option is BROWN Card */
  @IsOptional() @Matches(/^[0-9A-Za-z-]{4,19}$/, { message: 'customer.cardNumber looks wrong' })
  cardNumber?: string;
}

/** What the app sent besides the cart, kept on the checkout and the order */
export class BrownExtraDto {
  /** e.g. ABA Pay, KHQR, BROWN Card (pays from the wallet card) */
  @IsOptional() @IsString() @MaxLength(40)
  paymentOption?: string;

  @IsOptional() @IsString() @MaxLength(20)
  tableNumber?: string;

  @IsOptional() @IsString() @MaxLength(40)
  addressType?: string;

  @IsOptional() @IsString() @MaxLength(300)
  address?: string;

  @IsOptional() @IsNumber() @Min(-90) @Max(90)
  lat?: number;

  @IsOptional() @IsNumber() @Min(-180) @Max(180)
  lng?: number;

  @IsOptional() @IsString() @MaxLength(20)
  zoneId?: string;

  @IsOptional() @IsString() @MaxLength(40)
  source?: string;
}

export class BrownOrderDto {
  /** The orderNo /brown/quote gave at checkout. Sending the same orderNo again is safe. */
  @Matches(ORDER_NO, { message: 'orderNo: letters, digits, dot, dash or underscore, up to 40' })
  orderNo: string;

  /** Optional: if sent, must be the checkout's store */
  @IsOptional() @IsString() @MaxLength(50)
  outletId?: string;

  /** Optional: if sent, must be the checkout's store */
  @IsOptional() @IsString() @MaxLength(20)
  storeCode?: string;

  /** Optional: if sent, must be the checkout's */
  @IsOptional() @IsIn(['pickup', 'delivery', 'dine_in'])
  serviceType?: 'pickup' | 'delivery' | 'dine_in';

  /** Optional: if sent, must be the checkout's items (sku, quantity, size, options; notes may differ) */
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => BrownOrderItemDto)
  items?: BrownOrderItemDto[];

  /** What the customer paid in the app (USD). Must equal the checkout total. */
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0)
  total: number;

  @IsOptional() @ValidateNested() @Type(() => BrownCustomerDto)
  customer?: BrownCustomerDto;

  /** How the customer paid in the app, e.g. ABA, KHQR, wallet */
  @IsOptional() @IsString() @MaxLength(30)
  paymentMethod?: string;

  @IsOptional() @IsString() @MaxLength(60)
  paymentRef?: string;

  /** When the customer will collect it, e.g. 2026-12-14T09:30:00+07:00 or "09:30" */
  @IsOptional() @IsString() @MaxLength(40)
  pickupTime?: string;

  @IsOptional() @IsString() @MaxLength(200)
  note?: string;
}

/** A BROWN cart to price at checkout: the order without its number and payment */
export class BrownQuoteDto {
  /** BROWN outlet id (idoutlet); or storeCode */
  @ValidateIf((o) => !o.storeCode) @IsString() @MaxLength(50)
  outletId?: string;

  @IsOptional() @IsString() @MaxLength(20)
  storeCode?: string;

  @IsIn(['pickup', 'delivery', 'dine_in'])
  serviceType: 'pickup' | 'delivery' | 'dine_in';

  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => BrownOrderItemDto)
  items: BrownOrderItemDto[];

  /** The customer at checkout: phone (to find the member) and/or member type, for member-type promotions */
  @IsOptional() @ValidateNested() @Type(() => BrownCustomerDto)
  customer?: BrownCustomerDto;

  /** A POS coupon code (BROWN coupon_n) */
  @IsOptional() @IsString() @MaxLength(40)
  couponCode?: string;

  /** BROWN's idempotency_key: the same key returns the same checkout (and orderNo); a changed cart re-prices it */
  @IsOptional() @Matches(/^[A-Za-z0-9._:-]{8,120}$/, { message: 'idempotencyKey: 8 to 120 letters, digits, dot, dash, colon or underscore' })
  idempotencyKey?: string;

  @IsOptional() @ValidateNested() @Type(() => BrownExtraDto)
  extra?: BrownExtraDto;
}

/** A status change sent by BROWN */
export class BrownStatusDto {
  /** cancelled: the customer or BROWN cancels (only before the barista starts it); picked_up: collected by the customer or rider */
  @IsIn(['cancelled', 'picked_up'])
  status: 'cancelled' | 'picked_up';

  @IsOptional() @IsString() @MaxLength(200)
  reason?: string;
}

const ORDER_TYPE: Record<BrownQuoteDto['serviceType'], OrderType> = { pickup: 'PICKUP', delivery: 'DELIVERY', dine_in: 'DINE_IN' };

/** The order's state as BROWN shows it to the customer */
export function brownStatus(s: { status: SaleStatus; kitchenStatus: KitchenStatus }) {
  if (s.status === 'VOIDED' || s.kitchenStatus === 'CANCELLED') return 'cancelled';
  if (s.status === 'REFUNDED') return 'refunded';
  switch (s.kitchenStatus) {
    case 'NEW': return 'received';
    case 'PREPARING': return 'preparing';
    case 'READY': return 'ready';
    case 'COMPLETED': return 'collected';
    default: return 'received'; // store without a kitchen screen
  }
}

const SALE_VIEW = {
  id: true, receiptNo: true, queueNo: true, status: true, kitchenStatus: true, amountDue: true, clientRef: true, createdAt: true,
  readyAt: true, completedAt: true, store: { select: { code: true, name: true, externalId: true } },
} as const;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** BROWN sizes (size_name S/M/L or fcode 1/2/3) and the names a store may have given its sizes */
const SIZE_ALIASES: string[][] = [
  ['s', 'small', '1'],
  ['m', 'medium', 'regular', '2'],
  ['l', 'large', '3'],
];
const sizeKey = (s: string) => {
  const n = norm(s);
  return SIZE_ALIASES.findIndex((a) => a.includes(n));
};

/** POS-made checkout number, e.g. BRN-261216-K7Q3XM (no 0/O/1/I) */
const ORDER_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newOrderNo(now = new Date()) {
  const d = now.toISOString().slice(2, 10).replace(/-/g, '');
  let r = '';
  for (let i = 0; i < 6; i++) r += ORDER_CHARS[randomInt(ORDER_CHARS.length)];
  return `BRN-${d}-${r}`;
}

type CartItem = { sku: string; quantity: number; size?: string; options?: string[]; note?: string; payWithPoints?: boolean };
/** What must match between checkout and order: item, quantity, size and options (in any order). Notes may differ. */
function cartKey(items: CartItem[]) {
  const one = (i: CartItem) => {
    const size = i.size?.trim() ? sizeKey(i.size) : -1;
    const sz = size >= 0 ? `#${size}` : norm(i.size ?? '');
    const opts = (i.options ?? []).map(norm).filter(Boolean).sort().join('|');
    return `${i.sku.trim()}~${i.quantity}~${sz}~${opts}${i.payWithPoints ? '~points' : ''}`;
  };
  return items.map(one).sort().join('\n');
}
const cartOf = (items: BrownOrderItemDto[]): CartItem[] => items.map((i) => ({
  sku: i.sku.trim(), quantity: i.quantity,
  ...(i.size?.trim() && { size: i.size.trim() }),
  ...(i.options?.length && { options: i.options.map((o) => o.trim()).filter(Boolean) }),
  ...(i.note?.trim() && { note: i.note.trim() }),
  ...(i.payWithPoints && { payWithPoints: true }),
}));
const money2 = (v: unknown) => Number(Number(v).toFixed(2));

@Injectable()
export class BrownOrdersService {
  private readonly log = new Logger(BrownOrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sales: SalesService,
  ) {}

  private view(orderNo: string, s: { id: string; receiptNo: string; queueNo: string | null; status: SaleStatus; kitchenStatus: KitchenStatus; amountDue: unknown; createdAt: Date; readyAt: Date | null; completedAt: Date | null; store: { code: string; name: string; externalId: string | null } }) {
    return {
      orderNo, saleId: s.id, receiptNo: s.receiptNo, queueNo: s.queueNo, status: brownStatus(s), kitchenStatus: s.kitchenStatus,
      total: Number(s.amountDue), store: { code: s.store.code, name: s.store.name, outletId: s.store.externalId },
      createdAt: s.createdAt, readyAt: s.readyAt, collectedAt: s.completedAt,
    };
  }

  /** The store (by outlet id or code) and the cart lines (by BROWN item id, size and option names) */
  private async prepare(p: Principal, dto: BrownQuoteDto) {
    const store = dto.storeCode
      ? await this.prisma.store.findUnique({ where: { code: dto.storeCode.trim().toUpperCase() } })
      : await this.prisma.store.findFirst({ where: { externalId: dto.outletId!.trim() } });
    if (!store) throw new UnprocessableEntityException(dto.storeCode ? `No store with code ${dto.storeCode}` : `No store has BROWN outlet id ${dto.outletId} (set it in Stores)`);
    if (!store.isActive) throw new UnprocessableEntityException(`Store ${store.code} is closed (inactive)`);
    assertStoreAccess(p, store.id);

    // Items by BROWN item id, with the option groups they offer
    const skus = [...new Set(dto.items.map((i) => i.sku.trim()))];
    const products = await this.prisma.product.findMany({
      where: { sku: { in: skus } },
      select: {
        id: true, sku: true, name: true, isActive: true,
        modifierGroups: { orderBy: { sortOrder: 'asc' }, select: { group: { select: { id: true, name: true, type: true, isActive: true, minSelect: true, options: { where: { isActive: true }, orderBy: { sortOrder: 'asc' }, select: { id: true, name: true, code: true, groupId: true, isDefault: true } } } } } },
      },
    });
    const bySku = new Map(products.map((x) => [x.sku, x]));
    const missing = skus.filter((s) => !bySku.has(s));
    if (missing.length) throw new UnprocessableEntityException(`Unknown BROWN item id(s): ${missing.join(', ')}. Sync the BROWN menu for ${store.code} first.`);
    const off = products.filter((x) => !x.isActive);
    if (off.length) throw new UnprocessableEntityException(`Not sold any more: ${off.map((x) => `${x.name} (${x.sku})`).join(', ')}`);

    const warnings: string[] = [];
    const items = dto.items.map((it, n) => {
      const prod = bySku.get(it.sku.trim())!;
      const groups = prod.modifierGroups.map((g) => g.group).filter((g) => g.isActive);
      const picked: string[] = [];
      const unknown: string[] = [];
      const find = (wanted: string, onlySize: boolean) => {
        const m = wanted.match(/^([^:]+):\s*(.+)$/);
        const gName = m ? norm(m[1]) : null;
        const oName = norm(m ? m[2] : wanted);
        for (const g of groups) {
          if ((g.type === 'SIZE') !== onlySize && !(gName && norm(g.name) === gName)) continue;
          if (gName && norm(g.name) !== gName) continue;
          // by name, or by BROWN's code (addon_code / modifier_code) saved by the menu sync
          const o = g.options.find((x) => norm(x.name) === oName) ?? g.options.find((x) => !!x.code && norm(x.code) === oName);
          if (o) return o.id;
          // A size can also match by meaning: L = Large = 3
          const k = g.type === 'SIZE' ? sizeKey(oName) : -1;
          const same = k >= 0 ? g.options.find((x) => sizeKey(x.name) === k) : undefined;
          if (same) return same.id;
        }
        return null;
      };
      const sizeGroups = groups.filter((g) => g.type === 'SIZE');
      if (it.size?.trim()) {
        const id = find(it.size.trim(), true);
        if (id) picked.push(id);
        else if (sizeGroups.length) {
          // Without a size the sale cannot be priced: say which sizes this item has
          const names = sizeGroups.flatMap((g) => g.options.map((o) => o.name)).join(', ');
          throw new UnprocessableEntityException(`Line ${n + 1} ${prod.name} (${prod.sku}): size "${it.size.trim()}" is not on the POS menu. Sizes: ${names}`);
        }
        // No size group: a one-size item (BROWN still sends size 1 / S for it), so nothing to pick
      }
      for (const o of it.options ?? []) {
        if (!o.trim()) continue;
        const id = find(o.trim(), false) ?? find(o.trim(), true);
        if (id && !picked.includes(id)) picked.push(id);
        else if (!id) unknown.push(o.trim());
      }
      if (unknown.length) warnings.push(`Line ${n + 1} ${prod.name}: not on the POS menu, kept as a note: ${unknown.join(', ')}`);
      // A required choice the app did not send (or sent with another name): use the store's default so a paid order is never refused
      for (const g of groups) {
        if (g.minSelect < 1 || !g.options.length) continue;
        const have = g.options.filter((o) => picked.includes(o.id)).length;
        if (have >= g.minSelect) continue;
        const fill = [...g.options.filter((o) => o.isDefault), ...g.options.filter((o) => !o.isDefault)]
          .filter((o) => !picked.includes(o.id)).slice(0, g.minSelect - have);
        picked.push(...fill.map((o) => o.id));
        warnings.push(`Line ${n + 1} ${prod.name}: no ${g.name} chosen in the app, used ${fill.map((o) => o.name).join(', ')}`);
      }
      const note = [it.note?.trim(), unknown.length ? `BROWN: ${unknown.join(', ')}` : ''].filter(Boolean).join(' · ').slice(0, 200);
      return { productId: prod.id, quantity: it.quantity, modifiers: picked, ...(note && { note }), ...(it.payWithPoints && { payWithPoints: true }) };
    });

    return { store, items, warnings };
  }

  /**
   * The member (by BROWN Card number, BROWN member id, else phone) and the member type for pricing: the type BROWN
   * sends wins over the member's own type. An unknown or switched-off type code is ignored with a warning.
   */
  private async customerOf(dto: { customer?: BrownCustomerDto }, warnings: string[]) {
    const phone = normalizePhone(dto.customer?.phone);
    const sel = { id: true, isActive: true, typeId: true, points: true, type: { select: { code: true, isActive: true } } } as const;
    const memberId = dto.customer?.memberId;
    const cardNumber = dto.customer?.cardNumber?.trim() || null;
    const card = cardNumber
      ? await this.prisma.walletCard.findUnique({ where: { cardNumber }, select: { cardNumber: true, status: true, balance: true, customerId: true } })
      : null;
    if (cardNumber && !card) warnings.push(`BROWN Card ${maskCard(cardNumber)} is not a POS wallet card`);
    const member =
      (card?.customerId ? await this.prisma.customer.findUnique({ where: { id: card.customerId }, select: sel }) : null) ??
      (memberId ? await this.prisma.customer.findUnique({ where: { brownMemberId: memberId }, select: sel }) : null) ??
      (phone ? await this.prisma.customer.findUnique({ where: { phone }, select: sel }) : null);
    const active = member?.isActive ? member : null;
    let typeId: string | null = active?.type?.isActive ? active.typeId : null;
    let typeCode: string | null = typeId ? active!.type!.code : null;
    let sent: { id: string; code: string } | null = null;
    const code = dto.customer?.type?.trim().toUpperCase();
    if (code) {
      const t = await this.prisma.customerType.findUnique({ where: { code }, select: { id: true, code: true, isActive: true } });
      if (!t?.isActive) warnings.push(`Member type ${code} is not set up in the POS (Customers → Member types): member-type deals do not apply`);
      else { sent = t; typeId = t.id; typeCode = t.code; }
    }
    return { phone, member: active, typeId, typeCode, sent, card };
  }

  /**
   * Points-paid lines (BROWN isfree) and the amount left to pay. Needs a member with enough points; refused with 422
   * so the app never charges for a checkout the POS would not accept.
   */
  private async pointsFor(q: QuoteResult, items: { payWithPoints?: boolean }[], member: { points: number } | null) {
    const pointRows = await this.prisma.productPoints.findMany({ where: { productId: { in: [...new Set(q.lines.map((l) => l.productId))] } } });
    if (items.some((i) => i.payWithPoints) && !member) throw new UnprocessableEntityException('Items paid with points (isfree) need a member: send the BROWN Card number (card_number) or the member');
    let plan;
    try {
      plan = planPoints(
        q.lines.map((l, i) => ({ productId: l.productId, name: l.name, size: sizeOfLine(l.modifiers), quantity: Number(l.quantity), total: new Prisma.Decimal(l.total), payWithPoints: !!items[i]?.payWithPoints })),
        pointRows,
        { total: new Prisma.Decimal(q.total), wholeSaleValue: new Prisma.Decimal(0) },
      );
    } catch (e) {
      throw new UnprocessableEntityException((e as Error).message);
    }
    if (plan.itemRedeem && member!.points < plan.itemRedeem) {
      throw new UnprocessableEntityException(`Not enough points: these items need ${plan.itemRedeem} points, the member has ${member!.points}`);
    }
    return plan;
  }

  /** Prices a cart at the store's App prices with BROWN App promotions; the answer BROWN shows at checkout */
  private async price(p: Principal, dto: BrownQuoteDto) {
    const { store, items, warnings } = await this.prepare(p, dto);
    const who = await this.customerOf(dto, warnings);
    let q: QuoteResult;
    try {
      q = await this.sales.quote({ storeId: store.id, items, customerId: who.member?.id, couponCode: dto.couponCode?.trim() || undefined }, { online: true, brown: true, memberTypeId: who.typeId });
    } catch (e) {
      throw new UnprocessableEntityException(`Cannot price the order: ${(e as Error).message}`);
    }
    const plan = await this.pointsFor(q, items, who.member);
    const amountDue = money2(plan.amountDue);

    // BROWN Card: the member's POS wallet card pays; refused now if it cannot
    const payOption = dto.extra?.paymentOption?.trim() || null;
    const byCard = paysByCard(payOption);
    if (byCard) {
      if (!who.card) throw new UnprocessableEntityException('Payment option BROWN Card needs the card number (card_number) of a POS wallet card');
      if (who.card.status !== 'ACTIVE') throw new UnprocessableEntityException(`BROWN Card ${maskCard(who.card.cardNumber)} is ${who.card.status}`);
      if (Number(who.card.balance) < amountDue) throw new UnprocessableEntityException(`BROWN Card balance ${money2(who.card.balance).toFixed(2)} is less than ${amountDue.toFixed(2)}`);
    }

    const promoIds = [...new Set(q.lines.map((l) => l.promotion?.id).filter((x): x is string => !!x))];
    const promos = promoIds.length
      ? await this.prisma.promotion.findMany({ where: { id: { in: promoIds } }, select: { id: true, name: true, type: true, value: true, customerTypeIds: true } })
      : [];
    const typeIds = [...new Set(promos.flatMap((x) => x.customerTypeIds))];
    const typeCodes = new Map(typeIds.length ? (await this.prisma.customerType.findMany({ where: { id: { in: typeIds } }, select: { id: true, code: true } })).map((t) => [t.id, t.code]) : []);
    const promoById = new Map(promos.map((x) => [x.id, x]));

    const lines = q.lines.map((l, i) => {
      const pr = l.promotion ? promoById.get(l.promotion.id) : undefined;
      const gross = money2(Number(l.unitPrice) * l.quantity);
      const discount = l.promotion ? money2(l.promotion.discount) : 0;
      return {
        lineNo: i + 1, sku: dto.items[i].sku.trim(), name: l.name, quantity: l.quantity, unitPrice: money2(l.unitPrice),
        options: l.modifiers.map((m) => m.option), amount: gross, discount, net: money2(gross - discount),
        promotion: l.promotion ? { name: pr?.name ?? 'Promotion', discount } : null,
        tax: money2(Number(l.total) - (gross - discount)), total: money2(l.total),
        payWithPoints: !!items[i].payWithPoints, points: plan.perLine[i],
      };
    });
    // One row per promotion on this bill (with the lines it took money off), the coupon, and the points-paid items
    type DiscountRow = { type: 'promotion' | 'coupon' | 'points'; name: string; rule: string; memberTypes: string[]; amount: number; lines: number[]; code?: string; points?: number };
    const discounts: DiscountRow[] = [];
    q.lines.forEach((l, i) => {
      if (!l.promotion || !Number(l.promotion.discount)) return;
      const pr = promoById.get(l.promotion.id);
      const name = pr?.name ?? 'Promotion';
      let row = discounts.find((d) => d.type === 'promotion' && d.name === name);
      if (!row) {
        row = { type: 'promotion', name, rule: pr ? `${pr.type} ${Number(pr.value)}` : '', memberTypes: (pr?.customerTypeIds ?? []).map((t) => typeCodes.get(t)).filter((x): x is string => !!x), amount: 0, lines: [] };
        discounts.push(row);
      }
      row.amount = money2(row.amount + Number(l.promotion.discount));
      row.lines.push(i + 1);
    });
    if (q.coupon && Number(q.coupon.discount)) {
      discounts.push({ type: 'coupon', name: q.coupon.name, code: q.coupon.code, rule: 'coupon', memberTypes: [], amount: money2(q.coupon.discount), lines: [] });
    }
    if (plan.itemRedeem) {
      discounts.push({
        type: 'points', name: 'Paid with points', rule: 'item points', memberTypes: [], amount: money2(plan.itemValue), points: plan.itemRedeem,
        lines: lines.filter((l) => l.payWithPoints).map((l) => l.lineNo),
      });
    }
    const answer = {
      store: { code: store.code, name: store.name, outletId: store.externalId },
      serviceType: dto.serviceType,
      currency: 'USD',
      lines,
      discounts,
      subtotal: money2(q.subtotal), discountTotal: money2(q.discountTotal), taxTotal: money2(q.taxTotal), total: money2(q.total),
      pointsUsed: plan.itemRedeem, pointsValue: money2(plan.itemValue),
      /** What the customer pays: total less the items paid with points */
      amountDue,
      pointsEarned: who.member ? plan.earned : 0,
      member: !!who.member, memberType: who.typeCode,
      memberPoints: who.member ? who.member.points : null,
      payment: payOption ? {
        option: payOption, byCard,
        ...(byCard && who.card && { card: maskCard(who.card.cardNumber), balance: money2(who.card.balance), balanceAfter: money2(Number(who.card.balance) - amountDue) }),
      } : null,
      warnings,
    };
    return { store, items, warnings, who, q, plan, answer };
  }

  /**
   * Checkout: price the cart and save it under a new POS orderNo that /brown/orders must use. With an idempotency key,
   * the same key and the same cart return the saved checkout again (same orderNo); a changed cart is priced again and
   * saved in place, keeping the orderNo. A key whose checkout was already ordered cannot be reused for another cart.
   */
  async quote(p: Principal, dto: BrownQuoteDto): Promise<Record<string, unknown>> {
    const key = dto.idempotencyKey?.trim() || null;
    const hash = requestHash(dto, cartKey(cartOf(dto.items)));
    if (key) {
      const old = await this.prisma.brownCheckout.findUnique({ where: { idempotencyKey: key } });
      if (old) {
        assertStoreAccess(p, old.storeId);
        const same = old.requestHash === hash;
        if (old.status === 'ORDERED') {
          if (!same) throw new ConflictException(`Checkout ${old.orderNo} for this idempotency_key was already ordered: use a new key for a new cart`);
          return { orderNo: old.orderNo, expiresAt: old.expiresAt, ...(old.quote as object), repeated: true, ordered: true };
        }
        if (same && old.expiresAt.getTime() > Date.now()) {
          return { orderNo: old.orderNo, expiresAt: old.expiresAt, ...(old.quote as object), repeated: true, ordered: false };
        }
        // Cart changed (or the checkout expired): price again and keep the same orderNo
        const { store, answer } = await this.price(p, dto);
        const expiresAt = new Date(Date.now() + brownConfig.checkoutMinutes * 60_000);
        const n = await this.prisma.brownCheckout.updateMany({
          where: { id: old.id, status: 'OPEN' },
          data: { ...this.checkoutData(dto, store.id, answer, hash), expiresAt, createdAt: new Date() },
        });
        if (!n.count) throw new ConflictException(`Checkout ${old.orderNo} was ordered meanwhile: use a new idempotency_key for a new cart`);
        return { orderNo: old.orderNo, expiresAt, ...answer, repeated: false, ordered: false };
      }
    }

    const { store, answer } = await this.price(p, dto);
    const expiresAt = new Date(Date.now() + brownConfig.checkoutMinutes * 60_000);
    // Now and then, drop checkouts that were never ordered (kept UNORDERED_CHECKOUT_DAYS for the checkouts page)
    if (randomInt(50) === 0) {
      const before = new Date(Date.now() - UNORDERED_CHECKOUT_DAYS * 86_400_000);
      await this.prisma.brownCheckout.deleteMany({ where: { status: 'OPEN', createdAt: { lt: before } } }).catch(() => undefined);
    }
    for (let attempt = 0; ; attempt++) {
      const orderNo = newOrderNo();
      try {
        await this.prisma.brownCheckout.create({ data: { orderNo, ...this.checkoutData(dto, store.id, answer, hash), idempotencyKey: key, expiresAt } });
        return { orderNo, expiresAt, ...answer, ...(key && { repeated: false, ordered: false }) };
      } catch (e) {
        if ((e as { code?: string; meta?: { target?: unknown } }).code !== 'P2002' || attempt >= 4) throw e;
        // Two calls with the same key at once: the other one saved it, answer with that one
        if (key && String((e as { meta?: { target?: unknown } }).meta?.target ?? '').includes('idempotency')) return this.quote(p, dto);
      }
    }
  }

  private checkoutData(dto: BrownQuoteDto, storeId: string, answer: { amountDue: number }, hash: string) {
    const extra = { ...(dto.extra ?? {}), ...(dto.couponCode?.trim() && { couponCode: dto.couponCode.trim() }) };
    return {
      storeId, serviceType: dto.serviceType, items: cartOf(dto.items) as unknown as Prisma.InputJsonValue,
      customer: (dto.customer ?? undefined) as unknown as Prisma.InputJsonValue,
      // What the customer is charged: the order must send this as its total
      total: answer.amountDue,
      quote: answer as unknown as Prisma.InputJsonValue, requestHash: hash,
      extra: Object.keys(extra).length ? (extra as Prisma.InputJsonValue) : Prisma.DbNull,
    };
  }

  async create(p: Principal, dto: BrownOrderDto) {
    const orderNo = dto.orderNo.trim();
    const clientRef = `brown-${orderNo}`;
    const old = await this.prisma.sale.findUnique({ where: { clientRef }, select: SALE_VIEW });
    if (old) {
      assertStoreAccess(p, (await this.prisma.sale.findUniqueOrThrow({ where: { id: old.id }, select: { storeId: true } })).storeId);
      return { ...this.view(orderNo, old), repeated: true, warnings: [] as string[] };
    }

    // The order must be a checkout from /brown/quote: same orderNo, total and (if sent) store, service type and items
    const ck = await this.prisma.brownCheckout.findUnique({ where: { orderNo } });
    if (!ck) throw new NotFoundException(`No checkout ${orderNo}: call /brown/quote first and send the orderNo it gives`);
    assertStoreAccess(p, ck.storeId);
    if (ck.expiresAt.getTime() < Date.now()) {
      throw new GoneException(`Checkout ${orderNo} expired at ${ck.expiresAt.toISOString()}: call /brown/quote again`);
    }
    const ckStore = await this.prisma.store.findUniqueOrThrow({ where: { id: ck.storeId }, select: { code: true, externalId: true } });
    const ckItems = ck.items as unknown as CartItem[];
    const ckTotal = Number(ck.total);
    const ckExtra = (ck.extra ?? {}) as BrownExtraDto & { couponCode?: string };
    const diffs: string[] = [];
    if (dto.storeCode?.trim() && dto.storeCode.trim().toUpperCase() !== ckStore.code) diffs.push(`store ${dto.storeCode.trim()} (checkout: ${ckStore.code})`);
    if (dto.outletId?.trim() && dto.outletId.trim() !== ckStore.externalId) diffs.push(`outlet ${dto.outletId.trim()} (checkout: ${ckStore.externalId ?? 'none'})`);
    if (dto.serviceType && dto.serviceType !== ck.serviceType) diffs.push(`serviceType ${dto.serviceType} (checkout: ${ck.serviceType})`);
    if (dto.items && cartKey(cartOf(dto.items)) !== cartKey(ckItems)) diffs.push('items are not the checkout\'s items');
    if (Math.abs(dto.total - ckTotal) >= 0.005) diffs.push(`total ${dto.total.toFixed(2)} (checkout amountDue: ${ckTotal.toFixed(2)})`);
    if (diffs.length) throw new ConflictException(`Order ${orderNo} does not match its checkout: ${diffs.join('; ')}`);

    // The checkout's cart and customer price the sale; notes and the customer's name may come with the order
    const ckCustomer = (ck.customer ?? undefined) as BrownCustomerDto | undefined;
    const customer = ckCustomer || dto.customer ? { ...dto.customer, ...ckCustomer, ...(dto.customer?.name?.trim() && { name: dto.customer.name.trim() }) } : undefined;
    const cart = {
      storeCode: ckStore.code, serviceType: ck.serviceType as BrownQuoteDto['serviceType'],
      items: (dto.items ?? ckItems) as BrownOrderItemDto[], customer,
    } as BrownQuoteDto;
    const serviceType = cart.serviceType;
    const { store, items, warnings } = await this.prepare(p, cart);

    // The member (BROWN Card, member id or phone) earns points; the member type picks member-type deals
    const { phone, member, typeId, typeCode, sent, card } = await this.customerOf(cart, warnings);
    const couponCode = ckExtra.couponCode?.trim() || undefined;

    // The sale is recorded at today's POS App price; if it moved since checkout (a promotion just ended) it is flagged
    let quote: QuoteResult;
    try {
      quote = await this.sales.quote({ storeId: store.id, items, customerId: member?.id, couponCode }, { online: true, brown: true, memberTypeId: typeId });
    } catch (e) {
      throw new UnprocessableEntityException(`Cannot price the order: ${(e as Error).message}`);
    }
    const plan = await this.pointsFor(quote, items, member);
    const posDue = money2(plan.amountDue);
    const priceMatches = Math.abs(posDue - ckTotal) < 0.005;
    if (!priceMatches) warnings.push(`The POS price changed since checkout: ${ckTotal.toFixed(2)} at checkout, ${posDue.toFixed(2)} now`);

    const payOption = ckExtra.paymentOption?.trim() || dto.paymentMethod?.trim() || null;
    const byCard = paysByCard(payOption);
    if (byCard && !card) throw new UnprocessableEntityException('Payment option BROWN Card needs the card number of a POS wallet card');

    const note = [
      `BROWN App #${orderNo}`, customer?.name?.trim(), phone, dto.pickupTime ? `pickup ${dto.pickupTime}` : '',
      ckExtra.tableNumber ? `table ${ckExtra.tableNumber}` : '', ckExtra.address ? `to ${ckExtra.address}` : '', dto.note?.trim(),
      priceMatches ? '' : `app total ${dto.total.toFixed(2)}`,
    ].filter(Boolean).join(' · ').slice(0, 500);
    const reference = [`BROWN ${orderNo}`, payOption, dto.paymentRef?.trim()].filter(Boolean).join(' ').slice(0, 100);

    let sale;
    try {
      sale = await this.sales.create(p, {
        storeId: store.id,
        clientRef,
        channel: 'BROWN',
        orderType: ORDER_TYPE[serviceType],
        ...(serviceType === 'dine_in' && ckExtra.tableNumber && { tableNo: ckExtra.tableNumber }),
        customerId: member?.id,
        items,
        ...(couponCode && { couponCode }),
        // BROWN Card: the wallet card pays (BROWN signed the customer in, so no PIN); otherwise paid in the app
        payments: posDue > 0 ? [byCard ? { method: 'WALLET', amount: posDue, reference: card!.cardNumber } : { method: 'E_WALLET', amount: posDue, reference }] : [],
        note,
      } as any, { appOrder: true, brown: true, memberTypeId: typeId, walletVerified: true });
    } catch (e) {
      if (e instanceof ForbiddenException) throw e;
      const msg = (e as Error).message;
      logEvent('warn', 'brown_order_failed', 'BROWN order could not be recorded', { storeId: store.id, storeName: store.name, reason: msg.slice(0, 200) });
      throw new UnprocessableEntityException(`Order ${orderNo} could not be recorded: ${msg}`);
    }
    // BROWN is a source of member types: keep the member's type in step with what the app sent
    if (member && sent && member.typeId !== sent.id) {
      await this.prisma.customer.update({ where: { id: member.id }, data: { typeId: sent.id } });
      logEvent('info', 'brown_member_type', 'Member type set from the BROWN App', { storeId: store.id, memberType: sent.code });
    }
    await this.prisma.brownCheckout.update({ where: { id: ck.id }, data: { status: 'ORDERED', saleId: sale.id, orderedAt: new Date() } });
    logEvent('info', 'brown_order_created', 'BROWN order recorded', { storeId: store.id, storeName: store.name, orderType: ORDER_TYPE[serviceType], amount: posDue, priceMatches, member: !!member });
    if (!priceMatches) this.log.warn(`BROWN order ${orderNo}: app total ${dto.total} vs POS ${posDue}`);
    const row = await this.prisma.sale.findUniqueOrThrow({ where: { id: sale.id }, select: SALE_VIEW });
    return {
      ...this.view(orderNo, row), repeated: false, priceMatches, appTotal: dto.total, checkoutTotal: ckTotal, member: !!member, memberType: typeCode,
      pointsUsed: plan.itemRedeem, paidBy: byCard ? 'BROWN Card' : payOption, warnings,
    };
  }

  async get(p: Principal, orderNo: string) {
    if (!ORDER_NO.test(orderNo)) throw new BadRequestException('Bad order number');
    const s = await this.prisma.sale.findUnique({ where: { clientRef: `brown-${orderNo}` }, select: { ...SALE_VIEW, storeId: true } });
    if (!s) throw new NotFoundException(`No BROWN order ${orderNo}`);
    assertStoreAccess(p, s.storeId);
    return this.view(orderNo, s);
  }

  /** BROWN cancels an order the barista has not started, or marks it picked up. Sending the same status again is safe. */
  async setStatus(p: Principal, orderNo: string, dto: BrownStatusDto) {
    if (!ORDER_NO.test(orderNo)) throw new BadRequestException('Bad order number');
    const s = await this.prisma.sale.findUnique({ where: { clientRef: `brown-${orderNo}` }, select: { ...SALE_VIEW, storeId: true } });
    if (!s) throw new NotFoundException(`No BROWN order ${orderNo}`);
    assertStoreAccess(p, s.storeId);
    const now = brownStatus(s);

    if (dto.status === 'cancelled') {
      if (now === 'cancelled') return { ...this.view(orderNo, s), changed: false };
      if (now === 'refunded') throw new ConflictException(`Order ${orderNo} was already refunded by the store`);
      if (s.kitchenStatus !== 'NEW' && s.kitchenStatus !== 'NONE') throw new ConflictException(`Order ${orderNo} is already ${now}: only the store can cancel it now`);
      try {
        await this.sales.void(p, s.id, { reason: `Cancelled in the BROWN App${dto.reason?.trim() ? `: ${dto.reason.trim()}` : ''}`.slice(0, 200), restock: true });
      } catch (e) {
        throw new ConflictException(`Order ${orderNo} cannot be cancelled: ${(e as Error).message}. Ask the store to refund it.`);
      }
      if (s.kitchenStatus === 'NEW') await this.prisma.sale.update({ where: { id: s.id }, data: { kitchenStatus: 'CANCELLED' } });
      logEvent('info', 'brown_order_cancelled', 'BROWN order cancelled from the app', { storeId: s.storeId, storeName: s.store.name });
    } else {
      if (now === 'collected') return { ...this.view(orderNo, s), changed: false };
      if (now === 'cancelled' || now === 'refunded') throw new ConflictException(`Order ${orderNo} is ${now}`);
      if (s.kitchenStatus !== 'NONE') {
        if (s.kitchenStatus !== 'READY') throw new ConflictException(`Order ${orderNo} is ${now}, not ready yet: it can be picked up once the store marks it ready`);
        await this.prisma.sale.update({ where: { id: s.id }, data: { kitchenStatus: 'COMPLETED', completedAt: new Date() } });
      }
    }
    const row = await this.prisma.sale.findUniqueOrThrow({ where: { id: s.id }, select: SALE_VIEW });
    return { ...this.view(orderNo, row), changed: true };
  }
}

/** The order.status webhook body for a BROWN sale (null for other sales) */
export async function brownStatusEvent(prisma: PrismaService, saleId: string) {
  const s = await prisma.sale.findUnique({ where: { id: saleId }, select: { ...SALE_VIEW, channel: true } });
  if (!s || s.channel !== 'BROWN' || !s.clientRef?.startsWith('brown-')) return null;
  return {
    orderNo: s.clientRef.slice('brown-'.length), saleId: s.id, receiptNo: s.receiptNo, queueNo: s.queueNo,
    status: brownStatus(s), kitchenStatus: s.kitchenStatus, store: { code: s.store.code, outletId: s.store.externalId },
    readyAt: s.readyAt, collectedAt: s.completedAt,
  };
}

@ApiTags('BROWN App orders')
@Throttle({ default: { ttl: 60_000, limit: config.brownRateLimitPerMinute } })
@Controller('brown')
@UseInterceptors(ApiLogInterceptor)
export class BrownOrdersController {
  constructor(
    private readonly orders: BrownOrdersService,
    private readonly prisma: PrismaService,
    private readonly webhooks: WebhooksService,
  ) {}

  /** A paid BROWN App order: becomes a sale in its store (same orderNo again = the same sale) */
  @Roles(Role.ADMIN) @Scopes('brown:orders')
  @HttpCode(200)
  @Post('orders')
  async create(@CurrentPrincipal() p: Principal, @Body() dto: BrownOrderDto) {
    const r = await this.orders.create(p, dto);
    if (!r.repeated) {
      const ev = await brownStatusEvent(this.prisma, r.saleId);
      if (ev) await this.webhooks.emit('order.status', ev);
    }
    return r;
  }

  /** The order's state for the BROWN App: received, preparing, ready, collected, cancelled or refunded */
  @Roles(Role.ADMIN) @Scopes('brown:orders')
  @Get('orders/:orderNo')
  get(@CurrentPrincipal() p: Principal, @Param('orderNo') orderNo: string) {
    return this.orders.get(p, orderNo);
  }

  /** Checkout: prices a BROWN cart (POS body or BROWN's own body) and saves it under a POS orderNo */
  @Roles(Role.ADMIN) @Scopes('brown:orders')
  @HttpCode(200)
  @Post('quote')
  @ApiBody({ type: BrownQuoteDto, description: 'POS body, or BROWN\'s own checkout body (foods, store_id, service, idempotency_key...)' })
  quote(@CurrentPrincipal() p: Principal, @Body() body: Record<string, unknown>) {
    // Two formats: the POS one (items, outletId...) and BROWN's own checkout body (foods, store_id, service...)
    const dto = validateQuote(BrownQuoteDto, isBrownBody(body) ? quoteFromBrown(body) : body);
    return this.orders.quote(p, dto);
  }

  /** BROWN cancels an order (only before the barista starts it) or marks it picked up */
  @Roles(Role.ADMIN) @Scopes('brown:orders')
  @HttpCode(200)
  @Post('orders/:orderNo/status')
  async setStatus(@CurrentPrincipal() p: Principal, @Param('orderNo') orderNo: string, @Body() dto: BrownStatusDto) {
    const r = await this.orders.setStatus(p, orderNo, dto);
    if (r.changed) {
      const ev = await brownStatusEvent(this.prisma, r.saleId);
      if (ev) await this.webhooks.emit('order.status', ev);
    }
    return r;
  }
}
