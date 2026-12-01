import React, { useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Code2,
  GraduationCap,
  Lock,
  Mail,
  Server,
  Sparkles,
  WifiOff,
} from 'lucide-react';
import { CAN_CONFIGURE_SERVER, getApiBaseUrl, requestOtp, setApiBaseUrl, verifyOtp } from '../lib/api';
import type { User } from '../types';

interface LoginProps {
  onSuccess: (user: User) => void;
}

export const Login: React.FC<LoginProps> = ({ onSuccess }) => {
  const [email, setEmail] = useState('');
  const [backendUrl, setBackendUrl] = useState(getApiBaseUrl());
  const [showServerConfig, setShowServerConfig] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [otpSent, setOtpSent] = useState(false);
  const [code, setCode] = useState('');
  const [info, setInfo] = useState('');

  const handleOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      setApiBaseUrl(backendUrl.trim() || 'http://localhost:3001');
      if (!otpSent) {
        const res = await requestOtp(email.trim());
        setOtpSent(true);
        setInfo(`${res.message} The code expires in ${res.expiresInMinutes} minutes.`);
      } else {
        const ua = navigator.userAgent;
        const device = ua.includes('Windows') ? 'Windows desktop' : ua.includes('Mac') ? 'macOS desktop' : 'Desktop';
        const data = await verifyOtp(email.trim(), code.trim(), device);
        onSuccess(data.user);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login-shell">
      <header className="login-topbar">
        <div className="login-brand">
          <span className="brand-mark">P</span>
          <div className="login-brand-text">
            <strong>PLATFORM</strong>
            <span>Student app</span>
          </div>
        </div>
        {CAN_CONFIGURE_SERVER && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setShowServerConfig((v) => !v)}
          >
            <Server size={14} />
            <span>{showServerConfig ? 'Hide Server URL' : 'Server Configuration'}</span>
          </button>
        )}
      </header>

      <main className="login-grid">
        <section className="login-hero">
          <span className="pill pill-violet">
            <Sparkles size={12} />
            Student Learning &amp; Coding Environment
          </span>
          <h1>
            Learn, Code, and Master Skills{' '}
            <span className="gradient-phrase">in One Workspace</span>
          </h1>
          <p className="login-hero-copy">
            Open your college courses, complete assignments and tests, and write Python, C, C++ and
            Java in a full code editor. Programs run on your college judge, so there is nothing to install.
          </p>

          <div className="login-features">
            <div className="login-feature-item">
              <div className="login-feature-icon">
                <BookOpen size={16} />
              </div>
              <div>
                <strong>Structured Courses</strong>
                <span>Free platform courses &amp; school curriculum modules</span>
              </div>
            </div>

            <div className="login-feature-item">
              <div className="login-feature-icon">
                <Code2 size={16} />
              </div>
              <div>
                <strong>Multi-Language IDE</strong>
                <span>Python, C, C++ and Java with remote judging</span>
              </div>
            </div>

            <div className="login-feature-item">
              <div className="login-feature-icon">
                <GraduationCap size={16} />
              </div>
              <div>
                <strong>Assessments &amp; Grades</strong>
                <span>Autosaved attempts and teacher rubric feedback</span>
              </div>
            </div>

            <div className="login-feature-item">
              <div className="login-feature-icon">
                <WifiOff size={16} />
              </div>
              <div>
                <strong>Offline Resilience</strong>
                <span>Drafts and downloaded course files work offline</span>
              </div>
            </div>
          </div>
        </section>

        <section className="login-card">
          <div className="login-card-header">
            <span className="eyebrow">Student Sign In</span>
            <h2>Welcome back</h2>
            <p className="muted-text">
              Use the e-mail address your college enrolled you with. We send a one-time code; this device stays signed in until you sign out or revoke it in Settings.
            </p>
          </div>

          {error && (
            <div className="inline-banner danger" role="alert" style={{ marginBottom: 14 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <AlertCircle size={16} />
                {error}
              </span>
            </div>
          )}

          {info && mode === 'otp' && (
            <div className="inline-banner" role="status" style={{ marginBottom: 14 }}>
              {info}
            </div>
          )}

          <form onSubmit={handleOtp}>
              <div className="form-field">
                <label htmlFor="otp-email">College e-mail address</label>
                <div className="input-with-icon">
                  <Mail size={15} className="leading-icon" />
                  <input
                    id="otp-email"
                    type="email"
                    className="input-control"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@college.edu"
                    required
                    disabled={otpSent}
                    autoComplete="email"
                  />
                </div>
              </div>
              {otpSent && (
                <div className="form-field">
                  <label htmlFor="otp-code">6-digit code from your e-mail</label>
                  <div className="input-with-icon">
                    <Lock size={15} className="leading-icon" />
                    <input
                      id="otp-code"
                      inputMode="numeric"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      className="input-control"
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, ''))}
                      placeholder="000000"
                      required
                      autoFocus
                      autoComplete="one-time-code"
                    />
                  </div>
                </div>
              )}
              <button type="submit" className="btn btn-primary login-submit-btn" disabled={loading}>
                {loading ? 'Please wait…' : otpSent ? 'Verify and sign in' : 'E-mail me a sign-in code'}
              </button>
              <div className="login-alt-links">
                {otpSent ? (
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => {
                      setOtpSent(false);
                      setCode('');
                      setInfo('');
                    }}
                  >
                    Use a different e-mail
                  </button>
                ) : (
                  <span />
                )}
              </div>
            </form>
        </section>
      </main>

      {CAN_CONFIGURE_SERVER && (
        <footer className="login-topbar" style={{ justifyContent: 'center' }}>
          <span className="muted-text" style={{ fontSize: 12 }}>
            Development server: <code>{backendUrl}</code>
          </span>
        </footer>
      )}
    </div>
  );
};
