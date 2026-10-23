import { NextRequest, NextResponse } from 'next/server';

const API_BASE = process.env.API_URL || 'http://127.0.0.1:3001';

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const limit = searchParams.get('limit') || '50';
  const status = searchParams.get('status');
  const instrument = searchParams.get('instrument');
  const id = searchParams.get('id');

  try {
    const targetUrl = id
      ? `${API_BASE}/api/signals/${encodeURIComponent(id)}`
      : `${API_BASE}/api/signals?limit=${encodeURIComponent(limit)}${status ? `&status=${encodeURIComponent(status)}` : ''}${instrument ? `&instrument=${encodeURIComponent(instrument)}` : ''}`;

    const response = await fetch(targetUrl, {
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
