import { createClient, type Client } from '@libsql/client';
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
  /** Diagnostik baca store di awal tick (akar kredit 0 bila prev tak terbaca). */
  prevDayKey?: string | null;
  prevUpdatedAt?: number | null;
  hasPrevious?: boolean;
  prevSource?: string;
  tursoReadError?: boolean;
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
  // ada di store kalau tulisnya sukses. Hasil tulis live ada di response
  // /api/cron (storeSaved/storeAttempts) dan probe /api/status.
}

export function emptyStore(dayKey: string, mode: RotationMode): UptimeStore {
  return { dayKey, updatedAt: Date.now(), mode, nodes: {} };
}

export interface WriteResult {
  ok: boolean;
  skipped?: boolean;
  error?: string;
  /** Log tiap percobaan tulis: "sumberBackend/label -> HTTP status pesan". */
  attempts?: string[];
}

// ---------------------------------------------------------------------------
// Backend utama: Turso (libSQL) — KV table `kv`. Free tier: 5 GB storage,
// 10 juta rows written / 500 juta rows read per bulan — jauh di atas
// kebutuhan (2 row/tick, ~4.300 writes/bulan). Global Config hanya dibaca
// sekali sebagai seed saat Turso masih kosong, dan dipakai sebagai jalur
// tulis cadangan kalau Turso gagal (kuota Global Config free 250 writes/
// bulan, jadi TIDAK boleh jadi jalur utama).
// ---------------------------------------------------------------------------

let tursoClient: Client | null = null;
let tursoReady: Promise<void> | null = null;

export function tursoConfigured(): boolean {
  return Boolean(process.env.TURSO_DATABASE_URL?.trim() && process.env.TURSO_AUTH_TOKEN?.trim());
}

function getTursoClient(): Client | null {
  if (!tursoConfigured()) return null;
  if (!tursoClient) {
    tursoClient = createClient({
      url: process.env.TURSO_DATABASE_URL!.trim(),
      authToken: process.env.TURSO_AUTH_TOKEN!.trim(),
    });
  }
  return tursoClient;
}

function ensureTursoTable(): Promise<void> {
  if (!tursoReady) {
    const client = getTursoClient();
    if (!client) return Promise.resolve();
    tursoReady = client
      .batch(
        [
          {
            sql: 'CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)',
          },
          {
            sql: 'CREATE TABLE IF NOT EXISTS tick_history (hit_at INTEGER PRIMARY KEY, day_key TEXT NOT NULL, duration_ms INTEGER NOT NULL, ok INTEGER NOT NULL, running_count INTEGER NOT NULL, tick_delta_minutes INTEGER NOT NULL, refreshed_machine_id TEXT NOT NULL, nodes_json TEXT NOT NULL)',
          },
        ],
        'write',
      )
      .then(() => undefined)
      .catch((err) => {
        tursoReady = null;
        throw err;
      });
  }
  return tursoReady;
}

const TURSO_BACKOFF_MS = [400, 1200];

/**
 * Jalankan operasi Turso dengan retry (maks 3 percobaan, backoff 400/1200ms).
 * Terbukti di prod: panggilan pertama dari instance dingin sesaat gagal
 * (cold start/TLS/network) — tanpa retry tick jatuh ke seed Global Config
 * basi. ensureTursoTable di-reset tiap kegagalan agar batch CREATE diulang.
 */
async function withTursoRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await ensureTursoTable();
      return await fn();
    } catch (err) {
      lastErr = err;
      tursoReady = null;
      if (attempt < TURSO_BACKOFF_MS.length) {
        await new Promise((resolve) => setTimeout(resolve, TURSO_BACKOFF_MS[attempt]));
      }
    }
  }
  throw lastErr;
}

