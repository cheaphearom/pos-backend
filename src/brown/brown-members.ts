// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * BROWN App members. The POS owns points, wallet money and member types; BROWN's server keeps the POS member list
 * up to date and reads balances from here, so the app and the till always show the same numbers.
 *
 *   PUT /brown/members/:memberId   BROWN sends a member when they sign up or change their profile (name, phone, type).
 *                                  Finds the member by BROWN member id, else links the POS member with the same phone,
 *                                  else creates one.
 *   GET /brown/members/:memberId   Points, their value, wallet money and member type, for the app.
 *
 * At the till the customer scans the QR on the customer display with the BROWN app; BROWN's server then sends the
 * member to the POS (see brown-member-links.ts).
 */
import { BadRequestException, Body, ConflictException, Controller, Get, Injectable, NotFoundException, Param, Put, UseInterceptors } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Prisma, Role } from '@prisma/client';
import { IsEmail, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { config } from '../config';
import { CurrentPrincipal, Roles, Scopes } from '../common/decorators';
import { Principal } from '../common/principal';
import { newMemberCode } from '../customers/customers.service';
import { valueOfPoints } from '../customers/loyalty';
import { normalizePhone } from '../customers/phone';
import { ApiLogInterceptor } from '../api-log/api-log';
import { PrismaService } from '../prisma/prisma.service';
import { WebhooksService } from '../webhooks/webhooks.service';

export const BROWN_MEMBER_ID = /^[A-Za-z0-9_-]{1,40}$/;

export class BrownMemberDto {
  @IsString() @MinLength(1) @MaxLength(150)
  name: string;

  @IsOptional() @Matches(/^[0-9+ ]{6,20}$/, { message: 'phone looks wrong' })
  phone?: string;

  @IsOptional() @IsEmail() @MaxLength(150)
  email?: string;

  /** Member type code, e.g. STAFF. null removes the member's type; leave it out to keep it. */
  @IsOptional() @ValidateIf((o) => o.type !== null) @IsString() @MaxLength(20)
  type?: string | null;
}

export const MEMBER_SELECT = {
  id: true, code: true, name: true, phone: true, email: true, points: true, isActive: true, typeId: true, brownMemberId: true,
  type: { select: { id: true, code: true, name: true, isActive: true } },
  walletCards: { where: { status: 'ACTIVE' as const }, select: { cardNumber: true, balance: true }, orderBy: { issuedAt: 'asc' as const } },
} satisfies Prisma.CustomerSelect;
type MemberRow = Prisma.CustomerGetPayload<{ select: typeof MEMBER_SELECT }>;

/** What the till and the BROWN app show about a member: points, their value, wallet money and type */
export function memberCard(c: MemberRow) {
  const wallets = c.walletCards.map((w) => ({ last4: w.cardNumber.slice(-4), balance: Number(w.balance) }));
  return {
    id: c.id,
    memberId: c.brownMemberId,
    code: c.code,
    name: c.name,
    phone: c.phone,
    email: c.email,
    points: c.points,
    pointsValue: Number(valueOfPoints(c.points)),
    walletBalance: Math.round(wallets.reduce((s, w) => s + w.balance, 0) * 100) / 100,
    wallets,
    typeId: c.type?.isActive ? c.typeId : null,
    type: c.type?.isActive ? c.type : null,
    isActive: c.isActive,
  };
}

@Injectable()
export class BrownMembersService {
  constructor(private readonly prisma: PrismaService, private readonly webhooks: WebhooksService) {}

  private checkId(memberId: string) {
    if (!BROWN_MEMBER_ID.test(memberId)) throw new BadRequestException('memberId: letters, digits, _ or -, up to 40');
  }

  /** The member with this BROWN member id (the app) */
  async byMemberId(memberId: string) {
    this.checkId(memberId);
    const c = await this.prisma.customer.findUnique({ where: { brownMemberId: memberId }, select: MEMBER_SELECT });
    if (!c) throw new NotFoundException(`No POS member for BROWN member ${memberId}`);
    return memberCard(c);
  }

  async upsert(memberId: string, dto: BrownMemberDto) {
    this.checkId(memberId);
    const phone = normalizePhone(dto.phone);
    let typeId: string | null | undefined;
    if (dto.type === null || dto.type === '') typeId = null;
    else if (dto.type) {
      const code = dto.type.trim().toUpperCase();
      const t = await this.prisma.customerType.findUnique({ where: { code }, select: { id: true, isActive: true } });
      if (!t?.isActive) throw new BadRequestException(`Member type ${code} is not set up in the POS (Customers → Member types)`);
      typeId = t.id;
    }
    const data = { name: dto.name.trim(), ...(phone && { phone }), ...(dto.email !== undefined && { email: dto.email || null }), ...(typeId !== undefined && { typeId }) };

    const linked = await this.prisma.customer.findUnique({ where: { brownMemberId: memberId }, select: { id: true } });
    const samePhone = phone ? await this.prisma.customer.findUnique({ where: { phone }, select: { id: true, brownMemberId: true } }) : null;
    if (samePhone && samePhone.id !== linked?.id && samePhone.brownMemberId)
      throw new ConflictException(`Phone ${phone} belongs to another BROWN member (${samePhone.brownMemberId})`);

    let action: 'updated' | 'linked' | 'created';
    let id: string;
    if (linked) {
      if (samePhone && samePhone.id !== linked.id) throw new ConflictException(`Phone ${phone} belongs to another POS member`);
      id = (await this.prisma.customer.update({ where: { id: linked.id }, data, select: { id: true } })).id;
      action = 'updated';
    } else if (samePhone) {
      // An existing POS member (same phone) becomes this BROWN member and keeps their points and wallet
      id = (await this.prisma.customer.update({ where: { id: samePhone.id }, data: { ...data, brownMemberId: memberId }, select: { id: true } })).id;
      action = 'linked';
    } else {
      id = (await this.prisma.customer.create({ data: { ...data, code: newMemberCode(), brownMemberId: memberId }, select: { id: true } })).id;
      action = 'created';
    }
    const c = await this.prisma.customer.findUniqueOrThrow({ where: { id }, select: MEMBER_SELECT });
    if (action === 'created') await this.webhooks.emit('customer.created', { id: c.id, code: c.code, name: c.name, phone: c.phone, brownMemberId: memberId });
    return { action, member: memberCard(c) };
  }
}

@ApiTags('BROWN App members')
@Throttle({ default: { ttl: 60_000, limit: config.brownRateLimitPerMinute } })
@Controller('brown/members')
@UseInterceptors(ApiLogInterceptor)
export class BrownMembersController {
  constructor(private readonly members: BrownMembersService) {}

  /** BROWN sends a member when they sign up or change their profile */
  @Roles(Role.ADMIN) @Scopes('brown:orders')
  @Put(':memberId')
  upsert(@CurrentPrincipal() _p: Principal, @Param('memberId') memberId: string, @Body() dto: BrownMemberDto) {
    return this.members.upsert(memberId, dto);
  }

  /** Points, wallet money and member type for the BROWN app */
  @Roles(Role.ADMIN) @Scopes('brown:orders')
  @Get(':memberId')
  get(@Param('memberId') memberId: string) {
    return this.members.byMemberId(memberId);
  }
}
