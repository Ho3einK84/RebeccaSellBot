import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { StatusScreen } from '@/shared/components/ui/StatusScreen.js';

interface Props {
  children: ReactNode;
  fallbackTitle?: string;
  fallbackMessage?: string;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export const CHUNK_RELOAD_GUARD_KEY = 'rsbot_chunk_reloaded';

const CHUNK_LOAD_ERROR_REGEX =
  /chunkloaderror|loading (?:css )?chunk|failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|unable to preload css|failed to load module script|not a valid javascript mime type|strict mime type checking|disallowed mime type|expected a javascript(?:-or-wasm)? module script|mime type.*text\/html|dynamically imported module/iu;

export function isChunkLoadError(error: Error | null): boolean {
  if (!error) return false;
  const text = `${error.name ?? ''} ${error.message ?? ''}`;
  return CHUNK_LOAD_ERROR_REGEX.test(text);
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Uncaught error in component tree:', error, errorInfo);
    if (typeof window !== 'undefined' && isChunkLoadError(error)) {
      try {
        if (sessionStorage.getItem(CHUNK_RELOAD_GUARD_KEY) !== '1') {
          sessionStorage.setItem(CHUNK_RELOAD_GUARD_KEY, '1');
          window.location.reload();
        }
      } catch {
        // ignore storage restrictions
      }
    }
  }

  private handleReset = () => {
    if (typeof window !== 'undefined' && isChunkLoadError(this.state.error)) {
      window.location.reload();
      return;
    }
    this.setState({ hasError: false, error: null });
  };

  public render() {
    if (this.state.hasError) {
      const isEn = typeof document !== 'undefined' && document.documentElement.lang === 'en';
      const defaultTitle = isEn ? 'Unable to load view' : 'خطا در نمایش بخش';
      const defaultBody = isEn
        ? 'An unexpected rendering issue interrupted this screen.'
        : 'مشکلی در بارگذاری این بخش رخ داده است';
      const retryLabel = isEn ? 'Retry' : 'تلاش مجدد';

      return (
        <StatusScreen
          dir={isEn ? 'ltr' : 'rtl'}
          tone="danger"
          maxWidth="md"
          icon={<AlertTriangle />}
          title={this.props.fallbackTitle || defaultTitle}
          description={
            <div className="space-y-1.5">
              <p className="m-0">{this.props.fallbackMessage || defaultBody}</p>
              {import.meta.env.DEV && this.state.error?.message ? (
                <p dir="ltr" className="text-[11px] font-mono text-ink-muted/80 break-all m-0">
                  {this.state.error.message}
                </p>
              ) : null}
            </div>
          }
          actions={
            <button
              type="button"
              onClick={this.handleReset}
              className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-ctl border border-line-strong bg-surface-2 px-4 text-xs font-medium text-ink hover:bg-surface-3 rs-focus press cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{retryLabel}</span>
            </button>
          }
        />
      );
    }

    return this.props.children;
  }
}
