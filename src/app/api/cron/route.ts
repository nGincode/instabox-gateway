import { NextRequest, NextResponse } from 'next/server';
import { getWakeTargets } from '@/lib/instabox-control';
import { getRotationPlan, getNodeAliveMinutes, formatMinutes } from '@/lib/rotation';
import {
  readUptimeStore,
  readCronLastRun,
  writeCronRunCombined,
  emptyStore,
  type CronLastRun,
  type UptimeStore,
  type WriteResult,
} from '@/lib/uptime-store';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type WakeResult = {
  id: string;
  action: string;
  ok: boolean;
  status?: number;
  state?: string;
  error?: string;
  activeSlot: boolean;
};

type Machine = { id: string; base: string; headers: Record<string, string> };

type MachineInfo = {
  ok: boolean;
  status: number;
  state?: string;
  runStartedAt?: string | null;
  maxRunMinutes?: number;
  error?: string;
};

function flattenMachines(): Machine[] {
  return getWakeTargets().flatMap((target) => {
    const base = (target.apiUrl || process.env.INSTABOX_API_URL || 'https://api.instabox.sh').replace(/\/+$/, '');
    const headers = { Authorization: `Bearer ${target.apiKey}`, 'Content-Type': 'application/json' };
    return target.machineIds.map((raw) => {
      const id = raw.trim().startsWith('m_') ? raw.trim() : `m_${raw.trim()}`;
      return { id, base, headers };
    });
  });
}

function idemHeaders(machine: Machine, action: string): Record<string, string> {
  return {
    ...machine.headers,
    'Idempotency-Key': `gw-${action}-${machine.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`.slice(0, 200),
  };
}

async function readMachine(machine: Machine): Promise<MachineInfo> {
  try {
    const res = await fetch(`${machine.base}/v1/machines/${encodeURIComponent(machine.id)}`, {
      headers: machine.headers,
      cache: 'no-store',
    });
    const json = (await res.json().catch(() => ({}))) as {
      state?: string;
      runStartedAt?: string | null;
      maxRunMinutes?: number;
      error?: { message?: string };
      message?: string;
    };
    if (!res.ok) {
      return { ok: false, status: res.status, error: json?.error?.message || json?.message || 'status failed' };
    }
    return {
      ok: true,
      status: res.status,
      state: json?.state,
      runStartedAt: json?.runStartedAt ?? null,
      maxRunMinutes: typeof json?.maxRunMinutes === 'number' ? json.maxRunMinutes : undefined,
    };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : 'unknown' };
  }
}

async function act(machine: Machine, action: 'start' | 'resume' | 'suspend', state?: string): Promise<WakeResult> {
  try {
    const res = await fetch(`${machine.base}/v1/machines/${encodeURIComponent(machine.id)}/${action}`, {
      method: 'POST',
      headers: idemHeaders(machine, action),
      cache: 'no-store',
    });
    const json = (await res.json().catch(() => ({}))) as { state?: string; error?: { message?: string }; message?: string };
    return {
      id: machine.id,
      action,
      ok: res.ok,
      status: res.status,
      state: json?.state || state,
      error: res.ok ? undefined : json?.error?.message || json?.message,
      activeSlot: action !== 'suspend',
    };
  } catch (err) {
    return { id: machine.id, action, ok: false, error: err instanceof Error ? err.message : 'unknown', activeSlot: action !== 'suspend' };
  }
}

