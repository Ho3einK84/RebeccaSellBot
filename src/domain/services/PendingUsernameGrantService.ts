import crypto from 'node:crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import {
  auditLogs,
  pendingUsernameGrants,
  rebeccaPanelServices,
  userConfigs,
  users,
  walletTransactions,
  type PendingUsernameGrantRow,
} from '../../infra/schema.js';
import { logger } from '../../infra/logger.js';
import { activeConfigCountSql, observedConfigLifecycle } from './ConfigLifecycle.js';
import { remoteFingerprint } from './RebeccaOwnership.js';
import type { RebeccaPanelRegistry } from './RebeccaPanelRegistry.js';
import { hasValidRemoteUserId } from './RebeccaService.js';

export function normalizeTelegramUsername(raw: string): string {
  return raw.trim().replace(/^@+/u, '').toLowerCase();
}

export function isValidTelegramUsername(raw: string): boolean {
  const normalized = normalizeTelegramUsername(raw);
  return /^[a-z][a-z0-9_]{2,31}$/u.test(normalized);
}

export interface UpsertPendingUsernameGrantInput {
  username: string;
  initialBalance?: number;
  groupId?: string | null;
  groupDurationDays?: number | null;
  assignedConfigPanelId?: string | null;
  assignedConfigUsername?: string | null;
  expiresAt?: Date | null;
  note?: string | null;
  actorTelegramId: number;
}

export interface ClaimPendingGrantOptions {
  isNewUser?: boolean;
}

export interface ClaimedGrantSummary {
  grantId: string;
  usernameLower: string;
  creditedBalance: number;
  assignedGroupId: string | null;
  boundConfigUsername: string | null;
}

export class PendingUsernameGrantService {
  constructor(private readonly panels?: RebeccaPanelRegistry) {}

