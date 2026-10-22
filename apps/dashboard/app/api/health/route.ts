import { NextResponse } from 'next/server';

const API_BASE = process.env.API_URL || 'http://127.0.0.1:3001';

export async function GET() {
  try {
    const response = await fetch(`${API_BASE}/health`, {
      cache: 'no-store',
      headers: { 'Accept': 'application/json' },
    });
    const data = await response.json();
    return NextResponse.json(data, { status: response.status });
  } catch {
    return NextResponse.json(
      {
        status: 'disconnected',
        mode: 'unknown',
        telegram: 'not-connected',
        storage: 'unavailable',
        error: 'BucksLink API service unavailable on ' + API_BASE,
      },
      { status: 503 }
    );
  }
}
