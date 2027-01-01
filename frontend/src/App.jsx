import React, { useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { clearSession, getStoredUser, getToken, saveSession } from './api';
import Layout from './components/Layout';
import LoginPage from './pages/LoginPage';
import StudentDashboard from './pages/StudentDashboard';
import OfficerDashboard from './pages/OfficerDashboard';
import NewComplaintPage from './pages/NewComplaintPage';
import ComplaintDetailPage from './pages/ComplaintDetailPage';

export default function App() {
  const [user, setUser] = useState(() => (getToken() ? getStoredUser() : null));

  function handleLogin(token, loggedInUser) {
    saveSession(token, loggedInUser);
    setUser(loggedInUser);
  }

  function handleLogout() {
    clearSession();
    setUser(null);
  }

  return (
    <BrowserRouter>
      <Routes>
        <Route
          path="/login"
          element={user ? <Navigate to="/" replace /> : <LoginPage onLogin={handleLogin} />}
        />
        <Route
          path="/"
          element={
            user ? (
              <Layout user={user} onLogout={handleLogout}>
                {user.role === 'petugas' ? <OfficerDashboard /> : <StudentDashboard />}
              </Layout>
            ) : (
              <Navigate to="/login" replace />
            )
          }
        />
        <Route
          path="/complaints/new"
          element={
            user && user.role === 'mahasiswa' ? (
              <Layout user={user} onLogout={handleLogout}>
                <NewComplaintPage />
              </Layout>
            ) : (
              <Navigate to="/" replace />
            )
          }
        />
        <Route
          path="/complaints/:id"
          element={
            user ? (
              <Layout user={user} onLogout={handleLogout}>
                <ComplaintDetailPage user={user} />
              </Layout>
            ) : (
              <Navigate to="/login" replace />
            )
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
