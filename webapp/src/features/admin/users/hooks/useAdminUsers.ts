import { useState, useCallback, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import type { AdjustBalancePayload, UserDossierResponse } from '@/shared/types/api.js';
import type { AssignUserGroupPayload, UserFilterType, UserSortType } from '@/shared/types/admin.js';

export function useAdminUsers() {
  const queryClient = useQueryClient();
  const { triggerHaptic } = useHaptic();

  const [page, setPage] = useState(1);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSearch, setActiveSearch] = useState('');
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const activeSearchRef = useRef(activeSearch);
  activeSearchRef.current = activeSearch;
  const [filter, setFilter] = useState<UserFilterType>('all');
  const [sort, setSort] = useState<UserSortType>('newest');
  const [inspectingId, setInspectingId] = useState<number | null>(null);

  const usersQuery = useQuery({
    queryKey: queryKeys.users(page, activeSearch, filter, sort),
    queryFn: () => api.getAdminUsers({ page, limit: 12, search: activeSearch, filter, sort }),
  });

  const dossierQuery = useQuery({
    queryKey: inspectingId ? queryKeys.userDossier(inspectingId) : ['none'],
    queryFn: () => (inspectingId ? api.getAdminUserDossier(inspectingId) : null),
    enabled: Boolean(inspectingId),
  });

  const adjustBalanceMutation = useMutation({
    mutationFn: ({ telegramId, payload }: { telegramId: number; payload: AdjustBalancePayload }) =>
      api.adjustUserBalance(telegramId, payload),
    onSuccess: (_data, variables) => {
      triggerHaptic('success');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'receipts'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'configRenewalOptions'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.userDossier(variables.telegramId),
      });
    },
    onError: () => {
      triggerHaptic('error');
    },
  });

  const sendMessageMutation = useMutation({
    mutationFn: ({ telegramId, message }: { telegramId: number; message: string }) =>
      api.sendAdminUserMessage(telegramId, { message }),
    onSuccess: (_data, variables) => {
      triggerHaptic('success');
      void queryClient.invalidateQueries({
        queryKey: queryKeys.userDossier(variables.telegramId),
      });
    },
    onError: () => {
      triggerHaptic('error');
    },
  });

  const banUserMutation = useMutation({
    mutationFn: ({
      telegramId,
      isBanned,
      reason,
    }: {
      telegramId: number;
      isBanned: boolean;
      reason?: string;
    }) => api.banUser(telegramId, { isBanned, reason }),
    onSuccess: (_data, variables) => {
      triggerHaptic('success');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.userDossier(variables.telegramId),
      });
    },
    onError: () => {
      triggerHaptic('error');
    },
  });

  const toggleConfigMutation = useMutation({
    mutationFn: ({
      telegramId,
      configUsername,
      panelId,
    }: {
      telegramId: number;
      configUsername: string;
      panelId?: string;
    }) => api.toggleUserConfig(telegramId, configUsername, panelId),
    onSuccess: (_data, variables) => {
      triggerHaptic('success');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.userDossier(variables.telegramId),
      });
    },
    onError: () => {
      triggerHaptic('error');
    },
  });

  const resetUsageMutation = useMutation({
    mutationFn: ({
      telegramId,
      configUsername,
      panelId,
    }: {
      telegramId: number;
      configUsername: string;
      panelId?: string;
    }) => api.resetUserConfigUsage(telegramId, configUsername, panelId),
    onSuccess: (_data, variables) => {
      triggerHaptic('success');
      void queryClient.invalidateQueries({
        queryKey: queryKeys.userDossier(variables.telegramId),
      });
    },
    onError: () => {
      triggerHaptic('error');
    },
  });

  const revokeSubUrlMutation = useMutation({
    mutationFn: ({
      telegramId,
      configUsername,
      panelId,
    }: {
      telegramId: number;
      configUsername: string;
      panelId?: string;
    }) => api.revokeUserConfigSubUrl(telegramId, configUsername, panelId),
    onSuccess: (_data, variables) => {
      triggerHaptic('success');
      void queryClient.invalidateQueries({
        queryKey: queryKeys.userDossier(variables.telegramId),
      });
    },
    onError: () => {
      triggerHaptic('error');
    },
  });

  const syncConfigMutation = useMutation({
    mutationFn: ({
      telegramId,
      configUsername,
      panelId,
    }: {
      telegramId: number;
      configUsername: string;
      panelId?: string;
    }) => api.syncUserConfig(telegramId, configUsername, panelId),
    onSuccess: (_data, variables) => {
      triggerHaptic('success');
      void queryClient.invalidateQueries({
        queryKey: queryKeys.userDossier(variables.telegramId),
      });
    },
    onError: () => {
      triggerHaptic('error');
    },
  });

  const assignGroupMutation = useMutation({
    mutationFn: ({
      telegramId,
      payload,
    }: {
      telegramId: number;
      payload: AssignUserGroupPayload;
    }) => api.assignAdminUserGroup(telegramId, payload),
    onSuccess: (_data, variables) => {
      triggerHaptic('success');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'configRenewalOptions'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.userGroups });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.userDossier(variables.telegramId),
      });
    },
    onError: () => {
      triggerHaptic('error');
    },
  });

  const handleSearch = useCallback((query?: string) => {
    const next = (query !== undefined ? query : searchQueryRef.current).trim();
    if (next === activeSearchRef.current) return;
    activeSearchRef.current = next;
    setActiveSearch(next);
    setPage(1);
  }, []);

  const handleClearSearch = useCallback(() => {
    searchQueryRef.current = '';
    activeSearchRef.current = '';
    setSearchQuery('');
    setActiveSearch('');
    setPage(1);
  }, []);

  const handleFilterChange = useCallback((newFilter: UserFilterType) => {
    setFilter(newFilter);
    setPage(1);
  }, []);

  const handleSortChange = useCallback((newSort: UserSortType) => {
    setSort(newSort);
    setPage(1);
  }, []);

  const inspectUser = useCallback(
    (telegramId: number) => {
      triggerHaptic('light');
      setInspectingId(telegramId);
    },
    [triggerHaptic]
  );

  const closeDossier = useCallback(() => {
    setInspectingId(null);
  }, []);

  const refreshDossier = useCallback(
    (telegramId?: number) => {
      const targetId = telegramId ?? inspectingId;
      if (targetId) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.userDossier(targetId) });
      }
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'configRenewalOptions'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.userGroups });
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
      void queryClient.invalidateQueries({ queryKey: queryKeys.panels });
    },
    [inspectingId, queryClient]
  );

  return {
    users: usersQuery.data?.users ?? [],
    page: usersQuery.data?.page ?? page,
    totalPages: usersQuery.data?.totalPages ?? 1,
    totalCount: usersQuery.data?.total ?? 0,
    isLoading: usersQuery.isLoading,
    isError: usersQuery.isError,
    error: usersQuery.error,
    isRefetching: usersQuery.isRefetching,
    refetch: usersQuery.refetch,
    setPage,
    searchQuery,
    setSearchQuery,
    filter,
    setFilter: handleFilterChange,
    sort,
    setSort: handleSortChange,
    handleSearch,
    handleClearSearch,
    inspectingId,
    inspectUser,
    closeDossier,
    refreshDossier,
    dossier: dossierQuery.data as UserDossierResponse | null,
    isInspecting: dossierQuery.isLoading || dossierQuery.isFetching,
    isDossierError: dossierQuery.isError,
    dossierError: dossierQuery.error,
    adjustBalanceMutation,
    isAdjustingBalance: adjustBalanceMutation.isPending,
    sendMessageMutation,
    isSendingMessage: sendMessageMutation.isPending,
    banUserMutation,
    isBanningUser: banUserMutation.isPending,
    toggleConfigMutation,
    isTogglingConfig: toggleConfigMutation.isPending,
    resetUsageMutation,
    isResettingUsage: resetUsageMutation.isPending,
    revokeSubUrlMutation,
    isRevokingSubUrl: revokeSubUrlMutation.isPending,
    syncConfigMutation,
    isSyncingConfig: syncConfigMutation.isPending,
    assignGroupMutation,
    isAssigningGroup: assignGroupMutation.isPending,
  };
}
