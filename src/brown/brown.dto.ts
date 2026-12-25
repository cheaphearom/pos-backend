// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { ArrayMaxSize, IsArray, IsObject, IsUUID, IsUrl, IsOptional, IsString, Matches, MaxLength, ValidateIf } from 'class-validator';

/**
 * Products from a BROWN menu response (list_item_menu_full) or a BROWN items response ({ value: [...] }), pasted or
 * uploaded from Postman. The prices in it are the prices of one price group: the admin picks which.
 */
export class BrownMenuSyncDto {
  @IsUUID('all', { message: 'Pick a price group' })
  priceGroupId!: string;

  /** The whole list_item_menu_full response ({ code, name, result: { groups: [...] } }) or items response ({ value: [...] }) */
  @IsObject()
  response!: Record<string, unknown>;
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
