import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type { TransactionFilterType } from '@/shared/types/userPortal.js';

export function useUserBootstrap() {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: queryKeys.user.bootstrap,
    queryFn: async () => {
      const data = await api.getUserBootstrap();
      queryClient.setQueryData(queryKeys.user.profile, data.profile);
      queryClient.setQueryData(queryKeys.user.configs, data.configs);
      queryClient.setQueryData(queryKeys.user.transactions(1, 'all'), data.transactions);
      return data;
    },
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export function useUserProfile(enabled = true) {
  return useQuery({
    queryKey: queryKeys.user.profile,
    queryFn: () => api.getUserProfile(),
    staleTime: 30_000,
    enabled,
  });
}

export function useUserConfigs(enabled = true) {
  return useQuery({
    queryKey: queryKeys.user.configs,
    queryFn: () => api.getUserConfigs(),
    staleTime: 30_000,
    enabled,
  });
}

export function useUserPackages(enabled = true) {
  return useQuery({
    queryKey: queryKeys.user.packages,
    queryFn: () => api.getUserPackages(),
    staleTime: 60_000,
    enabled,
  });
}

export function useUserTransactions(
  page = 1,
  limit = 10,
  filter: TransactionFilterType = 'all',
  enabled = true
) {
  return useQuery({
    queryKey: queryKeys.user.transactions(page, filter),
    queryFn: () => api.getUserTransactions(page, limit, filter),
    staleTime: 30_000,
    enabled,
  });
}

export function useUserReceipts(page = 1, limit = 10, enabled = true) {
  return useQuery({
    queryKey: queryKeys.user.receipts(page),
    queryFn: () => api.getUserReceipts(page, limit),
    staleTime: 30_000,
    enabled,
  });
}

export function useUserWheelStatus(enabled = true) {
  return useQuery({
    queryKey: queryKeys.user.wheel,
    queryFn: () => api.getUserWheelStatus(),
    staleTime: 15_000,
    enabled,
  });
}

export function useUserConfigUsage(configId: string | null, enabled = false) {
  return useQuery({
    queryKey: queryKeys.user.configUsage(configId ?? ''),
    queryFn: () => api.getUserConfigUsage(configId!),
    staleTime: 30_000,
    enabled: Boolean(configId) && enabled,
  });
}
