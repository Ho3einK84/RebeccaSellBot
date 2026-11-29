import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { getDb } from '../../../infra/db.js';
import { auditLogs, users, walletTransactions } from '../../../infra/schema.js';
import { dbIntegerToSafeNumber } from '../DbNumber.js';
import { AutomatedPaymentError } from './types.js';

export type AutomatedPaymentTx = Parameters<
  Parameters<ReturnType<typeof getDb>['transaction']>[0]
>[0];

export interface CreditWalletInTxParams {
  telegramId: number;
  amountToman: number;
  referenceId: string;
  description: string;
  cashbackAmount?: number;
  cashbackReferenceId?: string;
  cashbackDescription?: string;
  actorTelegramId?: number | null;
  auditAction: string;
  auditEntityType: string;
  auditEntityId: string;
  auditMetadata: Record<string, unknown>;
  now: Date;
}

export interface CreditWalletInTxResult {
  walletTransactionId: string;
  balanceAfter: number;
  alreadyProcessed: boolean;
}

/**
 * Atomically and idempotently credit a user wallet (with optional gateway cashback
 * and audit log row) inside an active database transaction.
 */
export async function creditWalletInTransaction(
  tx: AutomatedPaymentTx,
  params: CreditWalletInTxParams
): Promise<CreditWalletInTxResult> {
  const safeAmount = dbIntegerToSafeNumber(params.amountToman, 'credit_amount_toman');
  if (safeAmount <= 0) {
    throw new AutomatedPaymentError('INVALID_CREDIT_AMOUNT');
  }

  const safeCashback =
    params.cashbackAmount && params.cashbackAmount > 0
      ? dbIntegerToSafeNumber(params.cashbackAmount, 'credit_cashback_toman')
      : 0;

  // Lock wallet row first to serialize concurrent credits/debits.
  const [user] = await tx
    .select()
    .from(users)
    .where(eq(users.telegramId, params.telegramId))
    .for('update')
    .limit(1);

  if (!user) {
    throw new AutomatedPaymentError('USER_NOT_FOUND');
  }

  // Strict idempotency check by deterministic ledger reference_id.
  const [existingTx] = await tx
    .select({ id: walletTransactions.id, balanceAfter: walletTransactions.balanceAfter })
    .from(walletTransactions)
    .where(eq(walletTransactions.referenceId, params.referenceId))
    .limit(1);

  if (existingTx) {
    return {
      walletTransactionId: existingTx.id,
      balanceAfter: dbIntegerToSafeNumber(user.balance, 'existing_user_balance'),
      alreadyProcessed: true,
    };
  }

  const currentBalance = dbIntegerToSafeNumber(user.balance, 'current_user_balance');
  const balanceAfterTopup = dbIntegerToSafeNumber(
    BigInt(currentBalance) + BigInt(safeAmount),
    'balance_after_topup'
  );
  const finalBalance = dbIntegerToSafeNumber(
    BigInt(balanceAfterTopup) + BigInt(safeCashback),
    'balance_after_cashback'
  );

  const [updatedUser] = await tx
    .update(users)
    .set({ balance: finalBalance, updatedAt: params.now })
    .where(eq(users.telegramId, params.telegramId))
    .returning();

  if (!updatedUser) {
    throw new AutomatedPaymentError('WALLET_UPDATE_FAILED');
  }

  const txId = `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  await tx.insert(walletTransactions).values({
    id: txId,
    telegramId: params.telegramId,
    amount: safeAmount,
    balanceAfter: balanceAfterTopup,
    type: 'topup',
    referenceId: params.referenceId,
    description: params.description,
  });

  if (safeCashback > 0 && params.cashbackReferenceId) {
    const cbTxId = `tx_cb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    await tx
      .insert(walletTransactions)
      .values({
        id: cbTxId,
        telegramId: params.telegramId,
        amount: safeCashback,
        balanceAfter: finalBalance,
        type: 'cashback',
        referenceId: params.cashbackReferenceId,
        description: params.cashbackDescription ?? `Gateway cashback (${params.auditEntityId})`,
      })
      .onConflictDoNothing({ target: walletTransactions.referenceId });
  }

  await tx.insert(auditLogs).values({
    id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    actorTelegramId: params.actorTelegramId ?? null,
    action: params.auditAction,
    entityType: params.auditEntityType,
    entityId: params.auditEntityId,
    targetTelegramId: params.telegramId,
    metadata: JSON.stringify({
      ...params.auditMetadata,
      walletTransactionId: txId,
      balanceAfter: finalBalance,
    }),
  });

  return {
    walletTransactionId: txId,
    balanceAfter: finalBalance,
    alreadyProcessed: false,
  };
}
