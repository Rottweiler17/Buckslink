import { NextRequest, NextResponse } from 'next/server';
import { API_BASE, SESSION_COOKIE, clearSessionCookie, forbiddenOrigin, isSameOriginRequest } from '../../../../lib/api-proxy';

/** Revokes the API session (best effort) and always clears the session cookie. */
export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) return forbiddenOrigin();

  const token = request.cookies.get(SESSION_COOKIE)?.value;
  if (token) {
    try {
      await fetch(`${API_BASE}/api/auth/logout`, {
        method: 'POST',
        headers: { accept: 'application/json', authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
    } catch {
      // API unreachable: the cookie is still cleared locally; the session expires server-side.
    }
  }
  return clearSessionCookie(NextResponse.json({ success: true }));
}
