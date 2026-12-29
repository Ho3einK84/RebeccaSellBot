import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RebeccaApiClient, RebeccaApiError } from '../../src/infra/RebeccaApiClient.js';
import {
  rebeccaAccountNodesResponseSchema,
  rebeccaAdminProfileSchema,
  rebeccaNodesResponseSchema,
  rebeccaServiceDetailSchema,
  rebeccaServicesResponseSchema,
  rebeccaSystemStatsSchema,
  rebeccaUserDetailSchema,
  rebeccaUsersResponseSchema,
} from '../../src/infra/RebeccaApiSchemas.js';

vi.mock('../../src/infra/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

function mockResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: vi.fn().mockResolvedValue(text),
    json: vi.fn().mockImplementation(async () => JSON.parse(text)),
    body: null,
  } as unknown as Response;
}

function liveUserDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: 4242,
    username: 'ali_vpn',
    credential_key: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    key_subscription_url: '/sub/key/a1b2c3d4',
    status: 'active',
    used_traffic: 1024,
    lifetime_used_traffic: 2048,
    data_limit: 50 * 1024 ** 3,
    data_limit_reset_strategy: 'month',
    expire: 1893456000,
    on_hold_expire_duration: null,
    on_hold_timeout: null,
    auto_delete_in_days: null,
    created_at: '2026-06-01T12:00:00Z',
    subscription_url: '/sub/token-abc',
    subscription_urls: { default: '/sub/token-abc' },
    links: [],
    proxies: {},
    inbounds: {},
    note: 'rsbot:pi_123',
    telegram_id: 987654321,
    contact_number: null,
    sub_updated_at: '2026-06-02T10:00:00Z',
    sub_last_user_agent: 'v2rayNG/1.9.10',
    online_at: '2026-06-02T11:55:00Z',
    is_online: true,
    ip_limit: 2,
    speed_limit_kbps: 20480,
    service_id: 12,
    service_name: 'VIP NL',
    admin_id: 1,
    admin_username: 'owner',
    tags: ['vip'],
    next_plans: [
      {
        id: 7,
        data_limit: 25 * 1024 ** 3,
        expire: null,
        duration: 2592000,
        add_remaining_traffic: true,
        add_remaining_time: true,
      },
    ],
    ...overrides,
  };
}

