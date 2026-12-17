import { NextRequest, NextResponse } from 'next/server';

/** Upstream BucksLink API. `PIPSYNC_API_URL` is accepted for backward compatibility. */
export const API_BASE = process.env.API_URL || process.env.PIPSYNC_API_URL || 'http://127.0.0.1:3001';

/**
 * The API bearer token lives only in this httpOnly cookie. Browser JavaScript never sees it,
 * and SameSite=Strict keeps it off cross-site requests.
 */
export const SESSION_COOKIE = 'buckslink_session';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * CSRF guard for state-changing dashboard routes. SameSite treats other ports on the same
 * host (e.g. localhost:8080) as "same-site", so the Origin and Fetch Metadata headers are
 * checked as well: the request must come from this exact origin.
 */
export function isSameOriginRequest(request: NextRequest): boolean {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;

  const origin = request.headers.get('origin');
  if (!origin) return true; // Non-browser callers; browsers always send Origin on POST.
  try {
    return new URL(origin).host === request.headers.get('host');
  } catch {
    return false;
  }
}

export function forbiddenOrigin(): NextResponse {
  return NextResponse.json({ error: 'request origin is not allowed', code: 'ORIGIN_NOT_ALLOWED' }, { status: 403 });
}

export function unavailable(): NextResponse {
  return NextResponse.json({ error: 'BucksLink API service unavailable' }, { status: 503 });
}

export function sessionCookieOptions(expiresAt?: string) {
  return {
    httpOnly: true,
    sameSite: 'strict' as const,
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    ...(expiresAt ? { expires: new Date(expiresAt) } : {}),
  };
}

export function clearSessionCookie(response: NextResponse): NextResponse {
  response.cookies.set(SESSION_COOKIE, '', { ...sessionCookieOptions(), maxAge: 0 });
  return response;
}

interface ProxyOptions {
  /** Forward the incoming request body (JSON) to the API. */
  forwardBody?: boolean;
  /** Append the incoming query string to the upstream path. */
  forwardQuery?: boolean;
}

/**
 * Forwards a dashboard request to the API, attaching the session token from the httpOnly
 * cookie as a bearer token. A 401 from the API clears the stale cookie.
 */
export async function proxyToApi(request: NextRequest, upstreamPath: string, options: ProxyOptions = {}): Promise<NextResponse> {
  const method = request.method.toUpperCase();
  if (MUTATING_METHODS.has(method) && !isSameOriginRequest(request)) return forbiddenOrigin();

  const token = request.cookies.get(SESSION_COOKIE)?.value;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;

  let body: string | undefined;
  if (options.forwardBody) {
    body = await request.text();
    headers['content-type'] = 'application/json';
  }

  const query = options.forwardQuery ? request.nextUrl.search : '';
  let upstream: Response;
  try {
    upstream = await fetch(`${API_BASE}${upstreamPath}${query}`, { method, headers, body, cache: 'no-store' });
  } catch {
    return unavailable();
  }

  const data = await upstream.json().catch(() => ({ error: 'invalid response from API' }));
  const response = NextResponse.json(data, { status: upstream.status });
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter) response.headers.set('retry-after', retryAfter);
  if (upstream.status === 401 && token) clearSessionCookie(response);
  return response;
}
