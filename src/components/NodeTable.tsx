'use client';

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { NodeHealthStatus } from '@/lib/instabox';
import type { UptimeAnalytics, WeeklyAnalytics } from '@/lib/uptime-report';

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

export function NodeTable({
  initialNodes,
  initialAnalytics,
  initialWeekly,
}: {
  initialNodes: NodeHealthStatus[];
  initialAnalytics: UptimeAnalytics;
  initialWeekly: WeeklyAnalytics;
}): React.JSX.Element {
  const router = useRouter();
  const [nodes, setNodes] = useState<NodeHealthStatus[]>(initialNodes);
  const [analytics, setAnalytics] = useState<UptimeAnalytics>(initialAnalytics);
  const [weekly, setWeekly] = useState<WeeklyAnalytics>(initialWeekly);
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
        const json = (await res.json()) as {
          nodes: NodeHealthStatus[];
          analytics?: UptimeAnalytics;
          weeklyAnalytics?: WeeklyAnalytics;
        };
        setNodes(json.nodes);
        if (json.analytics) setAnalytics(json.analytics);
        if (json.weeklyAnalytics) setWeekly(json.weeklyAnalytics);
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

      <section
        style={{
          border: '1px solid #27272a',
          borderRadius: '10px',
          padding: '0.9rem 1rem',
          marginBottom: '1rem',
          background: '#0b0b0d',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1.25rem', marginBottom: '0.6rem' }}>
          <div>
            <div style={{ fontSize: '0.72rem', color: '#a1a1aa' }}>Target per node</div>
            <strong>{formatMinutes(analytics.targetMinutes)} / hari</strong>
          </div>
          <div>
            <div style={{ fontSize: '0.72rem', color: '#a1a1aa' }}>Progres total</div>
            <strong>{analytics.totals.progressPct.toFixed(1)}%</strong>
          </div>
          <div>
            <div style={{ fontSize: '0.72rem', color: '#a1a1aa' }}>Estimasi peluang 24 jam</div>
            <strong style={{ color: analytics.totals.estimatedProbabilityPct >= 90 ? '#4ade80' : analytics.totals.estimatedProbabilityPct >= 60 ? '#facc15' : '#f87171' }}>
              {analytics.totals.estimatedProbabilityPct.toFixed(1)}%
            </strong>
          </div>
          <div>
            <div style={{ fontSize: '0.72rem', color: '#a1a1aa' }}>Node online</div>
            <strong>
              {analytics.totals.runningCount}/{analytics.nodes.length}
            </strong>
          </div>
          <div>
            <div style={{ fontSize: '0.72rem', color: '#a1a1aa' }}>Data cron</div>
            <strong>{analytics.cronFreshMinutes === null ? 'belum ada' : `${analytics.cronFreshMinutes} menit lalu`}</strong>
          </div>
          <div>
            <div style={{ fontSize: '0.72rem', color: '#a1a1aa' }}>Jam lokal</div>
            <strong>
              {analytics.timeZone} {analytics.localTime}
            </strong>
          </div>
        </div>
        <ul style={{ margin: 0, paddingLeft: '1.1rem', color: '#d4d4d8', fontSize: '0.82rem' }}>
          {analytics.risks.map((risk) => (
            <li key={risk}>{risk}</li>
          ))}
        </ul>
      </section>

      <section
        style={{
          border: '1px solid #27272a',
          borderRadius: '10px',
          padding: '0.9rem 1rem',
          marginBottom: '1rem',
          background: '#0b0b0d',
        }}
      >
        <div style={{ fontWeight: 600, marginBottom: '0.6rem' }}>Analisa 7 Hari Terakhir</div>
        {weekly.generatedFromTicks === 0 ? (
          <p style={{ color: '#a1a1aa', margin: 0, fontSize: '0.82rem' }}>
            Riwayat tick belum tercatat — mulai terkumpul setelah tick cron berikutnya.
          </p>
        ) : (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1.25rem', marginBottom: '0.6rem' }}>
              <div>
                <div style={{ fontSize: '0.72rem', color: '#a1a1aa' }}>Tick tercatat</div>
                <strong>
                  {weekly.totals.totalTicks} / ~{weekly.totals.expectedTicks} ideal ({weekly.totals.tickCoveragePct.toFixed(1)}%)
                </strong>
              </div>
              <div>
                <div style={{ fontSize: '0.72rem', color: '#a1a1aa' }}>Gap tick maks</div>
                <strong>{weekly.totals.maxGapMinutes} menit</strong>
              </div>
              <div>
                <div style={{ fontSize: '0.72rem', color: '#a1a1aa' }}>Durasi tick rata-rata</div>
                <strong>{weekly.totals.avgDurationMs} ms</strong>
              </div>
              <div>
                <div style={{ fontSize: '0.72rem', color: '#a1a1aa' }}>Hari teramati</div>
                <strong>{weekly.days.length}</strong>
              </div>
            </div>
            <ul style={{ margin: 0, paddingLeft: '1.1rem', color: '#d4d4d8', fontSize: '0.82rem' }}>
              {weekly.nodes.map((n) => (
                <li key={n.machineId}>
                  …{n.machineId.slice(-8)} — total {formatMinutes(n.totalAliveMinutes)} · rata-rata{' '}
                  {formatMinutes(n.avgAliveMinutesPerDay)}/hari · cakupan {n.coveragePct.toFixed(1)}% ({n.daysPresent} hari)
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', minWidth: '1150px', borderCollapse: 'collapse', fontSize: '0.88rem' }}>
          <thead>
            <tr style={{ borderBottom: '1px solid #27272a', textAlign: 'left', color: '#a1a1aa' }}>
              <th style={{ padding: '0.75rem' }}>Node</th>
              <th style={{ padding: '0.75rem' }}>URL</th>
              <th style={{ padding: '0.75rem' }}>Status</th>
              <th style={{ padding: '0.75rem' }}>Sesi VM Saat Ini (platform)</th>
              <th style={{ padding: '0.75rem' }}>Umur Proses API</th>
              <th style={{ padding: '0.75rem' }}>Hidup Hari Ini / Max per Hari</th>
              <th style={{ padding: '0.75rem' }}>Analisa 24 Jam</th>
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
                  <div>{node.online ? 'ONLINE' : 'OFFLINE'}</div>
                  {node.machineState && (
                    <div style={{ fontSize: '0.75rem', color: '#a1a1aa', fontWeight: 400 }}>
                      VM: {node.machineState}
                    </div>
                  )}
                </td>
                <td style={{ padding: '0.75rem' }}>
                  {node.machineState ? (
                    <>
                      <div>
                        {node.machineState === 'running' && node.sessionElapsedMinutes !== null
                          ? `Berjalan ${formatMinutes(node.sessionElapsedMinutes)}`
                          : node.machineState}
                        {node.sessionBudgetMinutes !== null && (
                          <span style={{ color: '#a1a1aa' }}> / maks {formatMinutes(node.sessionBudgetMinutes)}</span>
                        )}
                      </div>
                      {node.remainingSessionMinutes !== null ? (
                        <div style={{ fontSize: '0.75rem', color: '#a1a1aa' }}>
                          Sisa sesi {formatMinutes(node.remainingSessionMinutes)}
                        </div>
                      ) : (
                        <div style={{ fontSize: '0.75rem', color: '#a1a1aa' }}>Sisa sesi: tidak ada sesi aktif</div>
                      )}
                      {node.sessionStartedAt && node.machineState === 'running' && (
                        <div style={{ fontSize: '0.75rem', color: '#71717a' }}>
                          Mulai {new Date(node.sessionStartedAt).toLocaleString('id-ID')}
                        </div>
                      )}
                      {node.cooldownUntil && new Date(node.cooldownUntil).getTime() > Date.now() && (
                        <div style={{ fontSize: '0.75rem', color: '#facc15' }}>
                          Cooldown s/d {new Date(node.cooldownUntil).toLocaleString('id-ID')}
                        </div>
                      )}
                    </>
                  ) : (
                    <div style={{ fontSize: '0.75rem', color: '#facc15' }}>
                      Data sesi platform tidak tersedia
                      <div style={{ color: '#71717a' }}>
                        {node.machineError
                          ? `API: ${node.machineError}`
                          : 'Machine bukan target WAKE_TARGETS — sisa sesi tidak ditebak dari umur proses.'}
                      </div>
                    </div>
                  )}
                </td>
                <td style={{ padding: '0.75rem' }}>
                  <div>{node.uptimeFormatted}</div>
                  <div style={{ fontSize: '0.75rem', color: '#a1a1aa' }}>
                    Sejak proses API start terakhir. Suspend/resume TIDAK reset; reset saat stop/start, reboot, atau proses restart.
                  </div>
                </td>
                <td style={{ padding: '0.75rem' }}>
                  <div>
                    <strong>{formatMinutes(node.storedAliveMinutes ?? node.todayAliveMinutes)}</strong>
                    <span style={{ color: '#71717a' }}> / {formatMinutes(node.maxDailyAliveMinutes)}</span>
                  </div>
                  <div style={{ fontSize: '0.75rem', color: node.rotationActive ? '#4ade80' : '#71717a' }}>
                    {node.rotationActive ? 'Target hidup' : 'Jeda rotasi'}
                  </div>
                  <div style={{ fontSize: '0.75rem', color: '#71717a' }}>
                    {typeof node.storedAliveMinutes === 'number'
                      ? 'Sumber: catatan tick cron Turso (estimasi per tick ±10 mnt, bukan hitungan detik).'
                      : 'Sumber: estimasi jadwal rotasi (data Turso belum ada).'}
                  </div>
                </td>
                <td style={{ padding: '0.75rem', minWidth: '170px' }}>
                  {(() => {
                    const a = analytics.nodes.find((x) => x.node === node.node);
                    if (!a) return <span style={{ color: '#71717a' }}>-</span>;
                    const riskColor = a.risk === 'rendah' ? '#4ade80' : a.risk === 'sedang' ? '#facc15' : '#f87171';
                    return (
                      <div>
                        <div style={{ height: '6px', background: '#27272a', borderRadius: '3px', overflow: 'hidden' }}>
                          <div style={{ width: `${a.progressPct}%`, height: '100%', background: riskColor }} />
                        </div>
                        <div style={{ fontSize: '0.75rem', marginTop: '0.25rem', color: '#d4d4d8' }}>
                          {a.progressPct.toFixed(1)}% • sisa {formatMinutes(a.remainingMinutes)}
                        </div>
                        <div style={{ fontSize: '0.72rem', color: '#a1a1aa' }}>
                          {a.etaMinutes === null ? 'ETA: -' : a.etaMinutes === 0 ? 'Target tercapai' : `ETA ${formatMinutes(a.etaMinutes)}`}
                          {' • '}refresh {a.refreshCount}x
                        </div>
                        <div style={{ fontSize: '0.72rem', color: riskColor, fontWeight: 600 }}>
                          Risiko {a.risk}
                          {a.observedUptimePct !== null ? ` • tercatat ${a.observedUptimePct.toFixed(1)}%` : ''}
                        </div>
                      </div>
                    );
                  })()}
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
              Web Terminal â€” <strong>Node #{activeTerminal.node}</strong> (user: <code>admin</code>)
            </span>
            <div style={{ display: 'flex', gap: '0.5rem' }}>
              <a
                href={activeTerminal.terminalUrl}
                target="_blank"
                rel="noreferrer"
                style={{ color: '#60a5fa', textDecoration: 'none', padding: '0.25rem 0.5rem' }}
              >
                Tab Baru â†—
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
