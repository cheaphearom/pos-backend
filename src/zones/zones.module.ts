// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Zones (e.g. Zone 21 with 4 stores): stores grouped by area. A store manager assigned to a zone (in Users) can
 * open every store in it, including stores added to the zone later. Not the same as store groups, which set
 * prices. Every admin can read the zones (to give them to managers); super admins and admins allowed "stores"
 * create zones and put stores in them.
 */
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma, Role } from '@prisma/client';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayUnique, IsArray, IsOptional, IsString, IsUUID, Length, Matches, MaxLength, ValidateIf } from 'class-validator';
import { AuditService } from '../audit/audit.module';
import { CurrentPrincipal, Permission, Roles } from '../common/decorators';
import { Principal } from '../common/principal';
import { PrismaService } from '../prisma/prisma.service';

export class ZoneDto {
  /** Short code, e.g. Z21 */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsString() @Matches(/^[A-Z0-9][A-Z0-9_-]{0,19}$/, { message: 'Code: 1-20 letters or digits (A-Z, 0-9, - or _), e.g. Z21' })
  code: string;

  @IsString() @Length(2, 80)
  name: string;

  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(200)
  note?: string | null;

  /** The stores in the zone. A store in another zone moves to this one. Left out on an edit: unchanged */
  @IsOptional() @IsArray() @ArrayMaxSize(1000) @ArrayUnique() @IsUUID('all', { each: true })
  storeIds?: string[];
}

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
const storeSelect = { id: true, code: true, name: true, isActive: true, zoneId: true } as const;

@ApiTags('Zones')
@ApiBearerAuth()
@Controller('zones')
export class ZonesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Every zone with its stores and managers, and the stores in no zone */
  @Roles(Role.ADMIN)
  @Get()
  async list() {
    const [zones, stores] = await Promise.all([
      this.prisma.zone.findMany({
        orderBy: { code: 'asc' },
        select: {
          id: true, code: true, name: true, note: true, createdAt: true,
          users: { select: { user: { select: { id: true, fullName: true, isActive: true } } }, orderBy: { user: { fullName: 'asc' } } },
        },
      }),
      this.prisma.store.findMany({ orderBy: { code: 'asc' }, select: storeSelect }),
    ]);
    return {
      zones: zones.map(({ users, ...z }) => ({ ...z, managers: users.map((u) => u.user), stores: stores.filter((s) => s.zoneId === z.id) })),
      unzoned: stores.filter((s) => !s.zoneId),
    };
  }

  @Roles(Role.SUPER_ADMIN) @Permission('stores')
  @Post()
  async create(@CurrentPrincipal() p: Principal, @Body() dto: ZoneDto) {
    const stores = await this.stores(dto.storeIds ?? []);
    try {
      const z = await this.prisma.$transaction(async (tx) => {
        const zone = await tx.zone.create({ data: { code: dto.code, name: dto.name.trim(), note: dto.note?.trim() || null } });
        if (stores.length) await tx.store.updateMany({ where: { id: { in: stores.map((s) => s.id) } }, data: { zoneId: zone.id } });
        return zone;
      });
      this.audit.add(p, { action: 'ZONE_CREATED', entityType: 'zone', entityId: z.code, summary: `Zone "${z.name}" (${z.code}) created, stores: ${stores.map((s) => s.code).join(', ') || 'none'}` });
      return { ...z, storeIds: stores.map((s) => s.id) };
    } catch (e) {
      if (isUnique(e)) throw new ConflictException(`A zone with the code ${dto.code} or the name "${dto.name}" already exists`);
      throw e;
    }
  }

  @Roles(Role.SUPER_ADMIN) @Permission('stores')
  @Patch(':id')
  async update(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ZoneDto) {
    const before = await this.zone(id);
    const stores = dto.storeIds ? await this.stores(dto.storeIds) : null;
    const was = (await this.prisma.store.findMany({ where: { zoneId: id }, select: { id: true, code: true } }));
    try {
      const z = await this.prisma.$transaction(async (tx) => {
        const zone = await tx.zone.update({ where: { id }, data: { code: dto.code, name: dto.name.trim(), note: dto.note?.trim() || null } });
        if (stores) {
          const ids = stores.map((s) => s.id);
          await tx.store.updateMany({ where: { zoneId: id, id: { notIn: ids } }, data: { zoneId: null } });
          if (ids.length) await tx.store.updateMany({ where: { id: { in: ids } }, data: { zoneId: id } });
        }
        return zone;
      });
      const added = stores?.filter((s) => !was.some((w) => w.id === s.id)).map((s) => s.code) ?? [];
      const removed = stores ? was.filter((w) => !stores.some((s) => s.id === w.id)).map((w) => w.code) : [];
      const what = [
        before.name === z.name ? `Zone "${z.name}" (${z.code}) changed` : `Zone "${before.name}" renamed to "${z.name}" (${z.code})`,
        added.length && `stores added: ${added.join(', ')}`,
        removed.length && `stores removed: ${removed.join(', ')}`,
      ].filter(Boolean).join(' · ');
      this.audit.add(p, { action: 'ZONE_CHANGED', entityType: 'zone', entityId: z.code, summary: what });
      return { ...z, storeIds: stores ? stores.map((s) => s.id) : was.map((w) => w.id) };
    } catch (e) {
      if (isUnique(e)) throw new ConflictException(`A zone with the code ${dto.code} or the name "${dto.name}" already exists`);
      throw e;
    }
  }

  /** Deletes a zone: its stores are in no zone, and its managers keep only the stores given to them one by one */
  @Roles(Role.SUPER_ADMIN) @Permission('stores')
  @Delete(':id')
  async remove(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    const z = await this.zone(id);
    const [stores, managers] = await Promise.all([
      this.prisma.store.count({ where: { zoneId: id } }),
      this.prisma.zoneUser.count({ where: { zoneId: id } }),
    ]);
    await this.prisma.zone.delete({ where: { id } });
    this.audit.add(p, { action: 'ZONE_DELETED', entityType: 'zone', entityId: z.code, summary: `Zone "${z.name}" (${z.code}) deleted: ${stores} store(s) now in no zone, ${managers} manager(s) taken off it` });
    return { deleted: true, stores, managers };
  }

  private async zone(id: string) {
    const z = await this.prisma.zone.findUnique({ where: { id }, select: { code: true, name: true } });
    if (!z) throw new NotFoundException('Zone not found');
    return z;
  }

  private async stores(ids: string[]) {
    if (!ids.length) return [];
    const rows = await this.prisma.store.findMany({ where: { id: { in: ids } }, select: { id: true, code: true } });
    if (rows.length !== ids.length) throw new BadRequestException('Store not found');
    return rows;
  }
}

@Module({ controllers: [ZonesController] })
export class ZonesModule {}
