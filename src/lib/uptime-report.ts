import type { NodeHealthStatus } from './instabox';
import { getRotationPlan } from './rotation';
import { readUptimeStore, type UptimeStore } from './uptime-store';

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
  // "Kesegaran cron" = hit keepalive terakhir ke node (lastHitAt dari /health),
  // bukan umur store. Store sengaja ditulis dibatasi interval (kuota Global
  // Config free 250/bulan), jadi umur store bisa berjam-jam walau scheduler
  // sehat — yang membuktikan scheduler hidup adalah hit node terbaru.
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
