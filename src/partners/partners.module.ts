// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Delivery partners (Grab, foodpanda, Nham24...): their orders are entered at the POS with the partner's order
 * number, priced with the DP-P price group (the same in every store; a product without a DP-P price: the store's
 * walk-in price) and paid by the partner, who settles later. Each store picks the partners it sells on (Stores page).
 * Each partner keeps a commission (% of what it pays); head office records the partner's payouts and sees one
 * balance per partner, all stores together.
 * Managing partners, commissions and payouts: super admins, and admins a super admin allowed "pricing". Partner
 * prices are set on the DP-P price group (Price groups / product prices).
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

  /** The stores that sell on the new partner (left out: every active store; empty: none yet) */
  @IsOptional() @IsArray() @ArrayMaxSize(2000) @IsUUID('all', { each: true })
  storeIds?: string[];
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

/** Products a partner sells or not, in one store group or in every group that works with it */
export class SetPartnerItemsDto {
  @IsUUID()
  partnerId: string;

  /** null or left out: every store group with a store that sells on the partner */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID()
  groupId?: string | null;

  @IsArray() @ArrayMaxSize(2000) @IsUUID('all', { each: true })
  productIds: string[];

  @IsBoolean()
  sold: boolean;
}

/** Where a partner does not sell a product: one row per partner and store group */
export class PartnerSoldRowDto {
  @IsUUID()
  partnerId: string;

  @IsUUID()
  groupId: string;

  /** false = the partner does not sell the product in this group's stores */
  @IsBoolean()
  sold: boolean;
}

