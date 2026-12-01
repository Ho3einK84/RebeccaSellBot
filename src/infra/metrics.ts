/**
 * Lightweight, zero-dependency Prometheus text exposition metrics registry.
 *
 * Served exclusively on the internal loopback health server (`/metrics`, port 3001)
 * and blocked at the Caddy ingress layer so operational telemetry never leaks publicly.
 */

type Labels = Record<string, string>;

export type HttpRequestScope = 'api' | 'probe' | 'static';

interface DynamicMetricsCollector {
  getDbPoolStats?: () => { total: number; idle: number; waiting: number } | null;
  getPanelCircuitStates?: () => Record<string, 'CLOSED' | 'OPEN' | 'HALF_OPEN'>;
  getActiveJobsCount?: () => number;
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/gu, '\\\\').replace(/\n/gu, '\\n').replace(/"/gu, '\\"');
}

function formatLabels(labels: Labels): string {
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return '';
  return `{${entries.map(([k, v]) => `${k}="${escapeLabelValue(v)}"`).join(',')}}`;
}

function seriesKey(name: string, labels: Labels): string {
  return `${name}${formatLabels(labels)}`;
}

const CIRCUIT_STATE_VALUE: Record<'CLOSED' | 'OPEN' | 'HALF_OPEN', number> = {
  CLOSED: 0,
  HALF_OPEN: 1,
  OPEN: 2,
};

export class MetricsRegistry {
  private readonly counters = new Map<string, number>();
  private readonly helpText = new Map<string, { type: 'counter' | 'gauge'; help: string }>();
  private readonly collector: DynamicMetricsCollector = {};

  constructor() {
    this.declare('rsbot_process_uptime_seconds', 'gauge', 'Process uptime in seconds');
    this.declare('rsbot_process_memory_rss_bytes', 'gauge', 'Resident set size in bytes');
    this.declare('rsbot_process_heap_used_bytes', 'gauge', 'V8 heap used in bytes');
    this.declare('rsbot_db_pool_total_connections', 'gauge', 'Total PostgreSQL pool connections');
    this.declare('rsbot_db_pool_idle_connections', 'gauge', 'Idle PostgreSQL pool connections');
    this.declare('rsbot_db_pool_waiting_clients', 'gauge', 'Clients waiting for a DB connection');
    this.declare('rsbot_active_jobs', 'gauge', 'Currently executing background jobs');
    this.declare(
      'rsbot_panel_circuit_state',
      'gauge',
      'Rebecca panel circuit breaker state (0=CLOSED, 1=HALF_OPEN, 2=OPEN)'
    );
    this.declare('rsbot_bot_updates_total', 'counter', 'Total Telegram updates processed');
    this.declare('rsbot_bot_errors_total', 'counter', 'Total unhandled bot/process errors');
    this.declare('rsbot_worker_runs_total', 'counter', 'Total background worker runs');
    this.declare(
      'rsbot_worker_duration_seconds_sum',
      'counter',
      'Cumulative background worker execution duration in seconds'
    );
    this.declare(
      'rsbot_worker_duration_seconds_count',
      'counter',
      'Total timed background worker executions'
    );
    this.declare('rsbot_admin_alerts_total', 'counter', 'Total automated admin alerts emitted');
    this.declare('rsbot_http_requests_total', 'counter', 'Total WebApp HTTP requests');
  }

  private declare(name: string, type: 'counter' | 'gauge', help: string): void {
    this.helpText.set(name, { type, help });
  }

  registerCollector(collector: Partial<DynamicMetricsCollector>): void {
    Object.assign(this.collector, collector);
  }

  inc(name: string, labels: Labels = {}, delta = 1): void {
    if (!Number.isFinite(delta) || delta < 0) return;
    const key = seriesKey(name, labels);
    this.counters.set(key, (this.counters.get(key) ?? 0) + delta);
  }

  incBotUpdate(kind: 'message' | 'callback_query' | 'other'): void {
    this.inc('rsbot_bot_updates_total', { kind });
  }

