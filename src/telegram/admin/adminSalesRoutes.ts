/**
 * Stateless admin sales routes (`adm:cv`, `adm:trl`, `adm:grw`, `adm:pkg`, `adm:cat`, `adm:dsc`).
 * Implementations live in focused modules under ./sales/.
 */
import { registerSalesSettingInputHandler } from './sales/shared.js';
import { registerCustomVolumeAndTrialRoutes } from './sales/customVolumeAndTrialRoutes.js';
import { registerAddonSalesRoutes } from './sales/addonsRoutes.js';
import { registerGrowthRoutes } from './sales/growthRoutes.js';
import { registerPackageSalesRoutes } from './sales/packageRoutes.js';
import { registerCategorySalesRoutes } from './sales/categoryRoutes.js';
import { registerDiscountSalesRoutes } from './sales/discountRoutes.js';
import { registerPurchaseGiftsRoutes } from './sales/purchaseGiftsRoutes.js';

export { renderCustomVolumeScreen, renderTrialScreen } from './sales/customVolumeAndTrialRoutes.js';
export { renderAddonsScreen } from './sales/addonsRoutes.js';
export {
  renderGrowthScreen,
  renderLuckyWheelScreen,
  renderReferralFraudQueueScreen,
} from './sales/growthRoutes.js';
export { renderPackageDetailScreen, renderPackagesListScreen } from './sales/packageRoutes.js';
export { renderCategoriesListScreen, renderCategoryDetailScreen } from './sales/categoryRoutes.js';
export { renderDiscountDetailScreen, renderDiscountsListScreen } from './sales/discountRoutes.js';
export {
  renderPurchaseGiftDetailScreen,
  renderPurchaseGiftsListScreen,
} from './sales/purchaseGiftsRoutes.js';

export function registerAdminSalesRoutes(): void {
  registerSalesSettingInputHandler();
  registerCustomVolumeAndTrialRoutes();
  registerAddonSalesRoutes();
  registerGrowthRoutes();
  registerPackageSalesRoutes();
  registerCategorySalesRoutes();
  registerDiscountSalesRoutes();
  registerPurchaseGiftsRoutes();
}
