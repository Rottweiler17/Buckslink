import { NextRequest } from 'next/server';
import { proxyToApi } from '../../../lib/api-proxy';

export async function GET(request: NextRequest) {
  return proxyToApi(request, '/api/sources');
}

export async function PUT(request: NextRequest) {
  return proxyToApi(request, '/api/sources', { forwardBody: true });
}
