// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { Audit, fieldsOf, safeBody } from '../audit/audited';
import { AuditService } from '../audit/audit.module';
import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentPrincipal, Roles, Scopes } from '../common/decorators';
import { Principal } from '../common/principal';
import { AdjustStockDto, CreateTransferDto, InventoryQueryDto, MovementQueryDto, TransferQueryDto, UpdateInventoryDto } from './inventory.dto';
import { InventoryService } from './inventory.service';

import { metaOf, PriceHistoryService } from '../prices/price-history.module';

@ApiTags('Inventory')
@ApiBearerAuth()
@ApiSecurity('api-key')
@Controller('inventory')
export class InventoryController {
  constructor(
    private readonly inventory: InventoryService,
    private readonly audit: AuditService,
    private readonly history: PriceHistoryService,
  ) {}

  /** Stock levels of a store. Use lowStock=true for the reorder list. */
  @Scopes('inventory:read')
  @Get()
  list(@CurrentPrincipal() p: Principal, @Query() q: InventoryQueryDto) {
    return this.inventory.list(p, q);
  }

  /** Stock history (every in/out). */
  @Scopes('inventory:read')
  @Get('movements')
  movements(@CurrentPrincipal() p: Principal, @Query() q: MovementQueryDto) {
    return this.inventory.movements(p, q);
  }

  /** Receive goods from a supplier or correct stock counts. */
  @Roles(Role.STORE_MANAGER)
  @Scopes('inventory:write')
  @Post('adjustments')
  async adjust(@CurrentPrincipal() p: Principal, @Body() dto: AdjustStockDto) {
    const r = await this.inventory.adjust(p, dto);
    this.audit.add(p, {
      action: dto.type === 'PURCHASE' ? 'STOCK_RECEIVED' : 'STOCK_ADJUSTED', storeId: dto.storeId, entityType: 'stock', entityId: dto.reference ?? null,
      summary: `${dto.type === 'PURCHASE' ? 'Stock received' : 'Stock adjusted'}: ${dto.items.length} item(s)${dto.note ? ` (${dto.note})` : ''}`, details: dto,
    });
    return r;
  }

  /** Set reorder level and store-specific price. */
  @Roles(Role.STORE_MANAGER)
  @Scopes('inventory:write')
  @Put(':storeId/:productId')
  @Audit('STORE_PRODUCT_CHANGED', ({ params, body, before }) => ({
    entityType: 'product', entityId: before?.sku ?? params.productId, storeId: params.storeId,
    summary: `${before?.name ?? 'Product'} in this store: ${Object.entries(safeBody(body) ?? {}).map(([k, v]) => `${k} ${v === null ? '—' : v}`).join(', ')}`,
    details: safeBody(body),
  }), (db, c) => db.product.findUnique({ where: { id: c.params.productId }, select: { name: true, sku: true } }))
  update(
    @CurrentPrincipal() p: Principal,
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('productId', ParseUUIDPipe) productId: string,
    @Body() dto: UpdateInventoryDto,
  ) {
    if (dto.priceOverride !== undefined && dto.priceOverride !== null) throw new BadRequestException('Prices are set per store group (Admin → Store groups), not per store');
    // its price, or whether the store sells it, can change what customers pay there
    if (dto.priceOverride === undefined && dto.isListed === undefined) return this.inventory.update(p, storeId, productId, dto);
    return this.history.track([productId], metaOf(p, 'STORE_PRICE'), () => this.inventory.update(p, storeId, productId, dto));
  }
}

@ApiTags('Inventory')
@ApiBearerAuth()
@ApiSecurity('api-key')
@Controller('transfers')
export class TransfersController {
  constructor(private readonly inventory: InventoryService) {}

  @Scopes('inventory:read')
  @Get()
  list(@CurrentPrincipal() p: Principal, @Query() q: TransferQueryDto) {
    return this.inventory.listTransfers(p, q);
  }

  @Scopes('inventory:read')
  @Get(':id')
  get(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    return this.inventory.getTransfer(p, id);
  }

  /** Send stock to another store. Stock leaves the source store now. */
  @Roles(Role.STORE_MANAGER)
  @Scopes('inventory:write')
  @Post()
  @Audit('TRANSFER_CREATED', ({ result: r, body }) => ({ entityType: 'transfer', entityId: r?.transferNo, storeId: r?.fromStoreId ?? body?.fromStoreId, summary: `Transfer ${r?.transferNo} sent: ${(body?.items ?? []).length} product(s)`, details: safeBody(body) }))
  create(@CurrentPrincipal() p: Principal, @Body() dto: CreateTransferDto) {
    return this.inventory.createTransfer(p, dto);
  }

  /** Destination store confirms the goods arrived. */
  @Roles(Role.STORE_MANAGER)
  @Scopes('inventory:write')
  @Post(':id/receive')
  @Audit('TRANSFER_RECEIVED', ({ result: r }) => ({ entityType: 'transfer', entityId: r?.transferNo, storeId: r?.toStoreId, summary: `Transfer ${r?.transferNo} received` }))
  receive(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    return this.inventory.receiveTransfer(p, id);
  }

  /** Cancel an in-transit transfer; stock returns to the source store. */
  @Roles(Role.STORE_MANAGER)
  @Scopes('inventory:write')
  @Post(':id/cancel')
  @Audit('TRANSFER_CANCELLED', ({ result: r }) => ({ entityType: 'transfer', entityId: r?.transferNo, storeId: r?.fromStoreId, summary: `Transfer ${r?.transferNo} cancelled` }))
  cancel(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    return this.inventory.cancelTransfer(p, id);
  }
}
