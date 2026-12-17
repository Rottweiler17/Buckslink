import { NextRequest, NextResponse } from 'next/server';
import { API_BASE, SESSION_COOKIE, forbiddenOrigin, isSameOriginRequest, sessionCookieOptions, unavailable } from '../../../../lib/api-proxy';

/**
 * Exchanges email/password for an API session. The bearer token is stored in an httpOnly,
 * SameSite=Strict cookie and is never returned to browser JavaScript.
 */
export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) return forbiddenOrigin();

  let upstream: Response;
  try {
    upstream = await fetch(`${API_BASE}/api/auth/login`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: await request.text(),
      cache: 'no-store',
    });
  } catch {
    return unavailable();
  }

  const data = (await upstream.json().catch(() => ({ error: 'invalid response from API' }))) as Record<string, unknown>;
  if (!upstream.ok || typeof data.token !== 'string') {
    const response = NextResponse.json(data, { status: upstream.ok ? 502 : upstream.status });
    const retryAfter = upstream.headers.get('retry-after');
    if (retryAfter) response.headers.set('retry-after', retryAfter);
    return response;
  }

  const { token, ...identity } = data;
  const response = NextResponse.json(identity, { status: 200 });
  response.cookies.set(SESSION_COOKIE, token, sessionCookieOptions(typeof data.expiresAt === 'string' ? data.expiresAt : undefined));
  return response;
}