function elapsedMinutes(sinceIso?: string | null): number | null {
  if (!sinceIso) return null;
  const started = Date.parse(sinceIso);
  if (!Number.isFinite(started)) return null;
  return Math.max(0, Math.floor((Date.now() - started) / 60000));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function runCron(req: NextRequest): Promise<NextResponse> {
  const startedAt = Date.now();
  const authHeader = req.headers.get('authorization');
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const secret = process.env.INSTABOX_SECRET || '';
  const apiUrls = (process.env.INSTABOX_URLS || '')
    .split(',')
    .map((entry) => entry.trim().split('|')[0]?.replace(/\/+$/, '') ?? '')
    .filter((url) => url.startsWith('http'));

  const machines = flattenMachines();
  const plan = getRotationPlan(machines.length);
  const now = Date.now();

  // ==== data uptime persisten (Global Config) ====
  const previous = await readUptimeStore();
  const prevLastRun = await readCronLastRun();
  const store: UptimeStore =
    previous && previous.dayKey === plan.dayKey ? previous : emptyStore(plan.dayKey, plan.mode);
  store.updatedAt = previous?.dayKey === plan.dayKey ? previous.updatedAt : now;
  store.mode = plan.mode;

  const prevUpdatedAt = store.updatedAt;
  const gapMinutes = Math.min(600, Math.max(0, Math.floor((now - prevUpdatedAt) / 60000)));

  // ==== baca state semua mesin ====
  const infos = await Promise.all(machines.map((machine) => readMachine(machine)));

  for (let i = 0; i < machines.length; i += 1) {
    const machine = machines[i];
    const info = infos[i];
    if (!machine || !info) continue;
    const record =
      store.nodes[machine.id] ?? { aliveMinutes: 0, lastSeenAt: null, lastRefreshAt: null, ticks: 0, runningTicks: 0, refreshCount: 0 };
    record.ticks = (record.ticks ?? 0) + 1;
    if (info.ok && info.state === 'running') {
      // Tulis dibatasi interval (kuota free 250/bulan), jadi gap sejak tulis
      // terakhir bisa berjam-jam. Kalau node tercatat running di tulis
      // terakhir, kreditkan gap penuh (maks 600m); selain itu maks 30m.
      const wasRunningAtPersist =
        record.lastSeenAt !== null && record.lastSeenAt >= prevUpdatedAt - 1000;
      const credit = wasRunningAtPersist ? gapMinutes : Math.min(30, gapMinutes);
      record.aliveMinutes = Math.min(24 * 60, record.aliveMinutes + credit);
      record.lastSeenAt = now;
      record.runningTicks = (record.runningTicks ?? 0) + 1;
    }
    store.nodes[machine.id] = record;
  }

  // ==== kadangkan sesi: suspend singkat + resume, satu node per tick ====
  const refreshAfterMinutes = Number(process.env.INSTABOX_REFRESH_AFTER_MINUTES || '240');
  const refreshResults: WakeResult[] = [];
  const offlineResults: WakeResult[] = [];

  for (let i = 0; i < machines.length; i += 1) {
    const machine = machines[i];
    const info = infos[i];
    if (!machine || !info?.ok) continue;
    if (info.state === 'suspended' || info.state === 'stopped') {
      offlineResults.push(await act(machine, info.state === 'stopped' ? 'start' : 'resume', info.state));
    }
  }

  if (plan.mode === 'continuous') {
    const candidates = machines
      .map((machine, index) => {
        const info = infos[index];
        const record = store.nodes[machine.id];
        const elapsed = elapsedMinutes(info?.runStartedAt);
        const budget = info?.maxRunMinutes ? Math.max(60, info.maxRunMinutes) : 480;
        // Refresh sebelum max-run: sisa 30 menit. Limit baru setelah resume = 120,
        // jadi minimal 90 menit supaya tidak kena cooldown max-run.
        const threshold = Math.min(refreshAfterMinutes, Math.max(60, budget - 30));
        const recentlyRefreshed = record?.lastRefreshAt ? now - record.lastRefreshAt < 20 * 60 * 1000 : false;
        return { machine, info, elapsed, threshold, recentlyRefreshed };
      })
      .filter((c) => c.info?.ok && c.info.state === 'running' && c.elapsed !== null && c.elapsed >= c.threshold && !c.recentlyRefreshed)
      .sort((a, b) => (b.elapsed ?? 0) - (a.elapsed ?? 0));

    // Sisakan minimal 2 node hidup: maksimal 1 refresh per tick kalau cadangan tipis.
    let runningCount = infos.filter((info) => info.ok && info.state === 'running').length;
    let refreshedThisTick = 0;
    for (const pick of candidates) {
      const maxPerTick = runningCount <= 3 ? 1 : 2;
      if (refreshedThisTick >= maxPerTick) break;
      if (runningCount <= 2) break;
      const suspend = await act(pick.machine, 'suspend', pick.info?.state);
      refreshResults.push(suspend);
      if (!suspend.ok) continue;
      runningCount -= 1;
      refreshedThisTick += 1;
      await sleep(5000);
      const resume = await act(pick.machine, 'resume', 'suspended');
      refreshResults.push(resume);
      if (resume.ok) runningCount += 1;
      const record = store.nodes[pick.machine.id];
      if (record && resume.ok) {
        record.lastRefreshAt = now;
        record.refreshCount = (record.refreshCount ?? 0) + 1;
      }
    }
  }

  // Jaring pengaman: kalau tidak ada satu pun yang running (mis. semua kena
  // max-run/cooldown), coba hidupkan semua yang bisa; node yang cooldown akan
  // menolak dengan 409 dan dicoba lagi di tick berikutnya.
  const runningNow = infos.filter((info) => info.ok && info.state === 'running').length;
  if (runningNow === 0) {
    for (let i = 0; i < machines.length; i += 1) {
      const machine = machines[i];
      const info = infos[i];
      if (!machine || !info?.ok) continue;
      if (info.state === 'suspended' || info.state === 'stopped') {
        offlineResults.push(await act(machine, info.state === 'stopped' ? 'start' : 'resume', info.state));
      }
    }
  }

  const instaboxWake = [...refreshResults, ...offlineResults].sort((a, b) => Number(b.activeSlot) - Number(a.activeSlot));

  // ==== hit keepalive ke node yang seharusnya hidup ====
  const activeUrls = plan.phase === 'all' ? apiUrls : apiUrls.filter((url) => {
    const machine = machines[plan.activeIndex];
    return machine ? url.includes(machine.id.replace(/^m_/, '')) : false;
  });
  const hitUrls = activeUrls.length > 0 ? activeUrls : apiUrls;

  const results = await Promise.all(
    hitUrls.map(async (url) => {
      try {
        const res = await fetch(`${url}/api/process`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-instabox-secret': secret },
          body: JSON.stringify({ ping: true, source: 'cron', phase: plan.phase, dayKey: plan.dayKey }),
          cache: 'no-store',
        });
        return { url, ok: res.ok, status: res.status };
      } catch {
        return { url, ok: false, status: 500 };
      }
    })
  );

  const uptime = machines.map((machine, index) => {
    const record = store.nodes[machine.id];
    const aliveMinutes = record?.aliveMinutes ?? getNodeAliveMinutes(plan, index);
    return {
      id: machine.id,
      state: infos[index]?.state,
      running: infos[index]?.state === 'running',
      aliveMinutesToday: aliveMinutes,
      aliveToday: formatMinutes(aliveMinutes),
      maxDailyAliveMinutes: plan.maxDailyAliveMinutes,
      maxDailyAlive: formatMinutes(plan.maxDailyAliveMinutes),
    };
  });

  const durationMs = Date.now() - startedAt;

  // Ringkasan run ini disimpan ke Global Config (key: cron-last-run) supaya
  // run terakhir terbaca dari /api/status — scheduler gratis (cron-job.org)
  // tidak menampilkan response body.
  const lastRun: CronLastRun = {
    hitAt: now,
    durationMs,
    ok: results.some((r) => r.ok),
    dayKey: plan.dayKey,
    mode: plan.mode,
    phase: plan.phase,
    activeIndex: plan.activeIndex,
    activeMachineId: plan.activeIndex >= 0 ? machines[plan.activeIndex]?.id ?? null : null,
    maxDailyAliveMinutes: plan.maxDailyAliveMinutes,
    runningCount: runningNow,
    refreshedMachineId: refreshResults[0]?.id ?? null,
    tickDeltaMinutes: gapMinutes,
    results,
    uptime: uptime.map((u) => ({
      id: u.id,
      state: u.state,
      running: u.running,
      aliveMinutesToday: u.aliveMinutesToday,
      aliveToday: u.aliveToday,
    })),
    instaboxWake,
  };

  // ==== simpan data uptime + ringkasan run (satu PATCH gabungan) ====
  // Kuota tulis Global Config free hanya 250/bulan: tulis dibatasi interval
  // (default 4 jam ≈ 6×/hari) dan hanya pada tick pertama tiap bucket
  // interval, supaya kegagalan (mis. HTTP 429 kuota habis) tidak membakar
  // attempt di setiap tick 10 menit.
  const writeIntervalMinutes = Math.min(
    1440,
    Math.max(60, Number(process.env.INSTABOX_CRON_WRITE_INTERVAL_MINUTES || '240') || 240),
  );
  const writeIntervalMs = writeIntervalMinutes * 60000;
  const lastPersistedAt =
    prevLastRun?.hitAt ?? (previous?.dayKey === plan.dayKey ? prevUpdatedAt : 0);
  const bucketStart = Math.floor(now / writeIntervalMs) * writeIntervalMs;
  const inWriteWindow = now - bucketStart < 12 * 60000;
  const isWriteDue = now - lastPersistedAt >= writeIntervalMs;
  const shouldWrite = isWriteDue && inWriteWindow;

  let save: WriteResult;
  if (shouldWrite) {
    store.updatedAt = now;
    save = await writeCronRunCombined(store, lastRun);
  } else {
    save = {
      ok: false,
      skipped: true,
      error: isWriteDue
        ? 'menunggu bucket interval tulis berikutnya'
        : `tulis berikutnya setelah ${new Date(lastPersistedAt + writeIntervalMs).toISOString()}`,
      attempts: [],
    };
  }

  const payload = {
    hitAt: now,
    ok: results.some((r) => r.ok),
    dayKey: plan.dayKey,
    localTime: `${plan.timeZone} ${plan.localTime}`,
    mode: plan.mode,
    phase: plan.phase,
    activeIndex: plan.activeIndex,
    activeMachineId: lastRun.activeMachineId,
    maxDailyAliveMinutes: plan.maxDailyAliveMinutes,
    maxDailyAlive: formatMinutes(plan.maxDailyAliveMinutes),
    results,
    uptime,
    storeSaved: save.ok,
    storeSkipped: save.skipped ?? false,
    storeError: save.error,
    storeAttempts: save.attempts,
    storeWriteIntervalMinutes: writeIntervalMinutes,
    storeWriteDue: shouldWrite,
    refreshedMachineId: refreshResults[0]?.id ?? null,
    runningCount: runningNow,
    instaboxWake,
    durationMs: Date.now() - startedAt,
  };

  return NextResponse.json({
    ...payload,
    // combined write: uptime + cron-last-run tersimpan bersamaan atau tidak sama sekali
    lastRunSaved: save.ok,
    lastRunError: save.error,
    lastRunAttempts: save.attempts,
  });
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  return runCron(req);
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  return runCron(req);
}