describe('Rebecca API v0.3.0 Infra Upgrade (v0.7.0)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let client: RebeccaApiClient;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    client = new RebeccaApiClient({
      baseUrl: 'https://panel.example.com:2087',
      apiKey: 'rk_test_key_1234567890abcdef',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses Rebecca v0.3.0 live response shapes and strips private node secrets & system history', () => {
    const user = rebeccaUserDetailSchema.parse(liveUserDetail());
    expect(user.id).toBe(4242);
    expect(user.telegram_id).toBe('987654321');
    expect(user.speed_limit_kbps).toBe(20480);
    expect(user.data_limit_reset_strategy).toBe('month');
    expect(user.next_plans).toHaveLength(1);

    const admin = rebeccaAdminProfileSchema.parse({
      id: 1,
      username: 'sudo_admin',
      role: 'full_access',
      status: 'active',
      user_speed_limit_enabled: true,
      totp_enabled: true,
      require_2fa: false,
      subscription_domain: 'sub.example.com',
      services: [12],
      service_limits: [],
      permissions: {
        users: {
          create: true,
          delete: true,
          reset_usage: true,
          periodic_usage_reset: true,
          revoke: true,
          create_on_hold: true,
          allow_unlimited_data: true,
          allow_unlimited_expire: true,
          allow_next_plan: true,
          advanced_actions: true,
          set_flow: false,
          allow_custom_key: true,
          manage_speed_limit: true,
          max_speed_limit_per_user: 50000,
          manage_ip_limit: true,
          max_ip_limit_per_user: 5,
        },
        sections: { users: true, nodes: true },
        self_permissions: { api_keys: true },
        sudo: { system: true },
      },
    });
    expect(admin.permissions?.users?.manage_speed_limit).toBe(true);
    expect(admin.permissions?.users?.max_speed_limit_per_user).toBe(50000);
    expect(admin.user_speed_limit_enabled).toBe(true);

    const services = rebeccaServicesResponseSchema.parse({
      services: [
        {
          id: 12,
          name: 'VIP NL',
          description: 'NL cluster',
          usage_coefficient: 1.5,
          used_traffic: 1000,
          lifetime_used_traffic: 5000,
          host_count: 3,
          user_count: 140,
          has_hosts: true,
          broken: false,
        },
      ],
      total: 1,
    });
    expect(services.services[0]?.host_count).toBe(3);

    const svcDetail = rebeccaServiceDetailSchema.parse({
      ...services.services[0],
      admin_ids: [1, 2],
      host_ids: [10],
      hosts: [{ id: 10, remark: 'NL-1', inbound_tag: 'vless', address: '1.2.3.4', port: 443 }],
    });
    expect(svcDetail.hosts).toHaveLength(1);

    // Strip raw history arrays from /api/system
    const sys = rebeccaSystemStatsSchema.parse({
      version: 'dev-8e9113a',
      channel: 'dev',
      cpu_cores: 4,
      cpu_usage: 12.5,
      total_user: 100,
      online_users: 40,
      xray_running: true,
      xray_version: '26.5.1',
      memory: { current: 1024, total: 4096, percent: 25 },
      cpu_history: [1, 2, 3],
      bandwidth_history: [{ up: 100, down: 200 }],
    });
    expect(sys.version).toBe('dev-8e9113a');
    expect('cpu_history' in sys).toBe(false);
    expect('bandwidth_history' in sys).toBe(false);

    // CRITICAL SECURITY: /api/nodes must NEVER retain private certificate keys or proxy secrets
    const nodes = rebeccaNodesResponseSchema.parse([
      {
        id: 4,
        name: 'NL-Edge',
        address: '85.17.142.160',
        port: 62050,
        status: 'connected',
        xray_status: 'running',
        xray_version: '26.5.1',
        cpu_usage_percent: 18.2,
        memory_usage_percent: 42.1,
        node_certificate_key: '-----BEGIN PRIVATE KEY-----SECRET-----END PRIVATE KEY-----',
        node_certificate: '-----BEGIN CERTIFICATE-----CERT-----END CERTIFICATE-----',
        proxy_password: 'super_secret_password',
      },
    ]);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.name).toBe('NL-Edge');
    expect('node_certificate_key' in (nodes[0] as unknown as Record<string, unknown>)).toBe(false);
    expect('node_certificate' in (nodes[0] as unknown as Record<string, unknown>)).toBe(false);
    expect('proxy_password' in (nodes[0] as unknown as Record<string, unknown>)).toBe(false);

    const accountNodes = rebeccaAccountNodesResponseSchema.parse({
      node_usages: [{ node_id: 4, node_name: 'NL-Edge', used_traffic: 99999 }],
    });
    expect(accountNodes.node_usages[0]?.used_traffic).toBe(99999);

    const listRes = rebeccaUsersResponseSchema.parse({
      users: [liveUserDetail()],
      total: 1,
      status_breakdown: { active: 1 },
      usage_total: 1024,
      online_total: 1,
    });
    expect(listRes.online_total).toBe(1);
  });

  it('parses, redacts, and classifies RebeccaApiError details across 409/403/404/422/429 and HTML bodies', () => {
    const ambiguous = new RebeccaApiError(
      409,
      '/api/user/dup_user',
      JSON.stringify({
        detail:
          'Multiple users found for username; use /api/users/by-id/{id} with token rk_secret_1234567890 and https://panel.example.com/sub/secret_token?foo=1',
      })
    );
    expect(ambiguous.code).toBe('ambiguous_username');
    expect(ambiguous.isAmbiguousUsernameConflict()).toBe(true);
    expect(ambiguous.isUsernameExistsConflict()).toBe(false);
    expect(ambiguous.detail).not.toContain('rk_secret_1234567890');
    expect(ambiguous.detail).not.toContain('secret_token');
    expect(ambiguous.detail).toContain('[TOKEN]');
    expect(ambiguous.detail).toContain('[URL]');

    const exists = new RebeccaApiError(
      409,
      '/api/user',
      JSON.stringify({ detail: 'User already exists' })
    );
    expect(exists.code).toBe('username_exists');
    expect(exists.isUsernameExistsConflict()).toBe(true);
    expect(exists.isAmbiguousUsernameConflict()).toBe(false);

    const quota = new RebeccaApiError(
      403,
      '/api/user',
      JSON.stringify({ detail: 'Admin data limit quota exceeded' })
    );
    expect(quota.code).toBe('quota_exceeded');

    const forbidden = new RebeccaApiError(
      403,
      '/api/system',
      JSON.stringify({ detail: 'Sudo permission required' })
    );
    expect(forbidden.code).toBe('permission_denied');

    const htmlErr = new RebeccaApiError(400, '/api/user', '<!DOCTYPE html><html>Bad Req</html>');
    expect(htmlErr.detail).toBeNull();

    const longDetail = new RebeccaApiError(
      422,
      '/api/user',
      JSON.stringify({ detail: 'x'.repeat(500) })
    );
    expect(longDetail.code).toBe('validation_error');
    expect((longDetail.detail ?? '').length).toBeLessThanOrEqual(200);
  });

  it('classifies Rebecca v0.3.0 409 wording and v2/users endpoint fallbacks accurately', () => {
    for (const detail of [
      'Username was reassigned to another user',
      'Username is assigned to different accounts',
      'Username is assigned to more than one user',
      'Username is held by more than one user',
    ]) {
      const err = new RebeccaApiError(409, '/api/user/ali', JSON.stringify({ detail }));
      expect(err.code).toBe('ambiguous_username');
      expect(err.isAmbiguousUsernameConflict()).toBe(true);
      expect(err.isUsernameExistsConflict()).toBe(false);
    }

    // Endpoint fallbacks when 409 body has empty or generic detail
    const v2Create = new RebeccaApiError(
      409,
      '/api/v2/users',
      JSON.stringify({ detail: 'Conflict' })
    );
    expect(v2Create.code).toBe('username_exists');
    expect(v2Create.isUsernameExistsConflict()).toBe(true);
    expect(v2Create.isAmbiguousUsernameConflict()).toBe(false);

    const v2Lookup = new RebeccaApiError(409, '/api/v2/users/ali', '');
    expect(v2Lookup.code).toBe('ambiguous_username');
    expect(v2Lookup.isAmbiguousUsernameConflict()).toBe(true);

    const v2Action = new RebeccaApiError(
      409,
      '/api/v2/users/ali/reset',
      JSON.stringify({ detail: 'Conflict' })
    );
    expect(v2Action.code).toBe('ambiguous_username');
    expect(v2Action.isAmbiguousUsernameConflict()).toBe(true);

    const exactFilterConflict = new RebeccaApiError(
      409,
      '/api/users?offset=0&limit=100&username=ali&links=false',
      JSON.stringify({ detail: 'Conflict' })
    );
    expect(exactFilterConflict.code).toBe('ambiguous_username');
    expect(exactFilterConflict.isAmbiguousUsernameConflict()).toBe(true);

    // /api/users without an exact `username` query param must NOT classify as ambiguous_username
    const searchConflict = new RebeccaApiError(
      409,
      '/api/users?offset=0&limit=100&search=ali&links=false',
      ''
    );
    expect(searchConflict.code).toBe('username_exists');

    const nonUsernameParamConflict = new RebeccaApiError(
      409,
      '/api/users?offset=0&limit=100&admin_username=owner',
      ''
    );
    expect(nonUsernameParamConflict.code).toBe('username_exists');

    // Explicit "already exists" detail still takes precedence over /api/v2/users/:username fallback
    const v2RenameCollision = new RebeccaApiError(
      409,
      '/api/v2/users/ali',
      JSON.stringify({ detail: 'Username already exists' })
    );
    expect(v2RenameCollision.code).toBe('username_exists');
  });

  it('retries idempotent GET on HTTP 429 without tripping circuit breaker and never retries POST on 429', async () => {
    // GET succeeds after a 429 with Retry-After: 0 (clamped to 100ms)
    fetchMock
      .mockResolvedValueOnce(
        mockResponse(429, { detail: 'Too many requests' }, { 'retry-after': '0' })
      )
      .mockResolvedValueOnce(mockResponse(200, liveUserDetail()));

    const user = await client.getUserById(4242);
    expect(user.id).toBe(4242);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(client.getCircuitState()).toBe('CLOSED');

    // POST on 429 must fail immediately without retry and keep circuit CLOSED
    fetchMock.mockResolvedValueOnce(mockResponse(429, { detail: 'Rate limit exceeded' }));
    await expect(
      client.createUser({ username: 'rate_test', service_id: 12 })
    ).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(client.getCircuitState()).toBe('CLOSED');
  });

  it('strips legacy inbounds/proxies from create/update/patch payloads and calls canonical by-id endpoints', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse(201, liveUserDetail()));
    const created = await client.createUser({
      username: 'ali_vpn',
      service_id: 12,
      speed_limit_kbps: 10240,
      data_limit_reset_strategy: 'month',
      ...({ inbounds: { vless: ['tag1'] }, proxies: { vless: {} } } as Record<string, unknown>),
    });
    expect(created.key_subscription_url).toBe('https://panel.example.com:2087/sub/key/a1b2c3d4');
    const createBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(createBody.inbounds).toBeUndefined();
    expect(createBody.proxies).toBeUndefined();
    expect(createBody.speed_limit_kbps).toBe(10240);
    expect(createBody.data_limit_reset_strategy).toBe('month');

    // PATCH by-id rename + update
    fetchMock.mockResolvedValueOnce(mockResponse(200, liveUserDetail({ username: 'ali_renamed' })));
    const patched = await client.patchUserById(4242, {
      username: 'ali_renamed',
      service_id: 14,
      speed_limit_kbps: 0,
      ...({ proxies: { vmess: {} } } as Record<string, unknown>),
    });
    expect(patched.username).toBe('ali_renamed');
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'https://panel.example.com:2087/api/users/by-id/4242'
    );
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('PATCH');
    const patchBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(patchBody.username).toBe('ali_renamed');
    expect(patchBody.proxies).toBeUndefined();

    // Online IPs, usage, reset, revoke, activate-next, delete by-id
    fetchMock
      .mockResolvedValueOnce(mockResponse(200, { ips: ['1.1.1.1'] }))
      .mockResolvedValueOnce(mockResponse(200, { username: 'ali_renamed', usages: [] }))
      .mockResolvedValueOnce(mockResponse(200, liveUserDetail({ used_traffic: 0 })))
      .mockResolvedValueOnce(mockResponse(200, liveUserDetail({ subscription_url: '/sub/new' })))
      .mockResolvedValueOnce(mockResponse(200, liveUserDetail()))
      .mockResolvedValueOnce(mockResponse(200, { username: 'ali_renamed', status: 'deleted' }));

    expect((await client.getUserOnlineIpsById(4242)).ips).toEqual(['1.1.1.1']);
    expect((await client.getUserUsageById(4242)).usages).toEqual([]);
    await client.resetUserTrafficById(4242);
    await client.revokeSubscriptionById(4242);
    await client.activateNextPlanById(4242);
    await client.deleteUserById(4242);

    const urls = fetchMock.mock.calls.slice(2).map((c) => String(c[0]));
    expect(urls).toEqual([
      'https://panel.example.com:2087/api/users/by-id/4242/ips',
      'https://panel.example.com:2087/api/users/by-id/4242/usage',
      'https://panel.example.com:2087/api/users/by-id/4242/reset',
      'https://panel.example.com:2087/api/users/by-id/4242/revoke_sub',
      'https://panel.example.com:2087/api/users/by-id/4242/active-next',
      'https://panel.example.com:2087/api/users/by-id/4242',
    ]);

    // Invalid IDs fail fast without dispatching HTTP requests
    await expect(client.getUserById(0)).rejects.toThrow('INVALID_REBECCA_USER_ID');
    await expect(client.getUserById(-5)).rejects.toThrow('INVALID_REBECCA_USER_ID');
    await expect(client.getUserById(1.5)).rejects.toThrow('INVALID_REBECCA_USER_ID');
  });

  it('supports getUsers v0.3.0 filters, getUsersByIds batching, and checkHealth on /api/admin with 404 fallback', async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse(200, {
        users: [liveUserDetail({ id: 10 }), liveUserDetail({ id: 20, username: 'u2' })],
        total: 2,
        status_breakdown: { active: 2 },
      })
    );
    const batch = await client.getUsersByIds([10, 20, 10], false);
    expect(batch.users).toHaveLength(2);
    const batchUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(batchUrl).toContain('user_id=10');
    expect(batchUrl).toContain('user_id=20');
    expect(batchUrl).toContain('links=false');

    // Empty array short-circuits without network I/O
    expect((await client.getUsersByIds([])).users).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // checkHealth() -> active admin = true
    fetchMock.mockResolvedValueOnce(
      mockResponse(200, { username: 'admin', role: 'full_access', status: 'active' })
    );
    expect(await client.checkHealth()).toBe(true);
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://panel.example.com:2087/api/admin');

    // checkHealth() -> disabled admin = false
    fetchMock.mockResolvedValueOnce(
      mockResponse(200, { username: 'admin', role: 'reseller', status: 'disabled' })
    );
    expect(await client.checkHealth()).toBe(false);

    // checkHealth() -> 404 falls back to /api/users?offset=0&limit=1
    fetchMock
      .mockResolvedValueOnce(mockResponse(404, { detail: 'Not found' }))
      .mockResolvedValueOnce(mockResponse(200, { users: [], total: 0, status_breakdown: {} }));
    expect(await client.checkHealth()).toBe(true);
    expect(fetchMock.mock.calls[4]?.[0]).toBe(
      'https://panel.example.com:2087/api/users?offset=0&limit=1'
    );

    // checkHealth() -> confirmed 401 (persisting past transient restart retry) fires authFailureHook without tripping circuit breaker
    const authHook = vi.fn();
    client.setAuthFailureHook(authHook);
    fetchMock
      .mockResolvedValueOnce(mockResponse(401, { detail: 'Invalid API key' }))
      .mockResolvedValueOnce(mockResponse(401, { detail: 'Invalid API key' }));
    expect(await client.checkHealth()).toBe(false);
    expect(authHook).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: '/api/admin', status: 401, confirmed: true })
    );
    expect(client.getCircuitState()).toBe('CLOSED');
  });

  it('chunks getUsersByIds over 100 IDs and explicitly sends links=false on positional getUsers', async () => {
    const ids = Array.from({ length: 125 }, (_, i) => i + 1);
    fetchMock
      .mockResolvedValueOnce(
        mockResponse(200, {
          users: ids.slice(0, 100).map((id) => liveUserDetail({ id, username: `u_${id}` })),
          total: 100,
          status_breakdown: { active: 100 },
        })
      )
      .mockResolvedValueOnce(
        mockResponse(200, {
          users: ids.slice(100).map((id) => liveUserDetail({ id, username: `u_${id}` })),
          total: 25,
          status_breakdown: { active: 25 },
        })
      );

    const res = await client.getUsersByIds(ids, false);
    expect(res.users).toHaveLength(125);
    expect(res.total).toBe(125);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('limit=100');
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('limit=25');

    // Positional getUsers(0, 200, undefined, undefined, false) explicitly sends links=false
    fetchMock.mockResolvedValueOnce(
      mockResponse(200, { users: [], total: 0, status_breakdown: {} })
    );
    await client.getUsers(0, 200, undefined, undefined, false);
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain('links=false');

    // Password auth 401 in checkHealth must not open the origin-down circuit breaker
    const pwdClient = new RebeccaApiClient({
      baseUrl: 'https://panel.example.com:2087',
      adminUsername: 'admin',
      adminPassword: 'wrong',
    });
    fetchMock
      .mockResolvedValueOnce(mockResponse(401, { detail: 'Bad credentials' }))
      .mockResolvedValueOnce(mockResponse(401, { detail: 'Bad credentials' }))
      .mockResolvedValueOnce(mockResponse(401, { detail: 'Bad credentials' }));
    expect(await pwdClient.checkHealth()).toBe(false);
    expect(await pwdClient.checkHealth()).toBe(false);
    expect(await pwdClient.checkHealth()).toBe(false);
    expect(pwdClient.getCircuitState()).toBe('CLOSED');
  });
});
