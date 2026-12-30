import type { FastifyRequest, FastifyReply } from 'fastify';

export interface WebAppSession {
  telegramId: number;
  role: 'admin' | 'user';
}

declare module 'fastify' {
  interface FastifyRequest {
    userSession?: WebAppSession;
  }
}

export async function adminGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await adminGuardWithCheck(request, reply);
}

function extractBearerToken(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  const parts = authorization.split(' ');
  if (parts.length === 2 && parts[0]?.toLowerCase() === 'bearer' && parts[1]) {
    return parts[1];
  }
  return undefined;
}

/**
 * Verifies an explicit `Authorization: Bearer` header first, falling back to
 * the `session` cookie if Bearer is absent, expired, or pre-rotation. This ensures
 * a stale cookie can never shadow a fresh explicit Bearer token on either
 * `authGuard` or `adminGuardWithCheck`. Query-string `?token=` is intentionally
 * unsupported to prevent token leaks in logs/Referrer.
 */
async function verifyCandidateSessions(request: FastifyRequest): Promise<WebAppSession[]> {
  const candidates: string[] = [];
  const bearer = extractBearerToken(request.headers.authorization);
  if (bearer) {
    candidates.push(bearer);
  }
  if (
    typeof request.cookies?.session === 'string' &&
    request.cookies.session.length > 0 &&
    request.cookies.session !== bearer
  ) {
    candidates.push(request.cookies.session);
  }

  const valid: WebAppSession[] = [];
  for (const token of candidates) {
    try {
      const decoded = (await request.server.jwt.verify(token)) as WebAppSession;
      if (decoded && Number.isSafeInteger(decoded.telegramId) && decoded.telegramId > 0) {
        valid.push(decoded);
      }
    } catch {
      // Try next candidate token (e.g. fresh Bearer after stale cookie)
    }
  }
  return valid;
}

/**
 * Admin guard with live registry re-validation.
 * The JWT `role` is only a hint: a removed admin keeps a valid signature for
 * up to 12h, so the current registry must be consulted on every request.
 * Evaluates every valid candidate token (cookie + Authorization Bearer) so a
 * stale non-admin session cookie cannot shadow a freshly promoted admin Bearer JWT.
 */
export async function adminGuardWithCheck(
  request: FastifyRequest,
  reply: FastifyReply,
  isAdmin?: (telegramId: number) => boolean
): Promise<void> {
  const sessions = await verifyCandidateSessions(request);
  if (sessions.length === 0) {
    await reply.code(401).send({ error: 'Unauthorized' });
    return;
  }

  const authorized = sessions.find(
    (decoded) => decoded.role === 'admin' && (!isAdmin || isAdmin(decoded.telegramId))
  );
  if (!authorized) {
    await reply.code(403).send({ error: 'Forbidden' });
    return;
  }

  request.userSession = authorized;
}

export async function authGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const sessions = await verifyCandidateSessions(request);
  const decoded = sessions[0];
  if (!decoded) {
    await reply.code(401).send({ error: 'Unauthorized' });
    return;
  }

  request.userSession = decoded;
}
