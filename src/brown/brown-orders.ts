// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Orders from the BROWN App. BROWN's server sends each paid order here with an API key (scope brown:orders).
 * The POS finds the store by its BROWN outlet id (stores.external_id), the items by their BROWN item id (product SKU,
 * the same ids the menu sync uses) and the options by name, then records a paid sale at the store's App prices:
 * it reaches the barista / kitchen screen, deducts stock and counts in reports with channel BROWN.
 * Sending the same orderNo again is safe: the first sale is returned.
 * Status goes back to BROWN with GET /brown/orders/:orderNo and the order.status webhook.
 */
import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Injectable, Logger, NotFoundException, Param, Post, UnprocessableEntityException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { KitchenStatus, OrderType, Role, SaleStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { CurrentPrincipal, Roles, Scopes } from '../common/decorators';
import { assertStoreAccess, Principal } from '../common/principal';
import { normalizePhone } from '../customers/phone';
import { logEvent } from '../logging/logger';
import { PrismaService } from '../prisma/prisma.service';
import { SalesService } from '../sales/sales.service';
import { WebhooksService } from '../webhooks/webhooks.service';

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
}

export class BrownCustomerDto {
  @IsOptional() @IsString() @MaxLength(80)
  name?: string;

  @IsOptional() @Matches(/^[0-9+ ]{6,20}$/, { message: 'customer.phone looks wrong' })
  phone?: string;
}

export class BrownOrderDto {
  /** BROWN's order number: unique, used to send the same order again safely */
  @Matches(ORDER_NO, { message: 'orderNo: letters, digits, dot, dash or underscore, up to 40' })
  orderNo: string;

  /** BROWN outlet id (idoutlet); or storeCode */
  @ValidateIf((o) => !o.storeCode) @IsString() @MaxLength(50)
  outletId?: string;

  /** POS store code, e.g. PP01 (instead of outletId) */
  @IsOptional() @IsString() @MaxLength(20)
  storeCode?: string;

  @IsIn(['pickup', 'delivery', 'dine_in'])
  serviceType: 'pickup' | 'delivery' | 'dine_in';

  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => BrownOrderItemDto)
  items: BrownOrderItemDto[];

  /** What the customer paid in the app (USD). Compared with the POS App prices. */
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

