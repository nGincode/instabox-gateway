import { getRotationPlan, getNodeAliveMinutes } from './rotation';

export interface InstaBoxRequestPayload {
  [key: string]: unknown;
}

export interface NodeConfig {
  apiUrl: string;
  terminalUrl: string;
}

export interface NodeAttemptLog {
  nodeIndex: number;
  url: string;
  status: 'success' | 'failed';
  latencyMs: number;
  attempts: number;
  error?: string;
}

export interface InstaBoxApiResponse<T = unknown> {
  success: boolean;
  message?: string;
  data?: T;
  error?: string;
  analytics: {
    totalConfiguredNodes: number;
    selectedNodeIndex?: number;
    selectedNodeUrl?: string;
    totalDurationMs: number;
    trace: NodeAttemptLog[];
  };
}

export interface NodeHealthStatus {
  node: number;
  url: string;
  terminalUrl: string;
  online: boolean;
  uptimeSeconds: number;
  uptimeFormatted: string;
  remainingSessionMinutes: number;
  lastHitAt: number | null;
  lastHitMinutesAgo: number | null;
  latencyMs: number;
  speedRating: 'Cepat' | 'Normal' | 'Cold-Wake' | 'Offline';
  error?: string;
  /** Jadwal rotasi: menit hidup hari ini (dihitung dari jam, tetap benar walau gateway restart). */
  todayAliveMinutes?: number;
  maxDailyAliveMinutes?: number;
  rotationActive?: boolean;
  /** Menit hidup hari ini hasil catatan /api/cron (Global Config). */
  storedAliveMinutes?: number;
}

