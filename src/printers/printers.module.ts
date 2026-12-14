// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Network printers (receipt and kitchen) of each store, reached by IP. The browser cannot open a printer's IP, so a
 * small print app in the store sends the slips; this module keeps the list that the admin manages. Everyone with
 * access to a store can read its printers (the till needs them); store managers, admins and super admins change them.
 */
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags, PartialType } from '@nestjs/swagger';
import { Prisma, Role } from '@prisma/client';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Max, Min } from 'class-validator';
import { AuditService } from '../audit/audit.module';
import { CurrentPrincipal, Roles } from '../common/decorators';
import { assertStoreAccess, Principal, storeScope } from '../common/principal';
import { PrismaService } from '../prisma/prisma.service';
import { PrintAgentController, PrintJobsController, PrintQueue } from './print-app';

/** An IPv4 address (each part 0-255) or a host name such as printer-1.local */
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HOSTNAME = /^(?=.{1,253}$)(?!\d+(\.\d+){3}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
export function isPrinterHost(h: string) {
  // only digits and dots must be a full IP address (192.168.1 or 10.0.0.1.5 are typos, not host names)
  return /^[\d.]+$/.test(h) ? IPV4.test(h) : HOSTNAME.test(h);
}
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreatePrinterDto {
  @IsUUID()
  storeId: string;

  /** e.g. Front receipt, Kitchen, Bar */
  @Transform(trim) @IsString() @Length(1, 60)
  name: string;

  /** IP address (192.168.1.50) or host name on the store's network */
  @Transform(trim) @IsString() @Length(1, 253)
  host: string;

  /** Raw printing port, almost always 9100 */
  @IsOptional() @IsInt() @Min(1) @Max(65535)
  port?: number;

  @IsOptional() @IsIn([58, 80])
  paperWidth?: number;

  /** Prints customer receipts and cashier copies */
  @IsOptional() @IsBoolean()
  receipts?: boolean;

  /** Prints kitchen tickets */
  @IsOptional() @IsBoolean()
  kitchen?: boolean;

  /** Kitchen stations it prints for; empty = every kitchen ticket */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ArrayUnique() @IsString({ each: true })
  stationIds?: string[];

  /** Opens the cash drawer plugged into it after a cash sale */
  @IsOptional() @IsBoolean()
  openDrawer?: boolean;

  @IsOptional() @IsInt() @Min(1) @Max(3)
  copies?: number;

  @IsOptional() @IsBoolean()
  isActive?: boolean;

  @IsOptional() @Transform(trim) @IsString() @Length(0, 200)
  note?: string;
}

export class UpdatePrinterDto extends PartialType(CreatePrinterDto) {}

const SELECT = {
  id: true, storeId: true, name: true, host: true, port: true, paperWidth: true, receipts: true, kitchen: true, stationIds: true,
  openDrawer: true, copies: true, isActive: true, note: true, createdAt: true, updatedAt: true,
  reachable: true, lastCheckAt: true, lastError: true, lastPrintAt: true,
  store: { select: { code: true, name: true } },
} satisfies Prisma.PrinterSelect;

type Station = { id: string; name: string };

@ApiTags('Printers')
@ApiBearerAuth()
@Controller('printers')
export class PrintersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** The printers of one store, or of every store the caller can open */
  @Get()
  list(@CurrentPrincipal() p: Principal, @Query('storeId') storeId?: string) {
    if (storeId !== undefined && !/^[0-9a-f-]{36}$/i.test(storeId)) throw new BadRequestException('storeId must be a UUID');
    return this.prisma.printer.findMany({
      where: storeScope(p, storeId || undefined),
      orderBy: [{ store: { code: 'asc' } }, { name: 'asc' }],
      select: SELECT,
    });
  }

  @Roles(Role.STORE_MANAGER)
  @Post()
  async create(@CurrentPrincipal() p: Principal, @Body() dto: CreatePrinterDto) {
    assertStoreAccess(p, dto.storeId);
    const data = await this.check(dto.storeId, dto);
    const pr = await this.save(() => this.prisma.printer.create({ data: { ...data, storeId: dto.storeId, name: dto.name, host: dto.host.toLowerCase() } as Prisma.PrinterUncheckedCreateInput, select: SELECT }));
    this.audit.add(p, { action: 'PRINTER_ADDED', storeId: pr.storeId, entityType: 'printer', entityId: pr.id, summary: `Printer "${pr.name}" added at ${pr.host}:${pr.port} (${pr.store.code})` });
    return pr;
  }

  @Roles(Role.STORE_MANAGER)
  @Patch(':id')
  async update(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdatePrinterDto) {
    const old = await this.find(p, id);
    if (dto.storeId && dto.storeId !== old.storeId) throw new BadRequestException('A printer cannot move to another store: add it there instead');
    const data = await this.check(old.storeId, { ...old, note: old.note ?? undefined, ...dto });
    const pr = await this.save(() => this.prisma.printer.update({ where: { id }, data: { ...data, ...(dto.name !== undefined && { name: dto.name }), ...(dto.host !== undefined && { host: dto.host.toLowerCase() }) }, select: SELECT }));
    this.audit.add(p, { action: 'PRINTER_CHANGED', storeId: pr.storeId, entityType: 'printer', entityId: pr.id, summary: `Printer "${pr.name}" (${pr.store.code}): ${Object.keys(dto).join(', ')}`, details: dto });
    return pr;
  }

  @Roles(Role.STORE_MANAGER)
  @Delete(':id')
  async remove(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    const pr = await this.find(p, id);
    await this.prisma.printer.delete({ where: { id } });
    this.audit.add(p, { action: 'PRINTER_DELETED', storeId: pr.storeId, entityType: 'printer', entityId: pr.id, summary: `Printer "${pr.name}" at ${pr.host}:${pr.port} removed (${pr.store.code})` });
    return { deleted: true };
  }

  private async find(p: Principal, id: string) {
    const pr = await this.prisma.printer.findUnique({ where: { id }, select: SELECT });
    if (!pr) throw new NotFoundException('Printer not found');
    assertStoreAccess(p, pr.storeId);
    return pr;
  }

  /** Checks the settings together and returns the fields to save (stations must be the store's own) */
  private async check(storeId: string, dto: Partial<CreatePrinterDto>) {
    const store = await this.prisma.store.findUnique({ where: { id: storeId }, select: { kitchenStations: true } });
    if (!store) throw new BadRequestException('Store not found');
    const receipts = dto.receipts ?? true;
    const kitchen = dto.kitchen ?? false;
    if (!receipts && !kitchen) throw new BadRequestException('Choose what the printer prints: receipts, kitchen tickets or both');
    const stations = (Array.isArray(store.kitchenStations) ? store.kitchenStations : []) as Station[];
    const stationIds = kitchen ? (dto.stationIds ?? []) : [];
    const unknown = stationIds.filter((s) => !stations.some((st) => st.id === s));
    if (unknown.length) throw new BadRequestException(`Not a kitchen station of this store: ${unknown.join(', ')}`);
    if (dto.host !== undefined && !isPrinterHost(dto.host)) throw new BadRequestException('IP address: four numbers from 0 to 255, like 192.168.1.50 (or a host name such as printer-1.local)');
    return {
      port: dto.port ?? 9100, paperWidth: dto.paperWidth ?? 80, receipts, kitchen, stationIds,
      openDrawer: receipts && !!dto.openDrawer, copies: dto.copies ?? 1, isActive: dto.isActive ?? true,
      note: dto.note ? dto.note : null,
    };
  }

  /** Turns a duplicate name or IP into a clear message */
  private async save<T>(fn: () => Promise<T>) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const target = String((e.meta as { target?: unknown })?.target ?? '');
        throw new ConflictException(target.includes('host') ? 'This store already has a printer at that IP address and port' : 'This store already has a printer with that name');
      }
      throw e;
    }
  }
}

@Module({ controllers: [PrintersController, PrintJobsController, PrintAgentController], providers: [PrintQueue] })
export class PrintersModule {}