const ORDER_TYPE: Record<BrownOrderDto['serviceType'], OrderType> = { pickup: 'PICKUP', delivery: 'DELIVERY', dine_in: 'DINE_IN' };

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

  async create(p: Principal, dto: BrownOrderDto) {
    const orderNo = dto.orderNo.trim();
    const clientRef = `brown-${orderNo}`;
    const old = await this.prisma.sale.findUnique({ where: { clientRef }, select: SALE_VIEW });
    if (old) {
      assertStoreAccess(p, (await this.prisma.sale.findUniqueOrThrow({ where: { id: old.id }, select: { storeId: true } })).storeId);
      return { ...this.view(orderNo, old), repeated: true, warnings: [] as string[] };
    }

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
        modifierGroups: { orderBy: { sortOrder: 'asc' }, select: { group: { select: { name: true, type: true, isActive: true, options: { where: { isActive: true }, select: { id: true, name: true } } } } } },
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
          const o = g.options.find((x) => norm(x.name) === oName);
          if (o) return o.id;
        }
        return null;
      };
      if (it.size?.trim()) {
        const id = find(it.size.trim(), true);
        if (id) picked.push(id);
        else unknown.push(`size ${it.size.trim()}`);
      }
      for (const o of it.options ?? []) {
        if (!o.trim()) continue;
        const id = find(o.trim(), false) ?? find(o.trim(), true);
        if (id && !picked.includes(id)) picked.push(id);
        else if (!id) unknown.push(o.trim());
      }
      if (unknown.length) warnings.push(`Line ${n + 1} ${prod.name}: not on the POS menu, kept as a note: ${unknown.join(', ')}`);
      const note = [it.note?.trim(), unknown.length ? `BROWN: ${unknown.join(', ')}` : ''].filter(Boolean).join(' · ').slice(0, 200);
      return { productId: prod.id, quantity: it.quantity, modifiers: picked, ...(note && { note }) };
    });

    // A member with the same phone earns points
    const phone = normalizePhone(dto.customer?.phone);
    const member = phone ? await this.prisma.customer.findUnique({ where: { phone }, select: { id: true, isActive: true } }) : null;

    // The POS App price is what the sale records; BROWN's total is compared with it
    let quote;
    try {
      quote = await this.sales.quote({ storeId: store.id, items }, { online: true });
    } catch (e) {
      throw new UnprocessableEntityException(`Cannot price the order: ${(e as Error).message}`);
    }
    const posTotal = Number(quote.total);
    const priceMatches = Math.abs(posTotal - dto.total) < 0.005;
    if (!priceMatches) warnings.push(`BROWN total ${dto.total.toFixed(2)} differs from the POS App price ${posTotal.toFixed(2)}: check the menu sync`);

    const note = [
      `BROWN App #${orderNo}`, dto.customer?.name?.trim(), phone, dto.pickupTime ? `pickup ${dto.pickupTime}` : '', dto.note?.trim(),
      priceMatches ? '' : `app total ${dto.total.toFixed(2)}`,
    ].filter(Boolean).join(' · ').slice(0, 500);
    const reference = [`BROWN ${orderNo}`, dto.paymentMethod?.trim(), dto.paymentRef?.trim()].filter(Boolean).join(' ').slice(0, 100);

    let sale;
    try {
      sale = await this.sales.create(p, {
        storeId: store.id,
        clientRef,
        channel: 'BROWN',
        orderType: ORDER_TYPE[dto.serviceType],
        customerId: member?.isActive ? member.id : undefined,
        items,
        payments: posTotal > 0 ? [{ method: 'E_WALLET', amount: posTotal, reference }] : [],
        note,
      } as any, { appOrder: true });
    } catch (e) {
      if (e instanceof ForbiddenException) throw e;
      const msg = (e as Error).message;
      logEvent('warn', 'brown_order_failed', 'BROWN order could not be recorded', { storeId: store.id, storeName: store.name, reason: msg.slice(0, 200) });
      throw new UnprocessableEntityException(`Order ${orderNo} could not be recorded: ${msg}`);
    }
    logEvent('info', 'brown_order_created', 'BROWN order recorded', { storeId: store.id, storeName: store.name, orderType: ORDER_TYPE[dto.serviceType], amount: posTotal, priceMatches, member: !!member?.isActive });
    if (!priceMatches) this.log.warn(`BROWN order ${orderNo}: app total ${dto.total} vs POS ${posTotal}`);
    const row = await this.prisma.sale.findUniqueOrThrow({ where: { id: sale.id }, select: SALE_VIEW });
    return { ...this.view(orderNo, row), repeated: false, priceMatches, appTotal: dto.total, member: !!member?.isActive, warnings };
  }

  async get(p: Principal, orderNo: string) {
    if (!ORDER_NO.test(orderNo)) throw new BadRequestException('Bad order number');
    const s = await this.prisma.sale.findUnique({ where: { clientRef: `brown-${orderNo}` }, select: { ...SALE_VIEW, storeId: true } });
    if (!s) throw new NotFoundException(`No BROWN order ${orderNo}`);
    assertStoreAccess(p, s.storeId);
    return this.view(orderNo, s);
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
@Controller('brown/orders')
export class BrownOrdersController {
  constructor(
    private readonly orders: BrownOrdersService,
    private readonly prisma: PrismaService,
    private readonly webhooks: WebhooksService,
  ) {}

  /** A paid BROWN App order: becomes a sale in its store (same orderNo again = the same sale) */
  @Roles(Role.ADMIN) @Scopes('brown:orders')
  @HttpCode(200)
  @Post()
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
  @Get(':orderNo')
  get(@CurrentPrincipal() p: Principal, @Param('orderNo') orderNo: string) {
    return this.orders.get(p, orderNo);
  }
}
