import type { FastifyInstance } from 'fastify';
import { adminGuardWithCheck } from '../middleware/adminGuard.js';
import type { AdminPackageRoutesDeps } from './adminPackages/types.js';
import { registerAdminPackageCrudRoutes } from './adminPackages/packageRoutes.js';
import { registerAdminCategoryCrudRoutes } from './adminPackages/categoryRoutes.js';
import { registerAdminCustomPricingRoutes } from './adminPackages/customPricingRoutes.js';

export type {
  AdminCategoryDto,
  AdminPackageDto,
  AdminPackageRoutesDeps,
  AdminTargetPanelDto,
  CustomPricingSettingsDto,
  PackagePoliciesDto,
} from './adminPackages/types.js';

export function registerAdminPackageRoutes(
  app: FastifyInstance,
  deps: AdminPackageRoutesDeps
): void {
  app.register(async (adminScope) => {
    adminScope.addHook('preHandler', async (request, reply) => {
      await adminGuardWithCheck(
        request,
        reply,
        deps.adminService ? (id) => deps.adminService!.isAdmin(id) : undefined
      );
    });

    registerAdminPackageCrudRoutes(adminScope, deps);
    registerAdminCategoryCrudRoutes(adminScope, deps);
    registerAdminCustomPricingRoutes(adminScope, deps);
  });
}
