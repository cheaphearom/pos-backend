// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * "Scan with BROWN App": the member QR is on the customer display, not on the phone.
 *
 *   1. Till        POST   /member-links            { storeId }  makes a one-time code; the customer display shows it as a QR
 *   2. Customer    scans it with the BROWN app (signed in)
 *   3. BROWN       POST   /brown/member-links/claim { code, member: { memberId, name, phone, email, type } }
 *                  BROWN's server (API key, scope brown:orders) sends who scanned it. The POS creates or updates the
 *                  member exactly like PUT /brown/members/:memberId, and marks the code used.
 *   4. Till        GET    /member-links/:id         polls every 2 seconds; once LINKED it puts the member on the sale
 *      Till        DELETE /member-links/:id         the cashier cancels
 *
 * A code works once, for BROWN_MEMBER_LINK_SEC (default 120) seconds, and only for its own store's API keys.
 * Nothing secret is in the QR: the code alone does nothing until BROWN's server, with its API key, sends a member.
 * The till routes are outside /brown/ on purpose: /api/v1/brown/* goes to brown-engine, which only takes API keys.
 */
import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, GoneException, Get, HttpCode, Injectable,
  NotFoundException, Param, ParseUUIDPipe, Post, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsDefined, IsString, IsUUID, Matches, ValidateNested } from 'class-validator';
import { randomBytes } from 'crypto';
import { brownConfig, config } from '../config';
import { CurrentPrincipal, Roles, Scopes } from '../common/decorators';
import { assertStoreAccess, canAccessStore, Principal, userIdOf } from '../common/principal';
import { ApiLogInterceptor } from '../api-log/api-log';
import { PrismaService } from '../prisma/prisma.service';
import { BROWN_MEMBER_ID, BrownMemberDto, BrownMembersService, MEMBER_SELECT, memberCard } from './brown-members';

/** What the QR holds. BROWN's app reads the code after the prefix and sends it to BROWN's server. */
export const MEMBER_LINK_PREFIX = 'LOKPOS-M1.';
const CODE = /^[A-Za-z0-9_-]{24}$/;

export class NewMemberLinkDto {
  @IsUUID()
  storeId: string;
}

export class BrownMemberOnLinkDto extends BrownMemberDto {
  /** BROWN member id */
  @IsString() @Matches(BROWN_MEMBER_ID, { message: 'memberId: letters, digits, _ or -, up to 40' })
  memberId: string;
}

export class ClaimMemberLinkDto {
  /** The scanned QR, with or without the LOKPOS-M1. prefix */
  @IsString()
  code: string;

  @IsDefined() @ValidateNested() @Type(() => BrownMemberOnLinkDto)
  member: BrownMemberOnLinkDto;
}

type Status = 'WAITING' | 'LINKED' | 'CANCELLED' | 'EXPIRED';

@Injectable()
export class MemberLinksService {
  constructor(private readonly prisma: PrismaService, private readonly members: BrownMembersService) {}

