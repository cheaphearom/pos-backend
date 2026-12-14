// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { Audit, fieldsOf, safeBody } from '../audit/audited';
import { AuditService } from '../audit/audit.module';
import { Body, Controller, ForbiddenException, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentPrincipal, Roles, Scopes } from '../common/decorators';
import { Principal } from '../common/principal';
import { PageQueryDto } from '../common/pagination';
import { AdjustPointsDto, CreateCustomerDto, CustomerQueryDto, UpdateCustomerDto } from './customers.dto';
import { CustomersService } from './customers.service';

/** A member type gives staff deals, so cashiers cannot set it (store managers and above, and API keys, can). */
function assertCanSetType(p: Principal, dto: { typeId?: string | null }) {
  if (dto.typeId !== undefined && p.kind === 'user' && p.role === Role.CASHIER) throw new ForbiddenException('Only a store manager can set the member type');
}

@ApiTags('Customers & Loyalty')
@ApiBearerAuth()
@ApiSecurity('api-key')
@Controller('customers')
export class CustomersController {
  constructor(
    private readonly customers: CustomersService,
    private readonly audit: AuditService,
  ) {}

  @Scopes('customers:read')
  @Get()
  list(@Query() q: CustomerQueryDto) {
    return this.customers.list(q);
  }

  /** Earn rate and point value currently in use. */
  @Scopes('customers:read')
  @Get('loyalty-rules')
  rules() {
    return this.customers.loyaltyRules();
  }

  /** Find a member by phone number or member card code. */
  @Scopes('customers:read')
  @Get('lookup')
  lookup(@Query('code') code: string) {
    return this.customers.lookup(code);
  }

  @Scopes('customers:read')
  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.customers.get(id);
  }

  @Scopes('customers:read')
  @Get(':id/points')
  history(@Param('id', ParseUUIDPipe) id: string, @Query() q: PageQueryDto) {
    return this.customers.history(id, q);
  }

  @Scopes('customers:read')
  @Get(':id/purchases')
  purchases(@Param('id', ParseUUIDPipe) id: string, @Query() q: PageQueryDto) {
    return this.customers.purchases(id, q);
  }

  @Scopes('customers:write')
  @Post()
  @Audit('CUSTOMER_CREATED', ({ result: r }) => ({ entityType: 'customer', entityId: r?.code, summary: `Member ${r?.name} (${r?.code}) registered` }))
  create(@CurrentPrincipal() p: Principal, @Body() dto: CreateCustomerDto) {
    assertCanSetType(p, dto);
    return this.customers.create(dto);
  }

  @Scopes('customers:write')
  @Patch(':id')
  @Audit('CUSTOMER_CHANGED', ({ result: r, body }) => ({ entityType: 'customer', entityId: r?.code, summary: `Member ${r?.name} (${r?.code}): ${fieldsOf(body)}`, details: safeBody(body) }))
  update(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCustomerDto) {
    assertCanSetType(p, dto);
    return this.customers.update(id, dto);
  }

  /** Manually add or remove points (complaints, promotions). */
  @Roles(Role.STORE_MANAGER)
  @Post(':id/points/adjust')
  async adjust(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AdjustPointsDto) {
    const r = await this.customers.adjustPoints(id, dto);
    const c = await this.customers.get(id);
    this.audit.add(p, { action: 'POINTS_ADJUSTED', entityType: 'customer', entityId: c.code, summary: `${c.name}: ${dto.points > 0 ? '+' : ''}${dto.points} points (${dto.reason})`, details: dto });
    return r;
  }
}
