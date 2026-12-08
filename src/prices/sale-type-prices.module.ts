// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * The admin side of prices per sale type: a product's dine-in, take-away and app prices (with its size and add-on
 * prices) in every store group. Super admins, and admins a super admin allowed "pricing". See sale-type-pricing.ts.
 */
import { BadRequestException, Body, Controller, Get, Module, NotFoundException, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role, SaleType } from '@prisma/client';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsNumber, IsOptional, IsUUID, Min, ValidateIf, ValidateNested } from 'class-validator';
import { AuditService } from '../audit/audit.module';
import { CurrentPrincipal, Permission, Roles } from '../common/decorators';
import { Principal } from '../common/principal';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsModule } from '../products/products.module';
import { ProductsService } from '../products/products.service';
import { SALE_TYPE_LABEL, SALE_TYPES, pricedGroups, walkInPrices, writeSaleTypePrices } from './sale-type-pricing';

const r2 = (n: number) => Math.round(n * 100) / 100;

export class OptionPriceDto {
  @IsUUID()
  optionId: string;

  /** null = the walk-in price */
  @ValidateIf((_, v) => v !== null) @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0)
  price: number | null;
}

export class SaleTypeRowDto {
  @IsIn(SALE_TYPES)
  saleType: SaleType;

  @IsUUID()
  groupId: string;

  /** Product without sizes: its price (null = the walk-in price) */
  @IsOptional() @ValidateIf((_, v) => v !== null) @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0)
  price?: number | null;

  /** Sized product: the full price of each size (null = the walk-in price) */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => OptionPriceDto)
  sizes?: OptionPriceDto[];

  /** Add-on prices (null = the walk-in price) */
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => OptionPriceDto)
  addons?: OptionPriceDto[];
}

export class SetSaleTypePricesDto {
  @IsArray() @ArrayMaxSize(600) @ValidateNested({ each: true }) @Type(() => SaleTypeRowDto)
  rows: SaleTypeRowDto[];
}

const money = (n: number | null | undefined) => (n === null || n === undefined ? 'walk-in' : `$${n.toFixed(2)}`);

