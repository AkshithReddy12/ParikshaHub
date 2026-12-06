import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router';
import { useAuth } from './auth';
import type { Role } from './roles';
import { Layout } from './Layout';
import { AdmitCard } from './pages/AdmitCard';
import { AdmitCards } from './pages/AdmitCards';
import { AllocationRun } from './pages/AllocationRun';
import { AllocationRuns } from './pages/AllocationRuns';
import { CancelCentre } from './pages/CancelCentre';
import { ExamSetup } from './pages/ExamSetup';
import { Application } from './pages/Application';
import { Fees } from './pages/Fees';
import { Home } from './pages/Home';
import { Alerts } from './pages/Alerts';
import { HubUpload } from './pages/HubUpload';
import { Login } from './pages/Login';
import { Marks } from './pages/Marks';
import { MarksLookup } from './pages/MarksLookup';
import { NotFound } from './pages/NotFound';
import { Notifications } from './pages/Notifications';
import { QrCheck } from './pages/QrCheck';
import { Register } from './pages/Register';
import { Scoring } from './pages/Scoring';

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

/** The controller's pages; the board administrator reads them (the services allow writes to the controller only). */
const staff = (page: ReactNode) => (
  <RequireSession roles={['CONTROLLER', 'BOARD_ADMIN']}>{page}</RequireSession>
);

const hub = (page: ReactNode) => <RequireSession roles={['HUB']}>{page}</RequireSession>;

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
        <Route path="/admin/allocation" element={staff(<AllocationRuns />)} />
        <Route path="/admin/allocation/runs/:runId" element={staff(<AllocationRun />)} />
        <Route path="/admin/admit-cards" element={staff(<AdmitCards />)} />
        <Route path="/admin/notifications" element={staff(<Notifications />)} />
        <Route path="/admin/scoring" element={staff(<Scoring />)} />
        <Route path="/admin/marks" element={staff(<MarksLookup />)} />
        <Route path="/admin/alerts" element={staff(<Alerts />)} />
        <Route path="/hub/sessions" element={hub(<HubUpload />)} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
