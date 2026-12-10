'use client';

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { NodeHealthStatus } from '@/lib/instabox';

function formatMinutes(minutes?: number): string {
  if (typeof minutes !== 'number') return '-';
  const total = Math.max(0, Math.floor(minutes));
  return `${Math.floor(total / 60)}j ${total % 60}m`;
}

function machineIdFromUrl(url: string): string | null {
  try {
    const host = new URL(url).hostname; // e.g. 3000-agrfi....instabox.tech
    const m = host.match(/^(?:3000|7681)-([a-z0-9]+)\./i);
    if (!m?.[1]) return null;
    return `m_${m[1]}`;
  } catch {
    return null;
  }
}

export function NodeTable({ initialNodes }: { initialNodes: NodeHealthStatus[] }): React.JSX.Element {
  const router = useRouter();
  const [nodes, setNodes] = useState<NodeHealthStatus[]>(initialNodes);
  const [activeTerminal, setActiveTerminal] = useState<NodeHealthStatus | null>(null);
  const [busyNode, setBusyNode] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [machineStates, setMachineStates] = useState<Record<number, string>>({});

  async function handleInstaboxAction(node: NodeHealthStatus, action: 'status' | 'resume' | 'start' | 'suspend' | 'stop' | 'wake'): Promise<void> {
    const machineId = machineIdFromUrl(node.url);
    setBusyNode(node.node);
    setNotice(null);
    const call = async (a: 'status' | 'resume' | 'start' | 'suspend' | 'stop') => {
      const res = await fetch('/api/instabox/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: a, nodeIndex: node.node, machineId }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; action?: string; state?: string; desiredState?: string; error?: string; id?: string };
      return { res, data };
    };

    try {
      let actualAction: 'status' | 'resume' | 'start' | 'suspend' | 'stop' = action === 'wake' ? 'resume' : action;

      if (action === 'wake') {
        const st = await call('status');
        if (st.res.ok && st.data.state) {
          setMachineStates((prev) => ({ ...prev, [node.node]: st.data.state as string }));
          const s = String(st.data.state);
          if (s === 'running') {
            setNotice({ type: 'ok', text: `Node #${node.node} (${st.data.id || machineId || '-'}) sudah running.` });
            return;
          }
          if (s === 'stopped') actualAction = 'start';
          else actualAction = 'resume'; // suspended/unknown -> resume
        }
      }

      const { res, data } = await call(actualAction);
      if (!res.ok || data.ok === false) {
        setNotice({ type: 'err', text: `Node #${node.node} (${machineId || 'unknown'}) ${actualAction} gagal: ${data.error || `HTTP ${res.status}`}` });
        return;
      }
      if (data.state) setMachineStates((prev) => ({ ...prev, [node.node]: data.state as string }));
      const stateText = data.state ? ` state=${data.state}` : '';
      setNotice({ type: 'ok', text: `Node #${node.node} (${data.id || machineId || '-'}) ${actualAction} OK.${stateText}` });
      if (actualAction === 'resume' || actualAction === 'start') {
        await refreshStatus();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error';
      setNotice({ type: 'err', text: `Node #${node.node} ${action} gagal: ${msg}` });
    } finally {
      setBusyNode(null);
    }
  }

  async function refreshStatus(): Promise<void> {
    setRefreshing(true);
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      if (res.ok) {
        const json = (await res.json()) as { nodes: NodeHealthStatus[] };
        setNodes(json.nodes);
      } else {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setNotice({ type: 'err', text: err.error || `Gagal refresh status (HTTP ${res.status})` });
      }
    } finally {
      setRefreshing(false);
    }
  }

  async function handlePingHit(node: NodeHealthStatus): Promise<void> {
    setBusyNode(node.node);
    setNotice(null);
    try {
      const res = await fetch('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeIndex: node.node, payload: { action: 'manual-hit' } }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        error?: string;
        message?: string;
        lastHitAt?: number;
      };

      if (!res.ok || data.success === false) {
        setNotice({ type: 'err', text: `Node #${node.node} gagal di-hit: ${data.error || `HTTP ${res.status}`}` });
        return;
      }

      // Update lokal langsung biar "Hit Terakhir" berubah tanpa tunggu health poll.
      if (typeof data.lastHitAt === 'number') {
        const hitAt = data.lastHitAt;
        setNodes((prev) =>
          prev.map((n) =>
            n.node === node.node
              ? { ...n, lastHitAt: hitAt, lastHitMinutesAgo: Math.max(0, Math.floor((Date.now() - hitAt) / 60000)) }
              : n
          )
        );
      }

      setNotice({ type: 'ok', text: `Node #${node.node} berhasil di-hit.${data.message ? ` ${data.message}` : ''}` });
      await refreshStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error';
      setNotice({ type: 'err', text: `Node #${node.node} gagal di-hit: ${msg}` });
    } finally {
      setBusyNode(null);
    }
  }

  async function handleOpenTerminal(node: NodeHealthStatus): Promise<void> {
    setBusyNode(node.node);
    try {
      await fetch('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeIndex: node.node, payload: { action: 'wakeup-ssh' } }),
      });
      await refreshStatus();
    } finally {
      setBusyNode(null);
      setActiveTerminal(node);
    }
  }

  async function handleLogout(): Promise<void> {
    await fetch('/api/auth/logout', { method: 'POST' });
    router.push('/login');
    router.refresh();
  }

  return (
    <>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: '1.25rem',
          flexWrap: 'wrap',
          gap: '0.75rem',
        }}
      >
        <p style={{ color: '#a1a1aa', margin: 0 }}>
          Total Node: <strong>{nodes.length}</strong> | Online:{' '}
          <strong style={{ color: '#4ade80' }}>{nodes.filter((n) => n.online).length}</strong>
        </p>

        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <button
            type="button"
            onClick={() => void refreshStatus()}
            disabled={refreshing}
            style={{
              background: '#27272a',
              color: '#fff',
              border: '1px solid #3f3f46',
              borderRadius: '6px',
              padding: '0.45rem 0.85rem',
              cursor: 'pointer',
              fontSize: '0.85rem',
            }}
          >
            {refreshing ? 'Memuat...' : 'Refresh Metrik'}
          </button>
          <button
            type="button"
            onClick={() => void handleLogout()}
            style={{
              background: '#7f1d1d',
              color: '#fecaca',
              border: '1px solid #991b1b',
              borderRadius: '6px',
              padding: '0.45rem 0.85rem',
              cursor: 'pointer',
              fontSize: '0.85rem',
            }}
          >
            Logout
          </button>
        </div>
      </div>

      {notice && (
        <div
          style={{
            marginBottom: '1rem',
            padding: '0.6rem 0.85rem',
            borderRadius: '6px',
            border: `1px solid ${notice.type === 'ok' ? '#14532d' : '#7f1d1d'}`,
            background: notice.type === 'ok' ? '#052e16' : '#450a0a',
            color: notice.type === 'ok' ? '#86efac' : '#fca5a5',
            fontSize: '0.85rem',
          }}
        >
          {notice.text}
        </div>
      )}

      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.88rem' }}>
          <thead>
            <tr style={{ borderBottom: '1px solid #27272a', textAlign: 'left', color: '#a1a1aa' }}>
              <th style={{ padding: '0.75rem' }}>Node</th>
              <th style={{ padding: '0.75rem' }}>URL</th>
              <th style={{ padding: '0.75rem' }}>Status</th>
              <th style={{ padding: '0.75rem' }}>Uptime Proses (estimasi sisa sesi)</th>
              <th style={{ padding: '0.75rem' }}>Hidup Hari Ini / Max per Hari</th>
              <th style={{ padding: '0.75rem' }}>Hit Terakhir</th>
              <th style={{ padding: '0.75rem' }}>Latensi Respons</th>
              <th style={{ padding: '0.75rem' }}>Aksi</th>
            </tr>
          </thead>
          <tbody>
            {nodes.map((node) => (
              <tr key={node.url} style={{ borderBottom: '1px solid #27272a' }}>
                <td style={{ padding: '0.75rem', fontWeight: 600 }}>#{node.node}</td>
                <td style={{ padding: '0.75rem', wordBreak: 'break-all', maxWidth: '240px' }}>
                  {node.url}
                </td>
                <td style={{ padding: '0.75rem', color: node.online ? '#4ade80' : '#f87171', fontWeight: 600 }}>
                  {node.online ? 'ONLINE' : 'OFFLINE'}
                </td>
                <td style={{ padding: '0.75rem' }}>
                  <div>{node.uptimeFormatted}</div>
                  {node.online && (
                    <div style={{ fontSize: '0.75rem', color: '#a1a1aa' }}>
                      Sisa ±{Math.floor(node.remainingSessionMinutes / 60)}j {node.remainingSessionMinutes % 60}m
                    </div>
                  )}
                </td>
                <td style={{ padding: '0.75rem' }}>
                  <div>
                    <strong>{formatMinutes(node.storedAliveMinutes ?? node.todayAliveMinutes)}</strong>
                    <span style={{ color: '#71717a' }}> / {formatMinutes(node.maxDailyAliveMinutes)}</span>
                  </div>
                  <div style={{ fontSize: '0.75rem', color: node.rotationActive ? '#4ade80' : '#71717a' }}>
                    {node.rotationActive ? 'Target hidup' : 'Jeda rotasi'}
                  </div>
                </td>
                <td style={{ padding: '0.75rem' }}>
                  {node.lastHitMinutesAgo !== null ? (
                    <span>
                      <strong>{node.lastHitMinutesAgo}</strong> menit lalu
                    </span>
                  ) : (
                    <span style={{ color: '#71717a' }}>-</span>
                  )}
                </td>
                <td style={{ padding: '0.75rem' }}>
                  <div>
                    <strong>{node.latencyMs} ms</strong>
                  </div>
                  <div
                    style={{
                      fontSize: '0.75rem',
                      color:
                        node.speedRating === 'Cepat'
                          ? '#4ade80'
                          : node.speedRating === 'Normal'
                            ? '#facc15'
                            : node.speedRating === 'Cold-Wake'
                              ? '#60a5fa'
                              : '#f87171',
                    }}
                  >
                    {node.speedRating}
                  </div>
                </td>
                <td style={{ padding: '0.75rem' }}>
                  <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() => void handlePingHit(node)}
                      disabled={busyNode === node.node}
                      style={{ background: '#059669', color: '#fff', border: 'none', borderRadius: '6px', padding: '0.4rem 0.65rem', cursor: 'pointer', fontSize: '0.8rem' }}
                    >
                      {busyNode === node.node ? '...' : 'Hit'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleInstaboxAction(node, 'wake')}
                      disabled={busyNode === node.node}
                      style={{ background: '#16a34a', color: '#fff', border: 'none', borderRadius: '6px', padding: '0.4rem 0.65rem', cursor: 'pointer', fontSize: '0.8rem' }}
                    >
                      Hidupkan
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleInstaboxAction(node, 'suspend')}
                      disabled={busyNode === node.node}
                      style={{ background: '#ca8a04', color: '#fff', border: 'none', borderRadius: '6px', padding: '0.4rem 0.65rem', cursor: 'pointer', fontSize: '0.8rem' }}
                    >
                      Jeda
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleInstaboxAction(node, 'stop')}
                      disabled={busyNode === node.node}
                      style={{ background: '#b91c1c', color: '#fff', border: 'none', borderRadius: '6px', padding: '0.4rem 0.65rem', cursor: 'pointer', fontSize: '0.8rem' }}
                    >
                      Stop
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleInstaboxAction(node, 'status')}
                      disabled={busyNode === node.node}
                      style={{ background: '#52525b', color: '#fff', border: 'none', borderRadius: '6px', padding: '0.4rem 0.65rem', cursor: 'pointer', fontSize: '0.8rem' }}
                    >
                      Cek
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleOpenTerminal(node)}
                      disabled={busyNode === node.node}
                      style={{ background: '#2563eb', color: '#fff', border: 'none', borderRadius: '6px', padding: '0.4rem 0.65rem', cursor: 'pointer', fontSize: '0.8rem' }}
                    >
                      Terminal
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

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