export function formatUptime(seconds: number): string {
  if (seconds <= 0) return '0 jam 0 mnt';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours} jam ${minutes} mnt`;
}

function classifyLatency(online: boolean, latencyMs: number): NodeHealthStatus['speedRating'] {
  if (!online) return 'Offline';
  if (latencyMs < 400) return 'Cepat';
  if (latencyMs < 1500) return 'Normal';
  return 'Cold-Wake';
}

export function getConfiguredNodes(): NodeConfig[] {
  const raw = process.env.INSTABOX_URLS ?? '';
  return raw
    .split(',')
    .map((entry) => {
      const trimmed = entry.trim();
      const mdMatch = trimmed.match(/\((https?:\/\/[^)]+)\)/);
      const clean = (mdMatch?.[1] ?? trimmed).replace(/\/$/, '');

      const [apiPart, termPart] = clean.split('|');
      const apiUrl = (apiPart ?? '').trim();
      const terminalUrl =
        (termPart ?? '').trim() || apiUrl.replace('://3000-', '://7681-');

      return { apiUrl, terminalUrl };
    })
    .filter((n) => n.apiUrl.startsWith('http://') || n.apiUrl.startsWith('https://'));
}

export function getConfiguredUrls(): string[] {
  return getConfiguredNodes().map((n) => n.apiUrl);
}

async function fetchNodeWithWakeup<T>(
  baseUrl: string,
  path: string,
  payload: InstaBoxRequestPayload,
  maxRetries = 2
): Promise<{ ok: boolean; data?: T; error?: string; attempts: number; latencyMs: number }> {
  const secret = process.env.INSTABOX_SECRET;
  if (!secret) {
    return {
      ok: false,
      error: 'INSTABOX_SECRET belum dikonfigurasi',
      attempts: 0,
      latencyMs: 0,
    };
  }

  const startTime = Date.now();
  const targetUrl = `${baseUrl}${path}`;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 9000);

    try {
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-instabox-secret': secret,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
        cache: 'no-store',
      });

      clearTimeout(timeoutId);

      if ([502, 503, 504].includes(res.status) && attempt <= maxRetries) {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }

      if (!res.ok) {
        return {
          ok: false,
          error: `HTTP ${res.status}`,
          attempts: attempt,
          latencyMs: Date.now() - startTime,
        };
      }

      const json = (await res.json()) as T;
      return {
        ok: true,
        data: json,
        attempts: attempt,
        latencyMs: Date.now() - startTime,
      };
    } catch (err) {
      clearTimeout(timeoutId);
      if (attempt > maxRetries) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Network/Timeout error',
          attempts: attempt,
          latencyMs: Date.now() - startTime,
        };
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  return {
    ok: false,
    error: 'Max retries exceeded',
    attempts: maxRetries + 1,
    latencyMs: Date.now() - startTime,
  };
}

function rankIndicesByHealth(
  indices: number[],
  healthByIndex: Map<number, NodeHealthStatus>
): number[] {
  return [...indices].sort((a, b) => {
    const ha = healthByIndex.get(a);
    const hb = healthByIndex.get(b);
    const onlineA = ha?.online ? 1 : 0;
    const onlineB = hb?.online ? 1 : 0;
    if (onlineA !== onlineB) return onlineB - onlineA;
    const remA = ha?.remainingSessionMinutes ?? -1;
    const remB = hb?.remainingSessionMinutes ?? -1;
    if (remA !== remB) return remB - remA;
    const latA = ha?.latencyMs ?? Number.MAX_SAFE_INTEGER;
    const latB = hb?.latencyMs ?? Number.MAX_SAFE_INTEGER;
    return latA - latB;
  });
}

export async function dispatchToInstaBox<T = unknown>(
  payload: InstaBoxRequestPayload,
  preferredIndex?: number
): Promise<InstaBoxApiResponse<T>> {
  const overallStart = Date.now();
  const urls = getConfiguredUrls();
  const trace: NodeAttemptLog[] = [];

  if (urls.length === 0) {
    return {
      success: false,
      error: 'INSTABOX_URLS kosong atau belum diatur',
      analytics: {
        totalConfiguredNodes: 0,
        totalDurationMs: 0,
        trace,
      },
    };
  }

  let indices = urls.map((_, idx) => idx);
  if (
    typeof preferredIndex === 'number' &&
    preferredIndex >= 1 &&
    preferredIndex <= urls.length
  ) {
    const targetIdx = preferredIndex - 1;
    indices.splice(targetIdx, 1);
    indices.unshift(targetIdx);
  } else {
    // Tanpa preferensi: cek health dulu, prioritaskan node online + sisa sesi terbesar.
    try {
      const health = await checkAllNodesHealth();
      const healthByIndex = new Map<number, NodeHealthStatus>();
      for (const h of health) healthByIndex.set(h.node - 1, h);
      indices = rankIndicesByHealth(indices, healthByIndex);
    } catch {
      // fallback: urutan asli
    }
  }

  for (const idx of indices) {
    const url = urls[idx];
    if (!url) continue;

    const result = await fetchNodeWithWakeup<{
      success: boolean;
      message?: string;
      data?: T;
    }>(url, '/api/process', payload);

    if (result.ok && result.data) {
      trace.push({
        nodeIndex: idx + 1,
        url,
        status: 'success',
        latencyMs: result.latencyMs,
        attempts: result.attempts,
      });

      return {
        success: true,
        message: result.data.message,
        data: result.data.data,
        analytics: {
          totalConfiguredNodes: urls.length,
          selectedNodeIndex: idx + 1,
          selectedNodeUrl: url,
          totalDurationMs: Date.now() - overallStart,
          trace,
        },
      };
    }

    trace.push({
      nodeIndex: idx + 1,
      url,
      status: 'failed',
      latencyMs: result.latencyMs,
      attempts: result.attempts,
      error: result.error,
    });
  }

  return {
    success: false,
    error: 'Semua node InstaBox gagal merespons',
    analytics: {
      totalConfiguredNodes: urls.length,
      totalDurationMs: Date.now() - overallStart,
      trace,
    },
  };
}

export async function checkAllNodesHealth(): Promise<NodeHealthStatus[]> {
  const nodes = getConfiguredNodes();
  const now = Date.now();
  const rotation = getRotationPlan(nodes.length);
  const activeSet = new Set(rotation.activeIndices);

  return Promise.all(
    nodes.map(async (item, idx): Promise<NodeHealthStatus> => {
      const start = Date.now();
      try {
        const res = await fetch(`${item.apiUrl}/health`, {
          cache: 'no-store',
          signal: AbortSignal.timeout(6000),
        });
        const latencyMs = Date.now() - start;
        const data = (await res.json()) as {
          status?: string;
          uptime?: number;
          lastHitAt?: number;
        };

        const uptimeSeconds = data.uptime ?? 0;
        const lastHitAt = typeof data.lastHitAt === 'number' ? data.lastHitAt : null;
        const lastHitMinutesAgo =
          lastHitAt !== null ? Math.max(0, Math.floor((now - lastHitAt) / 60000)) : null;

        // Batas sesi InstaBox 8 jam = 480 menit
        const remainingSessionMinutes = Math.max(0, 480 - Math.floor(uptimeSeconds / 60));

        return {
          node: idx + 1,
          url: item.apiUrl,
          terminalUrl: item.terminalUrl,
          online: res.ok,
          uptimeSeconds,
          uptimeFormatted: formatUptime(uptimeSeconds),
          remainingSessionMinutes,
          lastHitAt,
          lastHitMinutesAgo,
          latencyMs,
          speedRating: classifyLatency(res.ok, latencyMs),
          todayAliveMinutes: getNodeAliveMinutes(rotation, idx),
          maxDailyAliveMinutes: rotation.maxDailyAliveMinutes,
          rotationActive: activeSet.has(idx),
        };
      } catch (err) {
        const latencyMs = Date.now() - start;
        return {
          node: idx + 1,
          url: item.apiUrl,
          terminalUrl: item.terminalUrl,
          online: false,
          uptimeSeconds: 0,
          uptimeFormatted: '0 jam 0 mnt',
          remainingSessionMinutes: 0,
          lastHitAt: null,
          lastHitMinutesAgo: null,
          latencyMs,
          speedRating: 'Offline',
          error: err instanceof Error ? err.message : 'Unreachable',
          todayAliveMinutes: getNodeAliveMinutes(rotation, idx),
          maxDailyAliveMinutes: rotation.maxDailyAliveMinutes,
          rotationActive: activeSet.has(idx),
        };
      }
    })
  );
}
