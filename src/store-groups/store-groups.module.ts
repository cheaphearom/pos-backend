// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Store groups (e.g. Delivery partner, Roastery store): the admin page to create groups, put stores in them and
 * set a product's price per group. Super admins, and admins a super admin allowed "pricing".
 */
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Global, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma, Role } from '@prisma/client';
import { Type } from 'class-transformer';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsNumber, IsOptional, IsString, IsUUID, Length, Matches, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { AuditService } from '../audit/audit.module';
import { CurrentPrincipal, Permission, Roles } from '../common/decorators';
import { Principal } from '../common/principal';
import { PriceHistoryService, metaOf } from '../prices/price-history.module';
import { PrismaService } from '../prisma/prisma.service';
import { setGroupPartners } from '../partners/group-partners';
import { GroupPricingService, assignPriceGroup } from './group-pricing.service';

export class StoreGroupDto {
  /** Short code, e.g. CITY, TOUR */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsString() @Matches(/^[A-Z0-9][A-Z0-9_-]{0,19}$/, { message: 'Code: 1-20 letters or digits (A-Z, 0-9, - or _), e.g. CITY' })
  code: string;

  @IsString() @Length(2, 80)
  name: string;

  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(200)
  note?: string | null;

  /** The price group its stores sell at (null: none, the normal prices). Left out = unchanged (new group: none) */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID()
  priceGroupId?: string | null;

  /** The delivery partners the group works with (empty: none). New group: left out = every partner; edit: left out = unchanged */
  @IsOptional() @IsArray() @ArrayMaxSize(200) @IsUUID('all', { each: true })
  partnerIds?: string[];
}

export class SetStoreGroupDto {
  /** The group, or null to take the store out of its group (it then uses the normal prices) */
  @ValidateIf((_, v) => v !== null) @IsUUID()
  groupId: string | null;

  /** Products whose current price in this store becomes the group's price (picked from the differences) */
  @IsOptional() @IsArray() @ArrayMaxSize(5000) @IsUUID('all', { each: true })
  keepStorePrices?: string[];
}

export class GroupPriceDto {
  @IsUUID()
  groupId: string;

  /** null = the normal price */
  @ValidateIf((_, v) => v !== null) @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0)
  price: number | null;
}

export class SetGroupPricesDto {
  @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => GroupPriceDto)
  groups: GroupPriceDto[];
}

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

