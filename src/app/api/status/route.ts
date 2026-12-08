import { NextResponse } from 'next/server';
import { checkAllNodesHealth } from '@/lib/instabox';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
  const nodes = await checkAllNodesHealth();

  return NextResponse.json({
    totalNodes: nodes.length,
    onlineNodes: nodes.filter((n) => n.online).length,
    nodes,
  });
}
