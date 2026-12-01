import React, { useEffect, useState } from 'react';
import { AlertCircle, Lock, Mail } from 'lucide-react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { classifyOtpSendError } from '@platform/auth-classifier';
import { getSupabase, loadProfileDetailed, type StudentProfile } from '../lib/supabase-client';

// One message whether or not the address is registered, so the form reveals no accounts.
export const GENERIC_SENT = 'If this e-mail is registered, a sign-in code has been sent.';
const RESEND_COOLDOWN_SECONDS = 60;

interface Props {
  onSuccess: (profile: StudentProfile) => void;
  client?: SupabaseClient;
}

/** Offline-first sign-in: Supabase Auth e-mail OTP. Only active STUDENT profiles may use the desktop app. */
export const SupabaseLogin: React.FC<Props> = ({ onSuccess, client }) => {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [resendIn, setResendIn] = useState(0);
  const [profileRetry, setProfileRetry] = useState(false);

  useEffect(() => {
    if (resendIn <= 0) return;
    const timer = window.setInterval(() => {
      setResendIn((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendIn]);

  async function sendOtp(sb: SupabaseClient) {
    // Errors such as "user not found" are deliberately not shown (no account enumeration).
    const { error: sendError } = await sb.auth.signInWithOtp({ email: email.trim(), options: { shouldCreateUser: false } });
    const kind = classifyOtpSendError(sendError);
    if (kind === 'connection_error') {
      setError('Could not reach the sign-in service. Check your connection and try again.');
      return false;
    }
    if (kind === 'rate_limited_or_server') {
      setError('Please try again shortly.');
      return false;
    }
    setSent(true);
    setInfo(GENERIC_SENT);
    setResendIn(RESEND_COOLDOWN_SECONDS);
    return true;
  }

  async function loadAndFinish(sb: SupabaseClient) {
    const res = await loadProfileDetailed(sb);
    if (res.status === 'transient_error') {
      setProfileRetry(true);
      setError('Signed in, but could not load your profile. Check your connection and try again.');
      return;
    }
    if (res.status === 'forbidden') {
      setProfileRetry(true);
      setError('Permission denied while loading your profile.');
      return;
    }
    if (res.status === 'invalid_session' || res.profile.status !== 'ACTIVE') {
      setProfileRetry(false);
      await sb.auth.signOut({ scope: 'local' });
      setError('This account is not active. Contact your college administrator.');
      return;
    }
    if (res.profile.role !== 'STUDENT') {
      setProfileRetry(false);
      await sb.auth.signOut({ scope: 'local' });
      setError('This app is for students. Teachers and administrators should use the web dashboard.');
      return;
    }
    setProfileRetry(false);
    onSuccess(res.profile);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    const sb = client ?? getSupabase();
    try {
      if (profileRetry) {
        await loadAndFinish(sb);
        return;
      }
      if (!sent) {
        await sendOtp(sb);
        return;
      }
      const { error: verifyError } = await sb.auth.verifyOtp({ email: email.trim(), token: code, type: 'email' });
      if (verifyError) {
        setError('That code is not valid or has expired. Request a new one.');
        return;
      }
      await loadAndFinish(sb);
    } catch (err) {
      console.error('[SupabaseLogin]', err);
      setError('Could not reach the sign-in service. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-shell">
      <main className="login-grid" style={{ gridTemplateColumns: 'minmax(0, 460px)', justifyContent: 'center' }}>
        <section className="login-card">
          <div className="login-card-header">
            <span className="eyebrow">Student Sign In</span>
            <h2>Welcome</h2>
            <p className="muted-text">Use the e-mail address your college enrolled you with. You only need to be online to sign in and to sync; everything else works offline.</p>
          </div>
          {error && (
            <div className="inline-banner danger" role="alert" style={{ marginBottom: 14 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <AlertCircle size={16} />
                {error}
              </span>
            </div>
          )}
          {info && !error && (
            <div className="inline-banner" role="status" style={{ marginBottom: 14 }}>
              {info}
            </div>
          )}
          <form onSubmit={submit}>
            <div className="form-field">
              <label htmlFor="sb-email">College e-mail address</label>
              <div className="input-with-icon">
                <Mail size={15} className="leading-icon" />
                <input id="sb-email" type="email" className="input-control" value={email} onChange={(e) => setEmail(e.target.value)} required disabled={sent} autoComplete="email" />
              </div>
            </div>
            {sent && (
              <div className="form-field">
                <label htmlFor="sb-code">Code from your e-mail</label>
                <div className="input-with-icon">
                  <Lock size={15} className="leading-icon" />
                  <input
                    id="sb-code"
                    inputMode="numeric"
                    pattern="[0-9]{6,8}"
                    maxLength={8}
                    placeholder="8-digit code"
                    className="input-control"
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 8))}
                    required
                    autoFocus
                    autoComplete="one-time-code"
                  />
                </div>
              </div>
            )}
            <button type="submit" className="btn btn-primary login-submit-btn" disabled={busy}>
              {busy ? 'Please wait…' : sent ? 'Verify and sign in' : 'E-mail me a sign-in code'}
            </button>
            {sent && (
              <div className="login-alt-links">
                <button
                  type="button"
                  className="link-btn"
                  disabled={resendIn > 0 || busy}
                  aria-live="polite"
                  onClick={() => {
                    setError('');
                    setBusy(true);
                    void sendOtp(client ?? getSupabase()).finally(() => setBusy(false));
                  }}
                >
                  {resendIn > 0 ? `Resend code in ${resendIn}s` : 'Resend code'}
                </button>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    setSent(false);
                    setCode('');
                    setInfo('');
                    setResendIn(0);
                  }}
                >
                  Use a different e-mail
                </button>
              </div>
            )}
          </form>
        </section>
      </main>
    </div>
  );
};
