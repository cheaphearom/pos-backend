// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
// BROWN checkouts list for the admin (Sales → BROWN checkouts): every checkout BROWN priced with /brown/quote,
// whether it was ordered, is still open or expired, and the sale it became.
import { Controller, Get, Injectable, NotFoundException, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma } from '@prisma/client';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentPrincipal, Scopes } from '../common/decorators';
import { dateFilter, DateRangeQueryDto } from '../common/date-range';
import { pageArgs, toPage } from '../common/pagination';
import { assertStoreAccess, Principal, storeScope } from '../common/principal';
import { PrismaService } from '../prisma/prisma.service';

/** Checkouts never ordered are kept this long (then deleted now and then by /brown/quote) */
export const UNORDERED_CHECKOUT_DAYS = 30;

const STATES = ['OPEN', 'EXPIRED', 'ORDERED'] as const;
type State = (typeof STATES)[number];

export class BrownCheckoutQueryDto extends DateRangeQueryDto {
  /** OPEN (can still be ordered), EXPIRED (never ordered) or ORDERED */
  @IsOptional() @IsIn(STATES)
  status?: State;

  /** The POS orderNo (partial match) */
  @IsOptional() @IsString() @MaxLength(40)
  search?: string;
}

/** ****1234: card numbers are never shown in full */
const mask = (v: unknown) => (typeof v === 'string' && v.length > 4 ? `****${v.slice(-4)}` : v);
function safeJson(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = { ...(v as Record<string, unknown>) };
  if ('cardNumber' in o) o.cardNumber = mask(o.cardNumber);
  return o;
}

@Injectable()
export class BrownCheckoutsService {
  constructor(private readonly prisma: PrismaService) {}

  private stateWhere(s: State | undefined, now: Date): Prisma.BrownCheckoutWhereInput {
    if (s === 'ORDERED') return { status: 'ORDERED' };
    if (s === 'OPEN') return { status: 'OPEN', expiresAt: { gt: now } };
    if (s === 'EXPIRED') return { status: 'OPEN', expiresAt: { lte: now } };
    return {};
  }

  async list(p: Principal, q: BrownCheckoutQueryDto) {
    const now = new Date();
    const base: Prisma.BrownCheckoutWhereInput = {
      ...storeScope(p, q.storeId),
      createdAt: dateFilter(q.from, q.to),
      ...(q.search?.trim() && { orderNo: { contains: q.search.trim(), mode: 'insensitive' } }),
    };
    const where = { ...base, ...this.stateWhere(q.status, now) };
    const [rows, total, ordered, open, expired, value] = await Promise.all([
      this.prisma.brownCheckout.findMany({ where, orderBy: { createdAt: 'desc' }, ...pageArgs(q) }),
      this.prisma.brownCheckout.count({ where }),
      this.prisma.brownCheckout.count({ where: { ...base, ...this.stateWhere('ORDERED', now) } }),
      this.prisma.brownCheckout.count({ where: { ...base, ...this.stateWhere('OPEN', now) } }),
      this.prisma.brownCheckout.count({ where: { ...base, ...this.stateWhere('EXPIRED', now) } }),
      this.prisma.brownCheckout.aggregate({ where: { ...base, ...this.stateWhere('EXPIRED', now) }, _sum: { total: true } }),
    ]);
    const [stores, sales] = await Promise.all([this.storesOf(rows), this.salesOf(rows)]);
    const all = ordered + open + expired;
    const page = toPage(rows.map((r) => this.view(r, now, stores, sales)), total, q);
    return {
      ...page,
      summary: {
        checkouts: all, ordered, open, expired,
        /** ordered / (ordered + expired): open ones may still be ordered */
        orderedRate: ordered + expired ? Math.round((ordered / (ordered + expired)) * 1000) / 10 : null,
        /** total of the checkouts that expired without an order */
        lostValue: Number(value._sum.total ?? 0),
      },
      keptDays: UNORDERED_CHECKOUT_DAYS,
    };
  }

