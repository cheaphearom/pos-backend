// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { OmitType, PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { PageQueryDto } from '../common/pagination';

const money = { maxDecimalPlaces: 2 };

/** A store that sells the product, with its own price (empty = the product's selling price) */
export class ProductStoreDto {
  @IsUUID()
  storeId: string;

  /** Not used any more: prices are set per store group (kept so older imports still validate) */
  @IsOptional() @ValidateIf((_, v) => v !== null) @Type(() => Number) @IsNumber(money) @Min(0)
  price?: number | null;
}

export class CreateProductDto {
  @IsString() @MaxLength(50)
  sku: string;

  @IsOptional() @IsString() @MaxLength(64)
  barcode?: string;

  @IsString() @MaxLength(200)
  name: string;

  /** Sizes of one drink share a base code (e.g. FD-0836): the till shows them as one tile with a size picker. null = none */
  @IsOptional() @IsString() @MaxLength(50)
  baseCode?: string | null;

  /** The tile's name for the sizes of the base code, e.g. "Pidor Coffee Frappe" */
  @IsOptional() @IsString() @MaxLength(200)
  baseName?: string | null;

  /** This product's size, e.g. Small / Medium / Large */
  @IsOptional() @IsString() @MaxLength(30)
  sizeName?: string | null;

  /** Kitchen station that makes it, by name (e.g. Hot Drink); overrides its category's station. null = by category */
  @IsOptional() @IsString() @MaxLength(40)
  kitchenStation?: string | null;

  @IsOptional() @IsString()
  description?: string;

  @IsOptional() @IsUUID()
  categoryId?: string;

  @IsOptional() @IsString() @MaxLength(20)
  unit?: string;

  /** Cost per unit (up to 6 decimals: ingredients can cost $0.0016 per ml) */
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 6 }) @Min(0)
  costPrice?: number;

  @Type(() => Number) @IsNumber(money) @Min(0)
  sellPrice: number;

  @IsOptional() @IsBoolean()
  taxable?: boolean;

  /** false for services that have no stock */
  @IsOptional() @IsBoolean()
  trackStock?: boolean;

  /** Ingredient / supply used by recipes (beans, milk, cups): kept in stock, not sold at the POS */
  @IsOptional() @IsBoolean()
  isIngredient?: boolean;

  /** Khmer name (shown when the screen is in Khmer) */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(200)
  nameKm?: string | null;

  /** Shown on the online ordering menu */
  @IsOptional() @IsBoolean()
  onlineAvailable?: boolean;

  /** Bakery item made here in batches (recipe used when baked) */
  @IsOptional() @IsBoolean()
  madeInHouse?: boolean;

  /** Pieces one recipe batch makes */
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 3 }) @Min(0.001)
  batchYield?: number;

  /** Fresh for this many hours after baking; empty = keeps */
  @IsOptional() @ValidateIf((_, v) => v !== null) @Type(() => Number) @IsInt() @Min(1) @Max(24 * 365)
  shelfLifeHours?: number | null;

  /** Picture shown on the POS tile and online menu */
  @IsOptional() @ValidateIf((_, v) => v !== null && v !== '')
  @Matches(/^(https?:\/\/\S+|\/api\/v1\/products\/[0-9a-f-]{36}\/image(\?v=\d+)?)$/i, { message: 'imageUrl must be a web address (https://…) or an uploaded photo' })
  @MaxLength(1000)
  imageUrl?: string | null;

  /** Drink options (Size, Sugar...) offered for this product, in order */
  @IsOptional() @IsArray() @IsUUID('all', { each: true })
  modifierGroupIds?: string[];

  /** New products only: the stores that sell it (at their store group's price). Leave out = every store. */
  @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => ProductStoreDto)
  stores?: ProductStoreDto[];
}

export class UpdateProductDto extends PartialType(OmitType(CreateProductDto, ['stores'] as const)) {
  @IsOptional() @IsBoolean()
  isActive?: boolean;
}

export class BulkUpsertProductsDto {
  /** Up to 1000 products per request, matched by SKU */
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(1000) @ValidateNested({ each: true }) @Type(() => CreateProductDto)
  products: CreateProductDto[];
}