  incBotError(source: 'telegram' | 'unhandled_rejection' | 'uncaught_exception' | 'webapp'): void {
    this.inc('rsbot_bot_errors_total', { source });
  }

  recordWorkerRun(job: string, status: 'ok' | 'error' | 'skipped', durationMs: number): void {
    this.inc('rsbot_worker_runs_total', { job, status });
    if (status !== 'skipped' && Number.isFinite(durationMs) && durationMs >= 0) {
      this.inc('rsbot_worker_duration_seconds_sum', { job }, durationMs / 1000);
      this.inc('rsbot_worker_duration_seconds_count', { job }, 1);
    }
  }

  incAdminAlert(kind: string, status: 'sent' | 'suppressed' | 'failed'): void {
    this.inc('rsbot_admin_alerts_total', { kind, status });
  }

  incHttpRequest(statusCode: number, scope?: HttpRequestScope): void {
    const statusClass = `${Math.floor(statusCode / 100)}xx`;
    const labels: Labels = scope
      ? { scope, status_class: statusClass }
      : { status_class: statusClass };
    this.inc('rsbot_http_requests_total', labels);
  }

  reset(): void {
    this.counters.clear();
  }

  /** Render all counters and live gauges in Prometheus 0.0.4 text format. */
  renderPrometheus(): string {
    const lines: string[] = [];
    const emittedHeaders = new Set<string>();

    const emitHeader = (metricName: string) => {
      if (emittedHeaders.has(metricName)) return;
      emittedHeaders.add(metricName);
      const meta = this.helpText.get(metricName);
      if (meta) {
        lines.push(`# HELP ${metricName} ${meta.help}`);
        lines.push(`# TYPE ${metricName} ${meta.type}`);
      }
    };

    const emitSample = (metricName: string, labels: Labels, value: number) => {
      emitHeader(metricName);
      lines.push(`${seriesKey(metricName, labels)} ${Number.isFinite(value) ? value : 0}`);
    };

    // Process runtime gauges
    const mem = process.memoryUsage();
    emitSample('rsbot_process_uptime_seconds', {}, Math.round(process.uptime() * 1000) / 1000);
    emitSample('rsbot_process_memory_rss_bytes', {}, mem.rss);
    emitSample('rsbot_process_heap_used_bytes', {}, mem.heapUsed);

    // DB pool gauges
    const pool = this.collector.getDbPoolStats?.();
    if (pool) {
      emitSample('rsbot_db_pool_total_connections', {}, pool.total);
      emitSample('rsbot_db_pool_idle_connections', {}, pool.idle);
      emitSample('rsbot_db_pool_waiting_clients', {}, pool.waiting);
    }

    // Active background jobs gauge
    if (typeof this.collector.getActiveJobsCount === 'function') {
      emitSample('rsbot_active_jobs', {}, this.collector.getActiveJobsCount());
    }

    // Panel circuit-breaker gauges
    const circuits = this.collector.getPanelCircuitStates?.();
    if (circuits) {
      for (const [panelId, state] of Object.entries(circuits)) {
        emitSample('rsbot_panel_circuit_state', { panel_id: panelId }, CIRCUIT_STATE_VALUE[state]);
      }
    }

    // Registered monotonic counters grouped by metric name
    const grouped = new Map<string, Array<{ key: string; value: number }>>();
    for (const [key, value] of this.counters.entries()) {
      const braceIdx = key.indexOf('{');
      const metricName = braceIdx === -1 ? key : key.slice(0, braceIdx);
      let list = grouped.get(metricName);
      if (!list) {
        list = [];
        grouped.set(metricName, list);
      }
      list.push({ key, value });
    }

    for (const [metricName, series] of grouped.entries()) {
      emitHeader(metricName);
      series.sort((a, b) => a.key.localeCompare(b.key));
      for (const item of series) {
        lines.push(`${item.key} ${item.value}`);
      }
    }

    return `${lines.join('\n')}\n`;
  }
}

export const metrics = new MetricsRegistry();
