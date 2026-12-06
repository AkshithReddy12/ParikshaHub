import { NavLink, Outlet, useNavigate } from 'react-router';
import { useAuth } from './auth';
import { MENU, ROLE_LABEL } from './roles';

export function Layout() {
  const { session, logout } = useAuth();
  const navigate = useNavigate();
  const items = session ? MENU[session.role] : [];

  return (
    <div className="shell">
      <header className="top">
        <NavLink to="/" className="brand">
          ParikshaHub
        </NavLink>
        <span className="tag">Demo</span>
        <div className="spacer" />
        {session ? (
          <div className="who">
            <span>
              {session.username} · <strong>{ROLE_LABEL[session.role]}</strong>
            </span>
            <button
              type="button"
              className="link"
              onClick={() => {
                void logout().then(() => navigate('/login'));
              }}
            >
              Sign out
            </button>
          </div>
        ) : (
          <NavLink to="/login">Sign in</NavLink>
        )}
      </header>
      <div className="body">
        <nav className="side" aria-label="Main">
          {session && (
            <NavLink to="/" end>
              Home
            </NavLink>
          )}
          {items.map((item) =>
            item.ready ? (
              <NavLink key={item.to} to={item.to}>
                {item.label}
              </NavLink>
            ) : (
              <span key={item.to} className="soon" title="Not built yet">
                {item.label}
              </span>
            ),
          )}
          {!items.some((i) => i.to === '/check') && <NavLink to="/check">Admit card check</NavLink>}
        </nav>
        <main className="main">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
