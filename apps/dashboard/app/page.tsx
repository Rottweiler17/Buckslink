'use client';

import { ResultsPanel, useSignalResults } from './results-panel';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { LoginScreen, type SessionIdentity } from './login-screen';

interface PriceRange {
  min: string;
  max: string;
}

interface EntrySpecification {
  type: 'MARKET' | 'LIMIT' | 'STOP' | 'RANGE' | 'AT_PRICE' | 'UNKNOWN';
  price?: string;
  range?: PriceRange;
}

interface SignalAction {
  type: 'ENTRY' | 'MODIFY_SL' | 'MODIFY_TP' | 'BREAKEVEN' | 'PARTIAL_CLOSE' | 'CLOSE' | 'CANCEL' | 'STATUS_UPDATE';
  parameters?: {
    price?: string;
    percentage?: number;
    targetIndex?: number;
    explanation?: string;
  };
}

interface SignalObservation {
  schemaVersion: 1;
  classification: 'OBSERVED' | 'UNCLASSIFIED' | 'AMBIGUOUS';
  instrument?: string;
  direction?: 'BUY' | 'SELL';
  entry: EntrySpecification;
  stopLoss?: string;
  takeProfits: string[];
  action?: SignalAction;
  warnings: string[];
  parsingMethod: 'deterministic-v1';
  evidence: { telegramMessageId: string; spans: string[] };
  ambiguityReasons?: string[];
}

interface SignalRevisionRecord {
  id: string;
  signalId: string;
  revisionNumber: number;
  sourceMessageId: string;
  telegramMessageId: string;
  actionType: string;
  structuredInterpretation: SignalObservation;
  uncertainty: {
    warnings: string[];
    ambiguityReasons?: string[];
  };
  explanation: string;
  createdAt: string;
}

// Per-channel entry rule (owner decision 2026-12-21); mirrors EntryResolution in packages/contracts.
type EntryStyle = 'PRICE_RELATIVE' | 'ALWAYS_MARKET';

interface EntryResolution {
  style: EntryStyle;
  orderType: 'MARKET' | 'LIMIT' | 'STOP' | 'RANGE' | 'UNRESOLVED';
  price?: string;
  explicit: boolean;
  rule: string;
}

const ENTRY_STYLE_LABEL: Record<EntryStyle, { label: string; help: string }> = {
  PRICE_RELATIVE: { label: 'Price-relative', help: 'SELL above / BUY below the current price → limit at the entry; otherwise market.' },
  ALWAYS_MARKET: { label: 'Always market', help: 'Enter at market whenever a signal arrives; the stated price is informational.' },
};

/** Once LIMIT or MARKET is known, the rule no longer "needs" a price. */
const ruleText = (rule: string, checked: boolean): string => (checked ? rule.replace('Needs the current price: ', 'Rule: ') : rule);

function entryLabel(entry: EntrySpecification | undefined): string {
  if (!entry) return 'UNKNOWN';
  if (entry.range) return `RANGE ${entry.range.min} - ${entry.range.max}`;
  // Signals stored before 2026-12-21 have UNKNOWN with a price: the same meaning as AT_PRICE.
  const type = entry.type === 'AT_PRICE' || (entry.type === 'UNKNOWN' && entry.price) ? 'AT PRICE' : entry.type;
  return entry.price ? `${type}: ${entry.price}` : type;
}

interface RiskEvaluationDisplay {
  decision: 'ACCEPTED' | 'REJECTED' | 'FLAGGED_FOR_REVIEW';
  hypotheticalPositionSizeLots: number;
  effectiveEntryPrice: number;
  stopLossPrice: number;
  slDistancePoints: number;
  slDistancePips: number;
  cashRiskAtStake: number;
  riskPercentageOfBalance: number;
  rejectionReasons: string[];
  warnings: string[];
  entryResolution?: EntryResolution;
}

interface StoredSignal {
  id: string;
  sourceId: string;
  rootMessageId: string;
  rootTelegramMessageId: string;
  instrument?: string;
  direction?: 'BUY' | 'SELL';
  entrySpecification: EntrySpecification;
  stopLoss?: string;
  takeProfitLevels: string[];
  lifecycleStatus: 'OBSERVED' | 'ACTIVE' | 'MODIFIED' | 'CLOSED' | 'CANCELLED' | 'AMBIGUOUS' | 'UNCLASSIFIED' | 'SOURCE_DELETED';
  version: number;
  lastActionType: string;
  createdAt: string;
  updatedAt: string;
  relatedMessageIds: string[];
  revisions?: SignalRevisionRecord[];
  entryResolution?: EntryResolution;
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
  /** Telegram reported the message deleted; its text has been erased (retention policy §3). */
  deletedAtSource?: string;
  /** Text erased by deletion or the 90-day retention job. */
  contentPurgedAt?: string;
  /** The allowlisted chat the message came from. */
  sourceTelegramChatId?: string;
  sourceTitle?: string;
  signal: SignalObservation;
  entryResolution?: EntryResolution;
}

interface HealthResponse {
  status: 'ok' | 'degraded' | 'disconnected';
  mode: 'fixture' | 'postgres' | string;
  telegram: 'not-connected' | string;
  storage: 'ready' | 'unavailable' | string;
  error?: string;
}

// Milestone 5B step 5: mirrors packages/contracts/src/telegram-ingestion.ts (IngestionStatusResponse)
type IngestionState = 'not-connected' | 'not-listening' | 'starting' | 'listening' | 'catching-up' | 'backoff' | 'error' | 'stale';

interface IngestionStatus {
  state: IngestionState;
  ingestStatus?: string;
  heartbeatAt?: string;
  errorCode?: string;
  ingestionEnabled: boolean;
  staleAfterSeconds: number;
  chats: Array<{ telegramChatId: string; displayTitle: string; enabled: boolean; lastReceivedAt?: string; lastMessageAt?: string }>;
  recentGaps: Array<{ telegramChatId: string; displayTitle: string; gapFrom: string; gapTo: string; reason: string; skippedMessages?: number }>;
}

const INGESTION_STATE_DISPLAY: Record<IngestionState, { label: string; color: string; description: string }> = {
  'not-connected': { label: 'NOT CONNECTED', color: '#fbbf24', description: 'No Telegram account is connected. Connect one in the Telegram tab.' },
  'not-listening': { label: 'NOT LISTENING', color: '#fbbf24', description: 'Account connected, but the ingestion worker is not running (it is off by default).' },
  starting: { label: 'STARTING', color: '#38bdf8', description: 'The ingestion worker is connecting to Telegram.' },
  listening: { label: 'LISTENING', color: '#34d399', description: 'Receiving messages from your allowlisted chats only.' },
  'catching-up': { label: 'CATCHING UP', color: '#38bdf8', description: 'Recovering missed messages (at most 24 hours / 500 per chat).' },
  backoff: { label: 'RETRYING', color: '#fbbf24', description: 'Temporary Telegram or network problem. The worker retries automatically.' },
  error: { label: 'ERROR', color: '#f87171', description: 'The Telegram session can no longer be used. Disconnect and reconnect the account.' },
  stale: { label: 'NO HEARTBEAT', color: '#f87171', description: 'The worker stopped reporting. Check that it is still running.' },
};

const GAP_REASON_LABEL: Record<string, string> = {
  CATCHUP_TIME_LIMIT: 'Older than 24 h',
  CATCHUP_COUNT_LIMIT: 'Over 500 messages',
  UPDATE_STATE_LOST: 'Could not recover',
  WORKER_STOPPED: 'Worker stopped',
};

