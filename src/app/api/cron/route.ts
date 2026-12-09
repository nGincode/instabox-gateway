import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

type WakeTarget = { apiKey: string; machineIds: string[]; apiUrl?: string };

function getWakeTargets(): WakeTarget[] {
  const json = process.env.INSTABOX_WAKE_TARGETS;
  if (json) {
    try {
      const parsed = JSON.parse(json) as Array<Record<string, unknown>>;
      return parsed
        .map((t) => {
          const machineIdsRaw = t.machineId ?? t.machine_id ?? t.id ?? t.machineIds ?? t.machine_ids ?? t.ids;
          const machineIds = Array.isArray(machineIdsRaw)
            ? machineIdsRaw.map((s) => String(s).trim()).filter(Boolean)
            : String(machineIdsRaw || '').split(',').map((s) => s.trim()).filter(Boolean);
          return {
            apiKey: String(t.apiKey || t.api_key || t.key || '').trim(),
            machineIds,
            apiUrl: t.apiUrl ? String(t.apiUrl).trim() : undefined,
          } as WakeTarget;
        })
        .filter((t) => t.apiKey && t.machineIds.length > 0);
    } catch {
      return [];
    }
  }

  const apiKey = (process.env.INSTABOX_API_KEY || '').trim();
  const raw = process.env.INSTABOX_MACHINE_IDS || process.env.INSTABOX_MACHINE_ID || '';
  const machineIds = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!apiKey || machineIds.length === 0) return [];
  return [{ apiKey, machineIds }];
}

async function wakeInstaboxMachines(): Promise<Array<{ id: string; action: string; ok: boolean; status?: number; state?: string; error?: string }>> {
  const targets = getWakeTargets();
  if (targets.length === 0) return [];

  const jobs = targets.flatMap((target) => {
    const base = (target.apiUrl || process.env.INSTABOX_API_URL || 'https://api.instabox.sh').replace(/\/+$/, '');
    const headers = { Authorization: `Bearer ${target.apiKey}`, 'Content-Type': 'application/json' };
    return target.machineIds.map(async (id) => {
      try {
        const getRes = await fetch(`${base}/v1/machines/${encodeURIComponent(id)}`, { headers, cache: 'no-store' });
        const machine = await getRes.json().catch(() => ({} as any));
        if (!getRes.ok) return { id, action: 'get', ok: false, status: getRes.status, error: machine?.error?.message || machine?.message };

        const state = machine?.state as string | undefined;
        if (state === 'running') return { id, action: 'none', ok: true, status: 200, state };
        const idem = (action: string) => ({ ...headers, 'Idempotency-Key': `gw-cron-${action}-${id}-${Date.now()}-${Math.random().toString(36).slice(2,8)}`.slice(0,200) });
        if (state === 'suspended') {
          const r = await fetch(`${base}/v1/machines/${encodeURIComponent(id)}/resume`, { method: 'POST', headers: idem('resume'), cache: 'no-store' });
          const j = await r.json().catch(() => ({} as any));
          return { id, action: 'resume', ok: r.ok, status: r.status, state: j?.state || state, error: r.ok ? undefined : (j?.error?.message || j?.message) };
        }
        if (state === 'stopped') {
          const r = await fetch(`${base}/v1/machines/${encodeURIComponent(id)}/start`, { method: 'POST', headers: idem('start'), cache: 'no-store' });
          const j = await r.json().catch(() => ({} as any));
          return { id, action: 'start', ok: r.ok, status: r.status, state: j?.state || state, error: r.ok ? undefined : (j?.error?.message || j?.message) };
        }
        return { id, action: 'skip', ok: true, status: getRes.status, state };
      } catch (err) {
        return { id, action: 'error', ok: false, error: err instanceof Error ? err.message : 'unknown' };
      }
    });
  });

  return Promise.all(jobs);
}

async function runCron(req: NextRequest): Promise<NextResponse> {
  const authHeader = req.headers.get('authorization');
  const cronSecret = process.env.CRON_SECRET;
  // Aman default: kalau CRON_SECRET diset, wajib cocok. Kalau tidak diset, izinkan (kompatibel).
  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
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

  const [results, instaboxWake] = await Promise.all([
    Promise.all(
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
    ),
    wakeInstaboxMachines(),
  ]);

  return NextResponse.json({ hitAt: Date.now(), ok: results.some((r) => r.ok), results, instaboxWake });
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  return runCron(req);
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  return runCron(req);
}
