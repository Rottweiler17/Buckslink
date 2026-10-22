'use client';

import React, { useState, useEffect, useCallback, useMemo } from 'react';

interface SignalObservation {
  schemaVersion: 1;
  classification: 'OBSERVED' | 'UNCLASSIFIED' | 'AMBIGUOUS';
  instrument?: string;
  direction?: 'BUY' | 'SELL';
  entry: { type: 'MARKET' | 'LIMIT' | 'STOP' | 'UNKNOWN'; price?: string };
  stopLoss?: string;
  takeProfits: string[];
  warnings: string[];
  parsingMethod: 'deterministic-v1';
  evidence: { telegramMessageId: string; spans: string[] };
}

interface StoredMessage {
  id: string;
  sourceId: string;
  telegramMessageId: string;
  replyToTelegramMessageId?: string;
  content?: string;
  messageAt: string;
  editedAt?: string;
  media?: { kind: string; reference: string };
  metadata: Record<string, string | number | boolean | null>;
  receivedAt: string;
  signal: SignalObservation;
}

interface HealthResponse {
  status: 'ok' | 'degraded' | 'disconnected';
  mode: 'fixture' | 'postgres' | string;
  telegram: 'not-connected' | string;
  storage: 'ready' | 'unavailable' | string;
  error?: string;
}

interface SourceRecord {
  telegramChatId: string;
  displayTitle: string;
  enabled: boolean;
  updatedAt?: string;
}

const DEFAULT_SOURCES: SourceRecord[] = [
  { telegramChatId: '10001', displayTitle: 'Synthetic Signal Channel (Fixture)', enabled: true },
  { telegramChatId: '99999', displayTitle: 'Unallowlisted Test Group (Blocked)', enabled: false },
];

