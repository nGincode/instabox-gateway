import { NextRequest, NextResponse } from 'next/server';

interface HitRequestBody {
  url?: string;
}

interface InstaBoxProcessResponse {
  success: boolean;
  message?: string;
  lastHitAt?: number;
  error?: string;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const body = (await req.json()) as HitRequestBody;
    const targetUrl = body.url?.trim().split('|')[0]?.replace(/\/+$/, '');

    if (!targetUrl) {
      return NextResponse.json({ error: 'URL node wajib diisi' }, { status: 400 });
    }

    const secret =
      process.env.INSTABOX_SECRET ||
      'ibx_9f4e2a81c7d04b639a1e5f8c2d7b4019e6a3c8d5f1b20748a9c6e3d1b5f08247';

    const response = await fetch(`${targetUrl}/api/process`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-instabox-secret': secret,
      },
      body: JSON.stringify({ ping: true, source: 'vercel-dashboard' }),
      cache: 'no-store',
    });

    const data = (await response.json()) as InstaBoxProcessResponse;

    if (!response.ok) {
      return NextResponse.json(
        { error: data.error || 'Gagal memproses hit pada node' },
        { status: response.status }
      );
    }

    return NextResponse.json(data, { status: 200 });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Terjadi kesalahan jaringan';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
