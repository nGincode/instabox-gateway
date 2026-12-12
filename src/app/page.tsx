import React from 'react';
import { checkAllNodesHealth } from '@/lib/instabox';
import { getUptimeAnalytics, analyzeWeekly } from '@/lib/uptime-report';
import { readTickHistory } from '@/lib/uptime-store';
import { NodeTable } from '@/components/NodeTable';

export const dynamic = 'force-dynamic';

export default async function HomePage(): Promise<React.JSX.Element> {
  const nodes = await checkAllNodesHealth();
  const analytics = await getUptimeAnalytics(nodes);
  const weekly = analyzeWeekly(await readTickHistory(Date.now() - 7 * 24 * 3600 * 1000));

  return (
    <main style={{ maxWidth: '1080px', margin: '0 auto' }}>
      <h1 style={{ fontSize: '1.5rem', marginBottom: '0.75rem' }}>InstaBox Gateway Monitor</h1>
      <NodeTable initialNodes={nodes} initialAnalytics={analytics} initialWeekly={weekly} />
    </main>
  );
}
