import { Navigate, useLocation } from 'react-router-dom';
import { currentUser, homeFor } from '../api.js';

/**
 * Shows the page only to a logged-in user with the right role.
 * Not logged in -> login page. Wrong role -> that user's own home.
 */
export default function RequireRole({ role, children }) {
  const user = currentUser();
  const location = useLocation();
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (user.role !== role) return <Navigate to={homeFor(user.role)} replace />;
  return children;
}

/** "/" sends each user to their own side. */
export function RoleHome() {
  const user = currentUser();
  return <Navigate to={user ? homeFor(user.role) : '/login'} replace />;
}
