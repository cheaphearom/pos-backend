// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { PartialType } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsEmail, IsEnum, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';
import { ADMIN_PERMISSION_KEYS } from '../common/permissions';
import { PageQueryDto } from '../common/pagination';

export class CreateUserDto {
  /** Needed to sign in on the portal; a cashier may have none and sign in on tills with a PIN only */
  @IsOptional() @IsEmail()
  email?: string;

  /** Needed with an email */
  @IsOptional() @IsString() @MinLength(8)
  password?: string;

  /** 4-digit PIN for signing in on a set-up till (cashiers and store managers); "" clears it */
  @IsOptional() @Matches(/^(\d{4})?$/, { message: 'PIN must be 4 digits' })
  pin?: string;

  @IsString() @MaxLength(150)
  fullName: string;

  @IsOptional() @IsString() @MaxLength(30)
  phone?: string;

  @IsEnum(Role)
  role: Role;

  /** ADMIN only: owner areas allowed (src/common/permissions.ts); only a super admin sets them */
  @IsOptional() @IsArray() @ArrayUnique() @IsIn(ADMIN_PERMISSION_KEYS, { each: true })
  permissions?: string[];

  /** Stores this user can work in (ignored for SUPER_ADMIN and ADMIN: all stores) */
  @IsOptional() @IsArray() @ArrayUnique() @IsUUID('all', { each: true })
  storeIds?: string[];

  /** STORE_MANAGER only: zone names (e.g. Zone 21) whose stores the manager opens (every store in the zone, now and later) */
  @IsOptional() @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) @MaxLength(80, { each: true })
  zones?: string[];
}

/** One click: new accounts for every chosen store (1 store manager + 2 cashiers each) */
export class GenerateUsersDto {
  /** Stores to make accounts for; empty or missing = every active store */
  @IsOptional() @IsArray() @ArrayUnique() @ArrayMaxSize(500) @IsUUID('all', { each: true })
  storeIds?: string[];

  /** Password given to every new store manager */
  @IsString() @MinLength(8) @MaxLength(72)
  managerPassword: string;

  /** Password given to every new cashier */
  @IsString() @MinLength(8) @MaxLength(72)
  cashierPassword: string;

  /** Email domain for the new accounts, e.g. brown.com.kh; default: the domain of your own email */
  @IsOptional() @IsString() @MaxLength(100) @Matches(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i, { message: 'emailDomain must look like example.com' })
  emailDomain?: string;
}

export class UpdateUserDto extends PartialType(CreateUserDto) {
  @IsOptional() @IsBoolean()
  isActive?: boolean;
}

export class UserQueryDto extends PageQueryDto {
  @IsOptional() @IsString()
  search?: string;

  @IsOptional() @IsEnum(Role)
  role?: Role;

  @IsOptional() @IsUUID()
  storeId?: string;
}
