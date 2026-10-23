import { NextRequest, NextResponse } from 'next/server';

const API_BASE = process.env.API_URL || 'http://127.0.0.1:3001';

export async function POST(request: NextRequest) {
  try {
    const authHeader = request.headers.get('authorization');
    const response = await fetch(`${API_BASE}/api/telegram/connection/disconnect`, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        ...(authHeader ? { 'authorization': authHeader } : {}),
      },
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
