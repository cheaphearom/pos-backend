// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { Body, Controller, Get, Module, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { AuditService } from '../audit/audit.module';
import { CurrentPrincipal, Permission, Roles } from '../common/decorators';
import { Principal } from '../common/principal';
import { BrownMenuSyncDto, BrownStoresDto, BrownStoresSyncDto } from './brown.dto';
import { BrownStoresService } from './brown-stores';
import { StoresModule } from '../stores/stores.module';
import { BrownService } from './brown.service';
import { BrownOrdersController, BrownOrdersService } from './brown-orders';
import { BrownMembersController, BrownMembersService } from './brown-members';
import { BrownMemberLinksController, MemberLinksController, MemberLinksService } from './brown-member-links';
import { SalesModule } from '../sales/sales.module';
import { BrownCheckoutsController, BrownCheckoutsService } from './brown-checkouts';

@ApiTags('Stores')
@ApiBearerAuth()
@Controller('stores')
export class BrownController {
  constructor(
    private readonly brown: BrownService,
    private readonly audit: AuditService,
    private readonly brownStores: BrownStoresService,
  ) {}

  /** BROWN store list compared with the POS stores: new, changed, same, or a problem. Changes nothing. */
  @Roles(Role.SUPER_ADMIN) @Permission('integrations')
  @Post('brown-stores/preview')
  previewStores(@Body() dto: BrownStoresDto) {
    return this.brownStores.preview(dto);
  }

  /** Create / update the ticked BROWN outlets as POS stores (idoutlet = BROWN id, bc_outlet_no = code). */
  @Roles(Role.SUPER_ADMIN) @Permission('integrations')
  @Post('brown-stores/sync')
  async syncStores(@CurrentPrincipal() p: Principal, @Body() dto: BrownStoresSyncDto) {
    const { ids, ...source } = dto;
    const r = await this.brownStores.sync(source, ids);
    this.audit.add(p, {
      action: 'BROWN_STORES_SYNCED', entityType: 'store', entityId: 'all',
      summary: `BROWN stores synced: ${r.created.length} new, ${r.updated.length} updated, ${r.skipped.length} skipped`,
      details: { ...r, source: dto.response ? 'pasted' : 'api', ...(!dto.response && { apiUrl: dto.apiUrl || 'default' }) },
    });
    return r;
  }

  /** The default BROWN store list API address (shown in the Sync stores dialog). */
  @Roles(Role.SUPER_ADMIN) @Permission('integrations')
  @Get('brown-sync/settings')
  settings() {
    return this.brown.settings();
  }
}

/** Products from a pasted BROWN menu response, with its prices saved in one price group */
@ApiTags('Products')
@ApiBearerAuth()
@Controller('products')
export class BrownMenuController {
  constructor(
    private readonly brown: BrownService,
    private readonly audit: AuditService,
  ) {}

  /** What the sync would change: new and updated products, price changes in the price group, its stores. Saves nothing. */
  @Roles(Role.SUPER_ADMIN) @Permission('integrations')
  @Post('brown-sync/preview')
  preview(@Body() dto: BrownMenuSyncDto) {
    return this.brown.preview(dto);
  }

  /** Creates / updates the products and saves their BROWN prices in the chosen price group. */
  @Roles(Role.SUPER_ADMIN) @Permission('integrations')
  @Post('brown-sync')
  async sync(@CurrentPrincipal() p: Principal, @Body() dto: BrownMenuSyncDto) {
    const r = await this.brown.sync(dto);
    const { newProducts: _n, priceChanges: _c, ...summary } = r;
    this.audit.add(p, {
      action: 'BROWN_MENU_SYNCED', entityType: 'price_group', entityId: r.priceGroup.code,
      summary: `BROWN menu synced into ${r.priceGroup.code}: ${r.items} items (${r.productsCreated} new, ${r.productsUpdated} updated, ${r.pricesChanged} prices changed)`,
      details: { ...summary, stores: r.stores.map((s) => s.code) },
    });
    return r;
  }
}

@Module({ imports: [SalesModule, StoresModule], controllers: [BrownController, BrownMenuController, BrownCheckoutsController, BrownOrdersController, BrownMembersController, BrownMemberLinksController, MemberLinksController], providers: [BrownService, BrownCheckoutsService, BrownOrdersService, BrownStoresService, BrownMembersService, MemberLinksService] })
export class BrownModule {}
