// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Price groups: named price lists (e.g. ROASTERY PARK). A product's price, size and add-on prices are set per price
 * group (Products → prices). A store group uses one price group, and a price group is used by one store group at
 * most; its stores sell at those prices. BROWN APP (kind APP, only one, made by the migration) prices every BROWN
 * App order in every store and is never given to a store group. Super admins, and admins allowed "pricing".
 */
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma, Role } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, IsUUID, Length, Matches, MaxLength, ValidateIf } from 'class-validator';
import { AuditService } from '../audit/audit.module';
import { CurrentPrincipal, Permission, Roles } from '../common/decorators';
import { Principal } from '../common/principal';
import { PriceHistoryService, metaOf } from '../prices/price-history.module';
import { PrismaService } from '../prisma/prisma.service';
import { GroupPricingService, assignPriceGroup } from '../store-groups/group-pricing.service';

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

  /** The store group that sells at these prices (null: none). Left out = unchanged. Not for BROWN APP. */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID()
  storeGroupId?: string | null;
}

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
const LIST = {
  id: true, code: true, name: true, kind: true, note: true, createdAt: true,
  storeGroup: { select: { id: true, code: true, name: true, _count: { select: { stores: true } } } },
  _count: { select: { prices: true, options: true } },
} as const;
type Row = Prisma.PriceGroupGetPayload<{ select: typeof LIST }>;
const view = ({ _count, storeGroup, ...g }: Row) => ({
  ...g,
  storeGroup: storeGroup ? { id: storeGroup.id, code: storeGroup.code, name: storeGroup.name, stores: storeGroup._count.stores } : null,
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

  /** Every price group (store ones by name, then BROWN APP) with the store group using it */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Get()
  async list() {
    return (await this.prisma.priceGroup.findMany({ orderBy: [{ kind: 'asc' }, { name: 'asc' }], select: LIST })).map(view);
  }

  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Post()
  async create(@CurrentPrincipal() p: Principal, @Body() dto: PriceGroupDto) {
    const sg = dto.storeGroupId ? await this.storeGroup(dto.storeGroupId) : null;
    try {
      const run = () => this.prisma.$transaction(async (tx) => {
        const g = await tx.priceGroup.create({ data: { code: dto.code, name: dto.name, note: dto.note?.trim() || null } });
        if (sg) await assignPriceGroup(tx, this.pricing, sg.id, g.id);
        return g;
      }, { timeout: 120_000 });
      const what = `Price group "${dto.name}" (${dto.code}) created${sg ? ` for store group "${sg.name}"` : ''}`;
      const g = sg ? await this.history.track(null, metaOf(p, 'STORE_GROUP', what), run) : await run();
      this.audit.add(p, { action: 'PRICE_GROUP_CREATED', entityType: 'price_group', entityId: g.name, summary: what });
      return view(await this.prisma.priceGroup.findUniqueOrThrow({ where: { id: g.id }, select: LIST }));
    } catch (e) {
      if (isUnique(e)) throw new ConflictException(`A price group with the code ${dto.code} or the name "${dto.name}" already exists`);
      throw e;
    }
  }

  /** Renames a price group, or gives it to another store group (or none) */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Patch(':id')
  async update(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PriceGroupDto) {
    const before = await this.prisma.priceGroup.findUnique({ where: { id }, select: { name: true, code: true, kind: true, storeGroup: { select: { id: true, name: true } } } });
    if (!before) throw new NotFoundException('Price group not found');
    const move = dto.storeGroupId !== undefined && dto.storeGroupId !== (before.storeGroup?.id ?? null);
    if (move && before.kind === 'APP') throw new BadRequestException(`${before.name} prices BROWN App orders in every store: it cannot be given to a store group`);
    const sg = move && dto.storeGroupId ? await this.storeGroup(dto.storeGroupId) : null;
    try {
      const run = () => this.prisma.$transaction(async (tx) => {
        await tx.priceGroup.update({ where: { id }, data: { code: dto.code, name: dto.name, note: dto.note?.trim() || null } });
        if (move) {
          // the old store group goes back to the normal prices; the new one takes this price group
          if (before.storeGroup) await assignPriceGroup(tx, this.pricing, before.storeGroup.id, null);
          if (sg) await assignPriceGroup(tx, this.pricing, sg.id, id);
        }
      }, { timeout: 120_000 });
      const what = [
        before.name === dto.name ? `Price group "${dto.name}" (${dto.code}) changed` : `Price group "${before.name}" renamed to "${dto.name}" (${dto.code})`,
        move && `store group ${before.storeGroup?.name ?? 'none'} → ${sg?.name ?? 'none'}`,
      ].filter(Boolean).join(' · ');
      if (move) await this.history.track(null, metaOf(p, 'STORE_GROUP', what), run);
      else await run();
      this.audit.add(p, { action: 'PRICE_GROUP_CHANGED', entityType: 'price_group', entityId: dto.name, summary: what });
      return view(await this.prisma.priceGroup.findUniqueOrThrow({ where: { id }, select: LIST }));
    } catch (e) {
      if (isUnique(e)) throw new ConflictException(`A price group with the code ${dto.code} or the name "${dto.name}" already exists`);
      throw e;
    }
  }

  /** Deletes a price group and its prices; the store group using it goes back to the normal prices. */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Delete(':id')
  async remove(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    const g = await this.prisma.priceGroup.findUnique({ where: { id }, select: { name: true, kind: true, storeGroup: { select: { id: true, name: true } } } });
    if (!g) throw new NotFoundException('Price group not found');
    if (g.kind === 'APP') throw new BadRequestException(`${g.name} prices BROWN App orders: it cannot be deleted`);
    const what = `Price group "${g.name}" deleted${g.storeGroup ? ` (store group "${g.storeGroup.name}" now uses the normal prices)` : ''}`;
    await this.history.track(null, metaOf(p, 'STORE_GROUP', what), () =>
      this.prisma.$transaction(async (tx) => {
        await tx.priceGroup.delete({ where: { id } });
        if (g.storeGroup) await this.pricing.syncGroup(tx, [g.storeGroup.id]);
      }, { timeout: 120_000 }));
    this.audit.add(p, { action: 'PRICE_GROUP_DELETED', entityType: 'price_group', entityId: g.name, summary: what });
    return { deleted: true };
  }

  private async storeGroup(id: string) {
    const sg = await this.prisma.storeGroup.findUnique({ where: { id }, select: { id: true, name: true } });
    if (!sg) throw new BadRequestException('Store group not found');
    return sg;
  }
}

@Module({ controllers: [PriceGroupsController] })
export class PriceGroupsModule {}