function formatAge(iso?: string): string {
  if (!iso) return 'never';
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} d ago`;
}

interface SourceRecord {
  telegramChatId: string;
  displayTitle: string;
  enabled: boolean;
  entryStyle?: EntryStyle;
  updatedAt?: string;
}

interface TelegramConnectionSummary {
  workspaceId: string;
  status: 'PENDING_AUTH' | 'REQUIRES_2FA' | 'CONNECTED' | 'DISCONNECTED' | 'ERROR';
  phoneNumber?: string;
  telegramUserId?: string;
  firstName?: string;
  username?: string;
  flowExpiresAt?: string;
  errorMessage?: string;
  updatedAt: string;
}

interface DiscoveredChannel {
  id: string;
  workspaceId: string;
  telegramChatId: string;
  title: string;
  chatType: 'channel' | 'supergroup' | 'group';
  username?: string;
  isCreator: boolean;
  isAdmin: boolean;
  canSendMessages: boolean;
  participantsCount?: number;
  isSelected: boolean;
  discoveredAt: string;
}

const DEFAULT_SOURCES: SourceRecord[] = [
  { telegramChatId: '10001', displayTitle: 'Synthetic Signal Channel (Fixture)', enabled: true },
  { telegramChatId: '99999', displayTitle: 'Unallowlisted Test Group (Blocked)', enabled: false },
];

export default function ObservatoryDashboard() {
  // Session state: the token itself lives in an httpOnly cookie managed by /api/auth/*.
  const [authStatus, setAuthStatus] = useState<'checking' | 'signed-out' | 'signed-in'>('checking');
  const [identity, setIdentity] = useState<SessionIdentity | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  const markSignedOut = useCallback((notice: string | null) => {
    setIdentity(null);
    setAuthNotice(notice);
    setAuthStatus('signed-out');
  }, []);

  const checkSession = useCallback(async () => {
    try {
      const res = await fetch('/api/auth/me', { cache: 'no-store' });
      if (res.ok) {
        setIdentity(await res.json());
        setAuthNotice(null);
        setAuthStatus('signed-in');
        return;
      }
      markSignedOut(res.status === 503 ? 'The BucksLink API is unavailable. Start it, then sign in.' : null);
    } catch {
      markSignedOut('The BucksLink API is unavailable. Start it, then sign in.');
    }
  }, [markSignedOut]);

  useEffect(() => {
    void checkSession();
  }, [checkSession]);

  /** fetch() for authenticated dashboard routes: a 401 returns the user to the sign-in screen. */
  const apiFetch = useCallback(async (input: string, init?: RequestInit): Promise<Response> => {
    const res = await fetch(input, init);
    if (res.status === 401) markSignedOut('Your session has expired or was revoked. Please sign in again.');
    return res;
  }, [markSignedOut]);

  const results = useSignalResults(apiFetch);
  const { clear: clearResults } = results;
  // The next person to sign in on this page must not see the last one's results.
  useEffect(() => { if (authStatus === 'signed-out') clearResults(); }, [authStatus, clearResults]);
  /** "SELL LIMIT at 104.440" once checked; undefined until then. */
  const orderText = (sig: StoredSignal): string | undefined => {
    const order = results.entryOrder(sig.id, sig.version);
    if (!order) return undefined;
    return order === 'LIMIT' ? `${sig.direction} LIMIT at ${sig.entrySpecification.price}` : `${sig.direction} at MARKET`;
  };

  const handleSignOut = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } finally {
      markSignedOut('You have been signed out.');
    }
  };

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [signals, setSignals] = useState<StoredSignal[]>([]);
  const [expandedSignalId, setExpandedSignalId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  // Filters & Controls
  const [activeTab, setActiveTab] = useState<'signals' | 'results' | 'timeline' | 'sources' | 'telegram' | 'trading_hub' | 'policy'>('signals');
  const [directionFilter, setDirectionFilter] = useState<'ALL' | 'BUY' | 'SELL' | 'WARNINGS'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [limit, setLimit] = useState(50);
  const [autoRefresh, setAutoRefresh] = useState(false);

  // Telegram Connection & Channel Discovery State (Milestone 5A)
  const [telegramConn, setTelegramConn] = useState<TelegramConnectionSummary | null>(null);
  const [ingestion, setIngestion] = useState<IngestionStatus | null>(null);
  const [discoveredChannels, setDiscoveredChannels] = useState<DiscoveredChannel[]>([]);
  const [channelSearch, setChannelSearch] = useState('');
  const [channelTypeFilter, setChannelTypeFilter] = useState<'ALL' | 'channel' | 'supergroup' | 'group'>('ALL');
  const [tgPhone, setTgPhone] = useState('');
  const [tgCode, setTgCode] = useState('');
  const [tgPassword, setTgPassword] = useState('');
  const [tgAuthLoading, setTgAuthLoading] = useState(false);
  const [tgFeedback, setTgFeedback] = useState<{ message: string; isError: boolean } | null>(null);
  const [isSyncingChannels, setIsSyncingChannels] = useState(false);

  // Source Allowlist Form State
  const [sourceChatId, setSourceChatId] = useState('');
  const [sourceTitle, setSourceTitle] = useState('');
  const [sourceEnabled, setSourceEnabled] = useState(true);
  const [sourceFeedback, setSourceFeedback] = useState<{ message: string; isError: boolean } | null>(null);
  const [knownSources, setKnownSources] = useState<SourceRecord[]>(DEFAULT_SOURCES);
  const [simulationResults, setSimulationResults] = useState<Record<string, RiskEvaluationDisplay>>({});
  const [simulatingId, setSimulatingId] = useState<string | null>(null);
  /** Simulation only: the current price typed in per signal (BucksLink has no live price feed). */
  const [simPrices, setSimPrices] = useState<Record<string, string>>({});
  const [styleSaving, setStyleSaving] = useState<string | null>(null);

  const handleSimulateRisk = async (sig: StoredSignal) => {
    if (!sig.instrument || !sig.direction) return;
    setSimulatingId(sig.id);
    try {
      const res = await apiFetch('/api/simulation/evaluate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          instrument: sig.instrument,
          direction: sig.direction,
          entrySpecification: sig.entrySpecification,
          stopLoss: sig.stopLoss,
          takeProfitLevels: sig.takeProfitLevels,
          accountConfig: {
            accountId: 'sim-demo-account',
            currency: 'USD',
            balance: 10000,
            equity: 10000,
            riskPerTrade: { mode: 'PERCENTAGE', value: 1.0 },
            maxRiskPerTradePercent: 2.0,
            maxOpenPositions: 5,
            currentOpenPositionsCount: 1,
            maxTotalExposureLots: 10.0,
            currentTotalExposureLots: 0.5,
            maxDailyLoss: { mode: 'PERCENTAGE', value: 4.0 },
            dailyRealizedLoss: 50,
            maxAllowedSpreadPips: 3.0,
            slippageTolerancePips: 1.0,
          },
          marketContext: {
            currentSpreadPips: 1.5,
            estimatedSlippagePips: 0.2,
            ...(Number(simPrices[sig.id]) > 0 ? { currentMarketPrice: Number(simPrices[sig.id]) } : {}),
          },
          ...(sig.entryResolution?.style ? { entryStyle: sig.entryResolution.style } : {}),
        }),
      });
      const data = await res.json();
      setSimulationResults((prev) => ({ ...prev, [sig.id]: data }));
    } catch (err: unknown) {
      console.error('Simulation error:', err);
    } finally {
      setSimulatingId(null);
    }
  };

  const fetchData = useCallback(async (isSilent = false) => {
    if (!isSilent) setRefreshing(true);
    setError(null);

    try {
      // Fetch health, messages, and signals in parallel
      const [healthRes, messagesRes, signalsRes] = await Promise.all([
        fetch('/api/health'),
        apiFetch(`/api/messages?limit=${limit}`),
        apiFetch(`/api/signals?limit=${limit}`),
      ]);

      const healthData: HealthResponse = await healthRes.json();
      setHealth(healthData);

      if (!messagesRes.ok) {
        const errData = await messagesRes.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${messagesRes.status} fetching messages`);
      }

      const messagesData: StoredMessage[] = await messagesRes.json();
      setMessages(messagesData);

      if (signalsRes.ok) {
        const signalsData: StoredSignal[] = await signalsRes.json();
        setSignals(signalsData);
      }

      setLastUpdated(new Date());

      // Fetch Telegram connection & discovered channels & persistent sources
      try {
        const [connRes, chanRes, sourcesRes, ingestRes] = await Promise.all([
          apiFetch('/api/telegram/connection'),
          apiFetch('/api/telegram/channels'),
          apiFetch('/api/sources'),
          apiFetch('/api/telegram/ingestion'),
        ]);
        if (connRes.ok) {
          const connData = await connRes.json();
          setTelegramConn(connData);
        }
        if (ingestRes.ok) {
          setIngestion(await ingestRes.json());
        }
        if (chanRes.ok) {
          const chanData = await chanRes.json();
          setDiscoveredChannels(chanData.channels || []);
        }
        if (sourcesRes.ok) {
          const srcData = await sourcesRes.json();
          if (Array.isArray(srcData) && srcData.length > 0) {
            setKnownSources(srcData);
          }
        }
      } catch {
        // Soft fail
      }

      // Track known source IDs from messages
      if (messagesData.length > 0) {
        setKnownSources((prev) => {
          const map = new Map(prev.map((s) => [s.telegramChatId, s]));
          for (const msg of messagesData) {
            const rawChatId = msg.sourceTelegramChatId ?? (msg.metadata?.sourceTelegramChatId as string | undefined);
            if (rawChatId && !map.has(rawChatId)) {
              map.set(rawChatId, {
                telegramChatId: rawChatId,
                displayTitle: msg.sourceTitle ?? `Telegram Chat #${rawChatId}`,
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
  }, [limit, apiFetch]);

  useEffect(() => {
    if (authStatus !== 'signed-in') return;
    fetchData();
  }, [fetchData, authStatus]);

  // Auto-refresh timer
  useEffect(() => {
    if (!autoRefresh || authStatus !== 'signed-in') return;
    const interval = setInterval(() => {
      fetchData(true);
    }, 5000);
    return () => clearInterval(interval);
  }, [autoRefresh, fetchData, authStatus]);

  // Per-channel entry style (ADMIN). Interpretation only: nothing places orders.
  const handleEntryStyleChange = async (telegramChatId: string, entryStyle: EntryStyle) => {
    setSourceFeedback(null);
    setStyleSaving(telegramChatId);
    try {
      const response = await apiFetch('/api/sources/entry-style', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ telegramChatId, entryStyle }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to save the entry style.');
      }
      setKnownSources((prev) => prev.map((s) => (s.telegramChatId === telegramChatId ? { ...s, entryStyle } : s)));
      setSourceFeedback({ message: `Entry style saved: ${ENTRY_STYLE_LABEL[entryStyle].label}.`, isError: false });
      fetchData(true);
    } catch (err: unknown) {
      setSourceFeedback({ message: err instanceof Error ? err.message : 'Storage or network failure.', isError: true });
    } finally {
      setStyleSaving(null);
    }
  };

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
      const response = await apiFetch('/api/sources', {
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
            entryStyle: prev.find((s) => s.telegramChatId === trimmedChatId)?.entryStyle,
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

  const handleTgSendCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setTgFeedback(null);
    setTgAuthLoading(true);
    try {
      const res = await apiFetch('/api/telegram/auth/send-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber: tgPhone.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || 'Failed to send confirmation code.');
      setTgFeedback({ message: 'Confirmation code sent via Telegram! Please enter it below.', isError: false });
      setTelegramConn({
        workspaceId: '',
        status: 'PENDING_AUTH',
        phoneNumber: tgPhone.trim(),
        flowExpiresAt: data.flowExpiresAt,
        updatedAt: new Date().toISOString(),
      });
    } catch (err: unknown) {
      setTgFeedback({ message: err instanceof Error ? err.message : 'Send code failed', isError: true });
    } finally {
      setTgAuthLoading(false);
    }
  };

  const handleTgSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setTgFeedback(null);
    setTgAuthLoading(true);
    try {
      const res = await apiFetch('/api/telegram/auth/sign-in', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Send only what the current server-side stage needs: the code at PENDING_AUTH, the
        // password at REQUIRES_2FA. The 2FA step therefore still works after a page reload.
        body: JSON.stringify(
          telegramConn?.status === 'REQUIRES_2FA'
            ? { password: tgPassword }
            : { code: tgCode.trim() }
        ),
      });
      const data = await res.json();
      if (!res.ok) {
        // A finished, expired or invalidated flow: resync with the server's state.
        if (['FLOW_INVALIDATED', 'FLOW_EXPIRED', 'NO_PENDING_AUTH'].includes(data.code)) {
          setTgCode('');
          setTgPassword('');
          void fetchData(true);
        }
        const remaining = typeof data.attemptsRemaining === 'number' && data.attemptsRemaining > 0
          ? ` (${data.attemptsRemaining} attempt${data.attemptsRemaining === 1 ? '' : 's'} remaining)`
          : '';
        throw new Error((data.message || data.error || 'Sign in failed.') + remaining);
      }
      if (data.status === 'REQUIRES_2FA') {
        setTgCode('');
        setTgFeedback({ message: 'Two-step verification active on this Telegram account. Please enter your 2FA password.', isError: false });
        setTelegramConn((prev) => prev ? { ...prev, status: 'REQUIRES_2FA' } : null);
      } else if (data.status === 'CONNECTED') {
        setTgFeedback({ message: 'Telegram account successfully connected! Fetching accessible channels...', isError: false });
        setTelegramConn(data.connection || null);
        setTgCode('');
        setTgPassword('');
        void handleSyncChannels();
      }
    } catch (err: unknown) {
      setTgFeedback({ message: err instanceof Error ? err.message : 'Sign in failed', isError: true });
    } finally {
      setTgAuthLoading(false);
    }
  };

  // Cancels the pending login on the server (wipes the encrypted flow state), so a refresh
  // cannot bring the code or 2FA step back.
  const handleTgCancel = async () => {
    setTgFeedback(null);
    setTgAuthLoading(true);
    try {
      const res = await apiFetch('/api/telegram/auth/cancel', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        void fetchData(true);
        throw new Error(data.message || data.error || 'Failed to cancel the Telegram login.');
      }
      setTgCode('');
      setTgPassword('');
      setTelegramConn({ workspaceId: '', status: 'DISCONNECTED', updatedAt: new Date().toISOString() });
      setTgFeedback({ message: 'Telegram login cancelled.', isError: false });
    } catch (err: unknown) {
      setTgFeedback({ message: err instanceof Error ? err.message : 'Cancel failed', isError: true });
    } finally {
      setTgAuthLoading(false);
    }
  };

  const handleTgDisconnect = async () => {
    if (typeof window !== 'undefined' && !window.confirm('Are you sure you want to disconnect this Telegram account?')) return;
    setTgFeedback(null);
    try {
      const res = await apiFetch('/api/telegram/connection/disconnect', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || data.error || 'Failed to disconnect account.');
      }
      setTelegramConn({
        workspaceId: '',
        status: 'DISCONNECTED',
        updatedAt: new Date().toISOString(),
      });
      // The server removed this account's channel directory and disabled its allowlisted sources.
      setDiscoveredChannels([]);
      const disabled = typeof data.sourcesDisabled === 'number' ? data.sourcesDisabled : 0;
      setTgFeedback({
        message: `Telegram account disconnected. Channel directory cleared${disabled > 0 ? `; ${disabled} allowlisted source${disabled === 1 ? '' : 's'} disabled` : ''}.`,
        isError: false,
      });
      void fetchData(true);
    } catch (err: unknown) {
      setTgFeedback({ message: err instanceof Error ? err.message : 'Disconnect failed', isError: true });
    }
  };

  const handleSyncChannels = async () => {
    setIsSyncingChannels(true);
    setTgFeedback(null);
    try {
      const res = await apiFetch('/api/telegram/channels/sync', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || 'Failed to synchronize channel directory.');
      setDiscoveredChannels(data.channels || []);
      setTgFeedback(
        data.truncated
          ? {
              message: `Synchronized ${data.syncedCount || 0} channels and groups, but this account has more chats than one scan covers${typeof data.totalDialogs === 'number' ? ` (${data.totalDialogs} total)` : ''}. Some channels may be missing.`,
              isError: true,
            }
          : { message: `Synchronized ${data.syncedCount || 0} channels and groups successfully.`, isError: false }
      );
    } catch (err: unknown) {
      setTgFeedback({ message: err instanceof Error ? err.message : 'Channel sync failed', isError: true });
    } finally {
      setIsSyncingChannels(false);
    }
  };

  const handleToggleChannel = async (telegramChatId: string, currentSelected: boolean) => {
    const nextSelected = !currentSelected;
    setDiscoveredChannels((prev) =>
      prev.map((c) => (c.telegramChatId === telegramChatId ? { ...c, isSelected: nextSelected } : c))
    );
    try {
      const res = await apiFetch('/api/telegram/channels/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ telegramChatId, selected: nextSelected }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to update selection');
      }
      fetchData(true);
    } catch (err: unknown) {
      setDiscoveredChannels((prev) =>
        prev.map((c) => (c.telegramChatId === telegramChatId ? { ...c, isSelected: currentSelected } : c))
      );
      setTgFeedback({ message: err instanceof Error ? err.message : 'Failed to update selection', isError: true });
    }
  };

  const filteredDiscoveredChannels = useMemo(() => {
    return discoveredChannels.filter((c) => {
      if (channelTypeFilter !== 'ALL' && c.chatType !== channelTypeFilter) return false;
      if (channelSearch.trim()) {
        const query = channelSearch.toLowerCase().trim();
        const titleMatch = c.title.toLowerCase().includes(query);
        const userMatch = c.username ? c.username.toLowerCase().includes(query) : false;
        const idMatch = c.telegramChatId.includes(query);
        if (!titleMatch && !userMatch && !idMatch) return false;
      }
      return true;
    });
  }, [discoveredChannels, channelTypeFilter, channelSearch]);

  // Filtered timeline messages
  const filteredMessages = useMemo(() => {
    return messages.filter((m) => {
      // Direction filter
      if (directionFilter === 'BUY' && m.signal?.direction !== 'BUY') return false;
      if (directionFilter === 'SELL' && m.signal?.direction !== 'SELL') return false;
      if (directionFilter === 'WARNINGS' && !(m.signal?.classification === 'AMBIGUOUS' || (m.signal?.direction && (m.signal.warnings?.length ?? 0) > 0))) return false;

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
    let attentionCount = 0;
    let ambiguousCount = 0;

    for (const msg of messages) {
      if (msg.signal?.classification === 'OBSERVED') observedCount++;
      if (msg.signal?.classification === 'AMBIGUOUS') ambiguousCount++;
      // Only entry signals count as needing attention; ordinary chat posts and follow-up updates
      // relying on context are not defects (signal-accuracy step 1 findings).
      if (msg.signal?.classification === 'AMBIGUOUS' || (msg.signal?.direction && (msg.signal.warnings?.length ?? 0) > 0)) attentionCount++;
    }

    return {
      total: messages.length,
      observed: observedCount,
      signals: signals.length,
      warnings: attentionCount,
      ambiguous: ambiguousCount,
    };
  }, [messages, signals]);

  const formatTimestamp = (iso?: string) => {
    if (!iso) return 'Unavailable';
    try {
      const d = new Date(iso);
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ' (' + d.toISOString().slice(0, 10) + ')';
    } catch {
      return iso;
    }
  };

  if (authStatus === 'checking') {
    return (
      <div className="login-shell" role="status" aria-live="polite">
        <p className="brand-subtitle">Checking session…</p>
      </div>
    );
  }

  if (authStatus === 'signed-out') {
    return <LoginScreen notice={authNotice} onSignedIn={() => void checkSession()} />;
  }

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
            {identity && (
              <span className="session-chip" title={`Workspace: ${identity.workspace.name}`}>
                <strong>{identity.user.email}</strong>
                <span className="session-role">{identity.role}</span>
              </span>
            )}
            <button className="btn-refresh" onClick={handleSignOut} title="Sign out and revoke this session">
              Sign out
            </button>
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
              <span className="badge-dot pulse" style={{ backgroundColor: INGESTION_STATE_DISPLAY[ingestion?.state ?? 'not-connected'].color }}></span>
            </div>
            <div className="health-card-status" style={{ color: INGESTION_STATE_DISPLAY[ingestion?.state ?? 'not-connected'].color }}>
              {INGESTION_STATE_DISPLAY[ingestion?.state ?? 'not-connected'].label}
            </div>
            <p className="health-card-desc">
              {INGESTION_STATE_DISPLAY[ingestion?.state ?? 'not-connected'].description}
              {ingestion?.heartbeatAt && ingestion.state !== 'not-connected' ? ` Last heartbeat ${formatAge(ingestion.heartbeatAt)}.` : ''}
              {health?.mode === 'fixture' ? ' Fixture mode: synthetic messages only.' : ''}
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
            <span className="telemetry-box-title">Messages Received</span>
            <span className="telemetry-box-value">{telemetry.total}</span>
            <span className="telemetry-box-sub">{health?.mode === 'postgres' ? 'From your allowlisted Telegram chats' : 'From allowlisted synthetic sources'}</span>
          </div>

          <div className="telemetry-box">
            <span className="telemetry-box-title">Structured Signals</span>
            <span className="telemetry-box-value" style={{ color: '#38bdf8' }}>{telemetry.signals}</span>
            <span className="telemetry-box-sub">Entry signals tracked with their updates</span>
          </div>

          <div className="telemetry-box">
            <span className="telemetry-box-title">Signals Needing Attention</span>
            <span className="telemetry-box-value" style={{ color: '#fbbf24' }}>{telemetry.warnings}</span>
            <span className="telemetry-box-sub">Missing SL/TP, conflicting values or ambiguous</span>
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
            className={`nav-tab-btn ${activeTab === 'signals' ? 'active' : ''}`}
            onClick={() => setActiveTab('signals')}
          >
            Structured Signals & Threads
            <span className="tab-badge">{signals.length}</span>
          </button>

          <button
            className={`nav-tab-btn ${activeTab === 'results' ? 'active' : ''}`}
            onClick={() => setActiveTab('results')}
          >
            Signal Results
          </button>

          <button
            className={`nav-tab-btn ${activeTab === 'timeline' ? 'active' : ''}`}
            onClick={() => setActiveTab('timeline')}
          >
            Raw Message Timeline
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
            className={`nav-tab-btn ${activeTab === 'telegram' ? 'active' : ''}`}
            onClick={() => setActiveTab('telegram')}
          >
            Telegram Discovery
            <span className={`tab-badge ${telegramConn?.status === 'CONNECTED' ? 'tab-badge-connected' : ''}`}>
              {telegramConn?.status === 'CONNECTED' ? 'Connected' : 'Setup'}
            </span>
          </button>

          <button
            className={`nav-tab-btn ${activeTab === 'trading_hub' ? 'active' : ''}`}
            onClick={() => setActiveTab('trading_hub')}
            title="Trading hub and positions are disabled in Milestone 1 & 2"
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

        {activeTab === 'results' && <ResultsPanel results={results} />}

        {/* TAB 0: STRUCTURED SIGNALS & CONTEXT THREADS */}
        {activeTab === 'signals' && (
          <div>
            <div className="filter-toolbar">
              <div className="filter-group-left">
                <span style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                  Persisted Signals in PostgreSQL &bull; Contextual Resolution &bull; Auditable Revision History
                </span>
              </div>
              <div className="filter-group-right">
                {results.error && <span className="results-error" role="alert">{results.error}</span>}
                <button
                  className="btn-refresh"
                  onClick={() => void results.check()}
                  disabled={results.loading}
                  title="Compares each price-only signal in the chosen period (Signal Results tab) with the price when it was posted. Nothing is saved."
                >
                  {results.loading ? 'Checking prices...' : 'Check limit / market'}
                </button>
                <button
                  className="btn-refresh"
                  onClick={() => fetchData(false)}
                  disabled={refreshing}
                >
                  {refreshing ? 'Refreshing...' : 'Refresh Signals'}
                </button>
              </div>
            </div>

            {signals.length === 0 ? (
              <div className="empty-state-box">
                <div className="empty-icon">&#128225;</div>
                <h3>No Signals Ingested Yet</h3>
                <p>Run <code>npm run replay:fixtures</code> to populate synthetic signal threads into PostgreSQL.</p>
              </div>
            ) : (
              <div className="signals-grid">
                {signals.map((sig) => {
                  const isExpanded = expandedSignalId === sig.id;
                  const statusClass = `status-${(sig.lifecycleStatus || 'observed').toLowerCase()}`;

                  return (
                    <article key={sig.id} className="signal-card" aria-label={`Signal ${sig.instrument || 'Unknown'}`}>
                      <header className="signal-header">
                        <div className="signal-header-left">
                          <span className="signal-instrument">{sig.instrument || 'UNSPECIFIED'}</span>
                          {sig.direction && (
                            <span
                              className="direction-badge"
                              style={{
                                backgroundColor: sig.direction === 'BUY' ? 'var(--color-buy-bg)' : 'var(--color-sell-bg)',
                                color: sig.direction === 'BUY' ? 'var(--color-buy)' : 'var(--color-sell)',
                                border: `1px solid ${sig.direction === 'BUY' ? 'var(--color-buy-border)' : 'var(--color-sell-border)'}`,
                              }}
                            >
                              {sig.direction}
                            </span>
                          )}
                          <span className={`status-pill ${statusClass}`}>
                            {sig.lifecycleStatus === 'SOURCE_DELETED' ? 'SOURCE DELETED' : sig.lifecycleStatus}
                          </span>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <span className="revision-action-tag">
                            v{sig.version} &bull; {sig.lastActionType}
                          </span>
                          <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                            Updated: {formatTimestamp(sig.updatedAt)}
                          </span>
                        </div>
                      </header>

                      {/* Signal Targets Row */}
                      <div className="signal-targets-row">
                        <div className="target-item">
                          <span className="target-label">Entry Specification</span>
                          <span className="target-value">
                            {entryLabel(sig.entrySpecification)}
                          </span>
                          {orderText(sig) && <span className="entry-decided">{orderText(sig)}</span>}
                          {sig.entryResolution && !sig.entryResolution.explicit && (
                            <span className="entry-rule" title={ENTRY_STYLE_LABEL[sig.entryResolution.style].help}>
                              {ENTRY_STYLE_LABEL[sig.entryResolution.style].label}: {ruleText(sig.entryResolution.rule, orderText(sig) !== undefined)}
                            </span>
                          )}
                        </div>

                        <div className="target-item">
                          <span className="target-label">Current Stop Loss</span>
                          <span className="target-value" style={{ color: sig.stopLoss ? '#f87171' : 'var(--text-muted)' }}>
                            {sig.stopLoss ? sig.stopLoss : 'None Specified'}
                          </span>
                        </div>

                        <div className="target-item">
                          <span className="target-label">Take Profit Targets</span>
                          <span className="target-value" style={{ color: sig.takeProfitLevels?.length ? '#34d399' : 'var(--text-muted)' }}>
                            {sig.takeProfitLevels?.length ? sig.takeProfitLevels.join(', ') : 'None Specified'}
                          </span>
                        </div>

                        <div className="target-item">
                          <span className="target-label">Root Message</span>
                          <span className="target-value">
                            Telegram #{sig.rootTelegramMessageId}
                          </span>
                        </div>
                      </div>

                      {/* Related Messages Thread */}
                      <div className="thread-section">
                        <div className="thread-title">
                          <span>&#128279; Message Thread & Context Links ({sig.relatedMessageIds?.length || 1} messages):</span>
                        </div>
                        <div>
                          {sig.relatedMessageIds?.map((msgId) => (
                            <span key={msgId} className="related-pill">
                              {msgId === sig.rootTelegramMessageId ? `Root #${msgId}` : `Update #${msgId}`}
                            </span>
                          ))}
                        </div>
                      </div>

                      {/* Milestone 3: Risk Policy & Sizing Simulation */}
                      <div className="simulation-box" style={{ marginTop: '12px', padding: '10px 14px', borderRadius: '6px', background: 'rgba(255, 255, 255, 0.02)', border: '1px solid var(--border-accent)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ fontSize: '11px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-secondary)' }}>
                            Hypothetical Risk Simulation (Milestone 3)
                          </span>
                          <input
                            type="number"
                            step="any"
                            min="0"
                            className="form-input sim-price-input"
                            placeholder="Current price (optional)"
                            aria-label="Current market price for this simulation"
                            value={simPrices[sig.id] ?? ''}
                            onChange={(e) => setSimPrices((prev) => ({ ...prev, [sig.id]: e.target.value }))}
                          />
                          <button
                            type="button"
                            className="btn-refresh"
                            style={{ padding: '3px 8px', fontSize: '11px', background: 'var(--bg-card)', border: '1px solid var(--border-color)' }}
                            disabled={simulatingId === sig.id}
                            onClick={() => handleSimulateRisk(sig)}
                          >
                            {simulatingId === sig.id ? 'Evaluating...' : simulationResults[sig.id] ? 'Re-Simulate' : 'Run Risk Simulation'}
                          </button>
                        </div>

                        {simulationResults[sig.id] && (
                          <div style={{ marginTop: '8px', fontSize: '12px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', flexWrap: 'wrap' }}>
                              <span
                                style={{
                                  padding: '2px 8px',
                                  borderRadius: '4px',
                                  fontSize: '11px',
                                  fontWeight: 700,
                                  background:
                                    simulationResults[sig.id].decision === 'ACCEPTED'
                                      ? 'rgba(16, 185, 129, 0.15)'
                                      : simulationResults[sig.id].decision === 'REJECTED'
                                      ? 'rgba(239, 68, 68, 0.15)'
                                      : 'rgba(245, 158, 11, 0.15)',
                                  color:
                                    simulationResults[sig.id].decision === 'ACCEPTED'
                                      ? '#10b981'
                                      : simulationResults[sig.id].decision === 'REJECTED'
                                      ? '#ef4444'
                                      : '#f59e0b',
                                  border: `1px solid ${
                                    simulationResults[sig.id].decision === 'ACCEPTED'
                                      ? 'rgba(16, 185, 129, 0.3)'
                                      : simulationResults[sig.id].decision === 'REJECTED'
                                      ? 'rgba(239, 68, 68, 0.3)'
                                      : 'rgba(245, 158, 11, 0.3)'
                                  }`,
                                }}
                              >
                                {simulationResults[sig.id].decision}
                              </span>
                              <span style={{ color: 'var(--text-secondary)' }}>
                                Sized Lot: <strong style={{ color: 'var(--text-primary)' }}>{simulationResults[sig.id].hypotheticalPositionSizeLots} lots</strong>
                              </span>
                              <span style={{ color: 'var(--text-muted)' }}>&bull;</span>
                              <span style={{ color: 'var(--text-secondary)' }}>
                                Risk at Stake: <strong style={{ color: 'var(--text-primary)' }}>${simulationResults[sig.id].cashRiskAtStake} ({simulationResults[sig.id].riskPercentageOfBalance}%)</strong>
                              </span>
                              <span style={{ color: 'var(--text-muted)' }}>&bull;</span>
                              <span style={{ color: 'var(--text-secondary)' }}>
                                SL Distance: <strong style={{ color: 'var(--text-primary)' }}>{simulationResults[sig.id].slDistancePips} pips</strong>
                              </span>
                            </div>

                            {simulationResults[sig.id].entryResolution && (
                              <div style={{ color: 'var(--text-secondary)', fontSize: '11px', marginTop: '4px' }}>
                                <strong>Entry:</strong>{' '}
                                {simulationResults[sig.id].entryResolution!.orderType === 'UNRESOLVED'
                                  ? `Not resolved. ${simulationResults[sig.id].entryResolution!.rule} Sized at the stated price.`
                                  : simulationResults[sig.id].entryResolution!.rule}
                              </div>
                            )}
                            {simulationResults[sig.id].rejectionReasons?.length > 0 && (
                              <div style={{ color: '#ef4444', fontSize: '11px', marginTop: '4px' }}>
                                <strong>Rejection Reason:</strong> {simulationResults[sig.id].rejectionReasons.join('; ')}
                              </div>
                            )}
                            {simulationResults[sig.id].warnings?.length > 0 && (
                              <div style={{ color: '#f59e0b', fontSize: '11px', marginTop: '4px' }}>
                                <strong>Notes:</strong> {simulationResults[sig.id].warnings.join('; ')}
                              </div>
                            )}
                            <div style={{ marginTop: '4px', fontSize: '10px', color: 'var(--text-muted)' }}>
                              Deterministic paper simulation based on $10,000 balance, 1.0% risk budget, max 2.0% ceiling. No broker orders submitted.
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Revision History Accordion */}
                      <div style={{ marginTop: '14px' }}>
                        <button
                          type="button"
                          className="btn-refresh"
                          style={{ padding: '4px 10px', fontSize: '11px', background: 'transparent', border: '1px solid var(--border-accent)' }}
                          onClick={() => setExpandedSignalId(isExpanded ? null : sig.id)}
                        >
                          {isExpanded ? 'Hide Revision History' : `View Revision History (${sig.revisions?.length || 1} revisions)`}
                        </button>

                        {isExpanded && sig.revisions && (
                          <div style={{ marginTop: '12px' }}>
                            <div className="revision-timeline">
                              {sig.revisions.map((rev) => (
                                <div key={rev.id} className="revision-node">
                                  <div className="revision-node-header">
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                      <strong>Revision #{rev.revisionNumber}</strong>
                                      <span className="revision-action-tag">{rev.actionType}</span>
                                      <span style={{ color: 'var(--text-muted)' }}>via Message #{rev.telegramMessageId}</span>
                                    </div>
                                    <span className="revision-time">{formatTimestamp(rev.createdAt)}</span>
                                  </div>

                                  <div className="revision-explanation">{rev.explanation}</div>

                                  {rev.uncertainty?.warnings && rev.uncertainty.warnings.length > 0 && (
                                    <div style={{ fontSize: '11px', color: '#fbbf24', marginTop: '4px' }}>
                                      Warnings: {rev.uncertainty.warnings.join('; ')}
                                    </div>
                                  )}
                                  {rev.uncertainty?.ambiguityReasons && rev.uncertainty.ambiguityReasons.length > 0 && (
                                    <div style={{ fontSize: '11px', color: '#f87171', marginTop: '4px' }}>
                                      Ambiguity: {rev.uncertainty.ambiguityReasons.join('; ')}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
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
                                  ({signal.entry.type === 'AT_PRICE' ? 'AT PRICE' : signal.entry.type})
                                </small>
                                {(() => {
                                  // LIMIT or MARKET belongs to the signal this message started.
                                  const started = signals.find((s) => s.sourceId === msg.sourceId && s.rootTelegramMessageId === msg.telegramMessageId);
                                  const resolution = started?.entryResolution ?? msg.entryResolution;
                                  if (!resolution || resolution.explicit) return null;
                                  const decided = started && orderText(started);
                                  return (
                                    <>
                                      {decided && <span className="entry-decided">{decided}</span>}
                                      <span className="entry-rule">{ruleText(resolution.rule, decided !== undefined)}</span>
                                    </>
                                  );
                                })()}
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
                            Source Telegram Chat:{' '}
                            <strong>
                              {msg.sourceTitle ?? 'Unknown chat'} ({msg.sourceTelegramChatId ?? (msg.metadata?.sourceTelegramChatId as string | undefined) ?? 'unknown ID'})
                            </strong>
                          </span>
                          <span>Telegram Message ID: <strong>#{msg.telegramMessageId}</strong></span>
                        </div>

                        <pre className={`raw-message-content${msg.contentPurgedAt ? ' raw-message-purged' : ''}`}>
                          {msg.deletedAtSource
                            ? `(Deleted at source on ${formatTimestamp(msg.deletedAtSource)}. Text erased.)`
                            : msg.contentPurgedAt
                              ? `(Content expired under the 90-day retention policy on ${formatTimestamp(msg.contentPurgedAt)}.)`
                              : msg.content || '(Empty message text or media caption)'}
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
                    <th>Entry Style</th>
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
                      <td>
                        <select
                          className="form-input entry-style-select"
                          aria-label={`Entry style for ${s.displayTitle}`}
                          value={s.entryStyle ?? 'PRICE_RELATIVE'}
                          disabled={identity?.role !== 'ADMIN' || styleSaving === s.telegramChatId}
                          title={ENTRY_STYLE_LABEL[s.entryStyle ?? 'PRICE_RELATIVE'].help}
                          onChange={(e) => void handleEntryStyleChange(s.telegramChatId, e.target.value as EntryStyle)}
                        >
                          {(Object.keys(ENTRY_STYLE_LABEL) as EntryStyle[]).map((style) => (
                            <option key={style} value={style}>{ENTRY_STYLE_LABEL[style].label}</option>
                          ))}
                        </select>
                        <div className="entry-style-help">{ENTRY_STYLE_LABEL[s.entryStyle ?? 'PRICE_RELATIVE'].help}</div>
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

        {/* TAB: TELEGRAM CONNECTION & CHANNEL DISCOVERY (MILESTONE 5A) */}
        {activeTab === 'telegram' && (
          <div className="tg-container">
            {/* Feedback Alert */}
            {tgFeedback && (
              <div
                style={{
                  padding: '12px 16px',
                  borderRadius: 'var(--radius-md)',
                  background: tgFeedback.isError ? 'var(--color-sell-bg)' : 'var(--color-buy-bg)',
                  border: `1px solid ${tgFeedback.isError ? 'var(--color-sell-border)' : 'var(--color-buy-border)'}`,
                  color: tgFeedback.isError ? 'var(--color-sell)' : 'var(--color-buy)',
                  fontSize: '13px',
                  fontWeight: 600,
                }}
              >
                {tgFeedback.message}
              </div>
            )}

            {/* Telegram API transparency notice (Telegram API ToS 2.2) */}
            <aside className="tg-api-notice" aria-label="How BucksLink uses Telegram">
              <strong>BucksLink uses the Telegram API.</strong> It connects to your own Telegram account through
              Telegram&apos;s official API. BucksLink is an independent app, not made or endorsed by Telegram.
              <ul>
                <li><strong>Stored:</strong> your Telegram name, username, user ID and phone number, plus the
                  title, type and member count of your channels and groups.</li>
                <li><strong>Messages:</strong> only when message ingestion is switched on, BucksLink stores the
                  text and captions of new messages in the chats <em>you allowlist</em>, without sender details or
                  media files. Messages from all other chats are discarded unread. Stored text is kept for 90 days,
                  and is erased as soon as it is deleted in Telegram.</li>
                <li><strong>Not done:</strong> BucksLink does not send anything, join or leave chats, read your
                  chat history, or change your read or online status.</li>
                <li><strong>Security:</strong> the login session is stored encrypted, and login codes and 2FA
                  passwords are never saved.</li>
                <li><strong>Your control:</strong> <em>Disconnect Account</em> logs this session out, deletes the
                  stored account details and channel list, and turns off the channels you allowlisted. You can
                  also end the session in Telegram under Settings → Devices.</li>
              </ul>
            </aside>

            {/* Message ingestion status (5B step 5) */}
            {ingestion && (
              <section className="ingest-panel" aria-label="Message ingestion status">
                <div className="ingest-panel-header">
                  <span className="tg-card-title">Message Ingestion</span>
                  <span className="ingest-state" style={{ color: INGESTION_STATE_DISPLAY[ingestion.state].color, borderColor: INGESTION_STATE_DISPLAY[ingestion.state].color }}>
                    ● {INGESTION_STATE_DISPLAY[ingestion.state].label}
                  </span>
                </div>
                <p className="ingest-desc">
                  {INGESTION_STATE_DISPLAY[ingestion.state].description}
                  {ingestion.heartbeatAt && ingestion.state !== 'not-connected' ? ` Last heartbeat ${formatAge(ingestion.heartbeatAt)}.` : ''}
                  {ingestion.errorCode ? ` Error code: ${ingestion.errorCode}.` : ''}
                  {!ingestion.ingestionEnabled && ingestion.state !== 'not-connected' ? ' Ingestion is switched off in this server\'s settings (TELEGRAM_INGESTION_ENABLED).' : ''}
                </p>
                {ingestion.chats.length > 0 && (
                  <div className="tg-table-wrapper">
                    <table className="tg-table">
                      <thead>
                        <tr>
                          <th>Chat</th>
                          <th>Allowlisted</th>
                          <th>Last received</th>
                          <th>Newest message</th>
                        </tr>
                      </thead>
                      <tbody>
                        {ingestion.chats.map((chat) => (
                          <tr key={chat.telegramChatId}>
                            <td>{chat.displayTitle}<div className="ingest-chat-id">{chat.telegramChatId}</div></td>
                            <td>{chat.enabled ? 'Yes' : 'No'}</td>
                            <td>{formatAge(chat.lastReceivedAt)}</td>
                            <td>{chat.lastMessageAt ? new Date(chat.lastMessageAt).toLocaleString() : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="ingest-gaps">
                  <strong>Gaps in the last 7 days</strong>
                  {ingestion.recentGaps.length === 0 ? (
                    <p className="ingest-desc">None recorded.</p>
                  ) : (
                    <ul>
                      {ingestion.recentGaps.map((gap, i) => (
                        <li key={`${gap.telegramChatId}-${gap.gapTo}-${i}`}>
                          <span className="ingest-gap-reason">{GAP_REASON_LABEL[gap.reason] ?? gap.reason}</span>{' '}
                          {gap.displayTitle}: {new Date(gap.gapFrom).toLocaleString()} → {new Date(gap.gapTo).toLocaleString()}
                          {gap.skippedMessages !== undefined ? ` (${gap.skippedMessages} skipped)` : ' (count unknown)'}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            )}

            {/* Telegram Account Connection Card */}
            <div className="tg-conn-card">
              <div className="tg-header-flex">
                <div className="tg-card-title">
                  <span>Telegram Account Connection</span>
                  <span
                    className={`tg-badge ${
                      telegramConn?.status === 'CONNECTED'
                        ? 'tg-badge-connected'
                        : telegramConn?.status === 'PENDING_AUTH' || telegramConn?.status === 'REQUIRES_2FA'
                        ? 'tg-badge-pending'
                        : telegramConn?.status === 'ERROR'
                        ? 'tg-badge-error'
                        : 'tg-badge-disconnected'
                    }`}
                  >
                    ● {telegramConn?.status || 'DISCONNECTED'}
                  </span>
                </div>

                {telegramConn?.status === 'CONNECTED' && (
                  <button
                    className="btn-refresh"
                    style={{ borderColor: 'var(--color-sell-border)', color: 'var(--color-sell)' }}
                    onClick={handleTgDisconnect}
                  >
                    Disconnect Account
                  </button>
                )}
              </div>

              {/* Connected State Account Summary */}
              {telegramConn?.status === 'CONNECTED' ? (
                <div>
                  <div className="tg-account-grid">
                    <div className="tg-account-metric">
                      <span className="tg-metric-label">Account Name</span>
                      <span className="tg-metric-value">{telegramConn.firstName || 'Telegram User'}</span>
                    </div>
                    <div className="tg-account-metric">
                      <span className="tg-metric-label">Username</span>
                      <span className="tg-metric-value">{telegramConn.username ? `@${telegramConn.username}` : 'No username'}</span>
                    </div>
                    <div className="tg-account-metric">
                      <span className="tg-metric-label">Phone Number</span>
                      <span className="tg-metric-value">{telegramConn.phoneNumber || 'Hidden'}</span>
                    </div>
                    <div className="tg-account-metric">
                      <span className="tg-metric-label">Telegram User ID</span>
                      <span className="tg-metric-value">{telegramConn.telegramUserId || 'N/A'}</span>
                    </div>
                  </div>
                  <p style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
                    Session is authenticated and encrypted with AES-256-GCM. Ready to discover accessible channels and groups.
                  </p>
                </div>
              ) : telegramConn?.status === 'PENDING_AUTH' ? (
                /* Step 2: Code Verification */
                <form onSubmit={handleTgSignIn} style={{ maxWidth: '480px' }}>
                  <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginBottom: '16px' }}>
                    A confirmation code was sent to your Telegram app for <strong>{telegramConn.phoneNumber}</strong>.
                  </p>
                  <div className="tg-form-group" style={{ marginBottom: '16px' }}>
                    <label htmlFor="tg-code-input">Confirmation Code</label>
                    <input
                      id="tg-code-input"
                      type="text"
                      className="tg-input"
                      placeholder="e.g. 12345"
                      value={tgCode}
                      onChange={(e) => setTgCode(e.target.value)}
                      required
                      autoFocus
                    />
                  </div>
                  <div style={{ display: 'flex', gap: '12px' }}>
                    <button type="submit" className="btn-refresh" disabled={tgAuthLoading}>
                      {tgAuthLoading ? 'Verifying...' : 'Verify Code & Sign In'}
                    </button>
                    <button
                      type="button"
                      className="btn-refresh"
                      style={{ background: 'transparent' }}
                      onClick={handleTgCancel}
                      disabled={tgAuthLoading}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              ) : telegramConn?.status === 'REQUIRES_2FA' ? (
                /* Step 3: 2FA Password */
                <form onSubmit={handleTgSignIn} style={{ maxWidth: '480px' }}>
                  <p style={{ fontSize: '13px', color: 'var(--color-warning)', marginBottom: '16px' }}>
                    This Telegram account is protected with Two-Step Verification (2FA). Enter your cloud password:
                  </p>
                  <div className="tg-form-group" style={{ marginBottom: '16px' }}>
                    <label htmlFor="tg-pwd-input">2FA Password</label>
                    <input
                      id="tg-pwd-input"
                      type="password"
                      className="tg-input"
                      placeholder="Enter your 2FA password"
                      value={tgPassword}
                      onChange={(e) => setTgPassword(e.target.value)}
                      required
                      autoFocus
                    />
                  </div>
                  <div style={{ display: 'flex', gap: '12px' }}>
                    <button type="submit" className="btn-refresh" disabled={tgAuthLoading}>
                      {tgAuthLoading ? 'Authenticating...' : 'Submit 2FA Password'}
                    </button>
                    <button
                      type="button"
                      className="btn-refresh"
                      style={{ background: 'transparent' }}
                      onClick={handleTgCancel}
                      disabled={tgAuthLoading}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              ) : (
                /* Step 1: Phone Authorization */
                <form onSubmit={handleTgSendCode} style={{ maxWidth: '480px' }}>
                  <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginBottom: '16px' }}>
                    Connect your Telegram account to discover channels and groups you are subscribed to or manage.
                  </p>
                  <div className="tg-form-group" style={{ marginBottom: '16px' }}>
                    <label htmlFor="tg-phone-input">Phone Number (International E.164 Format)</label>
                    <input
                      id="tg-phone-input"
                      type="tel"
                      className="tg-input"
                      placeholder="+1234567890"
                      value={tgPhone}
                      onChange={(e) => setTgPhone(e.target.value)}
                      required
                    />
                  </div>
                  <button type="submit" className="btn-refresh" disabled={tgAuthLoading}>
                    {tgAuthLoading ? 'Sending...' : 'Send Confirmation Code'}
                  </button>
                </form>
              )}
            </div>

            {/* Channel Discovery Directory Card */}
            <div className="tg-conn-card">
              <div className="tg-header-flex">
                <div>
                  <h3 style={{ fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)' }}>
                    Channel & Group Discovery Directory
                  </h3>
                  <p style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                    Select which channels or groups BucksLink should allowlist for structured signal observation.
                  </p>
                </div>

                <button
                  className="btn-refresh"
                  onClick={handleSyncChannels}
                  disabled={isSyncingChannels || telegramConn?.status !== 'CONNECTED'}
                  title={telegramConn?.status !== 'CONNECTED' ? 'Connect an account first' : 'Synchronize channel directory'}
                >
                  {isSyncingChannels ? 'Syncing Dialogs...' : 'Sync Channels'}
                </button>
              </div>

              {/* Filters Toolbar */}
              <div style={{ display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '16px' }}>
                <input
                  type="text"
                  className="tg-input"
                  style={{ minWidth: '240px', flex: 1 }}
                  placeholder="Search channels by title, username, or ID..."
                  value={channelSearch}
                  onChange={(e) => setChannelSearch(e.target.value)}
                />

                <div style={{ display: 'flex', gap: '6px' }}>
                  {(['ALL', 'channel', 'supergroup', 'group'] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      className={`toggle-switch-btn ${channelTypeFilter === t ? 'selected' : ''}`}
                      onClick={() => setChannelTypeFilter(t)}
                    >
                      {t === 'ALL' ? 'All Types' : t.charAt(0).toUpperCase() + t.slice(1) + 's'}
                    </button>
                  ))}
                </div>
              </div>

              {/* Channels Directory Table */}
              <div className="tg-table-wrapper">
                <table className="tg-table">
                  <thead>
                    <tr>
                      <th>Title & Type</th>
                      <th>Chat ID</th>
                      <th>Username</th>
                      <th>Permissions</th>
                      <th>Subscribers</th>
                      <th style={{ textAlign: 'right' }}>Allowlist Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredDiscoveredChannels.length === 0 ? (
                      <tr>
                        <td colSpan={6} style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>
                          {telegramConn?.status !== 'CONNECTED'
                            ? 'Connect your Telegram account above to discover channels and groups.'
                            : isSyncingChannels
                            ? 'Synchronizing channels...'
                            : 'No matching channels found. Click "Sync Channels" to refresh directory.'}
                        </td>
                      </tr>
                    ) : (
                      filteredDiscoveredChannels.map((c) => (
                        <tr key={c.id}>
                          <td>
                            <div style={{ fontWeight: 600 }}>{c.title}</div>
                            <span className={`channel-type-badge channel-type-${c.chatType}`}>
                              {c.chatType}
                            </span>
                          </td>
                          <td style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', color: 'var(--text-secondary)' }}>
                            {c.telegramChatId}
                          </td>
                          <td style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                            {c.username ? `@${c.username}` : 'Private'}
                          </td>
                          <td style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                            {c.isCreator ? 'Creator' : c.isAdmin ? 'Admin' : 'Subscriber'}
                            {c.canSendMessages ? ' · Can Post' : ' · Read-Only'}
                          </td>
                          <td style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                            {c.participantsCount ? c.participantsCount.toLocaleString() : '—'}
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            <button
                              type="button"
                              className={`toggle-switch-btn ${c.isSelected ? 'selected' : ''}`}
                              onClick={() => handleToggleChannel(c.telegramChatId, c.isSelected)}
                            >
                              {c.isSelected ? '✓ Ingesting (Allowlisted)' : '+ Allowlist Source'}
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Read-Only Safeguards Callout Card */}
            <div className="info-card">
              <h3>Milestone 5A Safety & Compliance Guardrails</h3>
              <p>
                This channel discovery interface operates strictly within the BucksLink read-only architecture:
              </p>
              <ul>
                <li><strong>Stateless Discovery Only:</strong> Dialog synchronization retrieves titles and IDs only. Message content is NOT fetched or archived during discovery.</li>
                <li><strong>No Real-time Listeners:</strong> Discovering a channel does NOT spawn background socket listeners or event pollers.</li>
                <li><strong>Encrypted Sessions:</strong> Telegram session credentials and auth tokens are stored encrypted using AES-256-GCM. Plaintext sessions are never logged or exposed.</li>
                <li><strong>Zero AI / LLM Processing:</strong> Telegram terms of service strictly prohibit AI training; signal parsing remains 100% deterministic local regex.</li>
                <li><strong>Zero Execution:</strong> No MT5 bridges, broker connections, or live order paths exist.</li>
              </ul>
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
