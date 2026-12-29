/**
 * Stateless admin settings routes (`adm:cfg:*`, `adm:bc:*`).
 * Implementations live in focused modules under ./settings/.
 */
import { registerGeneralAndSecurityRoutes } from './settings/generalAndSecurityRoutes.js';
import { registerPaymentSettingsRoutes } from './settings/paymentSettingsRoutes.js';
import { registerBankCardsRoutes } from './settings/bankCardsRoutes.js';
import { registerServiceNamingRoutes } from './settings/serviceNamingRoutes.js';
import { registerWebAppAndBackupRoutes } from './settings/webAppAndBackupRoutes.js';
import { registerReportGroupRoutes } from './settings/reportGroupRoutes.js';
import { registerTutorialAdminRoutes } from './settings/tutorialAdminRoutes.js';
import { registerAuditLogRoutes } from './settings/auditLogRoutes.js';

export {
  renderAdminsAndSupportScreen,
  renderGeneralSettingsScreen,
  renderRegistrationSettingsScreen,
} from './settings/generalAndSecurityRoutes.js';
export { renderPaymentSettingsScreen } from './settings/paymentSettingsRoutes.js';
export {
  renderBankCardDetailScreen,
  renderBankCardsListScreen,
} from './settings/bankCardsRoutes.js';
export { renderServiceRulesScreen } from './settings/serviceNamingRoutes.js';
export { renderBackupScreen, renderWebAppScreen } from './settings/webAppAndBackupRoutes.js';
export {
  renderReportGroupScreen,
  renderReportGroupTopicsScreen,
} from './settings/reportGroupRoutes.js';
export {
  renderTutorialAdminScreen,
  renderTutorialOsAppsScreen,
} from './settings/tutorialAdminRoutes.js';
export { renderGlobalAuditLogScreen } from './settings/auditLogRoutes.js';

export function registerAdminSettingsRoutes(): void {
  registerGeneralAndSecurityRoutes();
  registerPaymentSettingsRoutes();
  registerBankCardsRoutes();
  registerServiceNamingRoutes();
  registerWebAppAndBackupRoutes();
  registerReportGroupRoutes();
  registerTutorialAdminRoutes();
  registerAuditLogRoutes();
}
