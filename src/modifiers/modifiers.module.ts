// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { Audit, fieldsOf, safeBody } from '../audit/audited';
import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Injectable, Module, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { OptionGroupType, Prisma, Role } from '@prisma/client';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEnum, IsInt, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { Permission, Roles, Scopes } from '../common/decorators';
import { PrismaService } from '../prisma/prisma.service';

export class OptionDto {
  /** Keep the id when editing an existing option */
  @IsOptional() @IsUUID()
  id?: string;

  @IsString() @MaxLength(60)
  name: string;

  /** Added to the item price, e.g. 0.50 for oat milk; can be negative */
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(-1000)
  priceDelta: number;

  @IsOptional() @IsBoolean()
  isDefault?: boolean;
}

export class SaveGroupDto {
  @IsString() @MaxLength(60)
  name: string;

  /**
   * SIZE: the drink's size (one group, priced per store group / partner); MODIFIER: how it is made, no price
   * (sugar, ice); ADDON: extras with a price (milk, extra shot). Not given: kept, or guessed for a new group.
   */
  @IsOptional() @IsEnum(OptionGroupType)
  type?: OptionGroupType;

  /** 0 = optional, 1 or more = the customer must choose */
  @Type(() => Number) @IsInt() @Min(0) @Max(20)
  minSelect: number;

  /** 1 = choose one (size), more = several (toppings) */
  @Type(() => Number) @IsInt() @Min(1) @Max(20)
  maxSelect: number;

  @IsOptional() @Type(() => Number) @IsInt()
  sortOrder?: number;

  @IsOptional() @IsBoolean()
  isActive?: boolean;

  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => OptionDto)
  options: OptionDto[];
}

const groupInclude = {
  options: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] },
  _count: { select: { products: true } },
} satisfies Prisma.ModifierGroupInclude;

/** A new group without a type: "Size" is the size group, a group with prices is an add-on, otherwise a modifier. */
export function guessType(dto: Pick<SaveGroupDto, 'name' | 'options'>): OptionGroupType {
  if (dto.name.trim().toLowerCase() === 'size') return OptionGroupType.SIZE;
  return dto.options.some((o) => Number(o.priceDelta) !== 0) ? OptionGroupType.ADDON : OptionGroupType.MODIFIER;
}

@Injectable()
export class ModifiersService {
  constructor(private readonly prisma: PrismaService) {}

  list() {
    return this.prisma.modifierGroup.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], include: groupInclude });
  }

  async save(id: string | null, dto: SaveGroupDto) {
    if (dto.minSelect > dto.maxSelect) throw new BadRequestException('Minimum cannot be more than maximum');
    if (dto.minSelect > dto.options.length) throw new BadRequestException('Not enough options for the minimum');
    const before = id ? await this.prisma.modifierGroup.findUnique({ where: { id }, select: { type: true } }) : null;
    const type = dto.type ?? before?.type ?? guessType(dto);
    if (type === OptionGroupType.MODIFIER) {
      const priced = dto.options.filter((o) => Number(o.priceDelta) !== 0).map((o) => o.name);
      if (priced.length) throw new BadRequestException(`Modifiers have no price (${priced.join(', ')}). Make it an add-on, or set the price to 0.`);
      // prices set for a store group, a store or a delivery partner would still be charged
      if (id) {
        const where = { option: { groupId: id, isActive: true }, priceDelta: { not: 0 } };
        const [g, s, p, t] = await Promise.all([this.prisma.groupOption.count({ where }), this.prisma.productOption.count({ where }), this.prisma.partnerOption.count({ where }), this.prisma.saleTypeOption.count({ where })]);
        if (g + s + p + t) throw new BadRequestException('Some options of this group have prices for a store group, a store, a delivery partner or a sale type. Keep it an add-on, or set those prices to 0 first.');
      }
    }
    if (type === OptionGroupType.SIZE) {
      const other = await this.prisma.modifierGroup.findFirst({ where: { type: OptionGroupType.SIZE, isActive: true, ...(id && { id: { not: id } }) }, select: { name: true } });
      if (other) throw new BadRequestException(`"${other.name}" is already the size group: there can be only one`);
    }
    const { options, ...rest } = dto;
    const group = { ...rest, type };
    return this.prisma.$transaction(async (tx) => {
      const g = id ? await tx.modifierGroup.update({ where: { id }, data: group }) : await tx.modifierGroup.create({ data: group });
      // Options removed from the list are hidden (not deleted) so old receipts keep their names.
      const keep = options.filter((o) => o.id).map((o) => o.id!);
      await tx.modifierOption.updateMany({ where: { groupId: g.id, id: { notIn: keep } }, data: { isActive: false } });
      for (const [i, o] of options.entries()) {
        const data = { name: o.name, priceDelta: o.priceDelta, isDefault: !!o.isDefault, sortOrder: i, isActive: true };
        if (o.id) await tx.modifierOption.update({ where: { id: o.id, groupId: g.id }, data });
        else await tx.modifierOption.create({ data: { ...data, groupId: g.id } });
      }
      return tx.modifierGroup.findUniqueOrThrow({ where: { id: g.id }, include: groupInclude });
    });
  }

  async remove(id: string) {
    await this.prisma.modifierGroup.update({ where: { id }, data: { isActive: false } });
    await this.prisma.productModifierGroup.deleteMany({ where: { groupId: id } });
  }
}

@ApiTags('Drink options (modifiers)')
@ApiBearerAuth()
@ApiSecurity('api-key')
@Controller('modifiers')
export class ModifiersController {
  constructor(private readonly modifiers: ModifiersService) {}

  /** All option groups (Size, Sugar, Ice, Milk...) with their options and type (SIZE, MODIFIER, ADDON). */
  @Scopes('products:read')
  @Get()
  list() {
    return this.modifiers.list();
  }

  @Roles(Role.SUPER_ADMIN) @Permission('catalogue')
  @Scopes('products:write')
  @Post()
  @Audit('DRINK_OPTIONS_CREATED', ({ result: r, body }) => ({ entityType: 'modifier_group', entityId: r?.id, summary: `Drink options "${body?.name}" (${(r?.type ?? '').toLowerCase()}) created: ${(body?.options ?? []).map((o: any) => o.name).join(', ')}`, details: safeBody(body) }))
  create(@Body() dto: SaveGroupDto) {
    return this.modifiers.save(null, dto);
  }

  @Roles(Role.SUPER_ADMIN) @Permission('catalogue')
  @Scopes('products:write')
  @Put(':id')
  @Audit('DRINK_OPTIONS_CHANGED', ({ params, body }) => ({ entityType: 'modifier_group', entityId: params.id, summary: `Drink options "${body?.name}" saved: ${(body?.options ?? []).map((o: any) => `${o.name}${Number(o.priceDelta) ? ` +${Number(o.priceDelta).toFixed(2)}` : ''}`).join(', ')}`, details: safeBody(body) }))
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SaveGroupDto) {
    return this.modifiers.save(id, dto);
  }

  @Roles(Role.SUPER_ADMIN) @Permission('catalogue')
  @Delete(':id')
  @HttpCode(204)
  @Audit('DRINK_OPTIONS_DELETED', ({ params, before }) => ({ entityType: 'modifier_group', entityId: params.id, summary: `Drink options "${before?.name ?? params.id}" deleted` }), (db, c) => db.modifierGroup.findUnique({ where: { id: c.params.id } }))
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    await this.modifiers.remove(id);
  }
}

@Module({ controllers: [ModifiersController], providers: [ModifiersService] })
export class ModifiersModule {}
