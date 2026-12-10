import React from 'react';
import { checkAllNodesHealth } from '@/lib/instabox';
import { getUptimeAnalytics } from '@/lib/uptime-report';
import { NodeTable } from '@/components/NodeTable';

export const dynamic = 'force-dynamic';

export default async function HomePage(): Promise<React.JSX.Element> {
  const nodes = await checkAllNodesHealth();
  const analytics = await getUptimeAnalytics(nodes);

  return (
    <main style={{ maxWidth: '1080px', margin: '0 auto' }}>
      <h1 style={{ fontSize: '1.5rem', marginBottom: '0.75rem' }}>InstaBox Gateway Monitor</h1>
      <NodeTable initialNodes={nodes} initialAnalytics={analytics} />
    </main>
  );
}
