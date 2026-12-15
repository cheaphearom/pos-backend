// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { ArrayMaxSize, IsArray, IsObject, IsUrl, IsOptional, IsString, Matches, MaxLength, ValidateIf } from 'class-validator';

/**
 * Sync a store's menu from the BROWN system.
 * Either the POS calls the BROWN API (devKid + accessToken), or `response` is a menu response
 * pasted from Postman (when the POS server cannot reach the BROWN API).
 */
export class BrownSyncDto {
  /** BROWN menu API address. Empty = BROWN_MENU_API_URL (default https://dev.brown.com.kh/Client_API/V7/item_menu/) */
  @IsOptional() @ValidateIf((_, v) => v !== '') @IsUrl({ protocols: ['http', 'https'], require_protocol: true, require_tld: false }, { message: 'API URL must start with http:// or https://' }) @MaxLength(300)
  apiUrl?: string;

  /** BROWN group ids to sync, separated by commas (e.g. 420160070859702031 = Beverages). Empty = all groups. */
  @IsOptional() @IsString() @Matches(/^[0-9A-Za-z_,;\s-]{0,500}$/, { message: 'BROWN group ids: numbers separated by commas' })
  groupIds?: string;

  /** BROWN app username: only for the brown_app_menu_listing API */
  @IsOptional() @IsString() @MaxLength(100)
  username?: string;

  /** The store's id in BROWN (idoutlet). Saved on the store; defaults to the one already saved. */
  @IsOptional() @IsString() @Matches(/^[A-Za-z0-9_-]{1,50}$/, { message: 'BROWN store id: letters and digits only' })
  brownStoreId?: string;

  @ValidateIf((o) => !o.response) @IsString() @Matches(/^\d{6,30}$/, { message: 'dev_kid is a number, e.g. 520220510160112129' })
  devKid?: string;

  /** user_access_token from the BROWN guest login */
  @ValidateIf((o) => !o.response) @IsString() @MaxLength(1000)
  accessToken?: string;

  /** Leave empty: the POS calculates it from the token and dev_kid (it changes every month). */
  @IsOptional() @IsString() @MaxLength(1000)
  dataEncryption?: string;

  /** A brown_app_menu_listing / item_menu response pasted from Postman */
  @IsOptional() @IsObject()
  response?: Record<string, unknown>;
}

/** Sync every active store that has a BROWN store id, with the same BROWN login. */
export class BrownSyncAllDto {
  /** BROWN group ids to sync, separated by commas (e.g. 420160070859702031 = Beverages). Empty = all groups. */
  @IsOptional() @IsString() @Matches(/^[0-9A-Za-z_,;\s-]{0,500}$/, { message: 'BROWN group ids: numbers separated by commas' })
  groupIds?: string;

  @IsOptional() @ValidateIf((_, v) => v !== '') @IsUrl({ protocols: ['http', 'https'], require_protocol: true, require_tld: false }, { message: 'API URL must start with http:// or https://' }) @MaxLength(300)
  apiUrl?: string;

  @IsOptional() @IsString() @MaxLength(100)
  username?: string;

  @IsString() @Matches(/^\d{6,30}$/, { message: 'dev_kid is a number, e.g. 520220510160112129' })
  devKid!: string;

  @IsString() @MaxLength(1000)
  accessToken!: string;

  @IsOptional() @IsString() @MaxLength(1000)
  dataEncryption?: string;
}

/**
 * BROWN store list (brownpos_stores_sync). Either the POS calls the BROWN API with these fields,
 * or `response` is the answer pasted from Postman (when the POS server cannot reach the BROWN API).
 */
export class BrownStoresDto {
  /** Empty = BROWN_STORES_API_URL */
  @IsOptional() @ValidateIf((_, v) => v !== '') @IsUrl({ protocols: ['http', 'https'], require_protocol: true, require_tld: false }, { message: 'API URL must start with http:// or https://' }) @MaxLength(300)
  apiUrl?: string;

  @ValidateIf((o) => !o.response) @IsString() @Matches(/^\d{6,30}$/, { message: 'dev_kid is a number, e.g. 520220510160112129' })
  devKid?: string;

  @ValidateIf((o) => !o.response) @IsString() @MaxLength(100)
  username?: string;

  /** data_encryption (sent inside datas for the Client_API address) */
  @ValidateIf((o) => !o.response) @IsString() @MaxLength(1000)
  dataEnc?: string;

  /** BROWN action, "C" by default */
  @IsOptional() @IsString() @Matches(/^[A-Za-z0-9_]{0,20}$/, { message: 'action: letters only, e.g. C' })
  action?: string;

  /** A brownpos_stores_sync response pasted from Postman */
  @IsOptional() @IsObject()
  response?: Record<string, unknown>;
}

/** Create / update the ticked BROWN outlets (by idoutlet) */
export class BrownStoresSyncDto extends BrownStoresDto {
  @IsArray() @ArrayMaxSize(1000) @IsString({ each: true }) @MaxLength(50, { each: true })
  ids!: string[];
}
