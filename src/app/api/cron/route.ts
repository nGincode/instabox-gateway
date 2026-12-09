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

type InstaboxWakeResult = { id: string; action: string; ok: boolean; status?: number; state?: string; error?: string; activeSlot?: boolean };

function getRotationHours(): number {
  const n = Number(process.env.INSTABOX_ROTATION_HOURS || '2');
  return Number.isFinite(n) && n > 0 ? n : 2;
}

async function enforceInstaboxRotation(): Promise<{ rotationHours: number; activeIndex: number; activeMachineId: string | null; results: InstaboxWakeResult[] }> {
  const targets = getWakeTargets();
  const flat = targets.flatMap((target) => {
    const base = (target.apiUrl || process.env.INSTABOX_API_URL || 'https://api.instabox.sh').replace(/\/+$/, '');
    const headers = { Authorization: `Bearer ${target.apiKey}`, 'Content-Type': 'application/json' };
    return target.machineIds.map((idRaw) => {
      const id = idRaw.trim().startsWith('m_') ? idRaw.trim() : `m_${idRaw.trim()}`;
      return { id, base, headers };
    });
  });

  const rotationHours = getRotationHours();
  if (flat.length === 0) return { rotationHours, activeIndex: -1, activeMachineId: null, results: [] };

  const activeIndex = Math.floor(Date.now() / (rotationHours * 60 * 60 * 1000)) % flat.length;
  const active = flat[activeIndex];
  const activeMachineId = active?.id ?? null;

  const idem = (headers: Record<string, string>, action: string, id: string) => ({
    ...headers,
    'Idempotency-Key': `gw-cron-${action}-${id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`.slice(0, 200),
  });

  const runOne = async (item: { id: string; base: string; headers: Record<string, string> }, shouldBeActive: boolean): Promise<InstaboxWakeResult> => {
    try {
      const getRes = await fetch(`${item.base}/v1/machines/${encodeURIComponent(item.id)}`, { headers: item.headers, cache: 'no-store' });
      const machine = await getRes.json().catch(() => ({} as any));
      if (!getRes.ok) return { id: item.id, action: 'get', ok: false, status: getRes.status, error: machine?.error?.message || machine?.message, activeSlot: shouldBeActive };

      const state = machine?.state as string | undefined;
      if (shouldBeActive) {
        if (state === 'running') return { id: item.id, action: 'none', ok: true, status: 200, state, activeSlot: true };
        if (state === 'suspended') {
          const r = await fetch(`${item.base}/v1/machines/${encodeURIComponent(item.id)}/resume`, { method: 'POST', headers: idem(item.headers, 'resume', item.id), cache: 'no-store' });
          const j = await r.json().catch(() => ({} as any));
          return { id: item.id, action: 'resume', ok: r.ok, status: r.status, state: j?.state || state, error: r.ok ? undefined : (j?.error?.message || j?.message), activeSlot: true };
        }
        if (state === 'stopped') {
          const r = await fetch(`${item.base}/v1/machines/${encodeURIComponent(item.id)}/start`, { method: 'POST', headers: idem(item.headers, 'start', item.id), cache: 'no-store' });
          const j = await r.json().catch(() => ({} as any));
          return { id: item.id, action: 'start', ok: r.ok, status: r.status, state: j?.state || state, error: r.ok ? undefined : (j?.error?.message || j?.message), activeSlot: true };
        }
        return { id: item.id, action: 'skip', ok: true, status: getRes.status, state, activeSlot: true };
      }

      // not active slot: keep suspended/stopped
      if (state === 'running') {
        const r = await fetch(`${item.base}/v1/machines/${encodeURIComponent(item.id)}/suspend`, { method: 'POST', headers: idem(item.headers, 'suspend', item.id), cache: 'no-store' });
        const j = await r.json().catch(() => ({} as any));
        return { id: item.id, action: 'suspend', ok: r.ok, status: r.status, state: j?.state || state, error: r.ok ? undefined : (j?.error?.message || j?.message), activeSlot: false };
      }
      return { id: item.id, action: 'none', ok: true, status: getRes.status, state, activeSlot: false };
    } catch (err) {
      return { id: item.id, action: 'error', ok: false, error: err instanceof Error ? err.message : 'unknown', activeSlot: shouldBeActive };
    }
  };

  // Ensure active node first, then suspend others.
  const activeResult = active ? await runOne(active, true) : null;
  const otherResults = await Promise.all(flat.map((item, i) => (i === activeIndex ? Promise.resolve(null) : runOne(item, false))));
  const results = [activeResult, ...otherResults].filter((r): r is InstaboxWakeResult => Boolean(r));

  return { rotationHours, activeIndex, activeMachineId, results };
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

  const targetsFromRotation = (activeMachineId: string, urls: string[], activeIndex: number): string[] => {
    // map m_<id> to url containing 3000-<id>.
    const raw = activeMachineId.startsWith('m_') ? activeMachineId.slice(2) : activeMachineId;
    const match = urls.find((u) => u.includes(raw));
    if (match) return [match];
    // fallback: assume same order as configured targets/nodes
    const byIndex = activeIndex >= 0 && activeIndex < urls.length ? urls[activeIndex] : undefined;
    return byIndex ? [byIndex] : [];
  };

  const rotation = await enforceInstaboxRotation();
  const activeTarget = rotation.activeMachineId ? targetsFromRotation(rotation.activeMachineId, apiUrls, rotation.activeIndex) : null;

  const hitUrls: string[] = activeTarget && activeTarget.length > 0 ? activeTarget : apiUrls;
  const results = await Promise.all(
    hitUrls.map(async (url) => {
      try {
        const res = await fetch(`${url}/api/process`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-instabox-secret': secret,
          },
          body: JSON.stringify({ ping: true, source: 'cron', activeMachineId: rotation.activeMachineId, rotationHours: rotation.rotationHours }),
          cache: 'no-store',
        });
        return { url, ok: res.ok, status: res.status, activeSlot: true };
      } catch {
        return { url, ok: false, status: 500, activeSlot: true };
      }
    })
  );

  return NextResponse.json({ hitAt: Date.now(), ok: results.some((r) => r.ok), rotationHours: rotation.rotationHours, activeIndex: rotation.activeIndex, activeMachineId: rotation.activeMachineId, results, instaboxWake: rotation.results });
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  return runCron(req);
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  return runCron(req);
}
