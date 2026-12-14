import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { DatabaseModule } from './database/database.module';
import { AuthModule } from './auth/auth.module';
import { SecurityIntegrationModule } from './integrations/security/security-integration.module';
import { OrganizationModule } from './modules/organization/organization.module';
import { WarehousesModule } from './modules/inventory/warehouses/warehouses.module';
import { WarehouseSupplyLinksModule } from './modules/inventory/warehouse-supply-links/warehouse-supply-links.module';
import { SecurityAccessModule } from './modules/security-access/security-access.module';
import { UomModule } from './modules/uom/uom.module';
import { InventoryItemsModule } from './modules/inventory/items/inventory-items.module';
import { StockMovementsModule } from './modules/inventory/stock-movements/stock-movements.module';
import { InventoryBatchesModule } from './modules/inventory/batches/inventory-batches.module';
import { InventorySettingsModule } from './modules/inventory/settings/inventory-settings.module';
import { InventoryLocationsModule } from './modules/inventory/locations/locations.module';
import { InventoryStockCountsModule } from './modules/inventory/stock-counts/stock-counts.module';
import { InventoryReorderModule } from './modules/inventory/reorder/reorder.module';
import { InventoryVouchersModule } from './modules/inventory/vouchers/vouchers.module';
import { InventoryWaveModule } from './modules/inventory/inventory-wave/inventory-wave.module';
import { AccountingModule } from './modules/accounting/accounting.module';
import { TaxReturnOutputModule } from './modules/accounting/tax-engine/tax-return-output.module';
import { PurchasingModule } from './modules/purchasing/purchasing.module';
import { CrmModule } from './modules/crm/crm.module';
import { PosModule } from './modules/pos/pos.module';
import { TransfersModule } from './modules/transfers/transfers.module';
import { PositionsModule } from './modules/hr/positions/positions.module';
import { EmployeesModule } from './modules/hr/employees/employees.module';
import { HrDocumentsModule } from './modules/hr/documents/documents.module';
import { HrContractsModule } from './modules/hr/contracts/contracts.module';
import { AttendanceModule } from './modules/attendance/attendance.module';
import { HrPayrollModule } from './modules/hr/payroll/payroll.module';
import { HrAdvancesModule } from './modules/hr/advances/advances.module';
import { HrShiftSwapsModule } from './modules/hr/shift-swaps/shift-swaps.module';
import { HrPerformanceModule } from './modules/hr/performance/performance.module';
import { MenuModule } from './modules/menu/menu.module';
import { RecipesModule } from './modules/recipes/recipes.module';
import { TaxModule } from './modules/tax/tax.module';
import { DeliveryModule } from './modules/delivery/delivery.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { ApprovalsModule } from './modules/approvals/approvals.module';
import { LoyaltyModule } from './modules/loyalty/loyalty.module';
import { PromotionsModule } from './modules/promotions/promotions.module';
import { SalesModule } from './modules/sales/sales.module';
import { MarketingModule } from './modules/marketing/marketing.module';
import { EinvoicingModule } from './modules/einvoicing/einvoicing.module';
import { QrModule } from './modules/pos/qr/qr.module';
import { SystemToolsModule } from './modules/system-tools/system-tools.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { GuidesModule } from './modules/guides/guides.module';
import { ReportsRegistryModule } from './modules/reports-registry/reports-registry.module';
import { BankingModule } from './modules/banking/banking.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { QualityModule } from './modules/quality/quality.module';
import { ReceiptsModule } from './modules/receipts/receipts.module';
import { FranchiseModule } from './modules/franchise/franchise.module';
import { GeoModule } from './modules/geo/geo.module';
import { DirectChannelsModule } from './modules/direct-channels/direct-channels.module';
import { MapModule } from './modules/map/map.module';
import { PlanningModule } from './modules/planning/planning.module';
import { KdsModule } from './modules/kds/kds.module';
import { GlueCoreModule } from './modules/glue/glue-core.module';
import { GlueModule } from './modules/glue/glue.module';
import { InventoryHubModule } from './modules/inventory/inventory-hub/inventory-hub.module';
import { GeoMarketingModule } from './modules/geo-marketing/geo-marketing.module';
import { RatingsModule } from './modules/ratings/ratings.module';
import { ReportsExtraModule } from './modules/accounting/reports-extra/reports-extra.module';
import { DocumentNumberingModule } from './modules/document-numbering/document-numbering.module';
import { CentralActivationModule } from './modules/central-activation/central-activation.module';
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    /*
     * Rate limit per client IP. Default 1200 requests / minute (POS and
     * KDS screens poll a lot). Login-type routes use a much stricter
     * @Throttle. Tune with THROTTLE_LIMIT / THROTTLE_TTL_MS in .env.
     */
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => [
        {
          name: 'default',
          ttl: Number(config.get('THROTTLE_TTL_MS') ?? 60000),
          limit: Number(config.get('THROTTLE_LIMIT') ?? 1200),
        },
      ],
    }),
    DatabaseModule,
    AuthModule,
    SecurityIntegrationModule,
    OrganizationModule,
    WarehousesModule,
    WarehouseSupplyLinksModule,
    SecurityAccessModule,
    UomModule,
    InventoryItemsModule,
    StockMovementsModule,
    InventoryBatchesModule,
    InventorySettingsModule,
    InventoryLocationsModule,
    InventoryStockCountsModule,
    InventoryReorderModule,
    InventoryVouchersModule,
    InventoryWaveModule,
    AccountingModule,
    TaxReturnOutputModule,
    ReceiptsModule,
    FranchiseModule,
    PurchasingModule,
    CrmModule,
    PosModule,
    TransfersModule,
    PositionsModule,
    EmployeesModule,
    HrDocumentsModule,
    HrContractsModule,
    AttendanceModule,
    HrPayrollModule,
    HrAdvancesModule,
    HrShiftSwapsModule,
    HrPerformanceModule,
    MenuModule,
    RecipesModule,
    TaxModule,
    DeliveryModule,
    NotificationsModule,
    ApprovalsModule,
    LoyaltyModule,
    PromotionsModule,
    SalesModule,
    MarketingModule,
    EinvoicingModule,
    QrModule,
    SystemToolsModule,
    DashboardModule,
    GuidesModule,
    ReportsRegistryModule,
    BankingModule,
    QualityModule,
    GeoModule,
    DirectChannelsModule,
    MapModule,
    PlanningModule,
    KdsModule,
    GlueCoreModule,
    GlueModule,
    InventoryHubModule,
    PaymentsModule,
    GeoMarketingModule,
    RatingsModule,
    ReportsExtraModule,
    DocumentNumberingModule,
    CentralActivationModule,
  ],
  controllers: [AppController],
  providers: [AppService, { provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
