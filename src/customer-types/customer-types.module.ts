// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Member types (e.g. STAFF, GSTAFF, ISI, GISI). A member has at most one type. Promotions, coupon campaigns and
 * gift voucher batches can be limited to chosen types: they then apply only when a member of that type is on the sale.
 *
 * - The list is managed by super admins (and admins with the marketing permission).
 * - Store managers and above set a member's type in Customers, or import a list (phone or card number + type code).
 * - The BROWN App can send the type with an order (src/brown/brown-orders.ts).
 */
import { BadRequestException, Body, Controller, Delete, Get, Injectable, Module, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsString, Matches, MaxLength, ValidateNested } from 'class-validator';
import { AuditService } from '../audit/audit.module';
import { CurrentPrincipal, Permission, Roles, Scopes } from '../common/decorators';
import { Principal } from '../common/principal';
import { normalizePhone } from '../customers/phone';
import { PrismaService } from '../prisma/prisma.service';

export class CreateCustomerTypeDto {
  /** Short code shown on the POS, e.g. STAFF */
  @Matches(/^[A-Za-z0-9_-]{2,20}$/, { message: 'Code: 2-20 letters, digits, _ or -' })
  code: string;

  @IsString() @MaxLength(100)
  name: string;

  @IsOptional() @IsString() @MaxLength(300)
  note?: string;

  @IsOptional() @IsBoolean()
  isActive?: boolean;
}

export class UpdateCustomerTypeDto {
  @IsOptional() @Matches(/^[A-Za-z0-9_-]{2,20}$/, { message: 'Code: 2-20 letters, digits, _ or -' })
  code?: string;

  @IsOptional() @IsString() @MaxLength(100)
  name?: string;

  @IsOptional() @IsString() @MaxLength(300)
  note?: string;

  @IsOptional() @IsBoolean()
  isActive?: boolean;
}

export class ImportRowDto {
  /** The member's phone number or card number */
  @IsString() @MaxLength(40)
  member: string;

  /** Type code, e.g. STAFF. Empty removes the member's type. */
  @IsString() @MaxLength(20)
  type: string;
}

export class ImportTypesDto {
  @IsArray() @ArrayMaxSize(5000) @ValidateNested({ each: true }) @Type(() => ImportRowDto)
  rows: ImportRowDto[];
}

/** Turns a list of type ids into an error message naming them, for "this coupon is only for …" */
export async function typeCodes(prisma: PrismaService, ids: string[]) {
  const rows = await prisma.customerType.findMany({ where: { id: { in: ids } }, select: { code: true } });
  return rows.map((r) => r.code).sort().join(', ') || 'chosen';
}

/** A member's type id (null when there is no member or no active type). */
export async function memberTypeId(prisma: { customer: PrismaService['customer'] }, customerId?: string | null) {
  if (!customerId) return null;
  const c = await prisma.customer.findUnique({ where: { id: customerId }, select: { type: { select: { id: true, isActive: true } } } });
  return c?.type?.isActive ? c.type.id : null;
}

/** Throws when a deal limited to some member types cannot be used for this member type. */
export async function assertMemberType(prisma: PrismaService, allowed: string[] | null | undefined, typeId: string | null, what: string) {
  if (!allowed?.length) return;
  if (typeId && allowed.includes(typeId)) return;
  const codes = await typeCodes(prisma, allowed);
  throw new BadRequestException(typeId ? `This ${what} is only for ${codes} members` : `This ${what} is only for ${codes} members: add the member first`);
}

@Injectable()
export class CustomerTypesService {
  constructor(private readonly prisma: PrismaService) {}

  async list() {
    const [types, counts] = await Promise.all([
      this.prisma.customerType.findMany({ orderBy: { code: 'asc' } }),
      this.prisma.customer.groupBy({ by: ['typeId'], where: { typeId: { not: null } }, _count: true }),
    ]);
    const n = new Map(counts.map((c) => [c.typeId, c._count]));
    return types.map((t) => ({ ...t, members: n.get(t.id) ?? 0 }));
  }

  create(dto: CreateCustomerTypeDto) {
    return this.prisma.customerType.create({ data: { ...dto, code: dto.code.toUpperCase() } });
  }

  update(id: string, dto: UpdateCustomerTypeDto) {
    return this.prisma.customerType.update({ where: { id }, data: { ...dto, ...(dto.code && { code: dto.code.toUpperCase() }) } });
  }

