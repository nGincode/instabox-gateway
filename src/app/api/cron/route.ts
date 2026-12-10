import { NextRequest, NextResponse } from 'next/server';
import { getWakeTargets } from '@/lib/instabox-control';
import { getRotationPlan, getNodeAliveMinutes, formatMinutes } from '@/lib/rotation';

export const dynamic = 'force-dynamic';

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
    'Idempotency-Key': `gw-cron-${action}-${machine.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`.slice(0, 200),
  };
}

async function readState(machine: Machine): Promise<{ ok: boolean; status: number; state?: string; error?: string }> {
  const res = await fetch(`${machine.base}/v1/machines/${encodeURIComponent(machine.id)}`, {
    headers: machine.headers,
    cache: 'no-store',
  });
  const json = (await res.json().catch(() => ({}))) as { state?: string; error?: { message?: string }; message?: string };
  if (!res.ok) {
    return { ok: false, status: res.status, error: json?.error?.message || json?.message || 'status failed' };
  }
  return { ok: true, status: res.status, state: json?.state };
}

async function act(machine: Machine, action: 'start' | 'resume' | 'suspend', currentState?: string): Promise<WakeResult> {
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
    state: json?.state || currentState,
    error: res.ok ? undefined : json?.error?.message || json?.message,
    activeSlot: action !== 'suspend',
  };
}

async function syncMachine(machine: Machine, shouldRun: boolean): Promise<WakeResult> {
  try {
    const current = await readState(machine);
    if (!current.ok) {
      return { id: machine.id, action: 'get', ok: false, status: current.status, error: current.error, activeSlot: shouldRun };
    }

    const state = current.state;
    if (shouldRun) {
      if (state === 'running') return { id: machine.id, action: 'none', ok: true, status: 200, state, activeSlot: true };
      const action = state === 'stopped' ? 'start' : 'resume';
      const result = await act(machine, action, state);
      return { ...result, ok: result.ok, activeSlot: true };
    }

    if (state === 'running') {
      const result = await act(machine, 'suspend', state);
      return { ...result, activeSlot: false };
    }
    return { id: machine.id, action: 'none', ok: true, status: 200, state, activeSlot: false };
  } catch (err) {
    return {
      id: machine.id,
      action: 'error',
      ok: false,
      error: err instanceof Error ? err.message : 'unknown',
      activeSlot: shouldRun,
    };
  }
}

async function runCron(req: NextRequest): Promise<NextResponse> {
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
  const activeSet = new Set(plan.activeIndices);

  // Hidupkan dulu node slot aktif, baru suspend sisanya (hindari downtime).
  const activeResults = await Promise.all(
    machines.map((machine, index) => (activeSet.has(index) ? syncMachine(machine, true) : Promise.resolve(null)))
  );
  const idleResults = await Promise.all(
    machines.map((machine, index) => (activeSet.has(index) ? Promise.resolve(null) : syncMachine(machine, false)))
  );
  const instaboxWake = [...activeResults, ...idleResults]
    .filter((result): result is WakeResult => Boolean(result))
    .sort((a, b) => Number(b.activeSlot) - Number(a.activeSlot));

  // Keepalive hanya ke node yang seharusnya hidup.
  const activeUrls = plan.phase === 'all'
    ? apiUrls
    : apiUrls.filter((url) => {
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

  const uptime = machines.map((machine, index) => ({
    id: machine.id,
    activeSlot: activeSet.has(index),
    todayAliveMinutes: getNodeAliveMinutes(plan, index),
    todayAlive: formatMinutes(getNodeAliveMinutes(plan, index)),
    maxDailyAliveMinutes: plan.maxDailyAliveMinutes,
    maxDailyAlive: formatMinutes(plan.maxDailyAliveMinutes),
  }));

  return NextResponse.json({
    hitAt: Date.now(),
    ok: results.some((r) => r.ok),
    dayKey: plan.dayKey,
    localTime: `${plan.timeZone} ${plan.localTime}`,
    phase: plan.phase,
    rotationHours: plan.slotHours,
    rotationSlots: plan.rotationSlots,
    activeIndex: plan.activeIndex,
    activeMachineId: plan.activeIndex >= 0 ? machines[plan.activeIndex]?.id ?? null : null,
    activeMachineIds: plan.activeIndices.map((index) => machines[index]?.id).filter(Boolean),
    maxDailyAliveMinutes: plan.maxDailyAliveMinutes,
    maxDailyAlive: formatMinutes(plan.maxDailyAliveMinutes),
    results,
    uptime,
    instaboxWake,
  });
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  return runCron(req);
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  return runCron(req);
}
