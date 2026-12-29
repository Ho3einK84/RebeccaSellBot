import type { FastifyInstance } from 'fastify';
import { adminGuardWithCheck } from '../middleware/adminGuard.js';
import type { AdminRoutesServices } from './admin/shared.js';
import { registerAdminOverviewRoutes } from './admin/overviewRoutes.js';
import { registerAdminReceiptManagementRoutes } from './admin/receiptManagementRoutes.js';
import { registerAdminUserManagementRoutes } from './admin/userManagementRoutes.js';
import { registerAdminPanelManagementRoutes } from './admin/panelManagementRoutes.js';
import { registerAdminAuditLogRoutes } from './admin/auditLogRoutes.js';
import { registerAdminPurchaseGiftAndFraudRoutes } from './admin/purchaseGiftRoutes.js';
import { registerAdminReportGroupAndTutorialRoutes } from './admin/reportGroupAndTutorialRoutes.js';
import { registerAdminBotTextsRoutes } from './admin/botTextsRoutes.js';

export type { AdminRoutesServices };

export function registerAdminRoutes(app: FastifyInstance, services: AdminRoutesServices): void {
  app.register(async (adminScope) => {
    // Re-validate the admin registry on every request: a JWT signed before
    // an admin was removed must stop working immediately, not after 12h.
    adminScope.addHook('preHandler', (request, reply) =>
      adminGuardWithCheck(
        request,
        reply,
        services.adminService ? (id) => services.adminService!.isAdmin(id) : undefined
      )
    );

    registerAdminOverviewRoutes(adminScope, services);
    registerAdminReceiptManagementRoutes(adminScope, services);
    registerAdminUserManagementRoutes(adminScope, services);
    registerAdminPanelManagementRoutes(adminScope, services);
    registerAdminAuditLogRoutes(adminScope, services);
    registerAdminPurchaseGiftAndFraudRoutes(adminScope, services);
    registerAdminReportGroupAndTutorialRoutes(adminScope, services);
    registerAdminBotTextsRoutes(adminScope, services);
  });
}
