// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsEmail, IsInt, IsOptional, IsString, IsUUID, MaxLength, NotEquals, ValidateIf } from 'class-validator';
import { PageQueryDto } from '../common/pagination';

export class CreateCustomerDto {
  @IsString() @MaxLength(150)
  name: string;

  @IsOptional() @IsString() @MaxLength(30)
  phone?: string;

  @IsOptional() @IsEmail()
  email?: string;

  /** Member card number. Generated automatically if empty. */
  @IsOptional() @IsString() @MaxLength(30)
  code?: string;

  /** Member type (Customers → Member types); null removes it. Store managers and above only. */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID()
  typeId?: string | null;
}

export class UpdateCustomerDto extends PartialType(CreateCustomerDto) {
  @IsOptional() @IsBoolean()
  isActive?: boolean;
}

export class CustomerQueryDto extends PageQueryDto {
  /** Name, phone, email or member code */
  @IsOptional() @IsString()
  search?: string;

  /** Only members of this type; "none" = members without a type */
  @IsOptional() @IsString()
  typeId?: string;
}

export class AdjustPointsDto {
  /** Positive to add, negative to remove */
  @Type(() => Number) @IsInt() @NotEquals(0)
  points: number;

  @IsString() @MaxLength(200)
  reason: string;
}