  async get(p: Principal, orderNo: string) {
    const r = await this.prisma.brownCheckout.findUnique({ where: { orderNo } });
    if (!r) throw new NotFoundException(`No checkout ${orderNo}`);
    assertStoreAccess(p, r.storeId);
    const [stores, sales] = await Promise.all([this.storesOf([r]), this.salesOf([r])]);
    const q = (r.quote ?? {}) as Record<string, unknown>;
    const payment = safeJson(q.payment);
    return {
      ...this.view(r, new Date(), stores, sales),
      // The answer BROWN was given: lines, discounts and totals (card numbers masked)
      quote: { ...q, ...(payment && { payment: { ...payment, card: mask(payment.card) } }) },
    };
  }

  private async storesOf(rows: { storeId: string }[]) {
    const ids = [...new Set(rows.map((r) => r.storeId))];
    const list = ids.length ? await this.prisma.store.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true } }) : [];
    return new Map(list.map((s) => [s.id, s]));
  }

  private async salesOf(rows: { saleId: string | null }[]) {
    const ids = rows.map((r) => r.saleId).filter((x): x is string => !!x);
    const list = ids.length ? await this.prisma.sale.findMany({ where: { id: { in: ids } }, select: { id: true, receiptNo: true, status: true, total: true } }) : [];
    return new Map(list.map((s) => [s.id, s]));
  }

  private view(
    r: Prisma.BrownCheckoutGetPayload<object>,
    now: Date,
    stores: Map<string, { id: string; code: string; name: string }>,
    sales: Map<string, { id: string; receiptNo: string; status: string; total: Prisma.Decimal }>,
  ) {
    const q = (r.quote ?? {}) as Record<string, unknown>;
    const items = Array.isArray(r.items) ? (r.items as Record<string, unknown>[]) : [];
    const state: State = r.status === 'ORDERED' ? 'ORDERED' : r.expiresAt > now ? 'OPEN' : 'EXPIRED';
    const sale = r.saleId ? sales.get(r.saleId) : undefined;
    return {
      id: r.id,
      orderNo: r.orderNo,
      state,
      store: stores.get(r.storeId) ?? { id: r.storeId, code: '?', name: '?' },
      serviceType: r.serviceType,
      items: items.map((i) => ({ sku: i.sku, quantity: i.quantity, size: i.size ?? null, options: i.options ?? [], payWithPoints: !!i.payWithPoints })),
      itemCount: items.reduce((s, i) => s + (Number(i.quantity) || 0), 0),
      customer: safeJson(r.customer),
      extra: safeJson(r.extra),
      total: Number(q.total ?? r.total),
      amountDue: Number(r.total),
      discountTotal: Number(q.discountTotal ?? 0),
      pointsUsed: Number(q.pointsUsed ?? 0),
      repeatedKey: !!r.idempotencyKey,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      orderedAt: r.orderedAt,
      sale: sale ? { id: sale.id, receiptNo: sale.receiptNo, status: sale.status, total: Number(sale.total) } : null,
    };
  }
}

@ApiTags('BROWN')
@ApiBearerAuth()
@Controller('brown-checkouts')
export class BrownCheckoutsController {
  constructor(private readonly checkouts: BrownCheckoutsService) {}

  /** BROWN App checkouts in the stores you can see, newest first, with counts (ordered, open, expired) */
  @Scopes('sales:read')
  @Get()
  list(@CurrentPrincipal() p: Principal, @Query() q: BrownCheckoutQueryDto) {
    return this.checkouts.list(p, q);
  }

  /** One checkout with the answer BROWN was given */
  @Scopes('sales:read')
  @Get(':orderNo')
  get(@CurrentPrincipal() p: Principal, @Param('orderNo') orderNo: string) {
    return this.checkouts.get(p, orderNo);
  }
}
