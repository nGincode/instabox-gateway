import React from 'react';
import { checkAllNodesHealth, machineIdFromApiUrl } from '@/lib/instabox';
import { getUptimeAnalytics, analyzeWeekly } from '@/lib/uptime-report';
import { readTickHistory, readUptimeStore } from '@/lib/uptime-store';
import { NodeTable } from '@/components/NodeTable';

export const dynamic = 'force-dynamic';

export default async function HomePage(): Promise<React.JSX.Element> {
  const [rawNodes, store] = await Promise.all([checkAllNodesHealth(), readUptimeStore()]);
  // Sertakan storedAliveMinutes (Turso) di render pertama — sama seperti
  // /api/status. Tanpa ini UI selalu jatuh ke label "estimasi jadwal".
  const nodes = rawNodes.map((node) => {
    const machineId = node.machineId ?? machineIdFromApiUrl(node.url);
    const record = machineId ? store?.nodes[machineId] : undefined;
    return record ? { ...node, storedAliveMinutes: record.aliveMinutes } : node;
  });
  const analytics = await getUptimeAnalytics(nodes);
  const weekly = analyzeWeekly(await readTickHistory(Date.now() - 7 * 24 * 3600 * 1000));

  return (
    <main style={{ width: '100%', margin: '0 auto', padding: '1rem', boxSizing: 'border-box' }}>
      <h1 style={{ fontSize: '1.5rem', marginBottom: '0.75rem' }}>InstaBox Gateway Monitor</h1>
      <NodeTable initialNodes={nodes} initialAnalytics={analytics} initialWeekly={weekly} />
    </main>
  );
}
