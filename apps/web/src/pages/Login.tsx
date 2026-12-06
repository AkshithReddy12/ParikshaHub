import { useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';
import { describeError } from '../api';
import { useAuth } from '../auth';

const DEMO = ['candidate', 'board_admin', 'controller', 'hub'];

export function Login() {
  const { session, login } = useAuth();
  const navigate = useNavigate();
  const from = (useLocation().state as { from?: string } | null)?.from ?? '/';
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (session) return <Navigate to={from} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(username.trim(), password);
      void navigate(from, { replace: true });
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="narrow">
      <h1>Sign in</h1>
      <form className="card form" onSubmit={(e) => void submit(e)}>
        <label>
          Username
          <input
            name="username"
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            required
          />
        </label>
        <label>
          Password
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
      <p>
        New candidate? <Link to="/register">Create an account</Link>
      </p>
      <aside className="card muted">
        <p>
          Demo logins (local stack): <code>demo.{'{role}'}</code>, for example{' '}
          {DEMO.map((r, i) => (
            <span key={r}>
              {i > 0 && ', '}
              <code>demo.{r}</code>
            </span>
          ))}
          . The password is the stack's <code>DEMO_PASSWORD</code>.
        </p>
      </aside>
    </section>
  );
}