export class SetPartnerSoldDto {
  @IsArray() @ArrayMaxSize(1000) @ValidateNested({ each: true }) @Type(() => PartnerSoldRowDto)
  rows: PartnerSoldRowDto[];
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
      select: { ...partnerSelect, stores: { select: { store: { select: { id: true, code: true, name: true } } }, orderBy: { store: { code: 'asc' } } }, _count: { select: { sales: true, unlisted: true } } },
    }).then((rows) => rows.map(({ _count, stores, ...p }) => ({ ...p, stores: stores.map((x) => x.store), sales: _count.sales, unlisted: _count.unlisted })));
  }

  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Post()
  async create(@CurrentPrincipal() p: Principal, @Body() dto: PartnerDto) {
    try {
      const stores = await this.prisma.store.findMany({ where: dto.storeIds ? { id: { in: dto.storeIds } } : { isActive: true }, select: { id: true, code: true } });
      if (dto.storeIds && stores.length !== new Set(dto.storeIds).size) throw new BadRequestException('Store not found');
      const row = await this.prisma.deliveryPartner.create({
        data: {
          code: dto.code, name: dto.name.trim(), isActive: dto.isActive ?? true, sortOrder: dto.sortOrder ?? 0, commissionPercent: dto.commissionPercent ?? 0,
          stores: { create: stores.map((x) => ({ storeId: x.id })) },
        },
        select: adminSelect,
      });
      this.audit.add(p, {
        action: 'PARTNER_CREATED', entityType: 'delivery_partner', entityId: row.code,
        summary: `Delivery partner ${row.code} "${row.name}" added${dto.commissionPercent ? `, commission ${dto.commissionPercent}%` : ''}, stores: ${stores.length > 10 ? `${stores.length} stores` : stores.map((x) => x.code).join(', ') || 'none'}`,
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
    await this.prisma.deliveryPartner.delete({ where: { id } });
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
   * Where the partners sell a product: the partners, the store groups with a store selling on each partner, and the
   * groups where a partner does not sell it. Its partner price is set on the DP-P price group.
   */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Get('products/:productId')
  async productSold(@Param('productId', ParseUUIDPipe) productId: string) {
    const product = await this.prisma.product.findUnique({ where: { id: productId }, select: { id: true } });
    if (!product) throw new NotFoundException('Product not found');
    const [partners, links, unlisted] = await Promise.all([
      this.prisma.deliveryPartner.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: partnerSelect }),
      this.groupLinks(),
      this.prisma.partnerUnlisted.findMany({ where: { productId }, select: { partnerId: true, groupId: true } }),
    ]);
    const groupPartners: Record<string, string[]> = {};
    for (const l of links) (groupPartners[l.groupId] ??= []).push(l.partnerId);
    return { partners, groupPartners, unlisted };
  }

  /** Switches a product on or off for partners in store groups */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Put('products/:productId')
  async setProductSold(@CurrentPrincipal() p: Principal, @Param('productId', ParseUUIDPipe) productId: string, @Body() dto: SetPartnerSoldDto) {
    const product = await this.prisma.product.findUnique({ where: { id: productId }, select: { sku: true, name: true, isIngredient: true } });
    if (!product) throw new NotFoundException('Product not found');
    if (product.isIngredient) throw new BadRequestException('Ingredients are not sold');
    const [partners, groups] = await Promise.all([
      this.prisma.deliveryPartner.findMany({ where: { id: { in: dto.rows.map((r) => r.partnerId) } }, select: { id: true, code: true } }),
      this.prisma.storeGroup.findMany({ where: { id: { in: dto.rows.map((r) => r.groupId) } }, select: { id: true, code: true } }),
    ]);
    const pc = new Map(partners.map((x) => [x.id, x.code])), gc = new Map(groups.map((x) => [x.id, x.code]));
    if (dto.rows.some((r) => !pc.has(r.partnerId))) throw new BadRequestException('Delivery partner not found');
    if (dto.rows.some((r) => !gc.has(r.groupId))) throw new BadRequestException('Store group not found');
    await this.prisma.$transaction(async (tx) => {
      for (const r of dto.rows) await setUnlisted(tx, r.partnerId, [r.groupId], [productId], r.sold);
    });
    this.audit.add(p, {
      action: 'PARTNER_ITEMS_CHANGED', entityType: 'product', entityId: product.sku,
      summary: `${product.name}: ${dto.rows.map((r) => `${pc.get(r.partnerId)}·${gc.get(r.groupId)} ${r.sold ? 'sold' : 'not sold'}`).join(', ')}`.slice(0, 500),
      details: { rows: dto.rows },
    });
    return this.productSold(productId);
  }

  /** Store group × partner pairs where at least one store of the group sells on the partner */
  private async groupLinks() {
    const rows = await this.prisma.storePartner.findMany({ where: { store: { groupId: { not: null } } }, select: { partnerId: true, store: { select: { groupId: true } } } });
    const seen = new Set<string>();
    const out: { groupId: string; partnerId: string }[] = [];
    for (const r of rows) {
      const k = `${r.store.groupId}|${r.partnerId}`;
      if (!seen.has(k)) { seen.add(k); out.push({ groupId: r.store.groupId!, partnerId: r.partnerId }); }
    }
    return out;
  }

  /** Products the partner sells or not: in one store group, or in every group with a store selling on the partner */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Put('items')
  async setItems(@CurrentPrincipal() p: Principal, @Body() dto: SetPartnerItemsDto) {
    const partner = await this.find(dto.partnerId);
    const groupIds = dto.groupId ? [dto.groupId] : (await this.groupLinks()).filter((l) => l.partnerId === partner.id).map((l) => l.groupId);
    const groups = await this.prisma.storeGroup.findMany({ where: { id: { in: groupIds } }, select: { id: true, code: true } });
    if (dto.groupId && !groups.length) throw new BadRequestException('Store group not found');
    if (!groups.length) throw new BadRequestException(`No store group has a store selling on ${partner.code}`);
    const products = await this.prisma.product.findMany({ where: { id: { in: dto.productIds }, isIngredient: false }, select: { id: true, sku: true, name: true } });
    if (!products.length) throw new BadRequestException('Choose products for sale (not ingredients)');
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

@Module({
  imports: [ProductsModule],
  controllers: [PartnersController],
})
export class PartnersModule {}
