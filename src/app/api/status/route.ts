import { NextResponse } from 'next/server';
import { checkAllNodesHealth } from '@/lib/instabox';
import { getRotationPlan, formatMinutes } from '@/lib/rotation';
import { readUptimeStore, readCronLastRun, globalConfigId } from '@/lib/uptime-store';
import { analyzeUptime } from '@/lib/uptime-report';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
  const [nodes, store, cronLastRun] = await Promise.all([
    checkAllNodesHealth(),
    readUptimeStore(),
    readCronLastRun(),
  ]);
  const plan = getRotationPlan(nodes.length);

  const enriched = nodes.map((node) => {
    const machineId = node.url.includes('://3000-')
      ? `m_${new URL(node.url).hostname.split('.')[0]?.replace(/^3000-/, '')}`
      : '';
    const record = machineId ? store?.nodes[machineId] : undefined;
    return record ? { ...node, storedAliveMinutes: record.aliveMinutes } : node;
  });

  const analytics = analyzeUptime(nodes, store);

  const gcId = globalConfigId();

  return NextResponse.json({
    cronLastRun,
    diagnostics: {
      // Hanya boolean/prefix — aman untuk diagnosa tanpa membocorkan secret.
      hasVercelApiToken: Boolean(process.env.VERCEL_API_TOKEN || process.env.VERCEL_TOKEN),
      hasVercelOidcToken: Boolean(process.env.VERCEL_OIDC_TOKEN),
      hasVercelTeamId: Boolean(process.env.VERCEL_TEAM_ID),
      hasGlobalConfig: Boolean(process.env.GLOBAL_CONFIG),
      hasCronSecret: Boolean(process.env.CRON_SECRET),
      globalConfigIdPrefix: gcId ? gcId.slice(0, 10) : null,
    },
    analytics,
    totalNodes: nodes.length,
    onlineNodes: nodes.filter((n) => n.online).length,
    rotation: {
      mode: plan.mode,
      timeZone: plan.timeZone,
      localTime: plan.localTime,
      dayKey: plan.dayKey,
      slotHours: plan.slotHours,
      phase: plan.phase,
      activeIndex: plan.activeIndex,
      activeIndices: plan.activeIndices,
      maxDailyAliveMinutes: plan.maxDailyAliveMinutes,
      maxDailyAlive: formatMinutes(plan.maxDailyAliveMinutes),
    },
    uptimeData: store
      ? {
          dayKey: store.dayKey,
          updatedAt: store.updatedAt,
          saved: true,
          nodes: Object.entries(store.nodes).map(([id, record]) => ({
            id,
            aliveMinutes: record.aliveMinutes,
            alive: formatMinutes(record.aliveMinutes),
            lastRefreshAt: record.lastRefreshAt,
          })),
        }
      : { saved: false, dayKey: null, nodes: [] },
    nodes: enriched,
  });
}
