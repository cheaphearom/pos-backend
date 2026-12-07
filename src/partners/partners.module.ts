// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Delivery partners (Grab, foodpanda, Nham24...): their orders are entered at the POS with the partner's order
 * number, priced with the partner's prices (per store group) and paid by the partner, who settles later.
 * Managing partners and their prices: super admins, and admins a super admin allowed "pricing".
 */
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma, Role } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsNumber, IsOptional, IsString, IsUUID, Length, Matches, Max, Min, ValidateIf, ValidateNested } from 'class-validator';
import { AuditService } from '../audit/audit.module';
import { CurrentPrincipal, Permission, Roles } from '../common/decorators';
import { Principal } from '../common/principal';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsModule } from '../products/products.module';
import { ProductsService } from '../products/products.service';
import { writePartnerPrices } from './partner-pricing';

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
}

export class SetPartnerPricesDto {
  @IsArray() @ArrayMaxSize(1000) @ValidateNested({ each: true }) @Type(() => PartnerPriceRowDto)
  rows: PartnerPriceRowDto[];
}

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
const r2 = (n: number) => Math.round(n * 100) / 100;
const partnerSelect = { id: true, code: true, name: true, isActive: true, sortOrder: true } as const;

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
    return this.prisma.deliveryPartner.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { ...partnerSelect, _count: { select: { sales: true, prices: true } } } })
      .then((rows) => rows.map(({ _count, ...p }) => ({ ...p, sales: _count.sales, prices: _count.prices })));
  }

  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Post()
  async create(@CurrentPrincipal() p: Principal, @Body() dto: PartnerDto) {
    try {
      const row = await this.prisma.deliveryPartner.create({ data: { code: dto.code, name: dto.name.trim(), isActive: dto.isActive ?? true, sortOrder: dto.sortOrder ?? 0 }, select: partnerSelect });
      this.audit.add(p, { action: 'PARTNER_CREATED', entityType: 'delivery_partner', entityId: row.code, summary: `Delivery partner ${row.code} "${row.name}" added` });
      return row;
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
      const row = await this.prisma.deliveryPartner.update({ where: { id }, data: { ...dto, name: dto.name?.trim() }, select: partnerSelect });
      const what = [
        before.code !== row.code && `code ${before.code} → ${row.code}`,
        before.name !== row.name && `renamed "${before.name}" → "${row.name}"`,
        before.isActive !== row.isActive && (row.isActive ? 'turned on' : 'turned off'),
        before.sortOrder !== row.sortOrder && `order ${row.sortOrder}`,
      ].filter(Boolean).join(', ');
      this.audit.add(p, { action: 'PARTNER_CHANGED', entityType: 'delivery_partner', entityId: row.code, summary: `Delivery partner ${row.code}: ${what || 'saved'}` });
      // the POS catalogue carries the partner list: products are not touched, the list is sent on every sync
      return row;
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
    const productIds = (await this.prisma.partnerPrice.findMany({ where: { partnerId: id }, select: { productId: true } })).map((r) => r.productId);
    await this.prisma.$transaction(async (tx) => {
      await tx.deliveryPartner.delete({ where: { id } });
      if (productIds.length) await tx.product.updateMany({ where: { id: { in: productIds } }, data: { updatedAt: new Date() } });
    });
    this.audit.add(p, { action: 'PARTNER_DELETED', entityType: 'delivery_partner', entityId: row.code, summary: `Delivery partner ${row.code} "${row.name}" deleted` });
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
    const [partners, prices, options] = await Promise.all([
      this.prisma.deliveryPartner.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: partnerSelect }),
      this.prisma.partnerPrice.findMany({ where: { productId }, select: { partnerId: true, groupId: true, price: true } }),
      size ? this.prisma.partnerOption.findMany({ where: { productId, option: { groupId: size.id } }, select: { partnerId: true, groupId: true, optionId: true, priceDelta: true } }) : [],
    ]);
    const keys = new Set([...prices, ...options].map((r) => `${r.partnerId}|${r.groupId}`));
    return {
      sizes: size?.options.map((o) => ({ id: o.id, name: o.name })) ?? [],
      partners,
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
    const size = await this.products.sizeGroup(productId);
    const sizeIds = new Set(size?.options.map((o) => o.id) ?? []);
    for (const r of dto.rows) {
      if (r.sizes?.length && !size) throw new BadRequestException(`${product.name} has no sizes`);
      if (r.sizes?.some((s) => !sizeIds.has(s.optionId))) throw new BadRequestException('Unknown size for this product');
    }
    await this.prisma.$transaction((tx) => writePartnerPrices(tx, productId, size, dto.rows));
    this.audit.add(p, {
      action: 'PARTNER_PRICES_CHANGED', entityType: 'product', entityId: product.sku,
      summary: `${product.name}: ${dto.rows.map((r) => `${pc.get(r.partnerId)}·${gc.get(r.groupId)} ${describe(r)}`).join(', ')}`.slice(0, 500),
      details: { rows: dto.rows },
    });
    return this.productPrices(productId);
  }

  private async find(id: string) {
    const row = await this.prisma.deliveryPartner.findUnique({ where: { id }, select: partnerSelect });
    if (!row) throw new NotFoundException('Delivery partner not found');
    return row;
  }
}

function describe(r: PartnerPriceRowDto) {
  const sized = r.sizes?.filter((s) => s.price !== null);
  if (sized?.length) return sized.map((s) => `$${s.price!.toFixed(2)}`).join('/');
  return r.price === null || r.price === undefined ? 'walk-in price' : `$${r.price.toFixed(2)}`;
}

@Module({
  imports: [ProductsModule],
  controllers: [PartnersController],
})
export class PartnersModule {}
