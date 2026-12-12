import type { NodeHealthStatus } from './instabox';
import { getRotationPlan } from './rotation';
import { readUptimeStore, type TickHistoryRow, type UptimeStore } from './uptime-store';

export type RiskLevel = 'rendah' | 'sedang' | 'tinggi';

export interface NodeUptimeAnalytics {
  node: number;
  machineId: string | null;
  aliveMinutes: number;
  targetMinutes: number;
  remainingMinutes: number;
  progressPct: number;
  observedUptimePct: number | null;
  etaMinutes: number | null;
  refreshCount: number;
  lastRefreshMinutesAgo: number | null;
  risk: RiskLevel;
  notes: string[];
}

export interface UptimeAnalytics {
  mode: string;
  dayKey: string;
  localTime: string;
  timeZone: string;
  elapsedMinutes: number;
  targetMinutes: number;
  cronFreshMinutes: number | null;
  nodes: NodeUptimeAnalytics[];
  totals: {
    aliveMinutes: number;
    targetMinutes: number;
    progressPct: number;
    runningCount: number;
    estimatedProbabilityPct: number;
  };
  risks: string[];
}

function machineIdFromUrl(url: string): string | null {
  try {
    const host = new URL(url).hostname;
    const m = host.match(/^(?:3000|7681)-([a-z0-9]+)\./i);
    return m?.[1] ? `m_${m[1]}` : null;
  } catch {
    return null;
  }
}

const clamp01 = (n: number): number => Math.max(0, Math.min(1, n));

