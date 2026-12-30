import type { Api } from 'grammy';
import type { AdminService } from '../../../../domain/services/AdminService.js';
import type { BackupService } from '../../../../domain/services/BackupService.js';
import type { CatalogDiscountService } from '../../../../domain/services/CatalogDiscountService.js';
import type { ConfigService } from '../../../../domain/services/ConfigService.js';
import type { ConfigTransferService } from '../../../../domain/services/ConfigTransferService.js';
import type { InventoryService } from '../../../../domain/services/InventoryService.js';
import type { PaymentService } from '../../../../domain/services/PaymentService.js';
import { PendingUsernameGrantService } from '../../../../domain/services/PendingUsernameGrantService.js';
import type { PricingService } from '../../../../domain/services/PricingService.js';
import type { PurchaseCheckoutService } from '../../../../domain/services/PurchaseCheckoutService.js';
import type { PurchaseGiftService } from '../../../../domain/services/PurchaseGiftService.js';
import type { RebeccaPanelRegistry } from '../../../../domain/services/RebeccaPanelRegistry.js';
import type { ReferralFraudService } from '../../../../domain/services/ReferralFraudService.js';
import type { ReportGroupService } from '../../../../domain/services/ReportGroupService.js';
import type { TutorialService } from '../../../../domain/services/TutorialService.js';
import type { TranslationService } from '../../../../domain/services/TranslationService.js';
import type { UserGroupService } from '../../../../domain/services/UserGroupService.js';
import type { UserService } from '../../../../domain/services/UserService.js';
import type { AdminBalanceOperation } from '../../../../domain/services/WalletContracts.js';
import type { WalletService } from '../../../../domain/services/WalletService.js';

export interface ReceiptActionBody {
  action: 'approve' | 'reject' | 'void';
  reason?: string;
  disablePurchasedConfigs?: boolean;
}

export interface AdjustBalanceBody {
  operation: AdminBalanceOperation;
  amount: number;
  reason: string;
}

export interface AdminRoutesServices {
  walletService: WalletService;
  userService: UserService;
  configService?: ConfigService;
  configTransferService?: ConfigTransferService;
  pricingService?: PricingService;
  paymentService?: PaymentService;
  panelRegistry: RebeccaPanelRegistry;
  inventoryService?: InventoryService;
  catalogDiscountService?: CatalogDiscountService;
  purchaseCheckoutService?: PurchaseCheckoutService;
  botToken?: string;
  adminService?: Pick<AdminService, 'isAdmin'> & { adminIds?: number[] };
  adminIds?: number[];
  botApi?: Api;
  translationService?: TranslationService;
  userGroupService?: UserGroupService;
  pendingUsernameGrantService?: PendingUsernameGrantService;
  purchaseGiftService?: PurchaseGiftService;
  referralFraudService?: ReferralFraudService;
  reportGroupService?: ReportGroupService;
  backupService?: BackupService;
  tutorialService?: TutorialService;
  timezone?: string;
}

export function resolvePendingGrantService(
  services: AdminRoutesServices
): PendingUsernameGrantService {
  return (
    services.pendingUsernameGrantService ?? new PendingUsernameGrantService(services.panelRegistry)
  );
}

/**
 * Clamp a raw querystring integer into [1, max]. Rejects NaN, negatives,
 * and huge values that previously caused Drizzle errors / full scans.
 */
export function clampPositiveInt(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  const truncated = Math.trunc(parsed);
  if (!Number.isSafeInteger(truncated) || truncated < 1) return fallback;
  return Math.min(truncated, max);
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('PANEL_HEALTH_TIMEOUT')), timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}
