import { get } from '@vercel/global-config';
import type { RotationMode } from './rotation';

export interface UptimeNodeRecord {
  /** Akumulasi menit hidup hari ini (hasil pengamatan cron). */
  aliveMinutes: number;
  lastSeenAt: number | null;
  lastRefreshAt: number | null;
  /** Berapa kali cron melihat node ini (total & saat running). */
  ticks?: number;
  runningTicks?: number;
  /** Berapa kali sesi di-refresh (suspend+resume) hari ini. */
  refreshCount?: number;
}

export interface UptimeStore {
  dayKey: string;
  updatedAt: number;
  mode: RotationMode;
  nodes: Record<string, UptimeNodeRecord>;
}

export const UPTIME_KEY = 'uptime';

export function emptyStore(dayKey: string, mode: RotationMode): UptimeStore {
  return { dayKey, updatedAt: Date.now(), mode, nodes: {} };
}

/** Baca data uptime dari Vercel Global Config (cache lokal, tanpa network di prod). */
export async function readUptimeStore(): Promise<UptimeStore | null> {
  try {
    const value = await get<UptimeStore>(UPTIME_KEY);
    if (!value || typeof value !== 'object' || typeof value.dayKey !== 'string' || typeof value.nodes !== 'object') {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

function configIdFromConnectionString(): string | null {
  const raw = process.env.GLOBAL_CONFIG;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.pathname.split('/').filter(Boolean)[0] ?? null;
  } catch {
    return null;
  }
}

/** Tulis ke Global Config via REST API. Butuh VERCEL_API_TOKEN (SDK read-only). */
export async function writeUptimeStore(store: UptimeStore): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const token = process.env.VERCEL_API_TOKEN;
  const configId = configIdFromConnectionString();
  if (!token || !configId) return { ok: false, skipped: true, error: 'VERCEL_API_TOKEN/GLOBAL_CONFIG belum ada' };

  const teamId = process.env.VERCEL_TEAM_ID;
  const q = teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
  // Coba endpoint global-config lalu edge-config (Global Config = Edge Config di baliknya).
  const urls = [
    `https://api.vercel.com/v1/global-config/${encodeURIComponent(configId)}/items${q}`,
    `https://api.vercel.com/v1/edge-config/${encodeURIComponent(configId)}/items${q}`,
  ];

  const sendWith = async (url: string, operation: 'upsert' | 'create' | 'update') => {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ operation, key: UPTIME_KEY, value: store, description: 'Uptime harian InstaBox (ditulis /api/cron)' }],
      }),
      cache: 'no-store',
    });
    const json = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    return { ok: res.ok, error: res.ok ? undefined : json?.error?.message || `HTTP ${res.status}` };
  };

  try {
    let lastError = 'unknown';
    for (const endpoint of urls) {
      // Item biasanya sudah ada (kita pre-create) -> update paling aman untuk token terbatas.
      for (const op of ['update', 'upsert', 'create'] as const) {
        const r = await sendWith(endpoint, op);
        if (r.ok) return { ok: true };
        lastError = r.error || lastError;
        // "not found" pada update -> coba create/upsert; selain itu lanjut coba op lain/endpoint lain.
        if (!/not found|permission|unauthorized|forbidden/i.test(r.error || '')) break;
      }
    }
    return { ok: false, error: lastError };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'unknown' };
  }
}
