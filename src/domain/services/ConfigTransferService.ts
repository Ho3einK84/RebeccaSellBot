import crypto from 'node:crypto';
import { and, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import {
  auditLogs,
  notificationDeliveries,
  purchaseCheckouts,
  purchaseIntents,
  refundIntents,
  userConfigs,
  users,
} from '../../infra/schema.js';
import { activeConfigCountSql, observedConfigLifecycle } from './ConfigLifecycle.js';
import type { RebeccaPanelRegistry } from './RebeccaPanelRegistry.js';
import { rebeccaGetUser, type RebeccaService } from './RebeccaService.js';
import {
  normalizeRebeccaPanelAccess,
  type NormalizedRebeccaPanelAccess,
} from './RebeccaPanelAccess.js';
import { verifyOrEstablishConfigIncarnation } from './ConfigIncarnation.js';
import { withConfigLock } from './ConfigLock.js';

export class ConfigTransferService {
  private readonly panels: NormalizedRebeccaPanelAccess;
  private readonly invalidationHooks: Array<(telegramId: number) => void> = [];

  constructor(panels: RebeccaPanelRegistry | RebeccaService) {
    this.panels = normalizeRebeccaPanelAccess(panels);
  }

  /** Register a callback invoked post-commit whenever a transfer alters user state. */
  registerInvalidationHook(hook: (telegramId: number) => void): void {
    this.invalidationHooks.push(hook);
  }

  private notifyInvalidation(telegramId: number): void {
    for (const hook of this.invalidationHooks) {
      try {
        hook(telegramId);
      } catch {
        // Non-fatal cache invalidation hook error
      }
    }
  }

  async transfer(params: {
    configId: string;
    fromTelegramId: number;
    toTelegramId: number;
    actorTelegramId: number;
    allowAdminOverride?: boolean;
  }): Promise<{ configUsername: string; fromTelegramId: number; toTelegramId: number }> {
    if (params.fromTelegramId === params.toTelegramId) throw new Error('TRANSFER_TO_SELF');
    const db = getDb();

    const [target] = await db
      .select({ telegramId: users.telegramId, isBanned: users.isBanned })
      .from(users)
      .where(eq(users.telegramId, params.toTelegramId))
      .limit(1);
    if (!target) throw new Error('TRANSFER_TARGET_NOT_FOUND');
    if (target.isBanned) throw new Error('TRANSFER_TARGET_BANNED');

    const [config] = await db
      .select()
      .from(userConfigs)
      .where(eq(userConfigs.id, params.configId))
      .limit(1);
    if (!config) throw new Error('CONFIG_NOT_FOUND');
    if (!params.allowAdminOverride && config.telegramId !== params.fromTelegramId) {
      throw new Error('CONFIG_NOT_OWNED');
    }
    if (config.telegramId === params.toTelegramId) {
      throw new Error('TRANSFER_TO_SELF');
    }

    return withConfigLock(config.panelId, config.configUsername, async (lease) => {
      // Re-read config inside lock so concurrent transfers/deletions/suspensions are observed.
      const [currentConfig] = await db
        .select()
        .from(userConfigs)
        .where(eq(userConfigs.id, params.configId))
        .limit(1);
      if (!currentConfig) throw new Error('CONFIG_NOT_FOUND');
      if (!params.allowAdminOverride && currentConfig.telegramId !== params.fromTelegramId) {
        throw new Error('CONFIG_NOT_OWNED');
      }
      if (currentConfig.telegramId === params.toTelegramId) {
        throw new Error('TRANSFER_TO_SELF');
      }

      // Never move a stale/deleted local shell. The panel remains the authority.
      const remote = await rebeccaGetUser(this.panels.getService(currentConfig.panelId), {
        username: currentConfig.configUsername,
        remoteUserId: currentConfig.remoteUserId,
      });
      if (remote.status === 'deleted') throw new Error('CONFIG_REMOTE_DELETED');
      await verifyOrEstablishConfigIncarnation(currentConfig, remote);

      if (!params.allowAdminOverride) {
        if (remote.status === 'expired') {
          throw new Error('CONFIG_EXPIRED_CANNOT_TRANSFER');
        }
        if (
          currentConfig.disabledReason === 'admin' ||
          currentConfig.disabledReason === 'void_receipt' ||
          (remote.status === 'disabled' && currentConfig.disabledReason !== 'user')
        ) {
          throw new Error('CONFIG_SUSPENDED_CANNOT_TRANSFER');
        }
      }

      lease.assertLeaseHeld();

      const observedAt = new Date();
      const transferResult = await db.transaction(async (tx) => {
        // Verify both sender and recipient exist and are unbanned inside the transaction.
        const participantRows = await tx
          .select({ telegramId: users.telegramId, isBanned: users.isBanned })
          .from(users)
          .where(inArray(users.telegramId, [currentConfig.telegramId, params.toTelegramId]));
        const senderRow = participantRows.find((u) => u.telegramId === currentConfig.telegramId);
        const recipientRow = participantRows.find((u) => u.telegramId === params.toTelegramId);
        if (!recipientRow) throw new Error('TRANSFER_TARGET_NOT_FOUND');
        if (recipientRow.isBanned) throw new Error('TRANSFER_TARGET_BANNED');
        if (!senderRow) throw new Error('TRANSFER_SENDER_NOT_FOUND');
        if (!params.allowAdminOverride && senderRow.isBanned) {
          throw new Error('TRANSFER_SENDER_BANNED');
        }

        // Block transfer while active financial operations reference this config.
        const [activePurchase] = await tx
          .select({ id: purchaseIntents.id })
          .from(purchaseIntents)
          .where(
            and(
              eq(purchaseIntents.panelId, currentConfig.panelId),
              eq(purchaseIntents.configUsername, currentConfig.configUsername),
              inArray(purchaseIntents.status, [
                'pending',
                'reconciliation_required',
                'needs_manual_review',
              ])
            )
          )
          .limit(1);
        if (activePurchase) throw new Error('CONFIG_TRANSFER_ACTIVE_OPERATION');

        const [activeRefund] = await tx
          .select({ id: refundIntents.id })
          .from(refundIntents)
          .where(
            and(
              eq(refundIntents.panelId, currentConfig.panelId),
              eq(refundIntents.configUsername, currentConfig.configUsername),
              inArray(refundIntents.status, ['pending', 'reconciliation_required'])
            )
          )
          .limit(1);
        if (activeRefund) throw new Error('CONFIG_TRANSFER_ACTIVE_OPERATION');

        const [activeCheckout] = await tx
          .select({ id: purchaseCheckouts.id })
          .from(purchaseCheckouts)
          .where(
            and(
              eq(purchaseCheckouts.configId, currentConfig.id),
              or(
                eq(purchaseCheckouts.status, 'processing'),
                and(
                  eq(purchaseCheckouts.status, 'pending'),
                  gt(purchaseCheckouts.expiresAt, observedAt)
                )
              )
            )
          )
          .limit(1);
        if (activeCheckout) throw new Error('CONFIG_TRANSFER_ACTIVE_OPERATION');

        // Conditional owner match makes a concurrent transfer lose safely.
        const [moved] = await tx
          .update(userConfigs)
          .set({
            telegramId: params.toTelegramId,
            userLabel: null,
            autoRenewEnabled: false,
            autoRenewPackageId: null,
            autoRenewPrice: null,
            ...observedConfigLifecycle(remote, observedAt, currentConfig),
            updatedAt: observedAt,
          })
          .where(
            and(
              eq(userConfigs.id, params.configId),
              eq(userConfigs.telegramId, currentConfig.telegramId)
            )
          )
          .returning({ configUsername: userConfigs.configUsername });
        if (!moved) throw new Error('TRANSFER_CONFLICT');

        const escapedUsername = moved.configUsername.replace(/[\\%_]/gu, '\\$&');
        await tx
          .delete(notificationDeliveries)
          .where(
            and(
              eq(notificationDeliveries.panelId, currentConfig.panelId),
              or(
                eq(notificationDeliveries.configUsername, moved.configUsername),
                sql`${notificationDeliveries.configUsername} LIKE ${`${escapedUsername}#%`} ESCAPE '\\'`
              )
            )
          );

        // Always update user rows in ascending telegramId order to prevent AB-BA deadlocks
        // with concurrent transfers, wallet P2P transfers, or referral bonus payouts.
        const orderedUserIds = [currentConfig.telegramId, params.toTelegramId].sort(
          (a, b) => a - b
        );
        for (const telegramId of orderedUserIds) {
          await tx
            .update(users)
            .set({
              activeSubscriptionCount: activeConfigCountSql(telegramId),
              updatedAt: observedAt,
            })
            .where(eq(users.telegramId, telegramId));
        }

        await tx.insert(auditLogs).values({
          id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId: params.actorTelegramId,
          action: 'subscription_transferred',
          entityType: 'user_config',
          entityId: params.configId,
          targetTelegramId: params.toTelegramId,
          metadata: JSON.stringify({
            configUsername: moved.configUsername,
            fromTelegramId: currentConfig.telegramId,
            toTelegramId: params.toTelegramId,
            autoRenewReset: currentConfig.autoRenewEnabled,
          }),
        });

        return {
          configUsername: moved.configUsername,
          fromTelegramId: currentConfig.telegramId,
          toTelegramId: params.toTelegramId,
        };
      });

      this.notifyInvalidation(transferResult.fromTelegramId);
      this.notifyInvalidation(transferResult.toTelegramId);
      return transferResult;
    });
  }
}
