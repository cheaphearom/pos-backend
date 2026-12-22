// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Price groups: named price lists, the only place prices are set (Products → prices, or bulk / scheduled changes).
 *  - Walk-in price groups (e.g. AIRPORT-P) are selected by store groups (Store groups page); several store groups can
 *    select the same one.
 *  - ALL-P: stores whose store group selects none, and the fallback for a product missing in the selected one.
 *  - DP-P: delivery partner orders in every store. BROWN APP: BROWN App orders in every store.
 * ALL-P, DP-P and BROWN APP are made by the migrations and cannot be deleted. Super admins, and admins allowed "pricing".
 */
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma, Role } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, Length, Matches, MaxLength, ValidateIf } from 'class-validator';
import { AuditService } from '../audit/audit.module';
import { CurrentPrincipal, Permission, Roles } from '../common/decorators';
import { Principal } from '../common/principal';
import { PriceHistoryService, metaOf } from '../prices/price-history.module';
import { PrismaService } from '../prisma/prisma.service';
import { GroupPricingService } from '../store-groups/group-pricing.service';

export class PriceGroupDto {
  /** Short code, e.g. RPARK */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsString() @Matches(/^[A-Z0-9][A-Z0-9_-]{0,19}$/, { message: 'Code: 1-20 letters or digits (A-Z, 0-9, - or _), e.g. RPARK' })
  code: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString() @Length(2, 80)
  name: string;

  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(200)
  note?: string | null;
}

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
const LIST = {
  id: true, code: true, name: true, kind: true, note: true, createdAt: true,
  storeGroups: { orderBy: { name: 'asc' }, select: { id: true, code: true, name: true, _count: { select: { stores: true } } } },
  _count: { select: { prices: true, options: true } },
} as const;
type Row = Prisma.PriceGroupGetPayload<{ select: typeof LIST }>;
const SYSTEM: Record<string, string> = { ALL: 'ALL-P is every store\'s fallback', PARTNER: 'DP-P prices delivery partner orders', APP: 'BROWN APP prices BROWN App orders' };
/** extra: stores using ALL-P without selecting it (no store group, or a store group with no price group) */
const view = ({ _count, storeGroups, ...g }: Row, extra = 0) => ({
  ...g,
  system: g.kind !== 'STORE',
  storeGroups: storeGroups.map((s) => ({ id: s.id, code: s.code, name: s.name, stores: s._count.stores })),
  stores: storeGroups.reduce((t, s) => t + s._count.stores, 0) + (g.kind === 'ALL' ? extra : 0),
  priceCount: _count.prices, optionCount: _count.options,
});

@ApiTags('Price groups')
@ApiBearerAuth()
@Controller('price-groups')
export class PriceGroupsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: GroupPricingService,
    private readonly history: PriceHistoryService,
    private readonly audit: AuditService,
  ) {}

  /** Every price group (walk-in ones by name, then ALL-P, DP-P, BROWN APP) with the store groups selecting it */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Get()
  async list() {
    const [rows, onAll] = await Promise.all([
      this.prisma.priceGroup.findMany({ orderBy: [{ kind: 'asc' }, { name: 'asc' }], select: LIST }),
      this.onAllP(),
    ]);
    return rows.map((g) => view(g, onAll));
  }

  /** Stores that use ALL-P without a store group selecting it */
  private onAllP() {
    return this.prisma.store.count({ where: { OR: [{ groupId: null }, { group: { priceGroupId: null } }] } });
  }

  /** A new walk-in price group (store groups select it on the Store groups page) */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Post()
  async create(@CurrentPrincipal() p: Principal, @Body() dto: PriceGroupDto) {
    try {
      const g = await this.prisma.priceGroup.create({ data: { code: dto.code, name: dto.name, note: dto.note?.trim() || null } });
      this.audit.add(p, { action: 'PRICE_GROUP_CREATED', entityType: 'price_group', entityId: g.name, summary: `Price group "${dto.name}" (${dto.code}) created` });
      return view(await this.prisma.priceGroup.findUniqueOrThrow({ where: { id: g.id }, select: LIST }));
    } catch (e) {
      if (isUnique(e)) throw new ConflictException(`A price group with the code ${dto.code} or the name "${dto.name}" already exists`);
      throw e;
    }
  }

  /** Renames a price group (prices are set per product) */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Patch(':id')
  async update(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PriceGroupDto) {
    const before = await this.prisma.priceGroup.findUnique({ where: { id }, select: { name: true, code: true } });
    if (!before) throw new NotFoundException('Price group not found');
    try {
      await this.prisma.priceGroup.update({ where: { id }, data: { code: dto.code, name: dto.name, note: dto.note?.trim() || null } });
      const what = before.name === dto.name ? `Price group "${dto.name}" (${dto.code}) changed` : `Price group "${before.name}" renamed to "${dto.name}" (${dto.code})`;
      this.audit.add(p, { action: 'PRICE_GROUP_CHANGED', entityType: 'price_group', entityId: dto.name, summary: what });
      return view(await this.prisma.priceGroup.findUniqueOrThrow({ where: { id }, select: LIST }), await this.onAllP());
    } catch (e) {
      if (isUnique(e)) throw new ConflictException(`A price group with the code ${dto.code} or the name "${dto.name}" already exists`);
      throw e;
    }
  }

  /** Deletes a walk-in price group and its prices; the store groups selecting it go to ALL-P. */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Delete(':id')
  async remove(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    const g = await this.prisma.priceGroup.findUnique({ where: { id }, select: { name: true, kind: true, storeGroups: { select: { id: true, name: true } } } });
    if (!g) throw new NotFoundException('Price group not found');
    if (g.kind !== 'STORE') throw new BadRequestException(`${SYSTEM[g.kind]}: it cannot be deleted`);
    const sgs = g.storeGroups;
    const what = `Price group "${g.name}" deleted${sgs.length ? ` (${sgs.map((x) => x.name).join(', ')} now use ALL-P)` : ''}`;
    await this.history.track(null, metaOf(p, 'STORE_GROUP', what), () =>
      this.prisma.$transaction(async (tx) => {
        await tx.priceGroup.delete({ where: { id } });
        if (sgs.length) await this.pricing.syncStoreGroups(tx, sgs.map((x) => x.id));
      }, { timeout: 120_000 }));
    this.audit.add(p, { action: 'PRICE_GROUP_DELETED', entityType: 'price_group', entityId: g.name, summary: what });
    return { deleted: true };
  }
}
@Module({ controllers: [PriceGroupsController] })
export class PriceGroupsModule {}
