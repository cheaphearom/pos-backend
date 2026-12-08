// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Delivery partners (Grab, foodpanda, Nham24...): their orders are entered at the POS with the partner's order
 * number, priced with the partner's prices (per store group) and paid by the partner, who settles later.
 * Each partner keeps a commission (% of what it pays); head office records the partner's payouts and sees one
 * balance per partner, all stores together.
 * Managing partners, their prices, commissions and payouts: super admins, and admins a super admin allowed "pricing".
 */
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma, Role } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsNumber, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { AuditService } from '../audit/audit.module';
import { CurrentPrincipal, Permission, Roles } from '../common/decorators';
import { Principal } from '../common/principal';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsModule } from '../products/products.module';
import { ProductsService } from '../products/products.service';
import { setUnlisted } from './group-partners';
import { writePartnerPrices } from './partner-pricing';
import { COMMISSION_SQL, OWED_SQL } from './settlement';

const upper = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value);
export const CODE_RULE = /^[A-Z0-9][A-Z0-9_-]{0,19}$/;
export const CODE_MESSAGE = 'Code: 1-20 letters or digits (A-Z, 0-9, - or _), e.g. GRAB';

export class PartnerDto {
  @Transform(upper) @IsString() @Matches(CODE_RULE, { message: CODE_MESSAGE })
  code: string;

  @IsString() @Length(2, 80)
  name: string;

  @IsOptional() @IsBoolean()
  isActive?: boolean;

  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(9999)
  sortOrder?: number;

  /** % of the "Paid by partner" amount (order total incl. tax) the partner keeps */
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100)
  commissionPercent?: number;

  /** The store groups that work with the new partner (left out: every group) */
  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsUUID('all', { each: true })
  groupIds?: string[];
}

export class UpdatePartnerDto {
  @IsOptional() @Transform(upper) @IsString() @Matches(CODE_RULE, { message: CODE_MESSAGE })
  code?: string;

  @IsOptional() @IsString() @Length(2, 80)
  name?: string;

  @IsOptional() @IsBoolean()
  isActive?: boolean;

  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(9999)
  sortOrder?: number;

  /** % of the "Paid by partner" amount (order total incl. tax) the partner keeps */
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100)
  commissionPercent?: number;
}

export class PayoutDto {
  /** What the partner paid to head office */
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(100_000_000)
  amount: number;

  /** The day the money arrived, YYYY-MM-DD */
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'paidOn: a date, YYYY-MM-DD' })
  paidOn: string;

  @IsOptional() @IsString() @MaxLength(60)
  reference?: string;

  @IsOptional() @IsString() @MaxLength(200)
  note?: string;
}

export class PartnerSizePriceDto {
  @IsUUID()
  optionId: string;

  /** null = the partner does not offer this size */
  @ValidateIf((_, v) => v !== null) @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0)
  price: number | null;
}

export class PartnerPriceRowDto {
  @IsUUID()
  partnerId: string;

  @IsUUID()
  groupId: string;

  /** Products without sizes: the partner's price in this group (null = the walk-in price) */
  @IsOptional() @ValidateIf((_, v) => v !== null) @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0)
  price?: number | null;

  /** Products with sizes: every size's full price (null for all = the walk-in prices) */
  @IsOptional() @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => PartnerSizePriceDto)
  sizes?: PartnerSizePriceDto[] | null;

  /** false = the partner does not sell the product in this group (its prices are kept); left out = unchanged */
  @IsOptional() @IsBoolean()
  sold?: boolean;
}

/** Products a partner sells or not, in one store group or in every group that works with it */
export class SetPartnerItemsDto {
  @IsUUID()
  partnerId: string;

  /** null or left out: every store group that works with the partner */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID()
  groupId?: string | null;

  @IsArray() @ArrayMaxSize(2000) @IsUUID('all', { each: true })
  productIds: string[];

  @IsBoolean()
  sold: boolean;
}

