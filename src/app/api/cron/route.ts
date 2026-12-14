import { NextRequest, NextResponse } from 'next/server';
import { getWakeTargets } from '@/lib/instabox-control';
import { getRotationPlan, getNodeAliveMinutes, formatMinutes } from '@/lib/rotation';
import {
  readUptimeStoreDiag,
  writeCronRunCombined,
  writeCronWriteDiag,
  appendTickHistory,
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
      signal: AbortSignal.timeout(8000),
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
      signal: AbortSignal.timeout(10000),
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

  // ==== data uptime persisten (Turso, fallback Global Config) ====
  const {
    store: previous,
    source: prevSource,
    tursoError: tursoReadError,
    tursoStore,
    gcStore,
    gcError,
  } = await readUptimeStoreDiag();
  const store: UptimeStore =
    previous && previous.dayKey === plan.dayKey ? previous : emptyStore(plan.dayKey, plan.mode);
  store.updatedAt = previous?.dayKey === plan.dayKey ? previous.updatedAt : now;
  store.mode = plan.mode;

  const prevUpdatedAt = store.updatedAt;
  const gapMinutes = Math.min(600, Math.max(0, Math.floor((now - prevUpdatedAt) / 60000)));

  // Pencatat reset sesi: dipakai jalur refresh (suspend+resume) DAN jalur
  // bangunkan node offline (start/resume), supaya refreshCount/lastRefreshAt
  // di analytics akurat dan guard recentlyRefreshed konsisten.
  const markSessionReset = (machineId: string) => {
    const record = store.nodes[machineId];
    if (!record) return;
    record.lastRefreshAt = now;
    record.refreshCount = (record.refreshCount ?? 0) + 1;
  };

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
      // Tulis tiap tick (Turso), gap normal ≈ interval scheduler (±10m).
      // Kalau node running di tick terakhir DAN sekarang, kreditkan gap penuh
      // tapi dibatasi 60m — menutup tick hilang/terlambat scheduler tanpa
      // over-credit besar bila base store basi (mis. fallback seed lama).
      // Selain itu batasi 30m supaya node yang baru hidup tidak over-credit.
      const wasRunningAtPersist =
        record.lastSeenAt !== null && record.lastSeenAt >= prevUpdatedAt - 1000;
      const credit = wasRunningAtPersist ? Math.min(60, gapMinutes) : Math.min(30, gapMinutes);
      record.aliveMinutes = Math.min(24 * 60, record.aliveMinutes + credit);
      record.lastSeenAt = now;
      record.runningTicks = (record.runningTicks ?? 0) + 1;
    }
    store.nodes[machine.id] = record;
  }

  // ==== perbarui sesi: suspend singkat + resume, maks 2 node per tick ====
  const refreshAfterMinutes = Number(process.env.INSTABOX_REFRESH_AFTER_MINUTES || '240');
  const refreshResults: WakeResult[] = [];
  const offlineResults: WakeResult[] = [];

  // Bangunkan node offline secara paralel (operasi independen antar node).
  const offlineTargets = machines
    .map((machine, i) => ({ machine, info: infos[i] }))
    .filter((t) => t.info?.ok && (t.info.state === 'suspended' || t.info.state === 'stopped'));
  const offlineWakes = await Promise.all(
    offlineTargets.map((t) => act(t.machine, t.info?.state === 'stopped' ? 'start' : 'resume', t.info?.state)),
  );
  for (const wake of offlineWakes) {
    offlineResults.push(wake);
    if (wake.ok) markSessionReset(wake.id);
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
      if (resume.ok) markSessionReset(pick.machine.id);
    }
  }

  // Jaring pengaman: jangan sampai semua node mati. Kalau sisa yang running
  // < 2 (bukan hanya 0), baca ulang state SEGAR — snapshot awal tick bisa
  // basi karena refresh suspend/resume di atas — lalu bangunkan semua yang
  // suspended/stopped. Node cooldown menolak 409 dan dicoba tick berikutnya;
  // itu batas platform, tidak bisa ditimpa kode.
  let runningNow = infos.filter((info) => info.ok && info.state === 'running').length;
  if (plan.mode === 'continuous' && runningNow < 2) {
    const freshInfos = await Promise.all(machines.map((machine) => readMachine(machine)));
    for (let i = 0; i < machines.length; i += 1) {
      const fresh = freshInfos[i];
      if (fresh) infos[i] = fresh;
    }
    const freshRunning = freshInfos.filter((info) => info.ok && info.state === 'running').length;
    runningNow = freshRunning;
    if (freshRunning < 2) {
      const freshOffline = machines
        .map((machine, i) => ({ machine, info: freshInfos[i] }))
        .filter((t) => t.info?.ok && (t.info.state === 'suspended' || t.info.state === 'stopped'));
      const safetyWakes = await Promise.all(
        freshOffline.map((t) => act(t.machine, t.info?.state === 'stopped' ? 'start' : 'resume', t.info?.state)),
      );
      for (const wake of safetyWakes) {
        offlineResults.push(wake);
        if (wake.ok) markSessionReset(wake.id);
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
          signal: AbortSignal.timeout(8000),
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

  // Ringkasan run ini disimpan ke Turso (key: cron-last-run) supaya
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
    prevDayKey: previous?.dayKey ?? null,
    prevUpdatedAt: previous?.updatedAt ?? null,
    hasPrevious: previous !== null,
    prevSource,
    tursoReadError,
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

  // ==== simpan data uptime + ringkasan run (satu batch Turso) ====
  // Turso free tier: 10 juta rows written/bulan — tulis tiap tick aman
  // (~4.300 writes/bulan untuk interval 10 menit). Tidak ada throttle lagi;
  // throttle lama (4 jam, era kuota Global Config 250 writes/bulan) dicabut.
  store.updatedAt = now;
  const save: WriteResult = await writeCronRunCombined(store, lastRun);

  // Diagnostik tulis tick ini (best-effort; dibaca /api/status). Tanpa ini,
  // kegagalan tulis Turso hanya terlihat di response yang tak dilihat siapa pun.
  await writeCronWriteDiag({
    at: now,
    ok: save.ok,
    error: save.error,
    attempts: save.attempts,
    prevSource,
    prevDayKey: previous?.dayKey ?? null,
    tursoStoreDayKey: tursoStore?.dayKey ?? null,
    tursoStoreUpdatedAt: tursoStore?.updatedAt ?? null,
    gcStoreDayKey: gcStore?.dayKey ?? null,
    gcStoreUpdatedAt: gcStore?.updatedAt ?? null,
    gcError,
  }).catch(() => undefined);

  // Riwayat tick append-only untuk analisa mingguan; kegagalan tidak fatal.
  const history: WriteResult = await appendTickHistory(lastRun);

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
    storeBackend: process.env.TURSO_DATABASE_URL ? 'turso' : 'global-config-fallback',
    storeWriteIntervalMinutes: 0,
    storeWriteDue: true,
    historySaved: history.ok,
    historyError: history.error,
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
