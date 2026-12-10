import { NextRequest, NextResponse } from 'next/server';
import { get } from '@vercel/global-config';
import { SESSION_COOKIE_NAME, verifySessionToken } from '@/lib/auth';

export async function middleware(req: NextRequest): Promise<NextResponse> {
  const { pathname } = req.nextUrl;

  if (pathname.startsWith('/login') || pathname.startsWith('/_next') || pathname === '/favicon.ico') {
    return NextResponse.next();
  }

  // Global Config (dulu Edge Config): flag/teks bisa diubah tanpa redeploy.
  if (pathname === '/welcome') {
    const greeting = await get('greeting').catch(() => null);
    return NextResponse.json(greeting ?? { greeting: 'hello world' });
  }

  // Izinkan panggilan API eksternal jika membawa header x-instabox-secret yang valid
  const apiHeaderSecret = req.headers.get('x-instabox-secret');
  if (apiHeaderSecret && apiHeaderSecret === process.env.INSTABOX_SECRET) {
    return NextResponse.next();
  }

  // Izinkan cron eksternal (GitHub Actions) dengan Bearer CRON_SECRET
  if (pathname === '/api/cron') {
    const cronSecret = process.env.CRON_SECRET;
    const auth = req.headers.get('authorization');
    if (!cronSecret || auth === `Bearer ${cronSecret}`) {
      return NextResponse.next();
    }
  }

  const sessionCookie = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  const valid = await verifySessionToken(sessionCookie);

  if (!valid) {
    if (pathname.startsWith('/api/')) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }
    const loginUrl = new URL('/login', req.url);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