  /** Only a type nothing uses can be deleted; otherwise switch it off. */
  async remove(id: string) {
    const t = await this.prisma.customerType.findUniqueOrThrow({ where: { id } });
    const [members, promos, coupons, vouchers] = await Promise.all([
      this.prisma.customer.count({ where: { typeId: id } }),
      this.prisma.promotion.count({ where: { customerTypeIds: { has: id } } }),
      this.prisma.couponCampaign.count({ where: { customerTypeIds: { has: id } } }),
      this.prisma.voucherBatch.count({ where: { customerTypeIds: { has: id } } }),
    ]);
    const used = [members && `${members} member(s)`, promos && `${promos} promotion(s)`, coupons && `${coupons} coupon campaign(s)`, vouchers && `${vouchers} voucher batch(es)`].filter(Boolean);
    if (used.length) throw new BadRequestException(`${t.code} is used by ${used.join(', ')}. Switch it off instead.`);
    await this.prisma.customerType.delete({ where: { id } });
    return { deleted: true, code: t.code };
  }

  /** Set many members' types at once from a list (phone or card number + type code). */
  async import(dto: ImportTypesDto) {
    const types = await this.prisma.customerType.findMany();
    const byCode = new Map(types.map((t) => [t.code.toUpperCase(), t]));
    const result = { updated: 0, unchanged: 0, notFound: [] as string[], unknownType: [] as string[] };
    for (const row of dto.rows) {
      const member = row.member.trim();
      const code = row.type.trim().toUpperCase();
      if (!member) continue;
      const type = code ? byCode.get(code) : null;
      if (code && !type) { result.unknownType.push(`${member}: ${row.type.trim()}`); continue; }
      const phone = normalizePhone(member);
      const c = await this.prisma.customer.findFirst({ where: { OR: [...(phone ? [{ phone }] : []), { code: member }] }, select: { id: true, typeId: true } });
      if (!c) { result.notFound.push(member); continue; }
      const typeId = type?.id ?? null;
      if (c.typeId === typeId) { result.unchanged++; continue; }
      await this.prisma.customer.update({ where: { id: c.id }, data: { typeId } });
      result.updated++;
    }
    return result;
  }
}

@ApiTags('Customers & Loyalty')
@ApiBearerAuth()
@Controller('customer-types')
export class CustomerTypesController {
  constructor(
    private readonly types: CustomerTypesService,
    private readonly audit: AuditService,
  ) {}

  @Scopes('customers:read')
  @Get()
  list() {
    return this.types.list();
  }

  @Roles(Role.SUPER_ADMIN) @Permission('marketing')
  @Post()
  async create(@CurrentPrincipal() p: Principal, @Body() dto: CreateCustomerTypeDto) {
    const t = await this.types.create(dto);
    this.audit.add(p, { action: 'CUSTOMER_TYPE_CHANGED', entityType: 'customer_type', entityId: t.code, summary: `New member type ${t.code} (${t.name})`, details: dto });
    return t;
  }

  @Roles(Role.SUPER_ADMIN) @Permission('marketing')
  @Patch(':id')
  async update(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCustomerTypeDto) {
    const t = await this.types.update(id, dto);
    this.audit.add(p, { action: 'CUSTOMER_TYPE_CHANGED', entityType: 'customer_type', entityId: t.code, summary: `Member type ${t.code}: ${Object.keys(dto).join(', ')}`, details: dto });
    return t;
  }

  @Roles(Role.SUPER_ADMIN) @Permission('marketing')
  @Delete(':id')
  async remove(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    const r = await this.types.remove(id);
    this.audit.add(p, { action: 'CUSTOMER_TYPE_CHANGED', entityType: 'customer_type', entityId: r.code, summary: `Member type ${r.code} deleted` });
    return r;
  }

  /** Set members' types from a list: [{ member: phone or card number, type: "STAFF" }]; an empty type removes it. */
  @Roles(Role.STORE_MANAGER)
  @Post('import')
  async import(@CurrentPrincipal() p: Principal, @Body() dto: ImportTypesDto) {
    const r = await this.types.import(dto);
    this.audit.add(p, { action: 'CUSTOMER_TYPE_CHANGED', entityType: 'customer_type', summary: `Member types imported: ${r.updated} changed, ${r.notFound.length} not found, ${r.unknownType.length} unknown type` });
    return r;
  }
}

@Module({
  providers: [CustomerTypesService],
  controllers: [CustomerTypesController],
  exports: [CustomerTypesService],
})
export class CustomerTypesModule {}
