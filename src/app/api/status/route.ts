import { NextRequest, NextResponse } from 'next/server';
import { checkAllNodesHealth, machineIdFromApiUrl } from '@/lib/instabox';
import { getRotationPlan, formatMinutes } from '@/lib/rotation';
import {
  readUptimeStore,
  readCronLastRun,
  readCronWriteDiag,
  readTickHistory,
  writeCronLastRun,
  globalConfigId,
  tursoConfigured,
  type CronLastRun,
} from '@/lib/uptime-store';
import { analyzeUptime, analyzeWeekly } from '@/lib/uptime-report';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest): Promise<NextResponse> {
  const [nodes, store, writeDiag] = await Promise.all([
    checkAllNodesHealth(),
    readUptimeStore(),
    readCronWriteDiag(),
  ]);
  let cronLastRun = await readCronLastRun();

  // Probe tulis (hanya dengan auth middleware yang sama): tulis balik nilai
  // cron-last-run yang ada (atau stub kecil) untuk melihat attempt tulis
  // terbaru secara instan tanpa menunggu scheduler cron-job.org.
  let writeProbe: { ok: boolean; skipped?: boolean; error?: string; attempts?: string[] } | null = null;
  if (new URL(req.url).searchParams.get('probe') === '1') {
    const stub = {
      hitAt: Date.now(),
      probe: true,
      ok: false,
      dayKey: '',
      mode: '',
      phase: '',
      durationMs: 0,
      activeIndex: -1,
      activeMachineId: null,
      maxDailyAliveMinutes: 0,
      runningCount: 0,
      refreshedMachineId: null,
      tickDeltaMinutes: 0,
      results: [],
      uptime: [],
      instaboxWake: [],
    } as unknown as CronLastRun;
    const r = await writeCronLastRun(cronLastRun ?? stub);
    writeProbe = { ok: r.ok, skipped: r.skipped, error: r.error, attempts: r.attempts };
    cronLastRun = await readCronLastRun();
  }
  const plan = getRotationPlan(nodes.length);

  const enriched = nodes.map((node) => {
    const machineId = node.machineId ?? machineIdFromApiUrl(node.url);
    const record = machineId ? store?.nodes[machineId] : undefined;
    return record ? { ...node, storedAliveMinutes: record.aliveMinutes } : node;
  });

  const analytics = analyzeUptime(nodes, store);
  const weeklyAnalytics = analyzeWeekly(await readTickHistory(Date.now() - 7 * 24 * 3600 * 1000));

  const gcId = globalConfigId();

  return NextResponse.json({
    cronLastRun,
    diagnostics: {
      // Hanya boolean/prefix — aman untuk diagnosa tanpa membocorkan secret.
      hasVercelApiToken: Boolean(process.env.VERCEL_API_TOKEN || process.env.VERCEL_TOKEN),
      hasVercelOidcToken: Boolean(process.env.VERCEL_OIDC_TOKEN),
      hasVercelTeamId: Boolean(process.env.VERCEL_TEAM_ID),
      vercelTeamIdPrefix: process.env.VERCEL_TEAM_ID ? process.env.VERCEL_TEAM_ID.slice(0, 12) : null,
      writeProbe,
      hasTurso: tursoConfigured(),
      hasTursoDatabaseUrl: Boolean(process.env.TURSO_DATABASE_URL),
      hasTursoAuthToken: Boolean(process.env.TURSO_AUTH_TOKEN),
      hasGlobalConfig: Boolean(process.env.GLOBAL_CONFIG),
      hasCronSecret: Boolean(process.env.CRON_SECRET),
      writeDiag,
      globalConfigIdPrefix: gcId ? gcId.slice(0, 10) : null,
    },
    analytics,
    weeklyAnalytics,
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
