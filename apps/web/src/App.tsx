import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router';
import { useAuth } from './auth';
import type { Role } from './roles';
import { Layout } from './Layout';
import { AdmitCard } from './pages/AdmitCard';
import { CancelCentre } from './pages/CancelCentre';
import { ExamSetup } from './pages/ExamSetup';
import { Application } from './pages/Application';
import { Fees } from './pages/Fees';
import { Home } from './pages/Home';
import { Login } from './pages/Login';
import { Marks } from './pages/Marks';
import { NotFound } from './pages/NotFound';
import { QrCheck } from './pages/QrCheck';
import { Register } from './pages/Register';

/**
 * Signed-in pages: anyone else goes to the login page, and comes back here after. With `roles`, another role is told
 * the page is not theirs (the API refuses it anyway).
 */
function RequireSession({ children, roles }: { children: ReactNode; roles?: readonly Role[] }) {
  const { session } = useAuth();
  const location = useLocation();
  if (!session) {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  }
  if (roles && !roles.includes(session.role)) {
    return (
      <section className="narrow">
        <h1>Not available</h1>
        <p>This page is for another role.</p>
      </section>
    );
  }
  return children;
}

const candidate = (page: ReactNode) => (
  <RequireSession roles={['CANDIDATE']}>{page}</RequireSession>
);

const boardAdmin = (page: ReactNode) => (
  <RequireSession roles={['BOARD_ADMIN']}>{page}</RequireSession>
);

export function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route path="/login" element={<Login />} />
        <Route path="/register" element={<Register />} />
        <Route path="/check" element={<QrCheck />} />
        <Route path="/check/:token" element={<QrCheck />} />
        <Route
          path="/"
          element={
            <RequireSession>
              <Home />
            </RequireSession>
          }
        />
        <Route path="/me/application" element={candidate(<Application />)} />
        <Route path="/me/fees" element={candidate(<Fees />)} />
        <Route path="/me/admit-card" element={candidate(<AdmitCard />)} />
        <Route path="/me/marks" element={candidate(<Marks />)} />
        <Route path="/admin/catalog" element={boardAdmin(<ExamSetup />)} />
        <Route path="/admin/centres" element={boardAdmin(<CancelCentre />)} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