export class ProductQueryDto extends PageQueryDto {
  /** Search name, SKU or barcode */
  @IsOptional() @IsString()
  search?: string;

  @IsOptional() @IsUUID()
  categoryId?: string;

  /** Include stock and the store's price for this store */
  @IsOptional() @IsUUID()
  storeId?: string;

  @IsOptional() @Transform(({ value }) => value === 'true' || value === true) @IsBoolean()
  includeInactive?: boolean;

  /** sellable = what the POS sells; ingredient = recipe ingredients and supplies */
  @IsOptional() @IsIn(['sellable', 'ingredient'])
  kind?: 'sellable' | 'ingredient';

  /** With storeId: listed = products this store sells, unlisted = products it does not sell, all (default) */
  @IsOptional() @IsIn(['listed', 'unlisted', 'all'])
  listing?: 'listed' | 'unlisted' | 'all';

  /** Products this delivery partner does not sell (in any store group) */
  @IsOptional() @IsUUID()
  notOnPartnerId?: string;
}

/** One size's full price in one store group (null = the group does not offer the size) */
export class SizePriceDto {
  @IsUUID()
  optionId: string;

  @ValidateIf((_, v) => v !== null) @Type(() => Number) @IsNumber(money) @Min(0)
  price: number | null;
}

export class GroupSizePricesDto {
  @IsUUID()
  groupId: string;

  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => SizePriceDto)
  prices: SizePriceDto[];
}

/** Loyalty points of one size ("" = every size / an item with one size) */
export class SizePointsDto {
  @IsString() @MaxLength(60)
  size: string;

  /** Points a member earns for one */
  @Type(() => Number) @IsInt() @Min(0) @Max(999999)
  earn: number;

  /** Points that pay for one (0 = cannot be paid with points) */
  @Type(() => Number) @IsInt() @Min(0) @Max(999999)
  redeem: number;
}

/** Replaces the product's loyalty points */
export class SetPointsDto {
  @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => SizePointsDto)
  points: SizePointsDto[];
}

/** Full prices per size (S / M / L) for each store group */
export class SetSizePricesDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => GroupSizePricesDto)
  groups: GroupSizePricesDto[];
}

export class PriceChangeDto {
  /** PERCENT: +10 / -5 (%), AMOUNT: +0.25 / -0.10 ($), SET: the new price */
  @IsIn(['PERCENT', 'AMOUNT', 'SET'])
  type: 'PERCENT' | 'AMOUNT' | 'SET';

  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(-100000) @Max(100000)
  value: number;
}

/** Set (or clear) the kitchen station of many products at once */
export class BulkKitchenStationDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(5000) @IsUUID('all', { each: true })
  productIds: string[];

  /** Station name, e.g. Hot Drink; null or empty = back to the category's station */
  @IsOptional() @IsString() @MaxLength(40)
  station?: string | null;
}

export class BulkPriceDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsUUID('all', { each: true })
  productIds: string[];

  /** ALL: normal price + every price group's price and size prices. GROUP: one price group's prices
   *  only (groupId: the price group; a store group id means its price group).
   *  PARTNER: one delivery partner's prices in one store group (starting from the walk-in price where it has none).
   *  (STORE: price changes scheduled before store groups, applied to the store's group.) */
  @IsIn(['ALL', 'GROUP', 'PARTNER', 'STORE'])
  scope: 'ALL' | 'GROUP' | 'PARTNER' | 'STORE';

  @IsOptional() @IsUUID()
  groupId?: string;

  /** scope PARTNER: the delivery partner */
  @IsOptional() @IsUUID()
  partnerId?: string;

  @IsOptional() @IsUUID()
  storeId?: string;

  @ValidateNested() @Type(() => PriceChangeDto)
  change: PriceChangeDto;

  /** Round the results to this step: 0.05, 0.1 or 0.25 (empty = cents) */
  @IsOptional() @Type(() => Number) @IsIn([0.05, 0.1, 0.25])
  round?: number | null;
}

/** Sold out for delivery partner orders in one store (walk-in customers can still buy it) */
export class PartnerSoldOutDto {
  @IsUUID()
  storeId: string;

  @IsUUID()
  productId: string;

  @IsBoolean()
  soldOut: boolean;
}
