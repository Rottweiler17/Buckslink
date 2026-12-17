import { NextRequest } from 'next/server';
import { proxyToApi } from '../../../lib/api-proxy';

export async function GET(request: NextRequest) {
  const id = request.nextUrl.searchParams.get('id');
  if (id) return proxyToApi(request, `/api/signals/${encodeURIComponent(id)}`);
  return proxyToApi(request, '/api/signals', { forwardQuery: true });
}
