import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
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
import { AccountingModule } from './modules/accounting/accounting.module';
import { PurchasingModule } from './modules/purchasing/purchasing.module';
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
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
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
    AccountingModule,
    PurchasingModule,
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
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
