'use client';

import React, { useCallback, useState } from 'react';

// Mirrors packages/contracts/src/signal-result.ts
type Status = 'WAITING' | 'OPEN' | 'TP_HIT' | 'SL_HIT' | 'CLOSED_BY_CHANNEL' | 'CANCELLED' | 'NOT_FILLED' | 'EXPIRED' | 'UNCLEAR' | 'NOT_CHECKED';

interface ResultRow {
  signalId: string;
  sourceId: string;
  postedAt: string;
  instrument?: string;
  direction?: 'BUY' | 'SELL';
  sourceDeleted: boolean;
  version: number;
  entryOrder?: 'LIMIT' | 'MARKET';
  status: Status;
  verdict: 'WIN' | 'LOSS' | 'NONE';
  tpHits: number;
  tpTotal: number;
  finishedAt?: string;
  resultR?: number;
  reason?: string;
  dataGap?: boolean;
}

interface ResultsResponse {
  checkedAt: string;
  days: number;
  trackingDays: number;
  channels: Array<{ sourceId: string; title: string; signals: number; wins: number; losses: number; running: number; other: number; winRatePercent?: number; netR?: number; countedR: number }>;
  results: ResultRow[];
}

/** Below this many finished signals, a win rate says very little. */
const FEW_RESULTS = 20;

const REASONS: Record<string, string> = {
  NO_STOP_LOSS: 'no stop-loss given',
  NO_TAKE_PROFIT: 'no take-profit price given',
  NO_ENTRY: 'no usable entry',
  INCOMPLETE: 'symbol or direction missing',
  INSTRUMENT_CHANGED: 'the symbol was edited later',
  LEVELS_ALREADY_PASSED: 'price was already past the stop-loss or first target at entry',
  UNSUPPORTED_SYMBOL: 'the price provider does not cover this symbol',
  RATE_LIMITED: 'hourly price request limit reached; try again later',
  UNAUTHORIZED: 'the price provider rejected the API key',
  UNAVAILABLE: 'the price provider did not answer',
  INVALID_RESPONSE: 'the price provider sent unusable data',
};

function describe(row: ResultRow): string {
  const reached = row.tpHits > 0 ? `TP${row.tpHits} of ${row.tpTotal} reached` : '';
  const after = (text: string): string => (reached ? `${reached}, then ${text}` : text.charAt(0).toUpperCase() + text.slice(1));
  switch (row.status) {
    case 'WAITING': return 'Waiting: entry price not reached yet';
    case 'OPEN': return reached ? `${reached}, still open` : 'Open: no target or stop reached yet';
    case 'TP_HIT': return row.tpTotal === 1 ? 'Take-profit reached' : `All ${row.tpTotal} take-profits reached`;
    case 'SL_HIT': return row.verdict === 'NONE' ? 'Stopped at breakeven or better' : after('stop-loss hit');
    case 'CLOSED_BY_CHANNEL': return after('closed by the channel');
    case 'CANCELLED': return 'Cancelled by the channel before entry';
    case 'NOT_FILLED': return 'Entry price never reached';
    case 'EXPIRED': return after('still open when tracking ended');
    case 'UNCLEAR': return after(row.reason === 'ENTRY_MINUTE'
      ? 'unclear: a level was touched in the same minute as the entry'
      : 'unclear: target and stop-loss were touched in the same minute');
    case 'NOT_CHECKED': return `Not checked: ${REASONS[row.reason ?? ''] ?? 'unknown reason'}`;
  }
}

