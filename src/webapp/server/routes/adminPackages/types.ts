import type { AdminService } from '../../../../domain/services/AdminService.js';
import type {
  InventoryService,
  InventoryUnavailableReason,
} from '../../../../domain/services/InventoryService.js';
import type { PackageCategoryService } from '../../../../domain/services/PackageCategoryService.js';
import type { PackageOption, PricingService } from '../../../../domain/services/PricingService.js';
import type { RebeccaPanelRegistry } from '../../../../domain/services/RebeccaPanelRegistry.js';
import type { TranslationService } from '../../../../domain/services/TranslationService.js';
import type { UserService } from '../../../../domain/services/UserService.js';

export interface AdminPackageRoutesDeps {
  pricingService?: PricingService;
  packageCategoryService?: PackageCategoryService;
  translationService?: TranslationService;
  panelRegistry?: RebeccaPanelRegistry;
  inventoryService?: InventoryService;
  userService?: Pick<UserService, 'recordAdminAction'>;
  adminService?: Pick<AdminService, 'isAdmin'>;
}

export interface AdminPackageDto extends PackageOption {
  enabled: boolean;
  stockRemaining?: number | null;
  reservedCount?: number;
  soldCount?: number;
  maxPurchasesPerUser?: number | null;
  effectiveRemaining?: number | null;
  isOutOfStock?: boolean;
  outOfStockReason?: InventoryUnavailableReason | null;
}

export interface AdminCategoryDto {
  id: string;
  name: string;
  description: string | null;
  icon: string | null;
  displayOrder: number;
  enabled: boolean;
  linkedPackagesCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminTargetPanelDto {
  panelId: string;
  panelName: string;
  enabled: boolean;
  isDefault: boolean;
  defaultServiceId: number | null;
  isAvailableForCreate?: boolean;
  remainingCapacity?: number | null;
  unavailableReason?: InventoryUnavailableReason | null;
  services: Array<{
    serviceId: number;
    name: string;
    isDefault: boolean;
    enabled?: boolean;
    isAvailableForCreate?: boolean;
    remainingCapacity?: number | null;
    unavailableReason?: InventoryUnavailableReason | null;
  }>;
}

export interface PackagePoliciesDto {
  packageDisplayMode: 'specs' | 'name';
  lowTrafficThresholdGb: number;
  expiryWarningDays: number;
  refundWindowHours: number;
  showOutOfStockPackages: boolean;
  lowStockThreshold: number;
  currencyPriceRoundingStep: 100 | 1_000 | 10_000;
  currencyRateMaxAgeMinutes: number;
  nextPlansEnabled: boolean;
  addonExtraGbEnabled: boolean;
  addonExtraGbPricePerGb: number;
  addonExtraGbMin: number;
  addonExtraGbMax: number;
  addonExtraDaysEnabled: boolean;
  addonExtraDaysPricePerDay: number;
  addonExtraDaysMin: number;
  addonExtraDaysMax: number;
}

export interface CustomPricingSettingsDto {
  enabled: boolean;
  pricePerGb: number;
  pricePerDay: number;
  minGb: number;
  maxGb: number;
  defaultDays: number;
  target: { panelId: string; serviceId: number } | null;
  warnings: string[];
  stockRemaining?: number | null;
  reservedCount?: number;
  soldCount?: number;
  dailyCreateLimit?: number;
  todayCreatedCount?: number;
  available?: boolean;
  effectiveRemaining?: number | null;
  unavailableReason?: InventoryUnavailableReason | null;
}

export const MAX_LOW_TRAFFIC_THRESHOLD_GB = 100_000;
export const MAX_EXPIRY_WARNING_DAYS = 3_650;
export const MAX_REFUND_WINDOW_HOURS = 8_760;
export const MAX_LOW_STOCK_THRESHOLD = 1_000;
export const MAX_CATEGORY_NAME_LENGTH = 100;
export const MAX_CATEGORY_DESCRIPTION_LENGTH = 240;
export const MAX_CATEGORY_ICON_LENGTH = 32;
export const MAX_DISPLAY_ORDER = 1_000_000;

export class RouteValidationError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'RouteValidationError';
  }
}
