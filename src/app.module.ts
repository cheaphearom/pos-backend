// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
import { AuditInterceptor } from './audit/audited';
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuthModule } from './auth/auth.module';
import { BrownModule } from './brown/brown.module';
import { CategoriesModule } from './categories/categories.module';
import { AuthGuard } from './common/auth.guard';
import { ClientThrottlerGuard } from './common/throttler.guard';
import { chaosConfig, config } from './config';
import { ChaosModule } from './chaos/chaos.module';
import { AllExceptionsFilter } from './logging/all-exceptions.filter';
import { CustomersModule } from './customers/customers.module';
import { ApiRootController, HealthController } from './health.controller';
import { ApiKeysModule } from './integrations/api-keys.module';
import { InventoryModule } from './inventory/inventory.module';
import { PrismaModule } from './prisma/prisma.module';
import { ProductsModule } from './products/products.module';
import { PaymentsModule } from './payments/payments.module';
import { PromotionsModule } from './promotions/promotions.module';
import { DisplayModule } from './display/display.module';
import { PrintModule } from './print/print.module';
import { TillsModule } from './tills/tills.module';
import { PriceHistoryModule } from './prices/price-history.module';
import { PurchasingModule } from './purchasing/purchasing.module';
import { WalletModule } from './wallet/wallet.module';
import { CouponsModule } from './coupons/coupons.module';
import { VouchersModule } from './vouchers/vouchers.module';
import { LookupModule } from './lookup.controller';
import { MonitoringModule } from './monitoring/monitoring.module';
import { ModifiersModule } from './modifiers/modifiers.module';
import { KitchenModule } from './kitchen/kitchen.module';
import { RecipesModule } from './recipes/recipes.module';
import { ApiLogModule } from './api-log/api-log';
import { RedisModule, RedisThrottlerStorage } from './common/redis';
import { AuditModule } from './audit/audit.module';
import { MemberModule } from './member/member.module';
import { OnlineModule } from './online/online.module';
import { ProductionModule } from './production/production.module';
import { RegistersModule } from './registers/registers.module';
import { ReportsModule } from './reports/reports.module';
import { SalesModule } from './sales/sales.module';
import { ShiftsModule } from './shifts/shifts.module';
import { StoresModule } from './stores/stores.module';
import { PartnersModule } from './partners/partners.module';
import { SaleTypePricesModule } from './prices/sale-type-prices.module';
import { StoreGroupsModule } from './store-groups/store-groups.module';
import { PriceGroupsModule } from './price-groups/price-groups.module';
import { CustomerTypesModule } from './customer-types/customer-types.module';
import { ZonesModule } from './zones/zones.module';
import { PrintersModule } from './printers/printers.module';
import { UsersModule } from './users/users.module';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({
  imports: [
    PrismaModule,
    AuditModule,
    ApiLogModule,
    JwtModule.register({ global: true }),
    // Counts kept in Redis so every API copy shares one limit (see common/redis.ts)
    ThrottlerModule.forRoot({
      throttlers: [{ name: 'default', ttl: 60_000, limit: config.rateLimitPerMinute }],
      storage: new RedisThrottlerStorage(config.redisUrl),
    }),
    RedisModule,
    BullModule.forRoot({ connection: { url: config.redisUrl } }),
    WebhooksModule,
    AuthModule,
    UsersModule,
    StoresModule,
    StoreGroupsModule,
    PriceGroupsModule,
    ZonesModule,
    CustomerTypesModule,
    PrintersModule,
    PartnersModule,
    SaleTypePricesModule,
    BrownModule,
    CategoriesModule,
    ProductsModule,
    InventoryModule,
    CustomersModule,
    ShiftsModule,
    SalesModule,
    ReportsModule,
    ApiKeysModule,
    PurchasingModule,
    PromotionsModule,
    DisplayModule,
    PrintModule,
    TillsModule,
    PriceHistoryModule,
    PaymentsModule,
    WalletModule,
    CouponsModule,
    VouchersModule,
    LookupModule,
    ModifiersModule,
    KitchenModule,
    RecipesModule,
    OnlineModule,
    MemberModule,
    ProductionModule,
    RegistersModule,
    MonitoringModule,
    // Fault injection: only loaded when CHAOS_ENABLED=true (refused in production, see config.ts)
    ...(chaosConfig.enabled ? [ChaosModule] : []),
  ],
  controllers: [HealthController, ApiRootController],
  providers: [
    { provide: APP_GUARD, useClass: ClientThrottlerGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    // writes the audit log entries of controller methods marked with @Audit (audit/audited.ts)
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
  ],
})
export class AppModule {}