export default function ObservatoryDashboard() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  // Filters & Controls
  const [activeTab, setActiveTab] = useState<'timeline' | 'sources' | 'trading_hub' | 'policy'>('timeline');
  const [directionFilter, setDirectionFilter] = useState<'ALL' | 'BUY' | 'SELL' | 'WARNINGS'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [limit, setLimit] = useState(50);
  const [autoRefresh, setAutoRefresh] = useState(false);

  // Source Allowlist Form State
  const [sourceChatId, setSourceChatId] = useState('');
  const [sourceTitle, setSourceTitle] = useState('');
  const [sourceEnabled, setSourceEnabled] = useState(true);
  const [sourceFeedback, setSourceFeedback] = useState<{ message: string; isError: boolean } | null>(null);
  const [knownSources, setKnownSources] = useState<SourceRecord[]>(DEFAULT_SOURCES);

  const fetchData = useCallback(async (isSilent = false) => {
    if (!isSilent) setRefreshing(true);
    setError(null);

    try {
      // Fetch health and messages in parallel
      const [healthRes, messagesRes] = await Promise.all([
        fetch('/api/health'),
        fetch(`/api/messages?limit=${limit}`),
      ]);

      const healthData: HealthResponse = await healthRes.json();
      setHealth(healthData);

      if (!messagesRes.ok) {
        const errData = await messagesRes.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${messagesRes.status} fetching messages`);
      }

      const messagesData: StoredMessage[] = await messagesRes.json();
      setMessages(messagesData);
      setLastUpdated(new Date());

      // Track known source IDs from messages
      if (messagesData.length > 0) {
        setKnownSources((prev) => {
          const map = new Map(prev.map((s) => [s.telegramChatId, s]));
          for (const msg of messagesData) {
            const rawChatId = msg.metadata?.sourceTelegramChatId as string | undefined;
            if (rawChatId && !map.has(rawChatId)) {
              map.set(rawChatId, {
                telegramChatId: rawChatId,
                displayTitle: `Telegram Chat #${rawChatId}`,
                enabled: true,
              });
            }
          }
          return Array.from(map.values());
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown communication error';
      setError(msg);
      setHealth((prev) => prev ?? {
        status: 'disconnected',
        mode: 'unknown',
        telegram: 'not-connected',
        storage: 'unavailable',
        error: msg,
      });
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [limit]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Auto-refresh timer
  useEffect(() => {
    if (!autoRefresh) return;
    const interval = setInterval(() => {
      fetchData(true);
    }, 5000);
    return () => clearInterval(interval);
  }, [autoRefresh, fetchData]);

  // Handle Source Allowlist Form Submission (PUT /api/sources)
  const handleSourceSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSourceFeedback(null);

    const trimmedChatId = sourceChatId.trim();
    const trimmedTitle = sourceTitle.trim();

    if (!trimmedChatId || !trimmedTitle) {
      setSourceFeedback({ message: 'Both Telegram Chat ID and Display Title are required.', isError: true });
      return;
    }

    try {
      const response = await fetch('/api/sources', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          telegramChatId: trimmedChatId,
          displayTitle: trimmedTitle,
          enabled: sourceEnabled,
        }),
      });

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to update source configuration.');
      }

      setSourceFeedback({
        message: `Source "${trimmedTitle}" (${trimmedChatId}) saved successfully. Allowlist active.`,
        isError: false,
      });

      setKnownSources((prev) => {
        const filtered = prev.filter((s) => s.telegramChatId !== trimmedChatId);
        return [
          {
            telegramChatId: trimmedChatId,
            displayTitle: trimmedTitle,
            enabled: sourceEnabled,
            updatedAt: new Date().toISOString(),
          },
          ...filtered,
        ];
      });

      setSourceChatId('');
      setSourceTitle('');
      fetchData(true);
    } catch (err: unknown) {
      setSourceFeedback({
        message: err instanceof Error ? err.message : 'Storage or network failure.',
        isError: true,
      });
    }
  };

  // Filtered timeline messages
  const filteredMessages = useMemo(() => {
    return messages.filter((m) => {
      // Direction filter
      if (directionFilter === 'BUY' && m.signal?.direction !== 'BUY') return false;
      if (directionFilter === 'SELL' && m.signal?.direction !== 'SELL') return false;
      if (directionFilter === 'WARNINGS' && (!m.signal?.warnings || m.signal.warnings.length === 0)) return false;

      // Search query
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const contentMatch = m.content?.toLowerCase().includes(q) ?? false;
        const instrumentMatch = m.signal?.instrument?.toLowerCase().includes(q) ?? false;
        const msgIdMatch = m.telegramMessageId.includes(q);
        return contentMatch || instrumentMatch || msgIdMatch;
      }

      return true;
    });
  }, [messages, directionFilter, searchQuery]);

  // Truthful metrics
  const telemetry = useMemo(() => {
    let observedCount = 0;
    let warningsCount = 0;
    let ambiguousCount = 0;

    for (const msg of messages) {
      if (msg.signal?.classification === 'OBSERVED') observedCount++;
      if (msg.signal?.classification === 'AMBIGUOUS') ambiguousCount++;
      if (msg.signal?.warnings && msg.signal.warnings.length > 0) warningsCount++;
    }

    return {
      total: messages.length,
      observed: observedCount,
      warnings: warningsCount,
      ambiguous: ambiguousCount,
    };
  }, [messages]);

  const formatTimestamp = (iso?: string) => {
    if (!iso) return 'Unavailable';
    try {
      const d = new Date(iso);
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ' (' + d.toISOString().slice(0, 10) + ')';
    } catch {
      return iso;
    }
  };

  return (
    <div className="app-container">
      {/* Top Header */}
      <header className="top-header" role="banner">
        <div className="header-inner">
          <div className="brand-section">
            <div className="brand-logo-icon" aria-hidden="true">
              <span>B</span>
            </div>
            <div>
              <h1 className="brand-title">BucksLink</h1>
              <p className="brand-subtitle">Read-only Signal Intelligence & Observability Platform</p>
            </div>
          </div>

          <div className="header-status-group">
            <span className="badge badge-safety" title="Safety enforcement: read-only observatory">
              <span className="badge-dot" style={{ backgroundColor: '#f59e0b' }}></span>
              READ-ONLY · NO TRADING
            </span>

            {health?.mode === 'postgres' ? (
              <span className="badge badge-mode-postgres" title="Durable PostgreSQL persistence active">
                <span className="badge-dot pulse" style={{ backgroundColor: '#10b981' }}></span>
                POSTGRESQL MODE
              </span>
            ) : (
              <span className="badge badge-mode-fixture" title="Synthetic fixtures loaded into memory">
                <span className="badge-dot pulse" style={{ backgroundColor: '#38bdf8' }}></span>
                FIXTURE MODE (SYNTHETIC)
              </span>
            )}

            {health?.status === 'disconnected' && (
              <span className="badge badge-disconnected" title="API service unreachable">
                <span className="badge-dot" style={{ backgroundColor: '#f43f5e' }}></span>
                API OFFLINE
              </span>
            )}
          </div>

          <div className="header-controls">
            <label className="auto-refresh-toggle" title="Poll API every 5 seconds">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
              />
              Auto-refresh (5s)
            </label>

            <button
              className="btn-refresh"
              onClick={() => fetchData(false)}
              disabled={refreshing}
              title="Fetch latest data from API"
            >
              {refreshing ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="main-wrapper" role="main">
        {/* Security & Context Banner */}
        <div className="security-banner" role="region" aria-label="Observatory Context">
          <div className="security-banner-info">
            <strong>Workspace:</strong> BucksLink Primary &bull;
            <span>Safe Instruction Mode: <strong>OBSERVATION ONLY</strong></span> &bull;
            <span>Trading Execution: <strong style={{ color: '#f43f5e' }}>DISABLED</strong></span>
          </div>
          <div className="security-meta-tags">
            <span>Deterministic Grammar v1</span>
            <span>Zero Broker Credentials</span>
            <span>AI Blocked by Telegram Terms</span>
            {lastUpdated && <span>Updated: {lastUpdated.toLocaleTimeString()}</span>}
          </div>
        </div>

        {/* Service Health Cards Grid (Inspired by Reference App Architecture) */}
        <section className="health-grid" aria-label="System Health Overview">
          {/* Card 1: Telegram Listener */}
          <div className="health-card">
            <div className="health-card-header">
              <span className="health-card-label">Telegram Listener</span>
              <span className="badge-dot pulse" style={{ backgroundColor: '#f59e0b' }}></span>
            </div>
            <div className="health-card-status" style={{ color: '#fbbf24' }}>
              NOT CONNECTED
            </div>
            <p className="health-card-desc">
              Compliance gate active. Personal MTProto session required. Synthetic fixture feed currently serving observations.
            </p>
          </div>

          {/* Card 2: Storage & Persistence */}
          <div className="health-card">
            <div className="health-card-header">
              <span className="health-card-label">Storage Engine</span>
              <span
                className="badge-dot"
                style={{ backgroundColor: health?.storage === 'ready' ? '#10b981' : '#f43f5e' }}
              ></span>
            </div>
            <div
              className="health-card-status"
              style={{ color: health?.storage === 'ready' ? '#34d399' : '#f87171' }}
            >
              {health?.storage === 'ready' ? 'READY' : 'UNAVAILABLE'}
            </div>
            <p className="health-card-desc">
              {health?.mode === 'postgres'
                ? 'Transactional PostgreSQL repository active. Migrations enforced.'
                : 'In-Memory Fixture Repository active with deduplication and edit revisions.'}
            </p>
          </div>

          {/* Card 3: Execution Engine / MT5 */}
          <div className="health-card">
            <div className="health-card-header">
              <span className="health-card-label">Trading Bot / MT5</span>
              <span className="badge-dot" style={{ backgroundColor: '#38bdf8' }}></span>
            </div>
            <div className="health-card-status" style={{ color: '#38bdf8' }}>
              DISABLED (SAFE)
            </div>
            <p className="health-card-desc">
              Milestone 1 read-only guardrail enforced. Zero order execution routes, MT5 terminal sockets, or SDK calls exist.
            </p>
          </div>

          {/* Card 4: Spread & Risk Manager */}
          <div className="health-card">
            <div className="health-card-header">
              <span className="health-card-label">Risk & Spread Guard</span>
              <span className="badge-dot" style={{ backgroundColor: '#a855f7' }}></span>
            </div>
            <div className="health-card-status" style={{ color: '#c084fc' }}>
              STANDBY
            </div>
            <p className="health-card-desc">
              Deterministic validation active. Position sizing and live spread protection will activate in Milestone 3.
            </p>
          </div>
        </section>

        {/* Telemetry Counter Cards (Parity with Auto-Trade Check) */}
        <section className="telemetry-row" aria-label="Signal Telemetry Metrics">
          <div className="telemetry-box">
            <span className="telemetry-box-title">Total Signals Ingested</span>
            <span className="telemetry-box-value">{telemetry.total}</span>
            <span className="telemetry-box-sub">From allowlisted synthetic sources</span>
          </div>

          <div className="telemetry-box">
            <span className="telemetry-box-title">Classified Observations</span>
            <span className="telemetry-box-value" style={{ color: '#38bdf8' }}>{telemetry.observed}</span>
            <span className="telemetry-box-sub">Deterministic parse successful</span>
          </div>

          <div className="telemetry-box">
            <span className="telemetry-box-title">With Warnings / Incomplete</span>
            <span className="telemetry-box-value" style={{ color: '#fbbf24' }}>{telemetry.warnings}</span>
            <span className="telemetry-box-sub">Missing SL/TP or ambiguous entry</span>
          </div>

          <div className="telemetry-box">
            <span className="telemetry-box-title">Broker Executions</span>
            <span className="telemetry-box-value" style={{ color: '#94a3b8' }}>0</span>
            <span className="telemetry-box-sub">Prohibited by Milestone 1 contract</span>
          </div>
        </section>

        {/* Navigation Tabs */}
        <nav className="nav-tabs" aria-label="Observatory Sections">
          <button
            className={`nav-tab-btn ${activeTab === 'timeline' ? 'active' : ''}`}
            onClick={() => setActiveTab('timeline')}
          >
            Signal Observations & Timeline
            <span className="tab-badge">{filteredMessages.length}</span>
          </button>

          <button
            className={`nav-tab-btn ${activeTab === 'sources' ? 'active' : ''}`}
            onClick={() => setActiveTab('sources')}
          >
            Source Allowlist
            <span className="tab-badge">{knownSources.length}</span>
          </button>

          <button
            className={`nav-tab-btn ${activeTab === 'trading_hub' ? 'active' : ''}`}
            onClick={() => setActiveTab('trading_hub')}
            title="Trading hub and positions are disabled in Milestone 1"
          >
            Trading Hub & Broker Accounts
            <span className="tab-badge" style={{ color: '#f43f5e' }}>Disabled</span>
          </button>

          <button
            className={`nav-tab-btn ${activeTab === 'policy' ? 'active' : ''}`}
            onClick={() => setActiveTab('policy')}
          >
            Compliance & Grammar
          </button>
        </nav>

        {/* TAB 1: SIGNAL TIMELINE & OBSERVATIONS */}
        {activeTab === 'timeline' && (
          <div>
            {/* Filter & Search Toolbar */}
            <div className="filter-toolbar">
              <div className="filter-group-left">
                <input
                  type="text"
                  className="filter-input-search"
                  placeholder="Filter instrument, text, ID..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  aria-label="Filter signals"
                />

                <div className="pill-group" role="group" aria-label="Direction Filter">
                  <button
                    className={`pill-btn ${directionFilter === 'ALL' ? 'active' : ''}`}
                    onClick={() => setDirectionFilter('ALL')}
                  >
                    All
                  </button>
                  <button
                    className={`pill-btn ${directionFilter === 'BUY' ? 'active' : ''}`}
                    onClick={() => setDirectionFilter('BUY')}
                  >
                    BUY
                  </button>
                  <button
                    className={`pill-btn ${directionFilter === 'SELL' ? 'active' : ''}`}
                    onClick={() => setDirectionFilter('SELL')}
                  >
                    SELL
                  </button>
                  <button
                    className={`pill-btn ${directionFilter === 'WARNINGS' ? 'active' : ''}`}
                    onClick={() => setDirectionFilter('WARNINGS')}
                  >
                    Warnings Only
                  </button>
                </div>
              </div>

              <div className="filter-group-right">
                <div className="limit-select-wrap">
                  <label htmlFor="limit-select">Fetch Limit:</label>
                  <select
                    id="limit-select"
                    className="limit-select"
                    value={limit}
                    onChange={(e) => setLimit(Number(e.target.value))}
                  >
                    <option value={10}>10 items</option>
                    <option value={25}>25 items</option>
                    <option value={50}>50 items</option>
                    <option value={100}>100 items</option>
                  </select>
                </div>
              </div>
            </div>

            {/* Error State */}
            {error && (
              <div className="state-box" role="alert">
                <div className="state-icon error" aria-hidden="true">✕</div>
                <h2 className="state-title">BucksLink API Connection Failed</h2>
                <p className="state-desc">
                  Unable to communicate with the local BucksLink API ({error}). Make sure the backend server is running via{' '}
                  <code style={{ color: '#38bdf8' }}>npm run dev:api</code> on port 3001.
                </p>
                <button className="btn-refresh" onClick={() => fetchData(false)}>
                  Retry Connection
                </button>
              </div>
            )}

            {/* Loading Skeleton */}
            {loading && !error && (
              <div className="timeline-container">
                {[1, 2, 3].map((idx) => (
                  <div key={idx} className="signal-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <div className="skeleton-box" style={{ width: '180px', height: '24px' }}></div>
                      <div className="skeleton-box" style={{ width: '120px', height: '20px' }}></div>
                    </div>
                    <div className="skeleton-box" style={{ width: '100%', height: '60px' }}></div>
                    <div className="skeleton-box" style={{ width: '80%', height: '36px' }}></div>
                  </div>
                ))}
              </div>
            )}

            {/* Empty State */}
            {!loading && !error && filteredMessages.length === 0 && (
              <div className="state-box">
                <div className="state-icon empty" aria-hidden="true">∅</div>
                <h2 className="state-title">No Signal Observations Found</h2>
                <p className="state-desc">
                  {searchQuery || directionFilter !== 'ALL'
                    ? 'No messages matched your current filters. Try resetting the direction filter or clearing your search query.'
                    : 'No messages have been ingested yet. Run `npm run replay:fixtures` or verify that the API is running in fixture mode.'}
                </p>
              </div>
            )}

            {/* Timeline Cards */}
            {!loading && !error && filteredMessages.length > 0 && (
              <div className="timeline-container" role="feed" aria-label="Signal Observations Timeline">
                {filteredMessages.map((msg) => {
                  const signal = msg.signal;
                  const isBuy = signal?.direction === 'BUY';
                  const isSell = signal?.direction === 'SELL';
                  const cardTypeClass = isBuy ? 'buy-card' : isSell ? 'sell-card' : 'unclassified-card';

                  return (
                    <article key={msg.id || msg.telegramMessageId} className={`signal-card ${cardTypeClass}`}>
                      {/* Top Row: Instrument, Direction, Classification, Timestamps */}
                      <div className="card-top-row">
                        <div className="card-identity">
                          {signal?.direction ? (
                            <span className={`direction-tag ${isBuy ? 'buy' : 'sell'}`}>
                              {isBuy ? '▲ BUY' : '▼ SELL'}
                            </span>
                          ) : (
                            <span className="direction-tag unclassified">UNCLASSIFIED</span>
                          )}

                          <span className="instrument-symbol">
                            {signal?.instrument || 'INSTRUMENT UNAVAILABLE'}
                          </span>

                          <span className={`classification-badge ${signal?.classification?.toLowerCase() || 'unclassified'}`}>
                            {signal?.classification || 'UNKNOWN'}
                          </span>

                          {msg.editedAt && (
                            <span className="revision-badge" title={`Edited at ${msg.editedAt}`}>
                              Revision #2 (Edited)
                            </span>
                          )}

                          {msg.replyToTelegramMessageId && (
                            <span className="reply-badge" title={`In reply to Telegram message #${msg.replyToTelegramMessageId}`}>
                              ↳ Reply to #{msg.replyToTelegramMessageId}
                            </span>
                          )}
                        </div>

                        <div className="card-timestamps">
                          <span title={`Telegram Message Timestamp: ${msg.messageAt}`}>
                            Event: {formatTimestamp(msg.messageAt)}
                          </span>
                          <span style={{ color: 'var(--text-muted)' }}>&bull;</span>
                          <span title={`Ingested into BucksLink: ${msg.receivedAt}`}>
                            Received: {formatTimestamp(msg.receivedAt)}
                          </span>
                        </div>
                      </div>

                      {/* Signal Parameters Grid */}
                      <div className="signal-params-grid">
                        <div className="param-item">
                          <span className="param-label">Entry Specification</span>
                          <span className="param-value">
                            {signal?.entry?.price ? (
                              <span>
                                {signal.entry.price}{' '}
                                <small style={{ color: 'var(--text-muted)', fontSize: '11px' }}>
                                  ({signal.entry.type})
                                </small>
                              </span>
                            ) : signal?.entry?.type && signal.entry.type !== 'UNKNOWN' ? (
                              <span>{signal.entry.type}</span>
                            ) : (
                              <span className="unavailable">Market / Not specified</span>
                            )}
                          </span>
                        </div>

                        <div className="param-item">
                          <span className="param-label">Stop Loss</span>
                          <span className="param-value">
                            {signal?.stopLoss ? (
                              <span style={{ color: '#f87171' }}>{signal.stopLoss}</span>
                            ) : (
                              <span className="unavailable">Not specified</span>
                            )}
                          </span>
                        </div>

                        <div className="param-item">
                          <span className="param-label">Take Profit Targets</span>
                          {signal?.takeProfits && signal.takeProfits.length > 0 ? (
                            <div className="param-value tp-list">
                              {signal.takeProfits.map((tp, idx) => (
                                <span key={idx} className="tp-pill">
                                  TP{idx + 1}: {tp}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="param-value unavailable">Not specified</span>
                          )}
                        </div>

                        <div className="param-item">
                          <span className="param-label">Parse Engine</span>
                          <span className="param-value" style={{ color: '#38bdf8' }}>
                            {signal?.parsingMethod || 'deterministic-v1'}
                          </span>
                        </div>
                      </div>

                      {/* Warnings Box if warnings exist */}
                      {signal?.warnings && signal.warnings.length > 0 && (
                        <div className="warning-box" role="alert">
                          {signal.warnings.map((warn, wIdx) => (
                            <div key={wIdx} className="warning-item">
                              <span>⚠</span>
                              <span>{warn}</span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Raw Telegram Message Box */}
                      <div className="raw-message-box">
                        <div className="raw-message-header">
                          <span>
                            Source Telegram Chat: <strong>#{msg.metadata?.sourceTelegramChatId ?? '10001'}</strong>
                          </span>
                          <span>Telegram Message ID: <strong>#{msg.telegramMessageId}</strong></span>
                        </div>

                        <pre className="raw-message-content">
                          {msg.content || '(Empty message text or media caption)'}
                        </pre>

                        {/* Matched Evidence Spans */}
                        {signal?.evidence?.spans && signal.evidence.spans.length > 0 && (
                          <div className="evidence-spans">
                            <span>Evidence spans:</span>
                            {signal.evidence.spans.map((span, sIdx) => (
                              <span key={sIdx} className="evidence-pill">
                                &quot;{span}&quot;
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: SOURCE ALLOWLIST */}
        {activeTab === 'sources' && (
          <div className="sources-panel">
            <div className="source-form-card">
              <div>
                <h3 style={{ fontSize: '16px', fontWeight: 700, color: '#fff', marginBottom: '4px' }}>
                  Telegram Source Allowlist Management
                </h3>
                <p style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                  Per BucksLink safety guardrails, events are ingested only from explicitly allowlisted and enabled Telegram sources.
                  Use this form to configure or test source allowlisting via <code style={{ color: '#38bdf8' }}>PUT /api/sources</code>.
                </p>
              </div>

              {sourceFeedback && (
                <div
                  className="warning-box"
                  style={{
                    backgroundColor: sourceFeedback.isError ? 'var(--color-sell-bg)' : 'var(--color-buy-bg)',
                    borderColor: sourceFeedback.isError ? 'var(--color-sell-border)' : 'var(--color-buy-border)',
                  }}
                >
                  <span style={{ color: sourceFeedback.isError ? '#f87171' : '#34d399', fontSize: '13px' }}>
                    {sourceFeedback.message}
                  </span>
                </div>
              )}

              <form onSubmit={handleSourceSubmit} className="form-grid">
                <div className="form-field">
                  <label htmlFor="source-chat-id" className="form-label">
                    Telegram Chat ID
                  </label>
                  <input
                    id="source-chat-id"
                    type="text"
                    className="form-input"
                    placeholder="e.g. 10001 or -100123456789"
                    value={sourceChatId}
                    onChange={(e) => setSourceChatId(e.target.value)}
                    required
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="source-title" className="form-label">
                    Display Title
                  </label>
                  <input
                    id="source-title"
                    type="text"
                    className="form-input"
                    placeholder="e.g. VIP Forex Signals"
                    value={sourceTitle}
                    onChange={(e) => setSourceTitle(e.target.value)}
                    required
                  />
                </div>

                <div className="form-field" style={{ justifyContent: 'center' }}>
                  <label className="auto-refresh-toggle" style={{ marginTop: '22px' }}>
                    <input
                      type="checkbox"
                      checked={sourceEnabled}
                      onChange={(e) => setSourceEnabled(e.target.checked)}
                    />
                    Enable Ingestion for this Source
                  </label>
                </div>

                <div className="form-field" style={{ justifyContent: 'flex-end' }}>
                  <button type="submit" className="btn-refresh" style={{ padding: '9px 18px', alignSelf: 'flex-start' }}>
                    Save Source Configuration
                  </button>
                </div>
              </form>
            </div>

            {/* Sources Table */}
            <div>
              <h4 style={{ fontSize: '14px', fontWeight: 700, color: '#fff', marginBottom: '12px' }}>
                Configured Sources ({knownSources.length})
              </h4>
              <table className="sources-table" role="table">
                <thead>
                  <tr>
                    <th>Chat ID</th>
                    <th>Display Title</th>
                    <th>Ingestion Status</th>
                    <th>Safety Policy</th>
                  </tr>
                </thead>
                <tbody>
                  {knownSources.map((s) => (
                    <tr key={s.telegramChatId}>
                      <td style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{s.telegramChatId}</td>
                      <td>{s.displayTitle}</td>
                      <td>
                        {s.enabled ? (
                          <span className="badge badge-mode-postgres">Enabled</span>
                        ) : (
                          <span className="badge badge-disconnected">Disabled</span>
                        )}
                      </td>
                      <td style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                        {s.enabled ? 'Events ingested & parsed' : 'All incoming messages dropped'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 3: TRADING HUB & BROKER ACCOUNTS (DISABLED IN MILESTONE 1) */}
        {activeTab === 'trading_hub' && (
          <div className="info-card">
            <h3 style={{ color: '#f43f5e' }}>Trading Hub & Broker Order Execution — Disabled</h3>
            <p>
              In accordance with <strong>Project.md §3 (Non-negotiable safety requirements)</strong> and{' '}
              <strong>AGENTS.md</strong>, Milestone 1 is strictly a <strong>READ-ONLY OBSERVATORY</strong>.
            </p>
            <ul>
              <li><strong>Zero MT5 Execution:</strong> No MetaTrader 5 terminal bridges, SDKs, or trading APIs are active.</li>
              <li><strong>Zero Broker Credentials:</strong> No real or demo broker account logins, investor passwords, or API keys are stored or requested.</li>
              <li><strong>No Simulated Orders:</strong> Order creation, position modification, take-profit trailing, and stop-loss management will only be designed in Milestone 3 (deterministic risk engine) and Milestone 4 (isolated demo MT5 execution agents).</li>
            </ul>
            <div style={{ marginTop: '12px' }}>
              <span className="badge badge-safety">Safe Observatory Mode Enforced</span>
            </div>
          </div>
        )}

        {/* TAB 4: COMPLIANCE & GRAMMAR */}
        {activeTab === 'policy' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
            <div className="info-card">
              <h3>Telegram Platform Compliance Gate</h3>
              <p>
                As documented in <code style={{ color: '#38bdf8' }}>docs/compliance.md</code>, Telegram API Terms explicitly prohibit
                using data obtained from the Telegram platform to train, develop, fine-tune, or deploy AI or machine-learning models.
              </p>
              <ul>
                <li><strong>No AI/LLM Processing:</strong> BucksLink does not send private message content or signal texts to external AI providers.</li>
                <li><strong>Deterministic Parsing:</strong> All signal extraction is executed locally using strict, audited deterministic regex grammar.</li>
                <li><strong>MTProto Personal Account Gate:</strong> Real-time Telegram ingestion requires legitimate ownership of an API application and explicit user authorization.</li>
              </ul>
            </div>

            <div className="info-card">
              <h3>Supported Signal Formats (Deterministic Parser v1)</h3>
              <p>The parser currently recognizes the following instructions with strict evidence tracking:</p>
              <ul>
                <li><code style={{ color: '#34d399' }}>BUY / SELL [INSTRUMENT] @ [PRICE]</code> — entry price with direction</li>
                <li><code style={{ color: '#38bdf8' }}>BUY LIMIT / SELL LIMIT [INSTRUMENT] @ [PRICE]</code> — explicit pending limit order</li>
                <li><code style={{ color: '#38bdf8' }}>BUY STOP / SELL STOP [INSTRUMENT] @ [PRICE]</code> — explicit pending stop order</li>
                <li><code style={{ color: '#f87171' }}>SL [PRICE] / SL@[PRICE] / SL:[PRICE]</code> — stop loss level</li>
                <li><code style={{ color: '#34d399' }}>TP1 [PRICE], TP2 [PRICE] / TP:[PRICE]</code> — take profit levels</li>
                <li><code style={{ color: '#fbbf24' }}>Unsupported Instructions:</code> Kept unclassified without fabricating trade parameters.</li>
              </ul>
            </div>
          </div>
        )}
      </main>

      {/* Footer */}
      <footer className="app-footer" role="contentinfo">
        <div className="footer-inner">
          <div>
            <strong>BucksLink</strong> &bull; Read-only Telegram Signal Observatory &bull; Milestone 1
          </div>
          <div>
            Reference platform: PipSync &bull; Independent original implementation &bull; No broker connection
          </div>
        </div>
      </footer>
    </div>
  );
}
