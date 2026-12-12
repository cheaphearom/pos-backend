// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Zones (e.g. "Zone 21" with 4 stores): a plain name on each store (stores.zone). A store manager given a zone
 * name (users.zones) opens every store with that zone, including stores put in it later. A zone exists while a
 * store has it. Not the same as store groups, which set prices. Every admin can read the zones (to give them to
 * managers); super admins and admins allowed "stores" put stores in zones, rename and remove zones.
 */
import { BadRequestException, Body, Controller, Delete, Get, Module, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma, Role } from '@prisma/client';
import { ArrayMaxSize, ArrayUnique, IsArray, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import { AuditService } from '../audit/audit.module';
import { CurrentPrincipal, Permission, Roles } from '../common/decorators';
import { Principal } from '../common/principal';
import { PrismaService } from '../prisma/prisma.service';

type Tx = Prisma.TransactionClient | PrismaService;

/** A zone name as saved: spaces trimmed and squeezed. Empty = no zone. */
export function cleanZone(name?: string | null) {
  const n = (name ?? '').trim().replace(/\s+/g, ' ');
  return n || null;
}

/** The existing spelling of a zone name, if a store already has it in other capitals ("zone 21" -> "Zone 21"). */
export async function canonicalZone(db: Tx, name?: string | null) {
  const n = cleanZone(name);
  if (!n) return null;
  const found = await db.store.findFirst({ where: { zone: { equals: n, mode: 'insensitive' } }, select: { zone: true } });
  return found?.zone ?? n;
}

/** Zone names given to a manager, in the spelling the stores use. Names no store has are refused (typos). */
export async function managerZones(db: Tx, names: string[]) {
  const out: string[] = [];
  for (const raw of names) {
    const n = cleanZone(raw);
    if (!n) continue;
    const found = await db.store.findFirst({ where: { zone: { equals: n, mode: 'insensitive' } }, select: { zone: true } });
    if (!found?.zone) throw new BadRequestException(`No store is in the zone "${n}"`);
    if (!out.includes(found.zone)) out.push(found.zone);
  }
  return out;
}

export class ZoneDto {
  /** The zone name, e.g. Zone 21 */
  @IsString() @Length(1, 80)
  name: string;

  /** The zone's stores. Stores now in this zone but not listed leave it; a store from another zone moves here */
  @IsArray() @ArrayMaxSize(1000) @ArrayUnique() @IsUUID('all', { each: true })
  storeIds: string[];

  /** Renaming: the zone's current name. Its stores and managers take the new name */
  @IsOptional() @IsString() @Length(1, 80)
  oldName?: string;
}

@ApiTags('Zones')
@ApiBearerAuth()
@Controller('zones')
export class ZonesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Every zone (from the stores) with its stores and managers, and the stores in no zone */
  @Roles(Role.ADMIN)
  @Get()
  async list() {
    const [stores, managers] = await Promise.all([
      this.prisma.store.findMany({ orderBy: { code: 'asc' }, select: { id: true, code: true, name: true, isActive: true, zone: true } }),
      this.prisma.user.findMany({ where: { role: Role.STORE_MANAGER, NOT: { zones: { isEmpty: true } } }, orderBy: { fullName: 'asc' }, select: { id: true, fullName: true, isActive: true, zones: true } }),
    ]);
    const names = [...new Set(stores.map((s) => s.zone).filter((z): z is string => !!z))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return {
      zones: names.map((name) => ({
        name,
        stores: stores.filter((s) => s.zone === name),
        managers: managers.filter((m) => m.zones.includes(name)).map(({ zones: _z, ...m }) => m),
      })),
      unzoned: stores.filter((s) => !s.zone),
    };
  }

  /** Creates or changes a zone: puts the listed stores in it (and takes the others out), and renames it */
  @Roles(Role.SUPER_ADMIN) @Permission('stores')
  @Put()
  async save(@CurrentPrincipal() p: Principal, @Body() dto: ZoneDto) {
    const old = cleanZone(dto.oldName);
    const stores = dto.storeIds.length ? await this.prisma.store.findMany({ where: { id: { in: dto.storeIds } }, select: { id: true, code: true, zone: true } }) : [];
    if (stores.length !== dto.storeIds.length) throw new BadRequestException('Store not found');
    if (!stores.length) throw new BadRequestException('Pick at least one store: a zone exists while a store is in it. To remove a zone, delete it.');
    const result = await this.prisma.$transaction(async (tx) => {
      // a new name that another zone already has (in other capitals) joins that zone's spelling
      const typed = cleanZone(dto.name);
      if (!typed) throw new BadRequestException('Type the zone name');
      const clash = await tx.store.findFirst({ where: { zone: { equals: typed, mode: 'insensitive' }, ...(old && { NOT: { zone: old } }) }, select: { zone: true } });
      const name = clash?.zone ?? typed;
      const before = await tx.store.findMany({ where: { zone: old ?? name }, select: { id: true, code: true } });
      const ids = stores.map((s) => s.id);
      await tx.store.updateMany({ where: { zone: old ?? name, id: { notIn: ids } }, data: { zone: null } });
      await tx.store.updateMany({ where: { id: { in: ids } }, data: { zone: name } });
      let renamedFor = 0;
      if (old && old !== name) {
        const users = await tx.user.findMany({ where: { zones: { has: old } }, select: { id: true, zones: true } });
        for (const u of users) await tx.user.update({ where: { id: u.id }, data: { zones: [...new Set(u.zones.map((z) => (z === old ? name : z)))] } });
        renamedFor = users.length;
      }
      return { name, before, renamedFor };
    });
    const added = stores.filter((s) => !result.before.some((b) => b.id === s.id)).map((s) => s.code);
    const removed = result.before.filter((b) => !stores.some((s) => s.id === b.id)).map((b) => b.code);
    const what = [
      old && old !== result.name ? `Zone "${old}" renamed to "${result.name}"` : result.before.length ? `Zone "${result.name}" changed` : `Zone "${result.name}" created`,
      added.length && `stores added: ${added.join(', ')}`,
      removed.length && `stores removed: ${removed.join(', ')}`,
      result.renamedFor && `${result.renamedFor} manager(s) moved to the new name`,
    ].filter(Boolean).join(' · ');
    this.audit.add(p, { action: 'ZONE_CHANGED', entityType: 'zone', entityId: result.name, summary: what });
    return { name: result.name, storeIds: stores.map((s) => s.id) };
  }

  /** Removes a zone: its stores are in no zone, and its managers lose it (they keep stores given one by one) */
  @Roles(Role.SUPER_ADMIN) @Permission('stores')
  @Delete()
  async remove(@CurrentPrincipal() p: Principal, @Query('name') raw: string) {
    const name = cleanZone(raw);
    if (!name) throw new BadRequestException('Say which zone');
    const res = await this.prisma.$transaction(async (tx) => {
      const stores = await tx.store.updateMany({ where: { zone: name }, data: { zone: null } });
      const users = await tx.user.findMany({ where: { zones: { has: name } }, select: { id: true, zones: true } });
      for (const u of users) await tx.user.update({ where: { id: u.id }, data: { zones: u.zones.filter((z) => z !== name) } });
      return { stores: stores.count, managers: users.length };
    });
    if (!res.stores && !res.managers) throw new BadRequestException(`No zone "${name}"`);
    this.audit.add(p, { action: 'ZONE_DELETED', entityType: 'zone', entityId: name, summary: `Zone "${name}" removed: ${res.stores} store(s) now in no zone, ${res.managers} manager(s) taken off it` });
    return { deleted: true, ...res };
  }
}

@Module({ controllers: [ZonesController] })
export class ZonesModule {}
