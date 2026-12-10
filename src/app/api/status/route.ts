import { NextResponse } from 'next/server';
import { checkAllNodesHealth } from '@/lib/instabox';
import { getRotationPlan, formatMinutes } from '@/lib/rotation';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
  const nodes = await checkAllNodesHealth();
  const plan = getRotationPlan(nodes.length);

  return NextResponse.json({
    totalNodes: nodes.length,
    onlineNodes: nodes.filter((n) => n.online).length,
    rotation: {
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
    nodes,
  });
}
