import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest): Promise<NextResponse> {
  const authHeader = req.headers.get('authorization');
  if (process.env.CRON_SECRET && authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rawUrls = process.env.INSTABOX_URLS || '';
  const secret =
    process.env.INSTABOX_SECRET ||
    'ibx_9f4e2a81c7d04b639a1e5f8c2d7b4019e6a3c8d5f1b20748a9c6e3d1b5f08247';

  const apiUrls = rawUrls
    .split(',')
    .map((entry) => entry.trim().split('|')[0]?.replace(/\/+$/, ''))
    .filter((url): url is string => Boolean(url));

  const results = await Promise.all(
    apiUrls.map(async (url) => {
      try {
        const res = await fetch(`${url}/api/process`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-instabox-secret': secret,
          },
          body: JSON.stringify({ ping: true, source: 'cron' }),
          cache: 'no-store',
        });
        return { url, ok: res.ok, status: res.status };
      } catch {
        return { url, ok: false, status: 500 };
      }
    })
  );

  return NextResponse.json({ hitAt: Date.now(), results });
}
