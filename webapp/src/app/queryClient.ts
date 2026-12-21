import { QueryClient } from '@tanstack/react-query';
import { ApiClientError } from '@/shared/lib/api.js';

export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1) return false;
  if (error instanceof ApiClientError && error.status >= 400 && error.status < 500) {
    // Never retry terminal client/auth/rate-limit errors (400/401/403/404/409/422/429)
    // except transient 408 request timeout.
    return error.status === 408;
  }
  return true;
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30 * 1000,
      refetchOnWindowFocus: false,
      retry: shouldRetryQuery,
    },
  },
});
