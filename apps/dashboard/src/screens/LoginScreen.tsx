import { useEffect, useState, type FormEvent } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { useTheme } from '../lib/theme';
import { Field } from '../components/ui';

const RESEND_COOLDOWN_SECONDS = 60;

declare const __BUILD_COMMIT__: string | undefined;
const BUILD_COMMIT = typeof __BUILD_COMMIT__ === 'string' ? __BUILD_COMMIT__ : 'dev';

export function LoginScreen() {
  const { signIn, verify, message, error, sending, verifying, clearMessages } = useAuth();
  const { theme, toggle } = useTheme();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [resendIn, setResendIn] = useState(0);

  useEffect(() => {
    if (resendIn <= 0) return;
    const timer = window.setInterval(() => {
      setResendIn((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendIn]);

  const onSend = async (event: FormEvent) => {
    event.preventDefault();
    clearMessages();
    const ok = await signIn(email.trim());
    if (ok) {
      setStep('code');
      setResendIn(RESEND_COOLDOWN_SECONDS);
    }
  };

  const onResend = async () => {
    if (resendIn > 0 || sending) return;
    clearMessages();
    const ok = await signIn(email.trim());
    if (ok) setResendIn(RESEND_COOLDOWN_SECONDS);
  };

  const onVerify = async (event: FormEvent) => {
    event.preventDefault();
    await verify(email.trim(), code.trim());
  };

  return (
    <div className="auth-screen">
      <div className="auth-card">
        <div className="brand" style={{ color: 'var(--foreground)' }}>
          <span className="brand-mark" aria-hidden="true">
            L
          </span>
          <span>PLATFORM</span>
        </div>
        <div>
          <h1>Sign in</h1>
          <p className="muted small" style={{ marginTop: 4 }}>
            Email one-time codes. No password is stored by this dashboard.
          </p>
        </div>

        {error ? (
          <div className="notice notice-error" role="alert">
            {error}
          </div>
        ) : null}
        {message ? (
          <div className="notice notice-info" role="status">
            {message}
          </div>
        ) : null}

        {step === 'email' ? (
          <form className="form-stack" onSubmit={onSend}>
            <Field label="Email address" htmlFor="login-email">
              <input
                id="login-email"
                name="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </Field>
            <button type="submit" className="btn btn-primary" disabled={sending || !email.trim()}>
              {sending ? 'Sending…' : 'Send code'}
            </button>
          </form>
        ) : (
          <form className="form-stack" onSubmit={onVerify}>
            <Field label="One-time code" htmlFor="login-code" hint={`8-digit code sent to ${email.trim() || 'your email address'}`}>
              <input
                id="login-code"
                name="code"
                inputMode="numeric"
                pattern="[0-9]{6,8}"
                maxLength={8}
                autoComplete="one-time-code"
                aria-label="8-digit one-time sign-in code"
                required
                value={code}
                onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 8))}
              />
            </Field>
            <div className="btn-row">
              <button type="submit" className="btn btn-primary" disabled={verifying || code.trim().length < 6}>
                {verifying ? 'Checking…' : 'Sign in'}
              </button>
              <button
                type="button"
                className="btn"
                disabled={resendIn > 0 || sending}
                onClick={() => void onResend()}
                aria-live="polite"
              >
                {resendIn > 0 ? `Resend in ${resendIn}s` : 'Resend code'}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  clearMessages();
                  setStep('email');
                  setCode('');
                  setResendIn(0);
                }}
              >
                Use another email
              </button>
            </div>
          </form>
        )}

        <div className="auth-footer">
          <span>Static dashboard · build {BUILD_COMMIT}</span>
          <button type="button" className="btn btn-small" onClick={toggle}>
            {theme === 'dark' ? 'Light' : 'Dark'}
          </button>
        </div>
      </div>
    </div>
  );
}
