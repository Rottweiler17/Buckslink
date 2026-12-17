'use client';

import React, { useState } from 'react';

export interface SessionIdentity {
  user: { id: string; email: string; fullName: string };
  workspace: { id: string; slug: string; name: string };
  role: 'VIEWER' | 'OPERATOR' | 'ADMIN';
}

interface LoginScreenProps {
  onSignedIn: () => void;
  notice?: string | null;
}

/**
 * Workspace sign-in. Credentials go to the dashboard's own /api/auth/login route, which sets an
 * httpOnly session cookie; no token is stored in browser storage.
 */
export function LoginScreen({ onSignedIn, notice }: LoginScreenProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [workspaceSlug, setWorkspaceSlug] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email.trim(),
          password,
          ...(workspaceSlug.trim() ? { workspaceSlug: workspaceSlug.trim() } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 429) {
          const wait = data.retryAfterSeconds ?? res.headers.get('retry-after');
          throw new Error(`Too many sign-in attempts. Try again in ${wait ?? 'a few'} seconds.`);
        }
        if (res.status === 503) throw new Error('The BucksLink API is unavailable. Start it and try again.');
        if (data.code === 'INVALID_CREDENTIALS') throw new Error('Email or password is incorrect.');
        throw new Error(data.message || data.error || 'Sign-in failed.');
      }
      setPassword('');
      onSignedIn();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-shell">
      <main className="login-card" role="main" aria-labelledby="login-title">
        <div className="brand-section" style={{ marginBottom: '24px' }}>
          <div className="brand-logo-icon" aria-hidden="true">
            <span>B</span>
          </div>
          <div>
            <h1 className="brand-title" id="login-title">BucksLink</h1>
            <p className="brand-subtitle">Sign in to your workspace</p>
          </div>
        </div>

        {notice && !error && (
          <div className="login-alert login-alert-info" role="status">{notice}</div>
        )}
        {error && (
          <div className="login-alert login-alert-error" role="alert">{error}</div>
        )}

        <form onSubmit={handleSubmit} noValidate={false}>
          <div className="tg-form-group" style={{ marginBottom: '14px' }}>
            <label htmlFor="login-email">Email</label>
            <input
              id="login-email"
              type="email"
              className="tg-input"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoFocus
            />
          </div>
          <div className="tg-form-group" style={{ marginBottom: '14px' }}>
            <label htmlFor="login-password">Password</label>
            <input
              id="login-password"
              type="password"
              className="tg-input"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </div>
          <div className="tg-form-group" style={{ marginBottom: '20px' }}>
            <label htmlFor="login-workspace">Workspace (optional)</label>
            <input
              id="login-workspace"
              type="text"
              className="tg-input"
              placeholder="default"
              value={workspaceSlug}
              onChange={(e) => setWorkspaceSlug(e.target.value)}
            />
          </div>
          <button type="submit" className="btn-refresh login-submit" disabled={submitting || !email || !password}>
            {submitting ? 'Signing in…' : 'Sign in'}
          </button>
        </form>

        <p className="login-footnote">READ-ONLY · NO TRADING. Sessions expire after 24 hours.</p>
        <p className="login-footnote">
          BucksLink uses the Telegram API to connect your own Telegram account. It is an independent app,
          not made or endorsed by Telegram.
        </p>
      </main>
    </div>
  );
}
