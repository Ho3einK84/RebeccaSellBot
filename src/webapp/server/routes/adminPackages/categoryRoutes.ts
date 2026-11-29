import type { FastifyInstance } from 'fastify';
import { parsePackageOptionsJson } from '../../../../domain/services/PricingService.js';
import {
  MAX_CATEGORY_DESCRIPTION_LENGTH,
  MAX_CATEGORY_ICON_LENGTH,
  MAX_CATEGORY_NAME_LENGTH,
  MAX_DISPLAY_ORDER,
  RouteValidationError,
  type AdminPackageRoutesDeps,
} from './types.js';
import {
  assertBodyRecord,
  buildCategoryDtos,
  handleRouteError,
  loadPackagesSnapshot,
  parseBooleanField,
  parseCategoryParamId,
  parseOptionalNullableText,
  parseReorderIds,
  parseSafeInt,
  parseStrictIdentifier,
  parseTrimmedString,
  recordAudit,
  requireCategoryService,
  requireTranslationService,
  saveSettingSingle,
  serializeCategory,
} from './shared.js';

export function registerAdminCategoryCrudRoutes(
  adminScope: FastifyInstance,
  deps: AdminPackageRoutesDeps
): void {
  adminScope.get<{ Querystring: { includeDisabled?: string } }>(
    '/api/admin/categories',
    async (request, reply) => {
      try {
        const ts = requireTranslationService(deps);
        const categoryService = requireCategoryService(deps);
        const includeDisabled = request.query.includeDisabled !== 'false';
        const snapshot = loadPackagesSnapshot(ts);
        const rows = await categoryService.listCategories(includeDisabled);
        const categories = buildCategoryDtos(rows, snapshot.packages);
        const uncategorizedPackagesCount = snapshot.packages.filter(
          (pkg) => !pkg.categoryId
        ).length;

        return reply.code(200).send({
          categories,
          uncategorizedPackagesCount,
          bounds: {
            maxNameLength: MAX_CATEGORY_NAME_LENGTH,
            maxDescriptionLength: MAX_CATEGORY_DESCRIPTION_LENGTH,
            maxIconLength: MAX_CATEGORY_ICON_LENGTH,
          },
        });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    }
  );

  adminScope.post('/api/admin/categories', async (request, reply) => {
    try {
      const ts = requireTranslationService(deps);
      const categoryService = requireCategoryService(deps);
      const body = assertBodyRecord(request.body);

      const explicitId =
        body.id !== undefined
          ? parseStrictIdentifier(body.id, 'INVALID_CATEGORY_ID', 'Category ID')
          : undefined;
      if (explicitId) {
        const duplicate = await categoryService.getCategoryById(explicitId);
        if (duplicate) {
          throw new RouteValidationError(
            409,
            'DUPLICATE_CATEGORY_ID',
            `Category ID "${explicitId}" already exists`
          );
        }
      }

      const name = parseTrimmedString(
        body.name,
        MAX_CATEGORY_NAME_LENGTH,
        'INVALID_CATEGORY_NAME',
        'Category name must be a non-empty string up to 100 characters'
      );
      const description = parseOptionalNullableText(
        body.description,
        MAX_CATEGORY_DESCRIPTION_LENGTH,
        'INVALID_CATEGORY_DESCRIPTION',
        'Category description must be 240 characters or fewer'
      );
      const icon = parseOptionalNullableText(
        body.icon,
        MAX_CATEGORY_ICON_LENGTH,
        'INVALID_CATEGORY_ICON',
        'Category icon must be 32 characters or fewer'
      );
      const displayOrder =
        body.displayOrder !== undefined
          ? parseSafeInt(
              body.displayOrder,
              0,
              MAX_DISPLAY_ORDER,
              'INVALID_DISPLAY_ORDER',
              `displayOrder must be an integer between 0 and ${MAX_DISPLAY_ORDER}`
            )
          : undefined;
      const enabled =
        body.enabled !== undefined
          ? parseBooleanField(body.enabled, 'INVALID_ENABLED_FLAG', 'enabled')
          : true;

      const created = await categoryService.createCategory({
        ...(explicitId ? { id: explicitId } : {}),
        name,
        ...(description ? { description } : {}),
        ...(icon ? { icon } : {}),
        ...(displayOrder !== undefined ? { displayOrder } : {}),
        enabled,
      });

      const snapshot = loadPackagesSnapshot(ts);
      const allCategories = buildCategoryDtos(
        await categoryService.listCategories(true),
        snapshot.packages
      );
      const dto =
        allCategories.find((c) => c.id === created.id) ??
        serializeCategory(created, snapshot.packages);

      await recordAudit(
        deps,
        request.userSession!.telegramId,
        'admin_create_category',
        'package_category',
        created.id,
        { name: created.name }
      );

      return reply.code(201).send({ category: dto, categories: allCategories });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  adminScope.post('/api/admin/categories/reorder', async (request, reply) => {
    try {
      const ts = requireTranslationService(deps);
      const categoryService = requireCategoryService(deps);
      const body = assertBodyRecord(request.body);
      const existing = await categoryService.listCategories(true);
      const orderedIds = parseReorderIds(
        body.orderedIds,
        existing.map((cat) => cat.id)
      );

      await categoryService.reorderCategories(orderedIds);
      const snapshot = loadPackagesSnapshot(ts);
      const categories = buildCategoryDtos(
        await categoryService.listCategories(true),
        snapshot.packages
      );

      await recordAudit(
        deps,
        request.userSession!.telegramId,
        'admin_reorder_categories',
        'package_category',
        'order',
        { orderedIds }
      );

      return reply.code(200).send({ categories });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  adminScope.patch<{ Params: { id: string } }>(
    '/api/admin/categories/:id',
    async (request, reply) => {
      try {
        const ts = requireTranslationService(deps);
        const categoryService = requireCategoryService(deps);
        const catId = parseCategoryParamId(request.params.id);
        const existing = await categoryService.getCategoryById(catId);
        if (!existing) {
          throw new RouteValidationError(404, 'CATEGORY_NOT_FOUND', 'Category not found');
        }

        const body = assertBodyRecord(request.body);
        const hasKnownField =
          'name' in body ||
          'description' in body ||
          'icon' in body ||
          'displayOrder' in body ||
          'enabled' in body;
        if (!hasKnownField) {
          throw new RouteValidationError(
            400,
            'EMPTY_UPDATE',
            'Provide at least one category field to update'
          );
        }

        const updates: {
          name?: string;
          description?: string;
          icon?: string;
          displayOrder?: number;
          enabled?: boolean;
        } = {};

        if ('name' in body && body.name !== undefined) {
          updates.name = parseTrimmedString(
            body.name,
            MAX_CATEGORY_NAME_LENGTH,
            'INVALID_CATEGORY_NAME',
            'Category name must be a non-empty string up to 100 characters'
          );
        }
        if ('description' in body && body.description !== undefined) {
          updates.description =
            parseOptionalNullableText(
              body.description,
              MAX_CATEGORY_DESCRIPTION_LENGTH,
              'INVALID_CATEGORY_DESCRIPTION',
              'Category description must be 240 characters or fewer'
            ) ?? '';
        }
        if ('icon' in body && body.icon !== undefined) {
          updates.icon =
            parseOptionalNullableText(
              body.icon,
              MAX_CATEGORY_ICON_LENGTH,
              'INVALID_CATEGORY_ICON',
              'Category icon must be 32 characters or fewer'
            ) ?? '';
        }
        if ('displayOrder' in body && body.displayOrder !== undefined) {
          updates.displayOrder = parseSafeInt(
            body.displayOrder,
            0,
            MAX_DISPLAY_ORDER,
            'INVALID_DISPLAY_ORDER',
            `displayOrder must be an integer between 0 and ${MAX_DISPLAY_ORDER}`
          );
        }
        if ('enabled' in body && body.enabled !== undefined) {
          updates.enabled = parseBooleanField(body.enabled, 'INVALID_ENABLED_FLAG', 'enabled');
        }

        const updated = await categoryService.updateCategory(catId, updates);
        if (!updated) {
          throw new RouteValidationError(404, 'CATEGORY_NOT_FOUND', 'Category not found');
        }

        const snapshot = loadPackagesSnapshot(ts);
        const allCategories = buildCategoryDtos(
          await categoryService.listCategories(true),
          snapshot.packages
        );
        const dto =
          allCategories.find((c) => c.id === updated.id) ??
          serializeCategory(updated, snapshot.packages);

        await recordAudit(
          deps,
          request.userSession!.telegramId,
          'admin_update_category',
          'package_category',
          catId,
          { updatedFields: Object.keys(updates) }
        );

        return reply.code(200).send({ category: dto, categories: allCategories });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    }
  );

  adminScope.post<{ Params: { id: string } }>(
    '/api/admin/categories/:id/toggle',
    async (request, reply) => {
      try {
        const ts = requireTranslationService(deps);
        const categoryService = requireCategoryService(deps);
        const catId = parseCategoryParamId(request.params.id);
        const existing = await categoryService.getCategoryById(catId);
        if (!existing) {
          throw new RouteValidationError(404, 'CATEGORY_NOT_FOUND', 'Category not found');
        }

        let nextEnabled = !existing.enabled;
        if (request.body !== undefined) {
          const body = assertBodyRecord(request.body);
          if ('enabled' in body && body.enabled !== undefined) {
            nextEnabled = parseBooleanField(body.enabled, 'INVALID_ENABLED_FLAG', 'enabled');
          }
        }

        const updated = await categoryService.updateCategory(catId, { enabled: nextEnabled });
        if (!updated) {
          throw new RouteValidationError(404, 'CATEGORY_NOT_FOUND', 'Category not found');
        }

        const snapshot = loadPackagesSnapshot(ts);
        const allCategories = buildCategoryDtos(
          await categoryService.listCategories(true),
          snapshot.packages
        );
        const dto =
          allCategories.find((c) => c.id === updated.id) ??
          serializeCategory(updated, snapshot.packages);

        await recordAudit(
          deps,
          request.userSession!.telegramId,
          'admin_toggle_category',
          'package_category',
          catId,
          { enabled: nextEnabled }
        );

        return reply.code(200).send({ category: dto, categories: allCategories });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    }
  );

  adminScope.delete<{ Params: { id: string } }>(
    '/api/admin/categories/:id',
    async (request, reply) => {
      try {
        const ts = requireTranslationService(deps);
        const categoryService = requireCategoryService(deps);
        const catId = parseCategoryParamId(request.params.id);
        const existing = await categoryService.getCategoryById(catId);
        if (!existing) {
          throw new RouteValidationError(404, 'CATEGORY_NOT_FOUND', 'Category not found');
        }

        const beforePackages = parsePackageOptionsJson(ts.getSetting('packages_json')) ?? [];
        const linkedCountBefore = beforePackages.filter((pkg) => pkg.categoryId === catId).length;

        const deleted = await categoryService.deleteCategory(catId);
        if (!deleted) {
          throw new RouteValidationError(404, 'CATEGORY_NOT_FOUND', 'Category not found');
        }

        // Fallback safety in case a mock categoryService only deleted the category row
        const afterPackages = parsePackageOptionsJson(ts.getSetting('packages_json'));
        if (afterPackages && afterPackages.some((pkg) => pkg.categoryId === catId)) {
          const unlinked = afterPackages.map((pkg) => {
            if (pkg.categoryId !== catId) return pkg;
            const copy = { ...pkg };
            delete copy.categoryId;
            return copy;
          });
          await saveSettingSingle(ts, 'packages_json', JSON.stringify(unlinked));
        }

        const snapshotAfter = loadPackagesSnapshot(ts);
        const categories = buildCategoryDtos(
          await categoryService.listCategories(true),
          snapshotAfter.packages
        );

        await recordAudit(
          deps,
          request.userSession!.telegramId,
          'admin_delete_category',
          'package_category',
          catId,
          { name: existing.name, unlinkedPackagesCount: linkedCountBefore }
        );

        return reply.code(200).send({
          deletedId: catId,
          unlinkedPackagesCount: linkedCountBefore,
          categories,
        });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    }
  );

  // =========================================================================
  // Custom Pricing / Tariffs, Tiers, Overrides & Simulator
  // =========================================================================
}
