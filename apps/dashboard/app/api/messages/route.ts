import { NextRequest, NextResponse } from 'next/server';

const API_BASE = process.env.API_URL || 'http://127.0.0.1:3001';

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const limit = searchParams.get('limit') || '50';

  try {
    const response = await fetch(`${API_BASE}/api/messages?limit=${encodeURIComponent(limit)}`, {
      cache: 'no-store',
      headers: { 'Accept': 'application/json' },
    });
    const data = await response.json();
    return NextResponse.json(data, { status: response.status });
  } catch {
    return NextResponse.json(
      { error: 'BucksLink API service unavailable on ' + API_BASE },
      { status: 503 }
    );
  }
}
