import React, { useEffect, useState } from 'react';
import { Zap, Coins, Inbox, Loader2 } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { Modal } from '@/shared/components/ui/Modal.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';
import { ForAppSettingsTab } from './components/ForAppSettingsTab.js';
import { ForAppDepositsTab } from './components/ForAppDepositsTab.js';
import { NowPaymentsSettingsTab } from './components/NowPaymentsSettingsTab.js';

export type PaymentGatewayModalTab = 'forapp' | 'nowpayments' | 'deposits';

interface PaymentGatewaysModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
  initialTab?: PaymentGatewayModalTab;
  onInspectUser?: (telegramId: number) => void;
}

export const PaymentGatewaysModal: React.FC<PaymentGatewaysModalProps> = ({
  isOpen,
  onClose,
  onNotify,
  initialTab,
  onInspectUser,
}) => {
  const { t } = useLanguage();
  const { formatNumber } = useFormatters();
  const [tab, setTab] = useState<PaymentGatewayModalTab>(initialTab ?? 'forapp');

  useEffect(() => {
    if (isOpen && initialTab) {
      setTab(initialTab);
    }
  }, [isOpen, initialTab]);

  const { data: gwData, isLoading: isLoadingGateways } = useQuery({
    queryKey: queryKeys.paymentGateways,
    queryFn: () => api.getAdminPaymentGateways(),
    enabled: isOpen,
  });

  const unmatchedCount = gwData?.forapp.unmatchedCount ?? 0;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t('admin.paymentGateways.title')}
      subtitle={t('admin.paymentGateways.subtitle')}
      icon={<Zap className="w-5 h-5 text-brand-fg" />}
      maxWidth="2xl"
    >
      <div className="space-y-4">
        <SegmentedControl
          value={tab}
          onChange={setTab}
          ariaLabel={t('admin.paymentGateways.title')}
          options={[
            {
              id: 'forapp',
              label: t('admin.paymentGateways.tabForApp'),
              icon: Zap,
              tone: 'warn',
            },
            {
              id: 'deposits',
              label: t('admin.paymentGateways.tabDeposits'),
              icon: Inbox,
              count: unmatchedCount > 0 ? formatNumber(unmatchedCount) : null,
              tone: 'danger',
            },
            {
              id: 'nowpayments',
              label: t('admin.paymentGateways.tabNowPayments'),
              icon: Coins,
              tone: 'brand',
            },
          ]}
        />

        {isLoadingGateways && !gwData ? (
          <div className="py-10 flex items-center justify-center">
            <Loader2 className="w-6 h-6 animate-spin text-brand-fg" />
          </div>
        ) : null}

        {tab === 'forapp' && gwData && (
          <ForAppSettingsTab
            config={gwData.forapp}
            onNotify={onNotify}
            onOpenDeposits={() => setTab('deposits')}
          />
        )}

        {tab === 'deposits' && (
          <ForAppDepositsTab
            isOpen={isOpen && tab === 'deposits'}
            unmatchedCountFallback={unmatchedCount}
            onNotify={onNotify}
            onInspectUser={
              onInspectUser
                ? (telegramId) => {
                    onClose();
                    onInspectUser(telegramId);
                  }
                : undefined
            }
          />
        )}

        {tab === 'nowpayments' && gwData && (
          <NowPaymentsSettingsTab config={gwData.nowpayments} onNotify={onNotify} />
        )}
      </div>
    </Modal>
  );
};
