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
export const CRON_LAST_RUN_KEY = 'cron-last-run';

/** Ringkasan run /api/cron terakhir, disimpan supaya bisa dianalisa tanpa akses response body scheduler (cron-job.org gratis). */
export interface CronLastRun {
  hitAt: number;
  durationMs: number;
  ok: boolean;
  dayKey: string;
  mode: string;
  phase: string;
  activeIndex: number;
  activeMachineId: string | null;
  maxDailyAliveMinutes: number;
  runningCount: number;
  refreshedMachineId: string | null;
  tickDeltaMinutes: number;
  results: { url: string; ok: boolean; status: number }[];
  uptime: {
    id: string;
    state?: string;
    running: boolean;
    aliveMinutesToday: number;
    aliveToday: string;
  }[];
  instaboxWake: {
    id: string;
    action: string;
    ok: boolean;
    status?: number;
    state?: string;
    error?: string;
  }[];
  // Hasil tulis TIDAK disimpan di record ini (self-reference): record hanya
  // ada di Global Config kalau tulisnya sukses. Hasil tulis live ada di
  // response /api/cron (storeSaved/storeAttempts) dan probe /api/status.
}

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

export function globalConfigId(): string | null {
  return configIdFromConnectionString();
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

export interface WriteResult {
  ok: boolean;
  skipped?: boolean;
  error?: string;
  /** Log tiap percobaan tulis: "sumberToken/endpoint/op -> HTTP status pesan". */
  attempts?: string[];
}

function tokenCandidates(): { name: string; value: string }[] {
  const names = ['VERCEL_API_TOKEN', 'VERCEL_TOKEN', 'VERCEL_OIDC_TOKEN'] as const;
  const seen = new Set<string>();
  const out: { name: string; value: string }[] = [];
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value && !seen.has(value)) {
      seen.add(value);
      out.push({ name, value });
    }
  }
  return out;
}

export interface GlobalConfigItemInput {
  key: string;
  value: unknown;
  description: string;
}

/**
 * Tulis item-item ke Global Config via REST API dalam SATU request PATCH
 * (SDK hanya read). Kuota free: 250 update/bulan — jadi:
 * - semua item digabung satu request,
 * - percobaan dibatasi urutan paling mungkin dulu (upsert/global-config/teamId),
 * - HTTP 429 (kuota habis) langsung berhenti, tidak retry.
 */
export async function writeGlobalConfigItems(items: GlobalConfigItemInput[]): Promise<WriteResult> {
  const configId = configIdFromConnectionString();
  const tokens = tokenCandidates();
  if (!configId) return { ok: false, skipped: true, error: 'GLOBAL_CONFIG belum ada', attempts: [] };
  if (tokens.length === 0) {
    return { ok: false, skipped: true, error: 'VERCEL_API_TOKEN/VERCEL_TOKEN/VERCEL_OIDC_TOKEN belum ada', attempts: [] };
  }

  const teamId = process.env.VERCEL_TEAM_ID?.trim();
  const variants: { label: string; url: string }[] = [];
  const mk = (qLabel: string, q: string, base: string) => ({
    label: `${qLabel}/${base}/upsert`,
    url: `https://api.vercel.com/v1/${base}/${encodeURIComponent(configId)}/items${q}`,
  });
  if (teamId) {
    const q = `?teamId=${encodeURIComponent(teamId)}`;
    variants.push(mk('teamId', q, 'global-config'), mk('teamId', q, 'edge-config'));
  }
  variants.push(mk('noTeam', '', 'global-config'), mk('noTeam', '', 'edge-config'));

  const attempts: string[] = [];
  let lastError = 'unknown';

  for (const { name, value: token } of tokens) {
    for (const variant of variants) {
      const label = `${name}/${variant.label}`;
      try {
        const res = await fetch(variant.url, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: items.map((item) => ({
              operation: 'upsert',
              key: item.key,
              value: item.value,
              description: item.description,
            })),
          }),
          cache: 'no-store',
          signal: AbortSignal.timeout(10000),
        });
        const json = (await res.json().catch(() => ({}))) as {
          error?: { code?: string; message?: string };
        };
        const msg = res.ok ? 'ok' : json?.error?.message || json?.error?.code || `HTTP ${res.status}`;
        attempts.push(`${label} -> HTTP ${res.status} ${msg}`.slice(0, 220));
        if (res.ok) return { ok: true, attempts };
        lastError = `${label}: HTTP ${res.status} ${msg}`;
        if (res.status === 429) {
          // Kuota update free habis — retry hanya membakar kuota periode berikut.
          return { ok: false, error: `${lastError} (kuota tulis Global Config free habis, reset ~30 hari)`, attempts };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'unknown';
        attempts.push(`${label} -> ERR ${msg}`.slice(0, 220));
        lastError = `${label}: ${msg}`;
      }
    }
  }
  return { ok: false, error: lastError, attempts };
}

export async function writeGlobalConfigItem(
  key: string,
  value: unknown,
  description: string,
): Promise<WriteResult> {
  return writeGlobalConfigItems([{ key, value, description }]);
}

/** Tulis uptime store + ringkasan run terakhir dalam satu request (hemat kuota). */
export async function writeCronRunCombined(store: UptimeStore, run: CronLastRun): Promise<WriteResult> {
  return writeGlobalConfigItems([
    { key: UPTIME_KEY, value: store, description: 'Uptime harian InstaBox (ditulis /api/cron)' },
    { key: CRON_LAST_RUN_KEY, value: run, description: 'Ringkasan run terakhir /api/cron (untuk analisa)' },
  ]);
}

export async function writeUptimeStore(store: UptimeStore): Promise<WriteResult> {
  return writeGlobalConfigItem(UPTIME_KEY, store, 'Uptime harian InstaBox (ditulis /api/cron)');
}

/** Baca ringkasan run cron terakhir dari Global Config (SDK read, tanpa token API). */
export async function readCronLastRun(): Promise<CronLastRun | null> {
  try {
    const value = await get<CronLastRun>(CRON_LAST_RUN_KEY);
    if (!value || typeof value !== 'object' || typeof value.hitAt !== 'number') {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

export async function writeCronLastRun(run: CronLastRun): Promise<WriteResult> {
  return writeGlobalConfigItem(CRON_LAST_RUN_KEY, run, 'Ringkasan run terakhir /api/cron (untuk analisa)');
}