  async upsertGrant(input: UpsertPendingUsernameGrantInput): Promise<PendingUsernameGrantRow> {
    const usernameLower = normalizeTelegramUsername(input.username);
    if (!isValidTelegramUsername(usernameLower)) {
      throw new Error('INVALID_TELEGRAM_USERNAME');
    }

    const initialBalance = Math.max(0, Math.trunc(input.initialBalance ?? 0));
    if (!Number.isSafeInteger(initialBalance) || initialBalance > 9007199254740991) {
      throw new Error('INVALID_INITIAL_BALANCE');
    }

    const groupDurationDays =
      input.groupId && input.groupDurationDays && input.groupDurationDays > 0
        ? Math.min(3650, Math.trunc(input.groupDurationDays))
        : null;

    const assignedConfigPanelId = input.assignedConfigPanelId?.trim() || null;
    const assignedConfigUsername = input.assignedConfigUsername?.trim() || null;
    if ((assignedConfigPanelId === null) !== (assignedConfigUsername === null)) {
      throw new Error('INVALID_ASSIGNED_CONFIG_PAIR');
    }

    let expiresAt: Date | null = null;
    if (input.expiresAt !== undefined && input.expiresAt !== null) {
      if (!(input.expiresAt instanceof Date) || Number.isNaN(input.expiresAt.getTime())) {
        throw new Error('INVALID_EXPIRES_AT');
      }
      expiresAt = input.expiresAt;
    }

    const note = input.note?.trim().slice(0, 300) || null;
    const now = new Date();
    const id = `pug_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

    const db = getDb();
    const [row] = await db
      .insert(pendingUsernameGrants)
      .values({
        id,
        usernameLower,
        initialBalance,
        groupId: input.groupId?.trim() || null,
        groupDurationDays,
        assignedConfigPanelId,
        assignedConfigUsername,
        expiresAt,
        note,
        createdBy: input.actorTelegramId,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: pendingUsernameGrants.usernameLower,
        targetWhere: isNull(pendingUsernameGrants.claimedAt),
        set: {
          initialBalance,
          groupId: input.groupId?.trim() || null,
          groupDurationDays,
          assignedConfigPanelId,
          assignedConfigUsername,
          expiresAt,
          note,
          createdBy: input.actorTelegramId,
          updatedAt: now,
        },
      })
      .returning();

    if (!row) throw new Error('PENDING_GRANT_UPSERT_FAILED');

    await db.insert(auditLogs).values({
      id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      actorTelegramId: input.actorTelegramId,
      action: 'admin_upsert_pending_username_grant',
      entityType: 'pending_username_grant',
      entityId: row.id,
      metadata: JSON.stringify({
        username: usernameLower,
        initialBalance,
        groupId: row.groupId,
        assignedConfigUsername: row.assignedConfigUsername,
      }),
    });

    return row;
  }

  async listGrants(
    options: { includeClaimed?: boolean; limit?: number } = {}
  ): Promise<PendingUsernameGrantRow[]> {
    const db = getDb();
    const limit = Math.max(1, Math.min(options.limit ?? 100, 300));
    if (options.includeClaimed) {
      return db
        .select()
        .from(pendingUsernameGrants)
        .orderBy(desc(pendingUsernameGrants.createdAt))
        .limit(limit);
    }
    return db
      .select()
      .from(pendingUsernameGrants)
      .where(isNull(pendingUsernameGrants.claimedAt))
      .orderBy(desc(pendingUsernameGrants.createdAt))
      .limit(limit);
  }

  async deleteGrant(id: string, actorTelegramId: number): Promise<boolean> {
    const db = getDb();
    const deleted = await db
      .delete(pendingUsernameGrants)
      .where(eq(pendingUsernameGrants.id, id))
      .returning({
        id: pendingUsernameGrants.id,
        usernameLower: pendingUsernameGrants.usernameLower,
      });
    if (deleted.length === 0) return false;

    await db.insert(auditLogs).values({
      id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      actorTelegramId,
      action: 'admin_delete_pending_username_grant',
      entityType: 'pending_username_grant',
      entityId: id,
      metadata: JSON.stringify({ username: deleted[0]!.usernameLower }),
    });
    return true;
  }

  /**
   * Atomically claim any unclaimed, non-expired pre-registered grant for `@username`
   * when that user first starts the bot.
   */
  async claimGrantForUser(
    telegramId: number,
    rawUsername?: string | null,
    options?: ClaimPendingGrantOptions
  ): Promise<ClaimedGrantSummary | null> {
    if (options?.isNewUser === false) return null;
    if (!rawUsername?.trim()) return null;
    const usernameLower = normalizeTelegramUsername(rawUsername);
    if (!usernameLower) return null;

    const db = getDb();
    const now = new Date();

    // Fast pre-check outside the transaction so we can verify any remote panel
    // config without holding a PostgreSQL transaction open across network I/O.
    const [candidate] = await db
      .select()
      .from(pendingUsernameGrants)
      .where(
        sql`${pendingUsernameGrants.usernameLower} = ${usernameLower}
          AND ${pendingUsernameGrants.claimedAt} IS NULL
          AND (${pendingUsernameGrants.expiresAt} IS NULL OR ${pendingUsernameGrants.expiresAt} > ${now})`
      )
      .limit(1);
    if (!candidate) return null;

    let prefetchedRemote: Awaited<
      ReturnType<ReturnType<RebeccaPanelRegistry['getService']>['getUser']>
    > | null = null;
    let prefetchedFingerprint: string | null = null;
    let prefetchedPanelId: string | null = null;
    let prefetchedConfigUsername: string | null = null;

    if (candidate.assignedConfigPanelId && candidate.assignedConfigUsername && this.panels) {
      prefetchedPanelId = candidate.assignedConfigPanelId;
      prefetchedConfigUsername = candidate.assignedConfigUsername;
      try {
        const service = this.panels.getService(prefetchedPanelId);
        const remote = await service.getUser(prefetchedConfigUsername);
        if (!remote || remote.status === 'deleted') {
          throw new Error('PENDING_GRANT_REMOTE_CONFIG_UNAVAILABLE');
        }
        const fp = remoteFingerprint(remote);
        if (!fp) {
          throw new Error('PENDING_GRANT_REMOTE_CONFIG_UNAVAILABLE');
        }
        prefetchedRemote = remote;
        prefetchedFingerprint = fp;
      } catch (err) {
        logger.warn(
          {
            err,
            grantId: candidate.id,
            panelId: prefetchedPanelId,
            configUsername: prefetchedConfigUsername,
          },
          'Pending username grant remote config verification failed; leaving grant unclaimed'
        );
        throw err instanceof Error && err.message === 'PENDING_GRANT_REMOTE_CONFIG_UNAVAILABLE'
          ? err
          : new Error('PENDING_GRANT_REMOTE_CONFIG_UNAVAILABLE');
      }
    }

    const claimed = await db.transaction(async (tx) => {
      const [userRow] = await tx
        .select({ telegramId: users.telegramId, isBanned: users.isBanned })
        .from(users)
        .where(eq(users.telegramId, telegramId))
        .limit(1);
      if (!userRow || userRow.isBanned) return null;

      const [grant] = await tx
        .update(pendingUsernameGrants)
        .set({
          claimedByTelegramId: telegramId,
          claimedAt: now,
          updatedAt: now,
        })
        .where(
          sql`${pendingUsernameGrants.usernameLower} = ${usernameLower}
            AND ${pendingUsernameGrants.claimedAt} IS NULL
            AND (${pendingUsernameGrants.expiresAt} IS NULL OR ${pendingUsernameGrants.expiresAt} > ${now})`
        )
        .returning();

      if (!grant) return null;

      let boundConfigUsername: string | null = null;
      if (grant.assignedConfigPanelId && grant.assignedConfigUsername) {
        if (
          this.panels &&
          (!prefetchedRemote ||
            !prefetchedFingerprint ||
            prefetchedPanelId !== grant.assignedConfigPanelId ||
            prefetchedConfigUsername !== grant.assignedConfigUsername)
        ) {
          throw new Error('PENDING_GRANT_REMOTE_CONFIG_UNAVAILABLE');
        }

        const [existingConfig] = await tx
          .select({
            id: userConfigs.id,
            telegramId: userConfigs.telegramId,
            configUsername: userConfigs.configUsername,
          })
          .from(userConfigs)
          .where(
            and(
              eq(userConfigs.panelId, grant.assignedConfigPanelId),
              eq(userConfigs.configUsername, grant.assignedConfigUsername)
            )
          )
          .limit(1);
        if (existingConfig && existingConfig.telegramId !== telegramId) {
          throw new Error('PENDING_GRANT_CONFIG_ALREADY_BOUND');
        }

        if (existingConfig) {
          boundConfigUsername = existingConfig.configUsername;
        } else {
          let resolvedServiceId: number | null = null;
          if (prefetchedRemote?.service_id) {
            const [remoteSvc] = await tx
              .select({ serviceId: rebeccaPanelServices.serviceId })
              .from(rebeccaPanelServices)
              .where(
                and(
                  eq(rebeccaPanelServices.panelId, grant.assignedConfigPanelId),
                  eq(rebeccaPanelServices.serviceId, prefetchedRemote.service_id)
                )
              )
              .limit(1);
            if (remoteSvc) resolvedServiceId = remoteSvc.serviceId;
          }
          if (resolvedServiceId === null && this.panels) {
            try {
              const target = await this.panels.resolveTarget(grant.assignedConfigPanelId);
              resolvedServiceId = target.serviceId;
            } catch {
              resolvedServiceId = null;
            }
          }
          if (resolvedServiceId === null) {
            const [svc] = await tx
              .select({ serviceId: rebeccaPanelServices.serviceId })
              .from(rebeccaPanelServices)
              .where(eq(rebeccaPanelServices.panelId, grant.assignedConfigPanelId))
              .limit(1);
            resolvedServiceId = svc?.serviceId ?? null;
          }
          if (resolvedServiceId === null) {
            throw new Error('PENDING_GRANT_PANEL_SERVICE_UNAVAILABLE');
          }

          const subUrl = prefetchedRemote
            ? prefetchedRemote.subscription_url ||
              Object.values(prefetchedRemote.subscription_urls ?? {})[0] ||
              null
            : null;
          const inserted = await tx
            .insert(userConfigs)
            .values({
              id: `uc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
              telegramId,
              panelId: grant.assignedConfigPanelId,
              serviceId: resolvedServiceId,
              configUsername: grant.assignedConfigUsername,
              ...(hasValidRemoteUserId(prefetchedRemote?.id)
                ? { remoteUserId: prefetchedRemote.id }
                : {}),
              ...(subUrl ? { subUrl } : {}),
              ...(prefetchedFingerprint ? { remoteCreatedAt: prefetchedFingerprint } : {}),
              ...(prefetchedRemote ? observedConfigLifecycle(prefetchedRemote, now) : {}),
              isClaimed: true,
              claimedAt: now,
            })
            .onConflictDoNothing()
            .returning({ configUsername: userConfigs.configUsername });

          if (inserted.length > 0) {
            boundConfigUsername = inserted[0]!.configUsername;
          } else {
            const [conflictConfig] = await tx
              .select({ telegramId: userConfigs.telegramId })
              .from(userConfigs)
              .where(
                and(
                  eq(userConfigs.panelId, grant.assignedConfigPanelId),
                  eq(userConfigs.configUsername, grant.assignedConfigUsername)
                )
              )
              .limit(1);
            if (!conflictConfig || conflictConfig.telegramId !== telegramId) {
              throw new Error('PENDING_GRANT_CONFIG_ALREADY_BOUND');
            }
            boundConfigUsername = grant.assignedConfigUsername;
          }

          await tx
            .update(users)
            .set({
              activeSubscriptionCount: activeConfigCountSql(telegramId),
              updatedAt: now,
            })
            .where(eq(users.telegramId, telegramId));
        }
      }

      let creditedBalance = 0;
      if (grant.initialBalance > 0) {
        const [updatedUser] = await tx
          .update(users)
          .set({
            balance: sql`${users.balance} + ${grant.initialBalance}`,
            updatedAt: now,
          })
          .where(eq(users.telegramId, telegramId))
          .returning({ balance: users.balance });
        if (updatedUser) {
          creditedBalance = grant.initialBalance;
          await tx.insert(walletTransactions).values({
            id: `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            telegramId,
            amount: grant.initialBalance,
            balanceAfter: updatedUser.balance,
            type: 'admin_adjustment',
            referenceId: `pug:${grant.id}:${now.getTime()}`,
            description: grant.note
              ? `Pre-registered welcome credit (@${usernameLower}): ${grant.note}`
              : `Pre-registered welcome credit (@${usernameLower})`,
          });
        }
      }

      let assignedGroupId: string | null = null;
      if (grant.groupId) {
        const expiresAt =
          grant.groupDurationDays && grant.groupDurationDays > 0
            ? new Date(now.getTime() + grant.groupDurationDays * 86_400_000)
            : null;
        await tx
          .update(users)
          .set({
            groupId: grant.groupId,
            groupExpiresAt: expiresAt,
            updatedAt: now,
          })
          .where(eq(users.telegramId, telegramId));
        assignedGroupId = grant.groupId;
      }

      await tx.insert(auditLogs).values({
        id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: grant.createdBy,
        action: 'pending_username_grant_claimed',
        entityType: 'pending_username_grant',
        entityId: grant.id,
        targetTelegramId: telegramId,
        metadata: JSON.stringify({
          username: usernameLower,
          creditedBalance,
          assignedGroupId,
          boundConfigUsername,
        }),
      });

      return {
        grant,
        summary: {
          grantId: grant.id,
          usernameLower,
          creditedBalance,
          assignedGroupId,
          boundConfigUsername,
        },
      };
    });

    if (!claimed) return null;

    return claimed.summary;
  }
}
