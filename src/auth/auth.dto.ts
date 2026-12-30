// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { IsEmail, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';

/** A cashier PIN: exactly 4 digits */
export const PIN_RE = /^\d{4}$/;

export class LoginDto {
  @IsEmail()
  email: string;

  @IsString() @MinLength(6)
  password: string;
}

export class RefreshDto {
  @IsString()
  refreshToken: string;
}

export class ChangePasswordDto {
  @IsString()
  currentPassword: string;

  @IsString() @MinLength(8)
  newPassword: string;
}

/** A set-up till's secret token (kept on the device since a manager set it up) */
export class TillTokenDto {
  @IsString() @MinLength(20) @MaxLength(200)
  tillToken: string;
}

/** Sign in on a set-up till: tap your name, type your PIN */
export class PinLoginDto extends TillTokenDto {
  @IsUUID()
  userId: string;

  @Matches(PIN_RE, { message: 'PIN must be 4 digits' })
  pin: string;
}

export class ChangePinDto {
  /** Your current PIN (not needed the first time, when you have none) */
  @IsOptional() @IsString()
  currentPin?: string;

  @Matches(PIN_RE, { message: 'PIN must be 4 digits' })
  newPin: string;
}
