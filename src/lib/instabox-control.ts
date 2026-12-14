export type InstaboxAction = 'status' | 'start' | 'resume' | 'suspend' | 'stop';

export type WakeTarget = { apiKey: string; machineIds: string[]; apiUrl?: string };

export type InstaboxActionResult = {
  id: string;
  action: string;
  ok: boolean;
  status?: number;
  state?: string;
  desiredState?: string;
  error?: string;
  /** Data sesi VM dari platform (hanya terisi pada action 'status'). */
  runStartedAt?: string | null;
  maxRunMinutes?: number;
  cooldownUntil?: string | null;
  autoSuspendAfterSeconds?: number;
  createdAt?: string;
};

export function getWakeTargets(): WakeTarget[] {
  const json = process.env.INSTABOX_WAKE_TARGETS;
  if (json) {
    try {
      const parsed = JSON.parse(json) as Array<Record<string, unknown>>;
      return parsed
        .map((t) => {
          const machineIdsRaw = t.machineId ?? t.machine_id ?? t.id ?? t.machineIds ?? t.machine_ids ?? t.ids;
          const machineIds = Array.isArray(machineIdsRaw)
            ? machineIdsRaw.map((s) => String(s).trim()).filter(Boolean)
            : String(machineIdsRaw || '')
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean);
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
  const machineIds = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!apiKey || machineIds.length === 0) return [];
  return [{ apiKey, machineIds }];
}

function normalizeMachineId(id: string): string {
  const v = id.trim();
  if (!v) return v;
  return v.startsWith('m_') ? v : `m_${v}`;
}

function findTargetForMachine(machineId: string): { target: WakeTarget; apiUrl: string } | null {
  const targets = getWakeTargets();
  const needle = normalizeMachineId(machineId);
  for (const target of targets) {
    if (target.machineIds.map(normalizeMachineId).includes(needle)) {
      const apiUrl = (target.apiUrl || process.env.INSTABOX_API_URL || 'https://api.instabox.sh').replace(/\/+$/, '');
      return { target, apiUrl };
    }
  }
  return null;
}

/** True bila machineId terdaftar di WAKE_TARGETS / mode single-key. */
export function hasWakeTarget(machineId: string): boolean {
  return findTargetForMachine(machineId) !== null;
}

export function resolveTargetByIndex(nodeIndex: number): { machineId: string; apiKey: string; apiUrl: string } | null {
  // nodeIndex is 1-based from UI.
  const targets = getWakeTargets();
  const flat: Array<{ machineId: string; apiKey: string; apiUrl: string }> = [];
  for (const t of targets) {
    const apiUrl = (t.apiUrl || process.env.INSTABOX_API_URL || 'https://api.instabox.sh').replace(/\/+$/, '');
    for (const id of t.machineIds) flat.push({ machineId: normalizeMachineId(id), apiKey: t.apiKey, apiUrl });
  }
  const idx = nodeIndex - 1;
  if (idx < 0 || idx >= flat.length) return null;
  return flat[idx] ?? null;
}

export async function runInstaboxAction(opts: {
  machineId?: string;
  nodeIndex?: number;
  action: InstaboxAction;
}): Promise<InstaboxActionResult> {
  let machineId = opts.machineId?.trim() ? normalizeMachineId(opts.machineId) : '';
  let apiKey = '';
  let apiUrl = (process.env.INSTABOX_API_URL || 'https://api.instabox.sh').replace(/\/+$/, '');

  if (machineId) {
    const found = findTargetForMachine(machineId);
    if (found) {
      apiKey = found.target.apiKey;
      apiUrl = found.apiUrl;
    }
  } else if (typeof opts.nodeIndex === 'number') {
    const found = resolveTargetByIndex(opts.nodeIndex);
    if (found) {
      machineId = found.machineId;
      apiKey = found.apiKey;
      apiUrl = found.apiUrl;
    }
  }

  if (!machineId) {
    return { id: '', action: opts.action, ok: false, error: 'machineId/nodeIndex tidak ter-resolve (cek INSTABOX_WAKE_TARGETS/INSTABOX_MACHINE_IDS)' };
  }

  // Fallback: single-key mode envs can still be used if target wasn't found by id.
  if (!apiKey) {
    const envKey = (process.env.INSTABOX_API_KEY || '').trim();
    if (envKey) apiKey = envKey;
  }
  if (!apiKey) {
    return { id: machineId, action: opts.action, ok: false, error: 'INSTABOX_API_KEY / apiKey target tidak ditemukan' };
  }

  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
  const base = `${apiUrl}/v1/machines/${encodeURIComponent(machineId)}`;

  try {
    if (opts.action === 'status') {
      const r = await fetch(base, { headers, cache: 'no-store' });
      const j = await r.json().catch(() => ({} as any));
      if (!r.ok) return { id: machineId, action: 'status', ok: false, status: r.status, error: j?.error?.message || j?.message || 'status failed' };
      return {
        id: machineId,
        action: 'status',
        ok: true,
        status: r.status,
        state: j?.state,
        desiredState: j?.desiredState,
        runStartedAt: typeof j?.runStartedAt === 'string' ? j.runStartedAt : null,
        maxRunMinutes: typeof j?.maxRunMinutes === 'number' ? j.maxRunMinutes : undefined,
        cooldownUntil: typeof j?.cooldownUntil === 'string' ? j.cooldownUntil : null,
        autoSuspendAfterSeconds: typeof j?.autoSuspendAfterSeconds === 'number' ? j.autoSuspendAfterSeconds : undefined,
        createdAt: typeof j?.createdAt === 'string' ? j.createdAt : undefined,
      };
    }

    const endpoint =
      opts.action === 'resume' ? `${base}/resume` :
      opts.action === 'start' ? `${base}/start` :
      opts.action === 'suspend' ? `${base}/suspend` :
      opts.action === 'stop' ? `${base}/stop` :
      null;

    if (!endpoint) return { id: machineId, action: opts.action, ok: false, error: 'action tidak didukung' };

    const idempotencyKey = `gw-${opts.action}-${machineId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`.slice(0, 200);
    const r = await fetch(endpoint, { method: 'POST', headers: { ...headers, 'Idempotency-Key': idempotencyKey }, cache: 'no-store' });
    const j = await r.json().catch(() => ({} as any));
    if (!r.ok) {
      return {
        id: machineId,
        action: opts.action,
        ok: false,
        status: r.status,
        state: j?.state,
        desiredState: j?.desiredState,
        error: j?.error?.message || j?.message || `${opts.action} failed`,
      };
    }
    return { id: machineId, action: opts.action, ok: true, status: r.status, state: j?.state, desiredState: j?.desiredState };
  } catch (err) {
    return { id: machineId, action: opts.action, ok: false, error: err instanceof Error ? err.message : 'unknown error' };
  }
}