  async create(p: Principal, storeId: string) {
    assertStoreAccess(p, storeId);
    const store = await this.prisma.store.findUnique({ where: { id: storeId }, select: { isActive: true } });
    if (!store) throw new NotFoundException('Store not found');
    if (!store.isActive) throw new BadRequestException('This store is inactive');
    // Old codes are of no use after a day
    await this.prisma.brownMemberLink.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 86_400_000) } } });
    const code = randomBytes(18).toString('base64url');
    const link = await this.prisma.brownMemberLink.create({
      data: { code, storeId, userId: userIdOf(p), expiresAt: new Date(Date.now() + brownConfig.memberLinkSec * 1000) },
    });
    return { id: link.id, qr: MEMBER_LINK_PREFIX + code, expiresAt: link.expiresAt, seconds: brownConfig.memberLinkSec };
  }

  private async mine(p: Principal, id: string) {
    const link = await this.prisma.brownMemberLink.findUnique({ where: { id } });
    if (!link || !canAccessStore(p, link.storeId)) throw new NotFoundException('Member QR not found');
    return link;
  }

  private statusOf(l: { status: string; expiresAt: Date }): Status {
    return l.status === 'WAITING' && l.expiresAt.getTime() < Date.now() ? 'EXPIRED' : (l.status as Status);
  }

  /** The till asks: has someone scanned it yet? */
  async get(p: Principal, id: string) {
    const link = await this.mine(p, id);
    const status = this.statusOf(link);
    const c = status === 'LINKED' && link.customerId
      ? await this.prisma.customer.findUnique({ where: { id: link.customerId }, select: MEMBER_SELECT })
      : null;
    return { id: link.id, status, expiresAt: link.expiresAt, customer: c ? memberCard(c) : null };
  }

  async cancel(p: Principal, id: string) {
    const link = await this.mine(p, id);
    await this.prisma.brownMemberLink.updateMany({ where: { id: link.id, status: 'WAITING' }, data: { status: 'CANCELLED' } });
    return this.get(p, id);
  }

  /** BROWN's server: this member scanned this code */
  async claim(p: Principal, dto: ClaimMemberLinkDto) {
    const raw = dto.code.trim();
    const code = raw.startsWith(MEMBER_LINK_PREFIX) ? raw.slice(MEMBER_LINK_PREFIX.length) : raw;
    if (!CODE.test(code)) throw new BadRequestException('This is not a LOK POS member QR');
    const link = await this.prisma.brownMemberLink.findUnique({ where: { code } });
    if (!link) throw new NotFoundException('Unknown member QR');
    if (!canAccessStore(p, link.storeId)) throw new ForbiddenException('This API key cannot use this store');
    const status = this.statusOf(link);
    if (status === 'LINKED') throw new ConflictException('This member QR has already been used');
    if (status === 'CANCELLED') throw new GoneException('The cashier cancelled this member QR');
    if (status === 'EXPIRED') throw new GoneException('This member QR has expired. Ask the cashier for a new one.');

    const { memberId, ...profile } = dto.member;
    const r = await this.members.upsert(memberId, profile);
    if (!r.member.isActive) throw new ForbiddenException(`Member ${memberId} is inactive in the POS`);
    // Only one scan wins, and only while the code still works
    const won = await this.prisma.brownMemberLink.updateMany({
      where: { id: link.id, status: 'WAITING', expiresAt: { gt: new Date() } },
      data: { status: 'LINKED', customerId: r.member.id, linkedAt: new Date() },
    });
    if (!won.count) throw new ConflictException('This member QR has just been used, cancelled or expired');
    const store = await this.prisma.store.findUniqueOrThrow({ where: { id: link.storeId }, select: { code: true, name: true, externalId: true } });
    return { status: 'LINKED', action: r.action, store: { code: store.code, name: store.name, outletId: store.externalId }, member: r.member };
  }
}

/** Till side (staff login) */
@ApiTags('POS')
@ApiBearerAuth()
@Controller('member-links')
export class MemberLinksController {
  constructor(private readonly links: MemberLinksService) {}

  @Roles(Role.CASHIER, Role.STORE_MANAGER, Role.ADMIN)
  @Post()
  create(@CurrentPrincipal() p: Principal, @Body() dto: NewMemberLinkDto) {
    return this.links.create(p, dto.storeId);
  }

  @Roles(Role.CASHIER, Role.STORE_MANAGER, Role.ADMIN)
  @Get(':id')
  get(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    return this.links.get(p, id);
  }

  @Roles(Role.CASHIER, Role.STORE_MANAGER, Role.ADMIN)
  @Delete(':id')
  cancel(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    return this.links.cancel(p, id);
  }
}

/** BROWN side (API key) */
@ApiTags('BROWN App members')
@Throttle({ default: { ttl: 60_000, limit: config.brownRateLimitPerMinute } })
@Controller('brown/member-links')
@UseInterceptors(ApiLogInterceptor)
export class BrownMemberLinksController {
  constructor(private readonly links: MemberLinksService) {}

  @Roles(Role.ADMIN) @Scopes('brown:orders')
  @Post('claim')
  @HttpCode(200)
  claim(@CurrentPrincipal() p: Principal, @Body() dto: ClaimMemberLinkDto) {
    return this.links.claim(p, dto);
  }
}
