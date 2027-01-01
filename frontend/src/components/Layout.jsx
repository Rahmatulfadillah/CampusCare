import React from 'react';
import { Link } from 'react-router-dom';

export default function Layout({ user, onLogout, children }) {
  const roleLabel = user?.role === 'petugas' ? 'Akun petugas' : 'Akun mahasiswa';

  return (
    <div className="page-shell">
      <div className="app-frame">
        <header className="app-header">
          <Link to="/" className="brand">
            CampusCare
          </Link>
          {user ? (
            <div className="header-account">
              <span>
                {user.name} <span className="header-role">({roleLabel})</span>
              </span>
              <button type="button" className="btn-link" onClick={onLogout}>
                Keluar
              </button>
            </div>
          ) : (
            <span className="header-role">Sistem Pengaduan Mahasiswa</span>
          )}
        </header>
        <main className="app-content">{children}</main>
      </div>
    </div>
  );
}