export function analyzeUptime(nodes: NodeHealthStatus[], store: UptimeStore | null): UptimeAnalytics {
  const plan = getRotationPlan(nodes.length);
  const targetMinutes = plan.maxDailyAliveMinutes;
  const elapsedMinutes = plan.minutesSinceMidnight;
  // "Kesegaran cron" = yang paling segar antara umur store (Turso, ditulis
  // tiap tick) dan hit keepalive terakhir ke node (lastHitAt dari /health).
  // Store segar membuktikan tick terakhir selesai menulis; hit node terbaru
  // membuktikan keepalive benar-benar mendarat di node.
  const storeAgeMinutes = store ? Math.max(0, Math.floor((Date.now() - store.updatedAt) / 60000)) : null;
  const nodeHitAges = nodes
    .map((n) => n.lastHitMinutesAgo)
    .filter((v): v is number => typeof v === 'number');
  const nodeHitAgeMinutes = nodeHitAges.length > 0 ? Math.min(...nodeHitAges) : null;
  const cronFreshMinutes =
    storeAgeMinutes !== null && nodeHitAgeMinutes !== null
      ? Math.min(storeAgeMinutes, nodeHitAgeMinutes)
      : (storeAgeMinutes ?? nodeHitAgeMinutes);

  const perNode = nodes.map((node): NodeUptimeAnalytics => {
    const machineId = machineIdFromUrl(node.url);
    const record = machineId ? store?.nodes[machineId] : undefined;
    const aliveMinutes = record?.aliveMinutes ?? node.storedAliveMinutes ?? 0;
    const remainingMinutes = Math.max(0, targetMinutes - aliveMinutes);
    const progressPct = targetMinutes > 0 ? Math.min(100, (aliveMinutes / targetMinutes) * 100) : 0;
    const observedUptimePct =
      record?.ticks && record.ticks > 0 ? ((record.runningTicks ?? 0) / record.ticks) * 100 : null;
    const coverage = elapsedMinutes > 0 ? aliveMinutes / elapsedMinutes : 0;
    const etaMinutes = remainingMinutes === 0 ? 0 : coverage > 0.05 ? Math.ceil(remainingMinutes / coverage) : null;
    const lastRefreshMinutesAgo = record?.lastRefreshAt
      ? Math.max(0, Math.floor((Date.now() - record.lastRefreshAt) / 60000))
      : null;

    const notes: string[] = [];
    let risk: RiskLevel = 'rendah';

    if (!node.online) {
      risk = 'tinggi';
      notes.push('Node tidak merespons /health.');
    }
    if (store && cronFreshMinutes !== null && cronFreshMinutes > 40) {
      risk = 'tinggi';
      notes.push(`Data cron basi ${cronFreshMinutes} menit (scheduler mungkin berhenti).`);
    }
    if (observedUptimePct !== null && observedUptimePct < 90) {
      risk = risk === 'tinggi' ? 'tinggi' : 'sedang';
      notes.push(`Tercatat hidup ${observedUptimePct.toFixed(1)}% dari pengamatan cron.`);
    }
    if (remainingMinutes > 0 && etaMinutes !== null && elapsedMinutes + etaMinutes > 24 * 60) {
      risk = risk === 'tinggi' ? 'tinggi' : 'sedang';
      notes.push('Proyeksi belum mencapai 24 jam sebelum tengah malam.');
    }
    if (remainingMinutes === 0) notes.push('Target 24 jam tercapai.');

    return {
      node: node.node,
      machineId,
      aliveMinutes,
      targetMinutes,
      remainingMinutes,
      progressPct,
      observedUptimePct,
      etaMinutes,
      refreshCount: record?.refreshCount ?? 0,
      lastRefreshMinutesAgo,
      risk,
      notes,
    };
  });

  const aliveMinutes = perNode.reduce((sum, n) => sum + n.aliveMinutes, 0);
  const targetSum = targetMinutes * Math.max(1, perNode.length);
  const runningCount = nodes.filter((n) => n.online).length;
  const progressPct = targetSum > 0 ? Math.min(100, (aliveMinutes / targetSum) * 100) : 0;

  // Estimasi kasar (bukan jaminan): bobot cakupan hidup, konsistensi observasi,
  // kesegaran cron, dan proporsi node yang running.
  const avgCoverage = perNode.length
    ? perNode.reduce((sum, n) => {
        const coverage = elapsedMinutes > 0 ? clamp01(n.aliveMinutes / elapsedMinutes) : 1;
        return sum + coverage;
      }, 0) / perNode.length
    : 0;
  const avgObserved = perNode.length
    ? perNode.reduce((sum, n) => sum + (n.observedUptimePct === null ? avgCoverage * 100 : n.observedUptimePct), 0) /
      perNode.length /
      100
    : 0;
  const freshness = cronFreshMinutes === null ? 0.4 : clamp01(1 - cronFreshMinutes / 60);
  const runningRatio = perNode.length ? runningCount / perNode.length : 0;
  const estimatedProbabilityPct =
    Math.round(clamp01(0.4 * avgCoverage + 0.3 * avgObserved + 0.15 * freshness + 0.15 * runningRatio) * 1000) / 10;

  const risks: string[] = [];
  if (cronFreshMinutes === null) risks.push('Belum ada data uptime tersimpan (cron belum menulis).');
  else if (cronFreshMinutes > 40) risks.push(`Jadwal cron lambat: data terakhir ${cronFreshMinutes} menit lalu.`);
  else if (cronFreshMinutes > 20) risks.push(`Jarak cron ${cronFreshMinutes} menit — dekat batas idle pause 30 menit.`);
  if (runningCount < perNode.length) risks.push(`${perNode.length - runningCount} node sedang tidak online.`);
  if (perNode.some((n) => n.refreshCount === 0) && elapsedMinutes > 180) {
    risks.push('Sebagian node belum pernah refresh sesi hari ini.');
  }
  if (risks.length === 0) risks.push('Tidak ada risiko terdeteksi: semua node jalan, cron segar.');

  return {
    mode: plan.mode,
    dayKey: plan.dayKey,
    localTime: plan.localTime,
    timeZone: plan.timeZone,
    elapsedMinutes,
    targetMinutes,
    cronFreshMinutes,
    nodes: perNode,
    totals: {
      aliveMinutes,
      targetMinutes: targetSum,
      progressPct,
      runningCount,
      estimatedProbabilityPct,
    },
    risks,
  };
}

export async function getUptimeAnalytics(nodes: NodeHealthStatus[]): Promise<UptimeAnalytics> {
  const store = await readUptimeStore();
  return analyzeUptime(nodes, store);
}

