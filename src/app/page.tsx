import React from 'react';
import { checkAllNodesHealth } from '@/lib/instabox';
import { NodeTable } from '@/components/NodeTable';

export const dynamic = 'force-dynamic';

export default async function HomePage(): Promise<React.JSX.Element> {
  const nodes = await checkAllNodesHealth();

  return (
    <main style={{ maxWidth: '960px', margin: '0 auto' }}>
      <h1 style={{ fontSize: '1.5rem', marginBottom: '0.5rem' }}>InstaBox Gateway Monitor</h1>
      <p style={{ color: '#a1a1aa', marginBottom: '1.5rem' }}>
        Total Node Terdaftar: <strong>{nodes.length}</strong> | Online:{' '}
        <strong>{nodes.filter((n) => n.online).length}</strong>
      </p>

      <NodeTable initialNodes={nodes} />
    </main>
  );
}
