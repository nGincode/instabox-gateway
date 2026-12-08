'use client';

import React, { useState } from 'react';
import type { NodeHealthStatus } from '@/lib/instabox';

export function NodeTable({ initialNodes }: { initialNodes: NodeHealthStatus[] }): React.JSX.Element {
  const [activeTerminal, setActiveTerminal] = useState<NodeHealthStatus | null>(null);
  const [wakingNode, setWakingNode] = useState<number | null>(null);

  async function handleOpenTerminal(node: NodeHealthStatus): Promise<void> {
    setWakingNode(node.node);
    try {
      await fetch('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeIndex: node.node, payload: { action: 'wakeup-ssh' } }),
      });
    } finally {
      setWakingNode(null);
      setActiveTerminal(node);
    }
  }

  return (
    <>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.9rem' }}>
        <thead>
          <tr style={{ borderBottom: '1px solid #27272a', textAlign: 'left' }}>
            <th style={{ padding: '0.75rem' }}>Node</th>
            <th style={{ padding: '0.75rem' }}>API URL</th>
            <th style={{ padding: '0.75rem' }}>Status</th>
            <th style={{ padding: '0.75rem' }}>Uptime</th>
            <th style={{ padding: '0.75rem' }}>Latency</th>
            <th style={{ padding: '0.75rem' }}>Web SSH</th>
          </tr>
        </thead>
        <tbody>
          {initialNodes.map((node) => (
            <tr key={node.url} style={{ borderBottom: '1px solid #27272a' }}>
              <td style={{ padding: '0.75rem' }}>#{node.node}</td>
              <td style={{ padding: '0.75rem', wordBreak: 'break-all' }}>{node.url}</td>
              <td style={{ padding: '0.75rem', color: node.online ? '#4ade80' : '#f87171' }}>
                {node.online ? 'ONLINE' : 'OFFLINE'}
              </td>
              <td style={{ padding: '0.75rem' }}>{node.uptimeSeconds}s</td>
              <td style={{ padding: '0.75rem' }}>{node.latencyMs} ms</td>
              <td style={{ padding: '0.75rem' }}>
                <button
                  type="button"
                  onClick={() => void handleOpenTerminal(node)}
                  disabled={wakingNode === node.node}
                  style={{
                    background: '#2563eb',
                    color: '#fff',
                    border: 'none',
                    borderRadius: '6px',
                    padding: '0.4rem 0.75rem',
                    cursor: 'pointer',
                    fontSize: '0.8rem',
                  }}
                >
                  {wakingNode === node.node ? 'Waking...' : 'Terminal'}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {activeTerminal && (
        <div
          style={{
            marginTop: '1.5rem',
            border: '1px solid #3f3f46',
            borderRadius: '8px',
            overflow: 'hidden',
            background: '#000',
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              padding: '0.6rem 1rem',
              background: '#18181b',
              borderBottom: '1px solid #27272a',
              fontSize: '0.85rem',
            }}
          >
            <span>
              Web Terminal — <strong>Node #{activeTerminal.node}</strong> (user: <code>admin</code>)
            </span>
            <div style={{ display: 'flex', gap: '0.5rem' }}>
              <a
                href={activeTerminal.terminalUrl}
                target="_blank"
                rel="noreferrer"
                style={{ color: '#60a5fa', textDecoration: 'none', padding: '0.25rem 0.5rem' }}
              >
                Tab Baru ↗
              </a>
              <button
                type="button"
                onClick={() => setActiveTerminal(null)}
                style={{
                  background: '#dc2626',
                  color: '#fff',
                  border: 'none',
                  borderRadius: '4px',
                  padding: '0.25rem 0.6rem',
                  cursor: 'pointer',
                }}
              >
                Tutup
              </button>
            </div>
          </div>
          <iframe
            src={activeTerminal.terminalUrl}
            title={`Terminal Node ${activeTerminal.node}`}
            style={{ width: '100%', height: '500px', border: 'none' }}
          />
        </div>
      )}
    </>
  );
}