@ApiTags('Sale type prices')
@ApiBearerAuth()
@Controller('sale-type-prices')
export class SaleTypePricesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
    private readonly audit: AuditService,
  ) {}

  /**
   * A product's prices per sale type in every store group, next to the group's walk-in prices.
   * rows[saleType]: null = the walk-in prices; otherwise the price (or the full price of each size) and the add-on
   * prices.
   */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Get('products/:productId')
  async productPrices(@Param('productId', ParseUUIDPipe) productId: string) {
    const product = await this.prisma.product.findUnique({ where: { id: productId }, select: { sellPrice: true } });
    if (!product) throw new NotFoundException('Product not found');
    const groups = await pricedGroups(this.prisma, productId, await this.products.sizeGroup(productId));
    const size = groups.find((g) => g.type === 'SIZE');
    const addons = groups.filter((g) => g.type === 'ADDON');
    const [storeGroups, prices, options] = await Promise.all([
      this.prisma.storeGroup.findMany({ orderBy: { name: 'asc' }, select: { id: true, code: true, name: true, _count: { select: { stores: true } } } }),
      this.prisma.saleTypePrice.findMany({ where: { productId }, select: { saleType: true, groupId: true, price: true } }),
      this.prisma.saleTypeOption.findMany({ where: { productId }, select: { saleType: true, groupId: true, optionId: true, priceDelta: true } }),
    ]);
    const walkIn = await walkInPrices(this.prisma, productId, Number(product.sellPrice), groups, storeGroups.map((g) => g.id));
    return {
      saleTypes: SALE_TYPES.map((t) => ({ id: t, name: SALE_TYPE_LABEL[t] })),
      sizes: size?.options.map((o) => ({ id: o.id, name: o.name })) ?? [],
      addons: addons.map((g) => ({ id: g.id, name: g.name, options: g.options.map((o) => ({ id: o.id, name: o.name })) })),
      groups: storeGroups.map((sg) => {
        const w = walkIn.get(sg.id)!;
        const full = (base: number, id: string, own?: number) => {
          const wo = w.options.get(id);
          return own !== undefined ? r2(base + own) : wo ? r2(base + wo.delta) : null;
        };
        return {
          groupId: sg.id, code: sg.code, name: sg.name, stores: sg._count.stores,
          walkIn: {
            price: w.price,
            sizes: size ? Object.fromEntries(size.options.map((o) => [o.id, full(w.price, o.id)])) : null,
            addons: Object.fromEntries(addons.flatMap((g) => g.options.map((o) => [o.id, w.options.get(o.id)?.delta ?? null]))),
          },
          rows: Object.fromEntries(SALE_TYPES.map((t) => {
            const p = prices.find((x) => x.saleType === t && x.groupId === sg.id);
            const own = options.filter((x) => x.saleType === t && x.groupId === sg.id);
            const ownOf = (id: string) => { const r = own.find((x) => x.optionId === id); return r ? Number(r.priceDelta) : undefined; };
            const ownAddons = addons.filter((g) => g.options.some((o) => ownOf(o.id) !== undefined));
            if (!p && !ownAddons.length) return [t, null];
            const base = p ? Number(p.price) : null;
            const sizeRows = size ? size.options.filter((o) => ownOf(o.id) !== undefined) : [];
            return [t, {
              price: base,
              // a size the sale type does not offer (the walk-in group does not either) is null
              sizes: size && base !== null ? Object.fromEntries(size.options.map((o) => [o.id, sizeRows.length ? (ownOf(o.id) !== undefined ? r2(base + ownOf(o.id)!) : null) : full(base, o.id)])) : null,
              addons: Object.fromEntries(ownAddons.flatMap((g) => g.options.map((o) => [o.id, ownOf(o.id) ?? null]))),
            }];
          })),
        };
      }),
    };
  }

  /** Sets a product's sale type prices (only the rows sent; null = back to the walk-in price). */
  @Roles(Role.SUPER_ADMIN) @Permission('pricing')
  @Put('products/:productId')
  async setProductPrices(@CurrentPrincipal() p: Principal, @Param('productId', ParseUUIDPipe) productId: string, @Body() dto: SetSaleTypePricesDto) {
    const product = await this.prisma.product.findUnique({ where: { id: productId }, select: { sku: true, name: true, sellPrice: true, isIngredient: true } });
    if (!product) throw new NotFoundException('Product not found');
    if (product.isIngredient) throw new BadRequestException('Ingredients have no selling price');
    const known = new Map((await this.prisma.storeGroup.findMany({ where: { id: { in: dto.rows.map((r) => r.groupId) } }, select: { id: true, code: true } })).map((g) => [g.id, g.code]));
    if (dto.rows.some((r) => !known.has(r.groupId))) throw new BadRequestException('Store group not found');
    const keys = dto.rows.map((r) => `${r.saleType}|${r.groupId}`);
    if (new Set(keys).size !== keys.length) throw new BadRequestException('A sale type and store group can be sent only once');
    const groups = await pricedGroups(this.prisma, productId, await this.products.sizeGroup(productId));
    const size = groups.find((g) => g.type === 'SIZE');
    const addonIds = new Set(groups.filter((g) => g.type === 'ADDON').flatMap((g) => g.options.map((o) => o.id)));
    for (const r of dto.rows) {
      if (r.sizes?.length && !size) throw new BadRequestException(`${product.name} has no sizes`);
      if (r.sizes?.some((s) => !size!.options.some((o) => o.id === s.optionId))) throw new BadRequestException('Unknown size for this product');
      if (size && r.price !== undefined && r.price !== null && !r.sizes) throw new BadRequestException(`${product.name} has sizes: set a price per size`);
      if (r.addons?.some((a) => !addonIds.has(a.optionId))) throw new BadRequestException('Unknown add-on for this product (sugar, ice and other modifiers have no price)');
    }
    await this.prisma.$transaction(async (tx) => {
      const walkIn = await walkInPrices(tx, productId, Number(product.sellPrice), groups, [...known.keys()]);
      for (const r of dto.rows) {
        if (size && r.sizes?.some((s) => s.price !== null && walkIn.get(r.groupId)!.options.get(s.optionId) === null)) {
          throw new BadRequestException(`${known.get(r.groupId)} does not sell this size of ${product.name}`);
        }
      }
      await writeSaleTypePrices(tx, productId, groups, walkIn, dto.rows);
    });
    const names = new Map(groups.flatMap((g) => g.options.map((o) => [o.id, o.name])));
    this.audit.add(p, {
      action: 'SALE_TYPE_PRICES_CHANGED', entityType: 'product', entityId: product.sku,
      summary: `${product.name}: ${dto.rows.map((r) => {
        const parts = [
          ...(r.sizes ? r.sizes.map((s) => `${names.get(s.optionId)} ${money(s.price)}`) : r.price !== undefined ? [money(r.price)] : []),
          ...(r.addons ?? []).filter((a) => a.price !== null).map((a) => `${names.get(a.optionId)} +${a.price!.toFixed(2)}`),
        ];
        return `${SALE_TYPE_LABEL[r.saleType]}·${known.get(r.groupId)} ${parts.join(' ') || 'walk-in'}`;
      }).join(', ')}`.slice(0, 500),
      details: { rows: dto.rows },
    });
    return this.productPrices(productId);
  }
}

@Module({ imports: [ProductsModule], controllers: [SaleTypePricesController] })
export class SaleTypePricesModule {}
