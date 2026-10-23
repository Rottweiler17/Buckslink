import { NextResponse } from 'next/server';

const API_BASE_URL = process.env.PIPSYNC_API_URL ?? 'http://127.0.0.1:3001';

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = await request.json();
    const response = await fetch(`${API_BASE_URL}/api/simulation/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    const data = await response.json();
    return NextResponse.json(data, { status: response.status });
  } catch {
    return NextResponse.json({ error: 'simulation api unavailable' }, { status: 503 });
  }
}
