import { Navigate, Route, Routes } from 'react-router-dom';
import AdminLayout from './components/AdminLayout.jsx';
import OperatorLayout from './components/OperatorLayout.jsx';
import RequireRole, { RoleHome } from './components/RequireRole.jsx';

import Login from './pages/operator/Login.jsx';
import NewRecord from './pages/operator/NewRecord.jsx';
import SentBack from './pages/operator/SentBack.jsx';
import MyRecords from './pages/operator/MyRecords.jsx';
import MyAttendance from './pages/operator/MyAttendance.jsx';

import Overview from './pages/admin/Overview.jsx';
import LiveFloor from './pages/admin/LiveFloor.jsx';
import HourlyOutput from './pages/admin/HourlyOutput.jsx';
import Operators from './pages/admin/Operators.jsx';
import Attendance from './pages/admin/Attendance.jsx';
import ReviewQueue from './pages/admin/ReviewQueue.jsx';
import ExportData from './pages/admin/ExportData.jsx';
import Payment from './pages/admin/Payment.jsx';
import Settings from './pages/admin/Settings.jsx';
import Reports from './pages/admin/Reports.jsx';

export default function App() {
  return (
    <Routes>
      {/* One login for everyone. The role of the user decides which side they see. */}
      <Route path="/" element={<RoleHome />} />
      <Route path="/login" element={<Login />} />
      <Route path="/operator/login" element={<Navigate to="/login" replace />} />

      {/* Operator side, at the site: role "operator" only */}
      <Route path="/operator" element={<RequireRole role="operator"><OperatorLayout /></RequireRole>}>
        <Route index element={<Navigate to="new-record" replace />} />
        {/* My day was removed: old links and bookmarks open My records */}
        <Route path="my-day" element={<Navigate to="/operator/my-records" replace />} />
        <Route path="new-record" element={<NewRecord />} />
        <Route path="sent-back" element={<SentBack />} />
        <Route path="my-records" element={<MyRecords />} />
        <Route path="my-attendance" element={<MyAttendance />} />
        <Route path="records/:key/edit" element={<NewRecord />} />
      </Route>

      {/* Admin side: role "admin" only */}
      <Route path="/admin" element={<RequireRole role="admin"><AdminLayout /></RequireRole>}>
        <Route index element={<Navigate to="overview" replace />} />
        <Route path="overview" element={<Overview />} />
        <Route path="live-floor" element={<LiveFloor />} />
        <Route path="hourly-output" element={<HourlyOutput />} />
        <Route path="operators" element={<Operators />} />
        <Route path="attendance" element={<Attendance />} />
        <Route path="review-queue" element={<ReviewQueue />} />
        <Route path="export" element={<ExportData />} />
        <Route path="payment" element={<Payment />} />
        <Route path="settings" element={<Settings />} />
        <Route path="reports" element={<Reports />} />
      </Route>

      <Route path="*" element={<RoleHome />} />
    </Routes>
  );
}
