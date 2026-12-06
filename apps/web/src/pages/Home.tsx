import { Link } from 'react-router';
import { useAuth } from '../auth';
import { MENU, ROLE_LABEL } from '../roles';

export function Home() {
  const { session } = useAuth();
  if (!session) return null;
  const items = MENU[session.role];
  return (
    <section>
      <h1>Welcome, {session.username}</h1>
      <p className="muted">
        Signed in as <strong>{ROLE_LABEL[session.role]}</strong>. Your session ends at{' '}
        {new Date(session.expiresAt).toLocaleTimeString()}.
      </p>
      {items.length === 0 ? (
        <p className="card">There are no screens for this role yet.</p>
      ) : (
        <ul className="tiles">
          {items.map((item) => (
            <li key={item.to} className={item.ready ? 'card' : 'card soon'}>
              {item.ready ? <Link to={item.to}>{item.label}</Link> : <span>{item.label}</span>}
              {!item.ready && <small>Coming soon</small>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