const VERDICT = { WIN: { label: 'WIN', className: 'result-win' }, LOSS: { label: 'LOSS', className: 'result-loss' }, NONE: { label: '–', className: 'result-none' } };
/** "+1.5R", "-1R": multiples of the amount risked. */
const inR = (value: number): string => `${value > 0 ? '+' : ''}${Number(value.toFixed(1))}R`;
const rClass = (value: number): string => (value > 0 ? 'result-win' : value < 0 ? 'result-loss' : 'result-none');
const when = (iso: string): string => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/** Results live only in this page's memory: the price provider's free plan does not allow saving them. */
export function useSignalResults(apiFetch: (input: string, init?: RequestInit) => Promise<Response>) {
  const [days, setDays] = useState('7');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<ResultsResponse | null>(null);

  const clear = useCallback(() => setData(null), []);

  const check = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/signals/results?days=${days}`, { cache: 'no-store' });
      const body = await res.json();
      if (res.ok) setData(body as ResultsResponse);
      else if (body.code === 'PRICE_FEED_DISABLED') setError('The price feed is off. Set PRICE_FEED_ENABLED=true and TIINGO_API_KEY in .env, then restart the API.');
      else setError(body.error ?? 'The results could not be worked out.');
    } catch {
      setError('The results could not be worked out. Check that the API is running.');
    } finally {
      setLoading(false);
    }
  };

  /** LIMIT or MARKET for this version of a signal, once checked. */
  const entryOrder = (signalId: string, version: number): 'LIMIT' | 'MARKET' | undefined =>
    data?.results.find((r) => r.signalId === signalId && r.version === version)?.entryOrder;

  return { days, setDays, loading, error, data, check, entryOrder, clear };
}

export function ResultsPanel({ results }: { results: ReturnType<typeof useSignalResults> }) {
  const { days, setDays, loading, error, data, check } = results;
  const titles = new Map(data?.channels.map((c) => [c.sourceId, c.title]));

  return (
    <div>
      <div className="filter-toolbar">
        <div className="filter-group-left">
          <span className="results-note">
            What each signal would have done, from past prices. No orders are placed and nothing is saved.
          </span>
        </div>
        <div className="filter-group-right">
          <select className="results-select" aria-label="Period" value={days} onChange={(e) => setDays(e.target.value)} disabled={loading}>
            <option value="7">Last 7 days</option>
            <option value="14">Last 14 days</option>
            <option value="30">Last 30 days</option>
          </select>
          <button className="btn-refresh" onClick={() => void check()} disabled={loading}>
            {loading ? 'Checking prices...' : 'Check results'}
          </button>
        </div>
      </div>

      {error && <p className="results-error" role="alert">{error}</p>}
      {!data && !error && <p className="results-note">Choose a period and press “Check results”.</p>}
      {data && data.results.length === 0 && <p className="results-note">No signals in the last {data.days} days.</p>}

      {data && data.results.length > 0 && (
        <>
          <p className="results-note">
            Last {data.days} days, checked {when(data.checkedAt)}. A win means the first take-profit was reached before the stop-loss.
            Each signal is followed for {data.trackingDays} days. Spread is not included.
            R is the amount risked: -1R is a full stop-loss, +2R is twice the risk. Several targets count as equal parts.
          </p>
          <div className="tg-table-wrapper">
            <table className="tg-table">
              <thead><tr><th>Channel</th><th>Win rate</th><th>Net result</th><th>Wins</th><th>Losses</th><th>Running</th><th>Not counted</th></tr></thead>
              <tbody>
                {data.channels.map((c) => (
                  <tr key={c.sourceId}>
                    <td>{c.title}</td>
                    <td>
                      {c.winRatePercent === undefined ? '–' : `${c.winRatePercent}%`}
                      {c.winRatePercent !== undefined && c.wins + c.losses < FEW_RESULTS && <span className="results-few"> too few to judge</span>}
                    </td>
                    <td>{c.netR === undefined ? '–' : <><span className={rClass(c.netR)}>{inR(c.netR)}</span><span className="results-few"> from {c.countedR}</span></>}</td>
                    <td>{c.wins}</td><td>{c.losses}</td><td>{c.running}</td><td>{c.other}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="tg-table-wrapper">
            <table className="tg-table">
              <thead><tr><th>Posted</th><th>Channel</th><th>Signal</th><th>Result</th><th>What happened</th></tr></thead>
              <tbody>
                {data.results.map((row) => (
                  <tr key={row.signalId}>
                    <td>{when(row.postedAt)}</td>
                    <td>{titles.get(row.sourceId)}</td>
                    <td>{row.instrument ?? '?'} {row.direction ?? ''} {row.entryOrder ?? ''}</td>
                    <td><span className={VERDICT[row.verdict].className}>{VERDICT[row.verdict].label}</span>{row.resultR !== undefined && <span className={rClass(row.resultR)}> {inR(row.resultR)}</span>}</td>
                    <td>
                      {describe(row)}{row.finishedAt && ` (${when(row.finishedAt)})`}
                      {row.dataGap && <span className="results-few"> Some price data was missing.</span>}
                      {row.sourceDeleted && <span className="results-few"> The channel deleted this message.</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