export class SetPartnerPricesDto {
  @IsArray() @ArrayMaxSize(1000) @ValidateNested({ each: true }) @Type(() => PartnerPriceRowDto)
  rows: PartnerPriceRowDto[];
}

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
const r2 = (n: number) => Math.round(n * 100) / 100;
const partnerSelect = { id: true, code: true, name: true, isActive: true, sortOrder: true } as const;
/** Finance fields: only on the pricing endpoints (the partner list is open to the POS) */
const adminSelect = { ...partnerSelect, commissionPercent: true } as const;
const payoutSelect = { id: true, amount: true, paidOn: true, reference: true, note: true, createdAt: true, createdBy: { select: { fullName: true } } } as const;
const money = (n: unknown) => r2(Number(n ?? 0));
const day = (d: Date) => d.toISOString().slice(0, 10);
const payoutOut = (x: Prisma.PartnerPayoutGetPayload<{ select: typeof payoutSelect }>) => ({
  id: x.id, amount: money(x.amount), paidOn: day(x.paidOn), reference: x.reference, note: x.note, createdAt: x.createdAt, createdBy: x.createdBy?.fullName ?? null,
});

@ApiTags('Delivery partners')
@ApiBearerAuth()
@Controller('delivery-partners')
export class PartnersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
    private readonly audit: AuditService,
  ) {}

  /** Every partner (the POS shows the active ones) */
  @Get()
  list() {
    return this.prisma.deliveryPartner.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { ...partnerSelect, groups: { select: { group: { select: { id: true, code: true, name: true } } }, orderBy: { group: { name: 'asc' } } }, _count: { select: { sales: true, prices: true, unlisted: true } } },
    }).then((rows) => rows.map(({ _count, groups, ...p }) => ({ ...p, groups: groups.map((g) => g.group), sales: _count.sales, prices: _count.prices, unlisted: _count.unlisted })));
  }

  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Post()
  async create(@CurrentPrincipal() p: Principal, @Body() dto: PartnerDto) {
    try {
      const groups = await this.prisma.storeGroup.findMany({ where: dto.groupIds ? { id: { in: dto.groupIds } } : {}, select: { id: true, code: true } });
      if (dto.groupIds && groups.length !== new Set(dto.groupIds).size) throw new BadRequestException('Store group not found');
      const row = await this.prisma.deliveryPartner.create({
        data: {
          code: dto.code, name: dto.name.trim(), isActive: dto.isActive ?? true, sortOrder: dto.sortOrder ?? 0, commissionPercent: dto.commissionPercent ?? 0,
          groups: { create: groups.map((g) => ({ groupId: g.id })) },
        },
        select: adminSelect,
      });
      this.audit.add(p, {
        action: 'PARTNER_CREATED', entityType: 'delivery_partner', entityId: row.code,
        summary: `Delivery partner ${row.code} "${row.name}" added${dto.commissionPercent ? `, commission ${dto.commissionPercent}%` : ''}, store groups: ${groups.map((g) => g.code).join(', ') || 'none'}`,
      });
      return { ...row, commissionPercent: Number(row.commissionPercent) };
    } catch (e) {
      if (isUnique(e)) throw new ConflictException('A delivery partner with that code or name already exists');
      throw e;
    }
  }

  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Patch(':id')
  async update(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdatePartnerDto) {
    const before = await this.find(id);
    try {
      const row = await this.prisma.deliveryPartner.update({ where: { id }, data: { ...dto, name: dto.name?.trim() }, select: adminSelect });
      const what = [
        before.code !== row.code && `code ${before.code} → ${row.code}`,
        before.name !== row.name && `renamed "${before.name}" → "${row.name}"`,
        before.isActive !== row.isActive && (row.isActive ? 'turned on' : 'turned off'),
        before.sortOrder !== row.sortOrder && `order ${row.sortOrder}`,
        Number(before.commissionPercent) !== Number(row.commissionPercent) && `commission ${Number(before.commissionPercent)}% → ${Number(row.commissionPercent)}%`,
      ].filter(Boolean).join(', ');
      this.audit.add(p, { action: 'PARTNER_CHANGED', entityType: 'delivery_partner', entityId: row.code, summary: `Delivery partner ${row.code}: ${what || 'saved'}` });
      // the POS catalogue carries the partner list: products are not touched, the list is sent on every sync
      return { ...row, commissionPercent: Number(row.commissionPercent) };
    } catch (e) {
      if (isUnique(e)) throw new ConflictException('A delivery partner with that code or name already exists');
      throw e;
    }
  }

  /** Only a partner without sales can be deleted; otherwise turn it off. */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Delete(':id')
  async remove(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    const row = await this.find(id);
    if (await this.prisma.sale.count({ where: { partnerId: id } })) throw new ConflictException(`${row.code} has sales: turn it off instead of deleting it`);
    if (await this.prisma.partnerPayout.count({ where: { partnerId: id } })) throw new ConflictException(`${row.code} has payouts: turn it off instead of deleting it`);
    const productIds = (await this.prisma.partnerPrice.findMany({ where: { partnerId: id }, select: { productId: true } })).map((r) => r.productId);
    await this.prisma.$transaction(async (tx) => {
      await tx.deliveryPartner.delete({ where: { id } });
      if (productIds.length) await tx.product.updateMany({ where: { id: { in: productIds } }, data: { updatedAt: new Date() } });
    });
    this.audit.add(p, { action: 'PARTNER_DELETED', entityType: 'delivery_partner', entityId: row.code, summary: `Delivery partner ${row.code} "${row.name}" deleted` });
    return { deleted: true };
  }

  /**
   * Settlement with head office, per partner over all stores and all time (voided orders left out):
   * owed = "Paid by partner" amounts after refunds, commission = the partner's %, netDue = owed - commission,
   * paid = payouts recorded, balance = netDue - paid (what the partner still has to pay; below 0 = paid too much).
   */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Get('balances')
  async balances() {
    const rows = await this.prisma.$queryRaw<any[]>`
      SELECT dp.id, dp.code, dp.name, dp.is_active, dp.commission_percent,
             coalesce(o.orders, 0)::int AS orders, coalesce(o.owed, 0) AS owed, coalesce(o.commission, 0) AS commission,
             coalesce(pa.paid, 0) AS paid, pa.payouts::int AS payouts, pa.last_paid_on
        FROM delivery_partners dp
        LEFT JOIN LATERAL (
          SELECT count(*) AS orders, sum(${OWED_SQL}) AS owed, sum(${COMMISSION_SQL}) AS commission
            FROM sales s WHERE s.partner_id = dp.id AND s.status <> 'VOIDED'
        ) o ON true
        LEFT JOIN LATERAL (
          SELECT sum(amount) AS paid, count(*) AS payouts, max(paid_on) AS last_paid_on FROM partner_payouts WHERE partner_id = dp.id
        ) pa ON true
       ORDER BY dp.sort_order, dp.name`;
    return rows.map((r) => {
      const owed = money(r.owed), commission = money(r.commission), paid = money(r.paid), netDue = r2(owed - commission);
      return {
        partnerId: r.id, code: r.code, name: r.name, isActive: r.is_active, commissionPercent: Number(r.commission_percent),
        orders: r.orders, owed, commission, netDue, paid, balance: r2(netDue - paid),
        payouts: r.payouts ?? 0, lastPaidOn: r.last_paid_on ? day(r.last_paid_on) : null,
      };
    });
  }

  /** A partner's payouts, newest first */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Get(':id/payouts')
  async payouts(@Param('id', ParseUUIDPipe) id: string) {
    await this.find(id);
    const rows = await this.prisma.partnerPayout.findMany({ where: { partnerId: id }, orderBy: [{ paidOn: 'desc' }, { createdAt: 'desc' }], take: 500, select: payoutSelect });
    return rows.map(payoutOut);
  }

  /** Records money the partner paid to head office */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Post(':id/payouts')
  async addPayout(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PayoutDto) {
    const partner = await this.find(id);
    const paidOn = new Date(dto.paidOn + 'T00:00:00Z');
    if (Number.isNaN(paidOn.getTime()) || day(paidOn) !== dto.paidOn) throw new BadRequestException('paidOn: not a real date');
    if (paidOn.getTime() > Date.now() + 86_400_000) throw new BadRequestException('A payout cannot be in the future');
    const row = await this.prisma.partnerPayout.create({
      data: { partnerId: id, amount: dto.amount, paidOn, reference: dto.reference?.trim() || null, note: dto.note?.trim() || null, createdById: p.kind === 'user' ? p.id : null },
      select: payoutSelect,
    });
    this.audit.add(p, {
      action: 'PARTNER_PAYOUT_RECORDED', entityType: 'delivery_partner', entityId: partner.code,
      summary: `${partner.code} paid $${dto.amount.toFixed(2)} on ${dto.paidOn}${row.reference ? ` (ref ${row.reference})` : ''}`,
    });
    return payoutOut(row);
  }

  /** Removes a payout recorded by mistake */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Delete('payouts/:payoutId')
  async removePayout(@CurrentPrincipal() p: Principal, @Param('payoutId', ParseUUIDPipe) payoutId: string) {
    const row = await this.prisma.partnerPayout.findUnique({ where: { id: payoutId }, select: { ...payoutSelect, partner: { select: { code: true } } } });
    if (!row) throw new NotFoundException('Payout not found');
    await this.prisma.partnerPayout.delete({ where: { id: payoutId } });
    this.audit.add(p, {
      action: 'PARTNER_PAYOUT_DELETED', entityType: 'delivery_partner', entityId: row.partner.code,
      summary: `${row.partner.code} payout of $${money(row.amount).toFixed(2)} on ${day(row.paidOn)}${row.reference ? ` (ref ${row.reference})` : ''} deleted`,
    });
    return { deleted: true };
  }

  /**
   * A product's partner prices in every store group. price / sizes null = the group's walk-in price.
   * sizes: the product's sizes (empty when it has none); a sized product's partner row has a full price per size.
   */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Get('products/:productId')
  async productPrices(@Param('productId', ParseUUIDPipe) productId: string) {
    const product = await this.prisma.product.findUnique({ where: { id: productId }, select: { id: true } });
    if (!product) throw new NotFoundException('Product not found');
    const size = await this.products.sizeGroup(productId);
    const [partners, prices, options, links, unlisted] = await Promise.all([
      this.prisma.deliveryPartner.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: partnerSelect }),
      this.prisma.partnerPrice.findMany({ where: { productId }, select: { partnerId: true, groupId: true, price: true } }),
      size ? this.prisma.partnerOption.findMany({ where: { productId, option: { groupId: size.id } }, select: { partnerId: true, groupId: true, optionId: true, priceDelta: true } }) : [],
      this.prisma.storeGroupPartner.findMany({ select: { groupId: true, partnerId: true } }),
      this.prisma.partnerUnlisted.findMany({ where: { productId }, select: { partnerId: true, groupId: true } }),
    ]);
    const groupPartners: Record<string, string[]> = {};
    for (const l of links) (groupPartners[l.groupId] ??= []).push(l.partnerId);
    const keys = new Set([...prices, ...options].map((r) => `${r.partnerId}|${r.groupId}`));
    return {
      sizes: size?.options.map((o) => ({ id: o.id, name: o.name })) ?? [],
      partners,
      /** the partners each store group works with (the table shows only those) */
      groupPartners,
      /** where the partner does not sell the product */
      unlisted,
      rows: [...keys].map((k) => {
        const [partnerId, groupId] = k.split('|');
        const p = prices.find((x) => x.partnerId === partnerId && x.groupId === groupId);
        const own = options.filter((x) => x.partnerId === partnerId && x.groupId === groupId);
        const base = p ? Number(p.price) : null;
        return {
          partnerId, groupId, price: base,
          sizes: size && own.length && base !== null
            ? Object.fromEntries(size.options.map((o) => { const r = own.find((x) => x.optionId === o.id); return [o.id, r ? r2(base + Number(r.priceDelta)) : null]; }))
            : null,
        };
      }),
    };
  }

  /** Sets partner prices of a product (only the rows sent; null = back to the walk-in price). */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Put('products/:productId')
  async setProductPrices(@CurrentPrincipal() p: Principal, @Param('productId', ParseUUIDPipe) productId: string, @Body() dto: SetPartnerPricesDto) {
    const product = await this.prisma.product.findUnique({ where: { id: productId }, select: { sku: true, name: true, isIngredient: true } });
    if (!product) throw new NotFoundException('Product not found');
    if (product.isIngredient) throw new BadRequestException('Ingredients have no selling price');
    const [partners, groups] = await Promise.all([
      this.prisma.deliveryPartner.findMany({ where: { id: { in: dto.rows.map((r) => r.partnerId) } }, select: { id: true, code: true } }),
      this.prisma.storeGroup.findMany({ where: { id: { in: dto.rows.map((r) => r.groupId) } }, select: { id: true, code: true } }),
    ]);
    const pc = new Map(partners.map((x) => [x.id, x.code])), gc = new Map(groups.map((x) => [x.id, x.code]));
    if (dto.rows.some((r) => !pc.has(r.partnerId))) throw new BadRequestException('Delivery partner not found');
    if (dto.rows.some((r) => !gc.has(r.groupId))) throw new BadRequestException('Store group not found');
    const links = new Set((await this.prisma.storeGroupPartner.findMany({ where: { groupId: { in: dto.rows.map((r) => r.groupId) } }, select: { groupId: true, partnerId: true } })).map((l) => `${l.groupId}|${l.partnerId}`));
    const off = dto.rows.find((r) => !links.has(`${r.groupId}|${r.partnerId}`));
    if (off) throw new BadRequestException(`Store group ${gc.get(off.groupId)} does not work with ${pc.get(off.partnerId)}`);
    const size = await this.products.sizeGroup(productId);
    const sizeIds = new Set(size?.options.map((o) => o.id) ?? []);
    for (const r of dto.rows) {
      if (r.sizes?.length && !size) throw new BadRequestException(`${product.name} has no sizes`);
      if (r.sizes?.some((s) => !sizeIds.has(s.optionId))) throw new BadRequestException('Unknown size for this product');
    }
    await this.prisma.$transaction(async (tx) => {
      await writePartnerPrices(tx, productId, size, dto.rows);
      for (const r of dto.rows) if (r.sold !== undefined) await setUnlisted(tx, r.partnerId, [r.groupId], [productId], r.sold);
    });
    this.audit.add(p, {
      action: 'PARTNER_PRICES_CHANGED', entityType: 'product', entityId: product.sku,
      summary: `${product.name}: ${dto.rows.map((r) => `${pc.get(r.partnerId)}·${gc.get(r.groupId)} ${describe(r)}`).join(', ')}`.slice(0, 500),
      details: { rows: dto.rows },
    });
    return this.productPrices(productId);
  }

  /** Products the partner sells or not: in one store group, or in every group that works with the partner */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Put('items')
  async setItems(@CurrentPrincipal() p: Principal, @Body() dto: SetPartnerItemsDto) {
    const partner = await this.find(dto.partnerId);
    const links = await this.prisma.storeGroupPartner.findMany({ where: { partnerId: partner.id, ...(dto.groupId && { groupId: dto.groupId }) }, select: { group: { select: { id: true, code: true } } } });
    if (dto.groupId && !links.length) {
      const g = await this.prisma.storeGroup.findUnique({ where: { id: dto.groupId }, select: { code: true } });
      throw new BadRequestException(g ? `Store group ${g.code} does not work with ${partner.code}` : 'Store group not found');
    }
    if (!links.length) throw new BadRequestException(`No store group works with ${partner.code}`);
    const products = await this.prisma.product.findMany({ where: { id: { in: dto.productIds }, isIngredient: false }, select: { id: true, sku: true, name: true } });
    if (!products.length) throw new BadRequestException('Choose products for sale (not ingredients)');
    const groups = links.map((l) => l.group);
    const changed = await this.prisma.$transaction((tx) => setUnlisted(tx, partner.id, groups.map((g) => g.id), products.map((x) => x.id), dto.sold), { timeout: 120_000 });
    const where = groups.map((g) => g.code).join(', ');
    this.audit.add(p, {
      action: 'PARTNER_ITEMS_CHANGED', entityType: 'delivery_partner', entityId: partner.code,
      summary: `${partner.code} · ${where}: ${products.length} product(s) ${dto.sold ? 'sold again' : 'not sold'}${products.length <= 5 ? ` (${products.map((x) => x.name).join(', ')})` : ''}`.slice(0, 500),
      details: { groupIds: groups.map((g) => g.id), sold: dto.sold, skus: products.map((x) => x.sku).slice(0, 200) },
    });
    return { products: products.length, changed: changed.length, groups: groups.map((g) => g.code) };
  }

  private async find(id: string) {
    const row = await this.prisma.deliveryPartner.findUnique({ where: { id }, select: adminSelect });
    if (!row) throw new NotFoundException('Delivery partner not found');
    return row;
  }
}

function describe(r: PartnerPriceRowDto) {
  if (r.sold === false) return 'not sold';
  const sized = r.sizes?.filter((s) => s.price !== null);
  if (sized?.length) return sized.map((s) => `$${s.price!.toFixed(2)}`).join('/');
  return r.price === null || r.price === undefined ? 'walk-in price' : `$${r.price.toFixed(2)}`;
}

@Module({
  imports: [ProductsModule],
  controllers: [PartnersController],
})
export class PartnersModule {}
