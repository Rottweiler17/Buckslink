import { NextResponse } from 'next/server';

const API_BASE_URL = process.env.PIPSYNC_API_URL ?? 'http://127.0.0.1:3001';

export async function GET(): Promise<NextResponse> {
  try {
    const response = await fetch(`${API_BASE_URL}/api/simulation/instruments`, {
      cache: 'no-store',
    });
    const data = await response.json();
    return NextResponse.json(data, { status: response.status });
  } catch {
    return NextResponse.json({ error: 'instruments api unavailable' }, { status: 503 });
  }
}
