// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { pageArgs, toPage } from '../common/pagination';
import { assertStoreAccess, hasPermission, Principal } from '../common/principal';
import { PrismaService } from '../prisma/prisma.service';
import { CreateUserDto, GenerateUsersDto, UpdateUserDto, UserQueryDto } from './users.dto';
import { managerZones } from '../zones/zones.module';

const userSelect = {
  id: true, email: true, fullName: true, phone: true, role: true, isActive: true, permissions: true, pinHash: true, pinLockedUntil: true,
  lastLoginAt: true, createdAt: true,
  stores: { select: { store: { select: { id: true, code: true, name: true } } } },
  zones: true,
} satisfies Prisma.UserSelect;

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  async list(p: Principal, q: UserQueryDto) {
    const where: Prisma.UserWhereInput = {
      role: q.role,
      ...(q.search && {
        OR: [
          { fullName: { contains: q.search, mode: 'insensitive' } },
          { email: { contains: q.search, mode: 'insensitive' } },
        ],
      }),
    };
    if (q.storeId) {
      assertStoreAccess(p, q.storeId);
      where.stores = { some: { storeId: q.storeId } };
    } else if (p.storeIds !== 'ALL') {
      where.stores = { some: { storeId: { in: p.storeIds } } };
    }
    const [rows, total] = await Promise.all([
      this.prisma.user.findMany({ where, select: userSelect, orderBy: { createdAt: 'desc' }, ...pageArgs(q) }),
      this.prisma.user.count({ where }),
    ]);
    return toPage(rows.map(flatten), total, q);
  }

  async get(p: Principal, id: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id }, select: userSelect });
    this.assertCanManage(p, user.role, user.stores.map((s) => s.store.id), true);
    return flatten(user);
  }

  async create(p: Principal, dto: CreateUserDto) {
    const storeIds = allStores(dto.role) ? [] : (dto.storeIds ?? []);
    this.assertCanManage(p, dto.role, storeIds);
    const zones = dto.role === Role.STORE_MANAGER ? await managerZones(this.prisma, dto.zones ?? []) : [];
    if (dto.permissions?.length && (p.role !== Role.SUPER_ADMIN || dto.role !== Role.ADMIN)) throw new ForbiddenException('Only a super admin gives permissions, and only to admins');
    checkSignIn(dto.role, dto.email, !!dto.password, !!dto.pin);
    const user = await this.prisma.user.create({
      data: {
        email: dto.email ? dto.email.toLowerCase() : null,
        // a PIN-only cashier gets a random password nobody knows (they never sign in on the portal)
        passwordHash: await bcrypt.hash(dto.password || randomBytes(24).toString('base64url'), 10),
        ...(dto.pin && { pinHash: await bcrypt.hash(dto.pin, 10) }),
        fullName: dto.fullName,
        phone: dto.phone,
        role: dto.role,
        permissions: dto.role === Role.ADMIN ? dto.permissions ?? [] : [],
        stores: { create: storeIds.map((storeId) => ({ storeId })) },
        zones,
      },
      select: userSelect,
    });
    return flatten(user);
  }

  /**
   * One click: for each chosen store, a new store manager and two new cashiers, with the passwords the admin typed.
   * Emails are <store code>.manager<n>@<domain> and <store code>.cashier<n>@<domain>, numbered after the ones that
   * already exist, so every click adds new accounts and never changes old ones.
   */
  async generate(p: Principal, dto: GenerateUsersDto) {
    if (dto.managerPassword === dto.cashierPassword) throw new BadRequestException('Use different passwords for managers and cashiers');
    const stores = await this.prisma.store.findMany({
      where: { isActive: true, ...(dto.storeIds?.length && { id: { in: dto.storeIds } }) },
      select: { id: true, code: true, name: true }, orderBy: { code: 'asc' },
    });
    if (!stores.length) throw new BadRequestException('No active store to make users for');
    stores.forEach((s) => this.assertCanManage(p, Role.STORE_MANAGER, [s.id]));
    const me = await this.prisma.user.findUniqueOrThrow({ where: { id: p.id }, select: { email: true } });
    const domain = (dto.emailDomain || me.email?.split('@')[1] || 'pos.local').toLowerCase();
    const [managerHash, cashierHash] = await Promise.all([bcrypt.hash(dto.managerPassword, 10), bcrypt.hash(dto.cashierPassword, 10)]);

    const plan: { storeId: string; storeCode: string; storeName: string; role: Role; email: string; fullName: string }[] = [];
    for (const s of stores) {
      const code = s.code.toLowerCase().replace(/[^a-z0-9]+/g, '');
      const taken = new Set((await this.prisma.user.findMany({ where: { email: { startsWith: `${code}.`, endsWith: `@${domain}` } }, select: { email: true } })).map((u) => u.email));
      const next = (kind: string) => { let n = 1; while (taken.has(`${code}.${kind}${n}@${domain}`)) n++; const e = `${code}.${kind}${n}@${domain}`; taken.add(e); return { e, n }; };
      const m = next('manager');
      plan.push({ storeId: s.id, storeCode: s.code, storeName: s.name, role: Role.STORE_MANAGER, email: m.e, fullName: `${s.code} Manager ${m.n}` });
      for (let i = 0; i < 2; i++) {
        const c = next('cashier');
        plan.push({ storeId: s.id, storeCode: s.code, storeName: s.name, role: Role.CASHIER, email: c.e, fullName: `${s.code} Cashier ${c.n}` });
      }
    }

    await this.prisma.$transaction(async (tx) => {
      for (const u of plan) {
        await tx.user.create({
          data: {
            email: u.email, fullName: u.fullName, role: u.role,
            passwordHash: u.role === Role.STORE_MANAGER ? managerHash : cashierHash,
            stores: { create: [{ storeId: u.storeId }] },
          },
        });
      }
    }, { timeout: 60_000 });
    return { domain, stores: stores.length, users: plan.map(({ storeId, ...u }) => u) };
  }

  async update(p: Principal, id: string, dto: UpdateUserDto) {
    const existing = await this.prisma.user.findUniqueOrThrow({ where: { id }, include: { stores: true } });
    this.assertCanManage(p, existing.role, existing.stores.map((s) => s.storeId));
    const role = dto.role ?? existing.role;
    if (dto.role || dto.storeIds) this.assertCanManage(p, role, dto.storeIds ?? existing.stores.map((s) => s.storeId));
    if (id === p.id && (dto.isActive === false || (dto.role && dto.role !== existing.role))) {
      throw new ForbiddenException('You cannot deactivate yourself or change your own role');
    }
    if (dto.permissions !== undefined && p.role !== Role.SUPER_ADMIN) throw new ForbiddenException('Only a super admin changes permissions');
    checkSignIn(role, dto.email ?? existing.email, !!dto.password || !!existing.email, dto.pin !== undefined ? !!dto.pin : !!existing.pinHash);
    if (dto.zones?.length && role !== Role.STORE_MANAGER) throw new BadRequestException('Only store managers are given zones');
    const zones = dto.zones ? await managerZones(this.prisma, dto.zones) : undefined;

    const user = await this.prisma.$transaction(async (tx) => {
      if (dto.storeIds) {
        await tx.storeUser.deleteMany({ where: { userId: id } });
        if (!allStores(role)) {
          await tx.storeUser.createMany({ data: dto.storeIds.map((storeId) => ({ storeId, userId: id })) });
        }
      }
      return tx.user.update({
        where: { id },
        data: {
          email: dto.email?.toLowerCase(),
          fullName: dto.fullName,
          phone: dto.phone,
          role: dto.role,
          // permissions belong to admins only: cleared when the role changes to something else
          ...(role === Role.ADMIN ? (dto.permissions !== undefined && { permissions: dto.permissions }) : { permissions: [] }),
          // zones belong to store managers only: cleared when the role changes to something else
          ...(role === Role.STORE_MANAGER ? (zones !== undefined && { zones }) : { zones: [] }),
          isActive: dto.isActive,
          ...(dto.password && { passwordHash: await bcrypt.hash(dto.password, 10) }),
          // a manager sets or resets the PIN (also unlocks it); "" removes it
          ...(dto.pin !== undefined && { pinHash: dto.pin ? await bcrypt.hash(dto.pin, 10) : null, pinFailures: 0, pinLockedUntil: null }),
        },
        select: userSelect,
      });
    });
    if (dto.isActive === false || dto.password) {
      await this.prisma.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    return flatten(user);
  }

  /**
   * Super admins manage everyone. Admins with the Users permission manage store managers and cashiers in every
   * store; other admins, like store managers, manage cashiers. Nobody but a super admin touches super admins or
   * admins. Store managers may only manage cashiers in their own stores (and may view other managers there).
   */
  private assertCanManage(p: Principal, targetRole: Role, targetStores: string[], readOnly = false) {
    if (p.role === Role.SUPER_ADMIN) return;
    if (p.role === Role.ADMIN) {
      if (readOnly) return;
      const ok = targetRole === Role.CASHIER || (targetRole === Role.STORE_MANAGER && hasPermission(p, 'users'));
      if (!ok) throw new ForbiddenException(targetRole === Role.STORE_MANAGER ? 'A super admin has not allowed you to manage store managers' : 'Only a super admin manages super admins and admins');
      return;
    }
    const allowedRole = readOnly ? targetRole !== Role.SUPER_ADMIN : targetRole === Role.CASHIER;
    if (!allowedRole) throw new ForbiddenException('Store managers can only manage cashiers');
    if (!targetStores.length && !readOnly) throw new ForbiddenException('Assign the user to at least one of your stores');
    targetStores.forEach((s) => assertStoreAccess(p, s));
  }
}

/** Super admins and admins work in every store (no store list). */
const allStores = (role: Role) => role === Role.SUPER_ADMIN || role === Role.ADMIN;

function flatten<T extends { stores: { store: unknown }[]; pinHash?: string | null; pinLockedUntil?: Date | null }>(u: T) {
  const { pinHash, pinLockedUntil, ...rest } = u;
  return { ...rest, hasPin: !!pinHash, pinLocked: !!pinLockedUntil && pinLockedUntil > new Date(), stores: u.stores.map((s) => s.store) };
}

/** Who can have no email: cashiers that sign in on tills with a PIN only. Everyone else needs email + password. */
function checkSignIn(role: Role, email: string | null | undefined, hasPassword: boolean, hasPin: boolean) {
  if (!email && role !== Role.CASHIER) throw new BadRequestException('Managers and admins need an email to sign in on the portal');
  if (email && !hasPassword) throw new BadRequestException('Give a password (at least 8 characters) with the email');
  if (!email && !hasPin) throw new BadRequestException('A cashier without an email needs a 4-digit PIN');
  if (hasPin && role !== Role.CASHIER && role !== Role.STORE_MANAGER) throw new BadRequestException('Only cashiers and store managers sign in on tills with a PIN');
}
