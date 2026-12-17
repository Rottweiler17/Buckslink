import { NextResponse } from 'next/server';
import { API_BASE } from '../../../lib/api-proxy';

// Public, unauthenticated liveness check (no workspace data).
export async function GET() {
  try {
    const response = await fetch(`${API_BASE}/health`, { cache: 'no-store', headers: { accept: 'application/json' } });
    const data = await response.json();
    return NextResponse.json(data, { status: response.status });
  } catch {
    return NextResponse.json(
      { status: 'disconnected', mode: 'unknown', telegram: 'not-connected', storage: 'unavailable', error: 'BucksLink API service unavailable' },
      { status: 503 }
    );
  }
}
