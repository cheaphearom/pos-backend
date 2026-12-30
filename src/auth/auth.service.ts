// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { AuditService } from '../audit/audit.module';
import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'crypto';
import { config, REPORT_TIMEZONE } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { logEvent } from '../logging/logger';

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
/** Wrong PINs in a row before PIN sign-in is locked, and for how long */
export const PIN_MAX_TRIES = 5;
export const PIN_LOCK_MINUTES = 5;
/** Roles that can sign in on a till with a PIN (admins use email + password) */
const PIN_ROLES: Role[] = [Role.CASHIER, Role.STORE_MANAGER];

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly audit: AuditService,
  ) {}

  async login(email: string, password: string) {
    const user = await this.prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    // Same message for unknown email and wrong password, so attackers cannot discover accounts.
    if (!user || !user.isActive || !(await bcrypt.compare(password, user.passwordHash))) {
      logEvent('warn', 'login_failed', 'Login failed', { reason: !user ? 'unknown_user' : !user.isActive ? 'inactive_user' : 'wrong_password' });
      this.audit.add(null, { action: 'LOGIN_FAILED', entityType: 'user', entityId: user?.id ?? null, summary: `Failed login for ${email.toLowerCase().slice(0, 150)}${user && !user.isActive ? ' (inactive user)' : ''}` });
      throw new UnauthorizedException('Invalid email or password');
    }
    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    this.audit.add({ kind: 'user', id: user.id, name: user.fullName, role: user.role, scopes: [], storeIds: [] }, { action: 'LOGIN', entityType: 'user', entityId: user.id, summary: `${user.fullName} logged in` });
    return this.issueTokens(user.id);
  }

  /** The set-up till a token belongs to, or 401 (unknown, or removed by a manager). */
  private async tillOf(token: string) {
    const till = await this.prisma.till.findUnique({
      where: { tokenHash: sha256(token) },
      include: { store: { select: { id: true, code: true, name: true, isActive: true } } },
    });
    if (!till || till.revokedAt || !till.store.isActive) throw new UnauthorizedException('This device is no longer set up as a till: ask a manager to set it up again');
    return till;
  }

  /** PIN screen: the till's store and the people who can sign in there (active, with a PIN). */
  async tillInfo(token: string) {
    const till = await this.tillOf(token);
    const people = await this.prisma.user.findMany({
      where: { isActive: true, pinHash: { not: null }, role: { in: PIN_ROLES }, stores: { some: { storeId: till.storeId } } },
      select: { id: true, fullName: true, role: true, pinLockedUntil: true },
      orderBy: { fullName: 'asc' },
    });
    const now = new Date();
    return {
      till: { id: till.id, code: till.code, name: till.name },
      store: { id: till.store.id, code: till.store.code, name: till.store.name },
      people: people.map((u) => ({ id: u.id, fullName: u.fullName, role: u.role, locked: !!u.pinLockedUntil && u.pinLockedUntil > now })),
    };
  }

  /** Tap name + PIN on a set-up till. 5 wrong PINs in a row lock that person's PIN sign-in for 5 minutes. */
  async pinLogin(token: string, userId: string, pin: string) {
    const till = await this.tillOf(token);
    const user = await this.prisma.user.findFirst({
      where: { id: userId, isActive: true, pinHash: { not: null }, role: { in: PIN_ROLES }, stores: { some: { storeId: till.storeId } } },
    });
    if (!user) throw new UnauthorizedException('This person cannot sign in on this till');
    const now = new Date();
    if (user.pinLockedUntil && user.pinLockedUntil > now) {
      const mins = Math.ceil((user.pinLockedUntil.getTime() - now.getTime()) / 60_000);
      throw new UnauthorizedException(`Too many wrong PINs: try again in ${mins} minute${mins === 1 ? '' : 's'}, or ask a manager to reset your PIN`);
    }
    if (!(await bcrypt.compare(pin, user.pinHash!))) {
      const failures = user.pinFailures + 1;
      const lock = failures >= PIN_MAX_TRIES;
      await this.prisma.user.update({
        where: { id: user.id },
        data: lock ? { pinFailures: 0, pinLockedUntil: new Date(now.getTime() + PIN_LOCK_MINUTES * 60_000) } : { pinFailures: failures },
      });
      logEvent('warn', 'pin_login_failed', 'PIN sign-in failed', { till: till.code, locked: lock });
      this.audit.add(null, {
        action: 'LOGIN_FAILED', storeId: till.storeId, entityType: 'user', entityId: user.id,
        summary: `Wrong PIN for ${user.fullName} on till ${till.name ?? till.code}${lock ? `: PIN sign-in locked for ${PIN_LOCK_MINUTES} minutes` : ''}`,
      });
      throw new UnauthorizedException(lock ? `Wrong PIN. Too many tries: locked for ${PIN_LOCK_MINUTES} minutes` : `Wrong PIN (${PIN_MAX_TRIES - failures} tr${PIN_MAX_TRIES - failures === 1 ? 'y' : 'ies'} left)`);
    }
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: now, pinFailures: 0, pinLockedUntil: null } }),
      this.prisma.till.update({ where: { id: till.id }, data: { lastSeenAt: now, lastUserId: user.id, lastUserName: user.fullName } }),
    ]);
    this.audit.add({ kind: 'user', id: user.id, name: user.fullName, role: user.role, scopes: [], storeIds: [] }, {
      action: 'LOGIN', storeId: till.storeId, entityType: 'user', entityId: user.id, summary: `${user.fullName} signed in with PIN on till ${till.name ?? till.code}`,
    });
    return { ...(await this.issueTokens(user.id)), storeId: till.storeId };
  }

  /** Change your own PIN (the current one is needed if you have one). */
  async changePin(userId: string, current: string | undefined, next: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.pinHash && !(current && (await bcrypt.compare(current, user.pinHash)))) throw new BadRequestException('Current PIN is wrong');
    await this.prisma.user.update({ where: { id: userId }, data: { pinHash: await bcrypt.hash(next, 10), pinFailures: 0, pinLockedUntil: null } });
  }

  /** Rotates the refresh token: the old one is revoked and a new pair is issued. */
  async refresh(refreshToken: string) {
    const token = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: sha256(refreshToken) },
      include: { user: true },
    });
    if (!token || token.expiresAt < new Date() || !token.user.isActive) {
      throw new UnauthorizedException('Invalid refresh token');
    }
    if (token.revokedAt) {
      // A revoked token is being reused: it was probably stolen. Log the user out everywhere.
      await this.revokeAll(token.userId);
      throw new UnauthorizedException('Refresh token reuse detected; please log in again');
    }
    await this.prisma.refreshToken.update({ where: { id: token.id }, data: { revokedAt: new Date() } });
    return this.issueTokens(token.userId);
  }

  async logout(refreshToken: string) {
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash: sha256(refreshToken), revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        id: true, email: true, fullName: true, phone: true, role: true, lastLoginAt: true, permissions: true, pinHash: true,
        stores: { select: { store: { select: { id: true, code: true, name: true } } } },
        zones: true,
      },
    });
    const { pinHash, ...rest } = user;
    return { ...rest, hasPin: !!pinHash, stores: user.stores.map((s) => s.store), timezone: REPORT_TIMEZONE };
  }

  async changePassword(userId: string, current: string, next: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!(await bcrypt.compare(current, user.passwordHash))) {
      throw new BadRequestException('Current password is wrong');
    }
    await this.prisma.user.update({ where: { id: userId }, data: { passwordHash: await bcrypt.hash(next, 10) } });
    await this.revokeAll(userId);
  }

  private revokeAll(userId: string) {
    return this.prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  }

  private async issueTokens(userId: string) {
    const accessToken = await this.jwt.signAsync(
      { sub: userId },
      { secret: config.jwtAccessSecret, expiresIn: config.jwtAccessTtl as any },
    );
    const refreshToken = randomBytes(48).toString('base64url');
    await this.prisma.refreshToken.create({
      data: {
        userId,
        tokenHash: sha256(refreshToken),
        expiresAt: new Date(Date.now() + config.jwtRefreshTtlDays * 86_400_000),
      },
    });
    return { accessToken, refreshToken, tokenType: 'Bearer', expiresIn: config.jwtAccessTtl };
  }
}
