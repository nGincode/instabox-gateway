import React from 'react';
import { checkAllNodesHealth } from '@/lib/instabox';

export const dynamic = 'force-dynamic';

export default async function HomePage(): Promise<React.JSX.Element> {
  const nodes = await checkAllNodesHealth();

  return (
    <main style={{ maxWidth: '820px', margin: '0 auto' }}>
      <h1 style={{ fontSize: '1.5rem', marginBottom: '0.5rem' }}>InstaBox Gateway Monitor</h1>
      <p style={{ color: '#a1a1aa', marginBottom: '1.5rem' }}>
        Total Node Terdaftar: <strong>{nodes.length}</strong> | Online:{' '}
        <strong>{nodes.filter((n) => n.online).length}</strong>
      </p>

      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.9rem' }}>
        <thead>
          <tr style={{ borderBottom: '1px solid #27272a', textAlign: 'left' }}>
            <th style={{ padding: '0.75rem' }}>Node</th>
            <th style={{ padding: '0.75rem' }}>URL</th>
            <th style={{ padding: '0.75rem' }}>Status</th>
            <th style={{ padding: '0.75rem' }}>Uptime</th>
            <th style={{ padding: '0.75rem' }}>Latency</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((node) => (
            <tr key={node.url} style={{ borderBottom: '1px solid #27272a' }}>
              <td style={{ padding: '0.75rem' }}>#{node.node}</td>
              <td style={{ padding: '0.75rem', wordBreak: 'break-all' }}>{node.url}</td>
              <td style={{ padding: '0.75rem', color: node.online ? '#4ade80' : '#f87171' }}>
                {node.online ? 'ONLINE' : 'OFFLINE'}
              </td>
              <td style={{ padding: '0.75rem' }}>{node.uptimeSeconds}s</td>
              <td style={{ padding: '0.75rem' }}>{node.latencyMs} ms</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