@ApiTags('Store groups')
@ApiBearerAuth()
@Controller('store-groups')
export class StoreGroupsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: GroupPricingService,
    private readonly history: PriceHistoryService,
    private readonly audit: AuditService,
  ) {}

  /** Every group with its stores, and the stores without a group */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Get()
  async list() {
    const [groups, stores, oldPrices] = await Promise.all([
      this.prisma.storeGroup.findMany({
        orderBy: { name: 'asc' },
        select: { id: true, code: true, name: true, note: true, createdAt: true, partners: { select: { partnerId: true } }, priceGroup: { select: { id: true, code: true, name: true, _count: { select: { prices: true } } } } },
      }),
      this.prisma.store.findMany({ orderBy: { code: 'asc' }, select: { id: true, code: true, name: true, isActive: true, groupId: true } }),
      // stores without a group that still have old store prices (kept until the store is put in a group)
      this.prisma.inventory.groupBy({ by: ['storeId'], where: { priceOverride: { not: null }, store: { groupId: null } }, _count: true }),
    ]);
    const old = new Map(oldPrices.map((o) => [o.storeId, o._count]));
    const withOld = (s: (typeof stores)[number]) => ({ ...s, oldStorePrices: old.get(s.id) ?? 0 });
    return {
      groups: groups.map(({ priceGroup, partners, ...g }) => ({
        ...g, partnerIds: partners.map((x) => x.partnerId),
        priceGroup: priceGroup ? { id: priceGroup.id, code: priceGroup.code, name: priceGroup.name } : null,
        priceCount: priceGroup?._count.prices ?? 0,
        stores: stores.filter((s) => s.groupId === g.id).map(withOld),
      })),
      ungrouped: stores.filter((s) => !s.groupId).map(withOld),
    };
  }

  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Post()
  async create(@CurrentPrincipal() p: Principal, @Body() dto: StoreGroupDto) {
    try {
      const partners = await this.partners(dto.partnerIds);
      const g = await this.prisma.$transaction(async (tx) => {
        const g = await tx.storeGroup.create({ data: { code: dto.code, name: dto.name.trim(), note: dto.note?.trim() || null, partners: { create: partners.map((x) => ({ partnerId: x.id })) } } });
        return dto.priceGroupId ? { ...g, ...(await assignPriceGroup(tx, this.pricing, g.id, dto.priceGroupId)) } : g;
      });
      const pg = dto.priceGroupId ? await this.prisma.priceGroup.findUnique({ where: { id: dto.priceGroupId }, select: { name: true } }) : null;
      this.audit.add(p, { action: 'STORE_GROUP_CREATED', entityType: 'store_group', entityId: g.name, summary: `Store group "${g.name}" created, price group: ${pg?.name ?? 'none'}, delivery partners: ${partners.map((x) => x.code).join(', ') || 'none'}` });
      return { ...g, partnerIds: partners.map((x) => x.id) };
    } catch (e) {
      if (isUnique(e)) throw new ConflictException(`A store group with the code ${dto.code} or the name "${dto.name}" already exists`);
      throw e;
    }
  }

  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Patch(':id')
  async update(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: StoreGroupDto) {
    const before = await this.pricing.assertGroup(id);
    try {
      const partners = dto.partnerIds ? await this.partners(dto.partnerIds) : null;
      const code = new Map(partners?.map((x) => [x.id, x.code]));
      const oldPg = await this.prisma.storeGroup.findUnique({ where: { id }, select: { priceGroup: { select: { id: true, name: true } } } });
      const pgChange = dto.priceGroupId !== undefined && dto.priceGroupId !== (oldPg?.priceGroup?.id ?? null);
      const newPg = pgChange && dto.priceGroupId ? await this.prisma.priceGroup.findUnique({ where: { id: dto.priceGroupId }, select: { name: true } }) : null;
      const run = () => this.prisma.$transaction(async (tx) => {
        const g = await tx.storeGroup.update({ where: { id }, data: { code: dto.code, name: dto.name.trim(), note: dto.note?.trim() || null } });
        if (pgChange) await assignPriceGroup(tx, this.pricing, id, dto.priceGroupId ?? null);
        return { g, links: partners ? await setGroupPartners(tx, id, partners.map((x) => x.id)) : null };
      }, { timeout: 120_000 });
      const pgWhat = pgChange ? `price group ${oldPg?.priceGroup?.name ?? 'none'} → ${newPg?.name ?? 'none'}` : '';
      const { g, links } = pgChange ? await this.history.track(null, metaOf(p, 'STORE_GROUP', `"${before.name}": ${pgWhat}`), run) : await run();
      let removedCodes: string[] = [];
      if (links?.removed.length) removedCodes = (await this.prisma.deliveryPartner.findMany({ where: { id: { in: links.removed } }, select: { code: true } })).map((x) => x.code);
      const what = [
        before.name === g.name ? `Store group "${g.name}" (${g.code}) changed` : `Store group "${before.name}" renamed to "${g.name}" (${g.code})`,
        pgWhat,
        links?.added.length && `delivery partners added: ${links.added.map((x) => code.get(x)).join(', ')}`,
        removedCodes.length && `delivery partners removed: ${removedCodes.join(', ')}`,
      ].filter(Boolean).join(' · ');
      this.audit.add(p, { action: 'STORE_GROUP_CHANGED', entityType: 'store_group', entityId: g.name, summary: what });
      return { ...g, partnerIds: partners ? partners.map((x) => x.id) : undefined };
    } catch (e) {
      if (isUnique(e)) throw new ConflictException(`A store group with the code ${dto.code} or the name "${dto.name}" already exists`);
      throw e;
    }
  }

  /** The partners asked for (left out: every partner), checked */
  private async partners(ids?: string[]) {
    const rows = await this.prisma.deliveryPartner.findMany({ where: ids ? { id: { in: ids } } : {}, select: { id: true, code: true } });
    if (ids && rows.length !== new Set(ids).size) throw new BadRequestException('Delivery partner not found');
    return rows;
  }

  /** Deletes a store group; its stores go back to the normal prices. Its price group stays (free for another group). */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Delete(':id')
  async remove(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    const g = await this.pricing.assertGroup(id);
    const stores = (await this.prisma.store.findMany({ where: { groupId: id }, select: { id: true } })).map((s) => s.id);
    await this.history.track(null, metaOf(p, 'STORE_GROUP', `Group "${g.name}" deleted`), () =>
      this.prisma.$transaction(async (tx) => {
        await tx.storeGroup.delete({ where: { id } });
        await this.pricing.sync(tx, stores);
      }, { timeout: 120_000 }));
    this.audit.add(p, { action: 'STORE_GROUP_DELETED', entityType: 'store_group', entityId: g.name, summary: `Store group "${g.name}" deleted (${stores.length} store(s) now use the normal prices)` });
    return { deleted: true, stores: stores.length };
  }

  /** Before putting a store in a group: products priced differently in the store and in the group */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Get(':id/join-preview')
  joinPreview(@Param('id', ParseUUIDPipe) id: string, @Query('storeId', ParseUUIDPipe) storeId: string) {
    return this.pricing.joinDifferences(storeId, id);
  }

  /** Puts a store in a group, moves it to another group, or takes it out (groupId null) */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Put('stores/:storeId')
  async setStore(@CurrentPrincipal() p: Principal, @Param('storeId', ParseUUIDPipe) storeId: string, @Body() dto: SetStoreGroupDto) {
    const store = await this.prisma.store.findUnique({ where: { id: storeId }, select: { code: true, group: { select: { name: true } } } });
    if (!store) throw new NotFoundException('Store not found');
    const group = dto.groupId ? await this.pricing.assertGroup(dto.groupId) : null;
    const what = group ? `${store.code} put in "${group.name}"` : `${store.code} taken out of "${store.group?.name ?? '—'}"`;
    await this.history.track(null, metaOf(p, 'STORE_GROUP', what), () =>
      this.prisma.$transaction((tx) => this.pricing.setStoreGroup(tx, storeId, dto.groupId, dto.keepStorePrices ?? []), { timeout: 120_000 }));
    this.audit.add(p, {
      action: 'STORE_GROUP_STORE', storeId, entityType: 'store', entityId: store.code,
      summary: `${what}${dto.keepStorePrices?.length ? ` · kept the store's price for ${dto.keepStorePrices.length} product(s)` : ''}`,
      details: { groupId: dto.groupId, from: store.group?.name ?? null, keepStorePrices: dto.keepStorePrices?.length ?? 0 },
    });
    return { ok: true };
  }

  /** A product's price in every group (null = the normal price) */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Get('products/:productId')
  productPrices(@Param('productId', ParseUUIDPipe) productId: string) {
    return this.pricing.productPrices(productId);
  }

  /** Sets a product's price in some groups (null = the normal price) */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Put('products/:productId')
  async setProductPrices(@CurrentPrincipal() p: Principal, @Param('productId', ParseUUIDPipe) productId: string, @Body() dto: SetGroupPricesDto) {
    const product = await this.prisma.product.findUnique({ where: { id: productId }, select: { sku: true, name: true, sellPrice: true, isIngredient: true } });
    if (!product) throw new NotFoundException('Product not found');
    if (product.isIngredient) throw new BadRequestException('Ingredients have no selling price');
    // groupId: a price group, or a store group (its price group)
    const ids = dto.groups.map((g) => g.groupId);
    const [pgs, sgs] = await Promise.all([
      this.prisma.priceGroup.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
      this.prisma.storeGroup.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
    ]);
    const known = new Map([...pgs, ...sgs].map((g) => [g.id, g.name]));
    const missing = dto.groups.find((g) => !known.has(g.groupId));
    if (missing) throw new BadRequestException('Price group not found');
    await this.history.track([productId], metaOf(p, 'GROUP_PRICE'), () =>
      this.prisma.$transaction((tx) => this.pricing.writePrices(tx, productId, Number(product.sellPrice), dto.groups)));
    this.audit.add(p, {
      action: 'GROUP_PRICES_CHANGED', entityType: 'product', entityId: product.sku,
      summary: `${product.name}: ${dto.groups.map((g) => `${known.get(g.groupId)} ${g.price === null ? 'normal price' : `$${g.price.toFixed(2)}`}`).join(', ')}`.slice(0, 500),
      details: { groups: dto.groups },
    });
    return this.pricing.productPrices(productId);
  }
}

@Global()
@Module({
  controllers: [StoreGroupsController],
  providers: [GroupPricingService],
  exports: [GroupPricingService],
})
export class StoreGroupsModule {}