// ---------------------------------------------------------------------------
// Analisa mingguan dari riwayat tick (tick_history di Turso).
// - Per node: total aliveMinutes dari snapshot terakhir tiap hari, dirata-rata
//   per hari yang punya data; cakupan vs menit yang sudah berlalu.
// - Tick reliability: tick aktual vs ideal (interval 10 menit).
// ---------------------------------------------------------------------------

export interface WeeklyNodeAnalytics {
  machineId: string;
  daysPresent: number;
  totalAliveMinutes: number;
  avgAliveMinutesPerDay: number;
  coveragePct: number;
  lastAliveMinutes: number;
}

export interface WeeklyDayAnalytics {
  dayKey: string;
  ticks: number;
  maxGapMinutes: number;
  avgDurationMs: number;
  complete: boolean;
}

export interface WeeklyAnalytics {
  generatedFromTicks: number;
  days: WeeklyDayAnalytics[];
  nodes: WeeklyNodeAnalytics[];
  totals: {
    totalTicks: number;
    expectedTicks: number;
    tickCoveragePct: number;
    maxGapMinutes: number;
    avgDurationMs: number;
  };
}

const TICK_INTERVAL_MINUTES = 10;

export function analyzeWeekly(rowsIn: TickHistoryRow[]): WeeklyAnalytics {
  const rows = [...rowsIn].sort((a, b) => a.hitAt - b.hitAt);
  const machineIds = new Set<string>();
  for (const row of rows) for (const n of row.nodes) machineIds.add(n.id);

  const plan = getRotationPlan(Math.max(1, machineIds.size));
  const todayKey = plan.dayKey;
  const expectedMinutesFor = (dayKey: string): number =>
    dayKey === todayKey ? Math.max(0, plan.minutesSinceMidnight) : 24 * 60;

  const byDay = new Map<string, TickHistoryRow[]>();
  for (const row of rows) {
    const list = byDay.get(row.dayKey) ?? [];
    list.push(row);
    byDay.set(row.dayKey, list);
  }

  const days: WeeklyDayAnalytics[] = [];
  let expectedTicks = 0;
  for (const [dayKey, dayRows] of [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    expectedTicks += Math.floor(expectedMinutesFor(dayKey) / TICK_INTERVAL_MINUTES);
    days.push({
      dayKey,
      ticks: dayRows.length,
      maxGapMinutes: dayRows.reduce((m, r) => Math.max(m, r.tickDeltaMinutes), 0),
      avgDurationMs: dayRows.length
        ? Math.round(dayRows.reduce((s, r) => s + r.durationMs, 0) / dayRows.length)
        : 0,
      complete: dayKey !== todayKey,
    });
  }

  const nodes: WeeklyNodeAnalytics[] = [...machineIds].sort().map((machineId) => {
    let totalAliveMinutes = 0;
    let expectedMinutes = 0;
    let daysPresent = 0;
    let lastAliveMinutes = 0;
    for (const [dayKey, dayRows] of byDay.entries()) {
      const last = dayRows[dayRows.length - 1];
      const entry = last?.nodes.find((n) => n.id === machineId);
      if (!entry) continue;
      daysPresent += 1;
      totalAliveMinutes += entry.aliveMinutes;
      expectedMinutes += expectedMinutesFor(dayKey);
      lastAliveMinutes = entry.aliveMinutes;
    }
    return {
      machineId,
      daysPresent,
      totalAliveMinutes,
      avgAliveMinutesPerDay: daysPresent > 0 ? Math.round(totalAliveMinutes / daysPresent) : 0,
      coveragePct: expectedMinutes > 0 ? Math.min(100, (totalAliveMinutes / expectedMinutes) * 100) : 0,
      lastAliveMinutes,
    };
  });

  return {
    generatedFromTicks: rows.length,
    days,
    nodes,
    totals: {
      totalTicks: rows.length,
      expectedTicks,
      tickCoveragePct: expectedTicks > 0 ? Math.min(100, (rows.length / expectedTicks) * 100) : 0,
      maxGapMinutes: rows.reduce((m, r) => Math.max(m, r.tickDeltaMinutes), 0),
      avgDurationMs: rows.length ? Math.round(rows.reduce((s, r) => s + r.durationMs, 0) / rows.length) : 0,
    },
  };
}