async function tursoGet<T>(key: string): Promise<T | null> {
  const client = getTursoClient();
  if (!client) return null;
  const res = await withTursoRetry(() =>
    client.execute({ sql: 'SELECT value FROM kv WHERE key = ?', args: [key] }),
  );
  const raw = res.rows[0]?.value;
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function tursoSetItems(items: { key: string; value: unknown }[]): Promise<WriteResult> {
  const client = getTursoClient();
  if (!client) return { ok: false, skipped: true, error: 'TURSO_DATABASE_URL/TURSO_AUTH_TOKEN belum ada', attempts: [] };
  const attempts: string[] = [];
  try {
    const now = Date.now();
    await withTursoRetry(() =>
      client.batch(
        items.map((item) => ({
          sql: 'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
          args: [item.key, JSON.stringify(item.value), now],
        })),
        'write',
      ),
    );
    attempts.push(`turso/write -> ok (${items.map((i) => i.key).join(',')})`);
    return { ok: true, attempts };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown';
    attempts.push(`turso/write(batch) -> ERR ${msg}`.slice(0, 220));
    // Batch gagal — coba per item berurutan (jalur tulis tunggal terbukti
    // bisa saat batch dua item gagal di instance dingin).
    try {
      const now = Date.now();
      for (const item of items) {
        await withTursoRetry(() =>
          client.execute({
            sql: 'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
            args: [item.key, JSON.stringify(item.value), now],
          }),
        );
      }
      attempts.push(`turso/write(sequential) -> ok (${items.map((i) => i.key).join(',')})`);
      return { ok: true, attempts };
    } catch (err2) {
      const msg2 = err2 instanceof Error ? err2.message : 'unknown';
      attempts.push(`turso/write(sequential) -> ERR ${msg2}`.slice(0, 220));
      return { ok: false, error: `turso/write: ${msg}; sequential: ${msg2}`, attempts };
    }
  }
}

// ---------------------------------------------------------------------------
// Riwayat tick (append-only) untuk analisa mingguan. Satu row per tick;
// ukuran ±0,5 KB/row → ±26 MB/tahun, aman di free tier 5 GB.
// ---------------------------------------------------------------------------

export interface TickHistoryRow {
  hitAt: number;
  dayKey: string;
  durationMs: number;
  ok: boolean;
  runningCount: number;
  tickDeltaMinutes: number;
  refreshedMachineId: string | null;
  nodes: { id: string; aliveMinutes: number; running: boolean }[];
}

/** Catat satu tick ke tick_history. Kegagalan tidak fatal (tick tetap sukses). */
export async function appendTickHistory(run: CronLastRun): Promise<WriteResult> {
  const client = getTursoClient();
  if (!client) return { ok: false, skipped: true, error: 'TURSO belum terkonfigurasi', attempts: [] };
  try {
    await ensureTursoTable();
    await client.execute({
      sql: 'INSERT OR IGNORE INTO tick_history (hit_at, day_key, duration_ms, ok, running_count, tick_delta_minutes, refreshed_machine_id, nodes_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      args: [
        run.hitAt,
        run.dayKey,
        run.durationMs,
        run.ok ? 1 : 0,
        run.runningCount,
        run.tickDeltaMinutes,
        run.refreshedMachineId ?? '',
        JSON.stringify(
          run.uptime.map((u) => ({ id: u.id, alive: u.aliveMinutesToday, running: u.running })),
        ),
      ],
    });
    return { ok: true, attempts: ['turso/history -> ok'] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown';
    return { ok: false, error: `turso/history: ${msg}`, attempts: [`turso/history -> ERR ${msg}`.slice(0, 220)] };
  }
}

/** Baca riwayat tick sejak `sinceMs` (urutan menaik). Gagal/kosong → []. */
export async function readTickHistory(sinceMs: number): Promise<TickHistoryRow[]> {
  const client = getTursoClient();
  if (!client) return [];
  try {
    await ensureTursoTable();
    const res = await client.execute({
      sql: 'SELECT hit_at, day_key, duration_ms, ok, running_count, tick_delta_minutes, refreshed_machine_id, nodes_json FROM tick_history WHERE hit_at >= ? ORDER BY hit_at ASC',
      args: [sinceMs],
    });
    const rows: TickHistoryRow[] = [];
    for (const r of res.rows) {
      let nodes: TickHistoryRow['nodes'] = [];
      try {
        const parsed = JSON.parse(String(r.nodes_json ?? '[]')) as unknown;
        if (Array.isArray(parsed)) {
          nodes = parsed
            .filter((n) => typeof n === 'object' && n !== null)
            .map((n) => {
              const o = n as { id?: unknown; alive?: unknown; running?: unknown };
              return {
                id: String(o.id ?? ''),
                aliveMinutes: typeof o.alive === 'number' ? o.alive : 0,
                running: o.running === true,
              };
            })
            .filter((n) => n.id.length > 0);
        }
      } catch {
        nodes = [];
      }
      rows.push({
        hitAt: Number(r.hit_at ?? 0),
        dayKey: String(r.day_key ?? ''),
        durationMs: Number(r.duration_ms ?? 0),
        ok: Number(r.ok ?? 0) === 1,
        runningCount: Number(r.running_count ?? 0),
        tickDeltaMinutes: Number(r.tick_delta_minutes ?? 0),
        refreshedMachineId: String(r.refreshed_machine_id ?? '') || null,
        nodes,
      });
    }
    return rows.filter((r) => r.hitAt > 0 && r.dayKey.length > 0);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Global Config — read (seed/fallback) + write cadangan (REST PATCH).
// ---------------------------------------------------------------------------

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

/** Tulis item-item ke Global Config via REST API dalam SATU request PATCH (jalur cadangan saja). */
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

// ---------------------------------------------------------------------------
// Baca: Turso dulu; kalau kosong/gagal, seed dari Global Config (sekali,
// lalu ditulis ke Turso supaya tick berikutnya tidak membaca Global Config).
// ---------------------------------------------------------------------------

function isValidStore(value: unknown): value is UptimeStore {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as UptimeStore).dayKey === 'string' &&
    typeof (value as UptimeStore).nodes === 'object'
  );
}

function isValidCronLastRun(value: unknown): value is CronLastRun {
  return typeof value === 'object' && value !== null && typeof (value as CronLastRun).hitAt === 'number';
}

export interface UptimeStoreDiag {
  store: UptimeStore | null;
  source: 'turso' | 'global-config' | 'none';
  tursoError: boolean;
  tursoStore: UptimeStore | null;
  gcStore: UptimeStore | null;
  gcError: boolean;
}

export const WRITE_DIAG_KEY = 'cron-write-diag';

export interface CronWriteDiag {
  at: number;
  ok: boolean;
  error?: string;
  attempts?: string[];
  prevSource?: string;
  prevDayKey?: string | null;
  tursoStoreDayKey?: string | null;
  tursoStoreUpdatedAt?: number | null;
  gcStoreDayKey?: string | null;
  gcStoreUpdatedAt?: number | null;
  gcError?: boolean;
}

export async function writeCronWriteDiag(diag: CronWriteDiag): Promise<WriteResult> {
  return writeKvItems([{ key: WRITE_DIAG_KEY, value: diag, description: 'Diagnostik hasil tulis tick cron' }]);
}

export async function readCronWriteDiag(): Promise<CronWriteDiag | null> {
  try {
    const fromTurso = await tursoGet<CronWriteDiag>(WRITE_DIAG_KEY);
    if (fromTurso && typeof fromTurso.at === 'number') return fromTurso;
  } catch {
    // lanjut ke GC
  }
  try {
    const value = await get<CronWriteDiag>(WRITE_DIAG_KEY);
    return value && typeof value.at === 'number' ? value : null;
  } catch {
    return null;
  }
}

export async function readUptimeStoreDiag(): Promise<UptimeStoreDiag> {
  let tursoError = false;
  let fromTurso: UptimeStore | null = null;
  try {
    fromTurso = await tursoGet<UptimeStore>(UPTIME_KEY);
  } catch {
    tursoError = true;
  }
  const tursoValid = isValidStore(fromTurso) ? fromTurso : null;

  let fromGlobal: UptimeStore | null = null;
  let gcError = false;
  try {
    const value = await get<UptimeStore>(UPTIME_KEY);
    if (isValidStore(value)) fromGlobal = value;
  } catch {
    gcError = true;
    // GC tak terbaca — pakai apa pun yang ada dari Turso.
  }

  // Terbukti di prod: Turso bisa memegang store basi berhari-hari (seed lama)
  // sementara store segar ada di Global Config (fallback tulis tick).
  // Turso-selalu-dulu membuat tick membaca hari lama terus-menerus dan
  // kredit aliveMinutes selalu 0. Pilih yang updatedAt-nya paling baru.
  const diag = { tursoStore: tursoValid, gcStore: fromGlobal, gcError };
  if (tursoValid && fromGlobal) {
    return fromGlobal.updatedAt > tursoValid.updatedAt
      ? { store: fromGlobal, source: 'global-config', tursoError, ...diag }
      : { store: tursoValid, source: 'turso', tursoError, ...diag };
  }
  if (tursoValid) return { store: tursoValid, source: 'turso', tursoError, ...diag };
  if (fromGlobal) {
    // Seed Turso HANYA bila Turso terjangkau tapi masih kosong (migrasi awal).
    if (!tursoError) {
      void tursoSetItems([{ key: UPTIME_KEY, value: fromGlobal }]).catch(() => undefined);
    }
    return { store: fromGlobal, source: 'global-config', tursoError, ...diag };
  }
  return { store: null, source: 'none', tursoError, ...diag };
}

export async function readUptimeStore(): Promise<UptimeStore | null> {
  return (await readUptimeStoreDiag()).store;
}

/** Baca ringkasan run cron terakhir dari Turso (fallback Global Config + seed). */
export async function readCronLastRun(): Promise<CronLastRun | null> {
  let tursoError = false;
  try {
    const fromTurso = await tursoGet<CronLastRun>(CRON_LAST_RUN_KEY);
    if (isValidCronLastRun(fromTurso)) return fromTurso;
  } catch {
    tursoError = true;
    // jatuh ke Global Config (tanpa seed-write, alasan sama seperti di atas)
  }
  try {
    const value = await get<CronLastRun>(CRON_LAST_RUN_KEY);
    if (!isValidCronLastRun(value)) return null;
    if (!tursoError) {
      void tursoSetItems([{ key: CRON_LAST_RUN_KEY, value }]).catch(() => undefined);
    }
    return value;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Tulis: Turso utama. Kalau Turso tidak terkonfigurasi/gagal, fallback ke
// Global Config (satu PATCH gabungan) supaya data tidak hilang.
// ---------------------------------------------------------------------------

async function writeKvItems(
  items: { key: string; value: unknown; description: string }[],
): Promise<WriteResult> {
  if (!tursoConfigured()) {
    // JANGAN fallback menulis ke Global Config di sini: kuota free-nya hanya
    // 250 writes/bulan dan sudah habis. Tulis tiap tick tanpa Turso akan
    // membakarnya lagi. Diagnostik /api/status (hasTurso:false) memberi tahu
    // env yang belum dipasang.
    return {
      ok: false,
      skipped: true,
      error: 'TURSO_DATABASE_URL/TURSO_AUTH_TOKEN belum terkonfigurasi — tulis dilewati',
      attempts: [],
    };
  }
  const r = await tursoSetItems(items);
  if (r.ok) return r;
  const gc = await writeGlobalConfigItems(items);
  return {
    ok: gc.ok,
    error: gc.ok ? undefined : `${r.error}; global-config fallback: ${gc.error ?? 'gagal'}`,
    attempts: [...(r.attempts ?? []), ...(gc.attempts ?? [])],
  };
}

/** Tulis uptime store + ringkasan run terakhir sekaligus (satu batch Turso). */
export async function writeCronRunCombined(store: UptimeStore, run: CronLastRun): Promise<WriteResult> {
  return writeKvItems([
    { key: UPTIME_KEY, value: store, description: 'Uptime harian InstaBox (ditulis /api/cron)' },
    { key: CRON_LAST_RUN_KEY, value: run, description: 'Ringkasan run terakhir /api/cron (untuk analisa)' },
  ]);
}

export async function writeUptimeStore(store: UptimeStore): Promise<WriteResult> {
  return writeKvItems([
    { key: UPTIME_KEY, value: store, description: 'Uptime harian InstaBox (ditulis /api/cron)' },
  ]);
}

export async function writeCronLastRun(run: CronLastRun): Promise<WriteResult> {
  return writeKvItems([
    { key: CRON_LAST_RUN_KEY, value: run, description: 'Ringkasan run terakhir /api/cron (untuk analisa)' },
  ]);
}
