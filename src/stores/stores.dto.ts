// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { OmitType, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsInt, IsUUID, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';

/** A place that prepares some categories (Bar, Kitchen…): its own kitchen ticket, on its own printer at each till. */
export class KitchenStationDto {
  @Matches(/^[A-Za-z0-9-]{1,40}$/, { message: 'station id: 1-40 letters, digits or dashes' })
  id: string;

  @IsString() @Length(1, 30)
  name: string;

  /** Categories it prepares (their sub-categories too) */
  @IsArray() @ArrayMaxSize(300) @ArrayUnique() @IsUUID('all', { each: true })
  categoryIds: string[];
}

export class CreateStoreDto {
  /** Short unique code used in receipt numbers, e.g. PP01 */
  @Matches(/^[A-Z0-9]{2,20}$/, { message: 'code must be 2-20 uppercase letters or digits' })
  code: string;

  @IsString() @MaxLength(150)
  name: string;

  @IsOptional() @IsString()
  address?: string;

  @IsOptional() @IsString() @MaxLength(30)
  phone?: string;

  /** Receipt header: company name as on the patent (the franchisee's for a franchise store) */
  @IsOptional() @IsString() @MaxLength(150)
  receiptCompany?: string | null;

  /** The same company name in Khmer */
  @IsOptional() @IsString() @MaxLength(150)
  receiptCompanyKm?: string | null;

  /** VAT TIN printed on receipts, e.g. L001-104000002 */
  @IsOptional() @IsString() @MaxLength(30)
  vatTin?: string | null;

  /** Address on the patent; empty = the store address */
  @IsOptional() @IsString() @MaxLength(500)
  receiptAddress?: string | null;

  /** A franchise store: the receipt shows the franchisee's company, VAT TIN and patent address */
  @IsOptional() @IsBoolean()
  isFranchise?: boolean;

  /** This store's id in the BROWN system (idoutlet), e.g. 820161780837506397. Used by the menu sync. */
  @IsOptional() @ValidateIf((_, v) => v !== null && v !== '') @IsString() @MaxLength(50)
  externalId?: string | null;

  /** ISO currency code */
  @IsOptional() @IsString() @Length(3, 3)
  currency?: string;

  /** Tax rate as a fraction: 0.1 = 10% */
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 4 }) @Min(0) @Max(1)
  taxRate?: number;

  /** Bakong account id for KHQR, e.g. myshop@aclb. Empty = KHQR off */
  @IsOptional() @ValidateIf((_, v) => v !== null && v !== '') @Matches(/^[^\s@]+@[^\s@]+$/, { message: 'khqrAccountId looks like name@bank' }) @MaxLength(32)
  khqrAccountId?: string | null;

  /** Name customers see in their banking app (max 25) */
  @IsOptional() @IsString() @MaxLength(25)
  khqrMerchantName?: string | null;

  @IsOptional() @IsString() @MaxLength(15)
  khqrCity?: string | null;

  /** Only for Bakong merchant accounts */
  @IsOptional() @IsString() @MaxLength(32)
  khqrMerchantId?: string | null;

  /** Acquiring bank name */
  @IsOptional() @IsString() @MaxLength(32)
  khqrBank?: string | null;

  /** Café mode: queue numbers, order types and the barista / kitchen screen */
  @IsOptional() @IsBoolean()
  hasKitchen?: boolean;

  /** Customers can order on their phone (pickup or table QR) */
  @IsOptional() @IsBoolean()
  onlineOrdering?: boolean;

  /** Print the slips by themselves after each sale (no Print button, no print window with QZ Tray) */
  @IsOptional() @IsBoolean()
  printAuto?: boolean;

  /** Slips printed after a sale: the customer receipt, a cashier copy, a kitchen ticket (no prices) */
  @IsOptional() @IsBoolean()
  printCustomer?: boolean;

  @IsOptional() @IsBoolean()
  printCashierCopy?: boolean;

  @IsOptional() @IsBoolean()
  printKitchen?: boolean;

  /** Kitchen / bar tickets print when the cashier presses Pay, before payment */
  @IsOptional() @IsBoolean()
  printKitchenOnPay?: boolean;

  /** Kitchen / bar tickets print with the till's Send order button (only the changes); what is left prints when the sale completes */
  @IsOptional() @IsBoolean()
  printKitchenOnSend?: boolean;

  /** Kitchen / bar tickets: one slip per item (each cup), numbered across the order (1/3, 2/3, 3/3) */
  @IsOptional() @IsBoolean()
  kitchenPerItem?: boolean;

  /** Kitchen tickets per station, by category. Empty = one kitchen ticket with every item. */
  @IsOptional() @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => KitchenStationDto)
  kitchenStations?: KitchenStationDto[];

  /** Biggest manual discount (% of the sale) a cashier may give without a manager PIN */
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100)
  cashierMaxDiscountPercent?: number;

  /** Cashier refunds need a manager PIN */
  @IsOptional() @IsBoolean()
  refundNeedsApproval?: boolean;

  /** Cashier voids need a manager PIN */
  @IsOptional() @IsBoolean()
  voidNeedsApproval?: boolean;

  /** Cashiers need a manager PIN to take cash out of the drawer */
  @IsOptional() @IsBoolean()
  cashOutNeedsApproval?: boolean;

  /** Riel per 1 USD for cash in riel (e.g. 4100); null turns riel cash off */
  @IsOptional() @ValidateIf((_, v) => v !== null) @Type(() => Number) @IsInt() @Min(1000) @Max(10000)
  khrRate?: number | null;
  /** The delivery partners the store sells on (empty: none). New store: left out = every active partner. Admins only. */
  @IsOptional() @IsArray() @ArrayMaxSize(200) @IsUUID('all', { each: true })
  partnerIds?: string[];
}

export class CreateStoreWithProductsDto extends CreateStoreDto {
  /** Sell the same products as this store, at its prices. Leave out = every active product, at the normal price. */
  @IsOptional() @IsUUID()
  copyProductsFrom?: string;
}

export class UpdateStoreDto extends PartialType(CreateStoreDto) {
  @IsOptional() @IsBoolean()
  isActive?: boolean;
}
