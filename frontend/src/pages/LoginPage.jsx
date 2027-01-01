import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { apiRequest } from '../api';

export default function LoginPage({ onLogin }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const result = await apiRequest('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      onLogin(result.token, result.user);
      navigate('/');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  function fillDemo(demoEmail, demoPassword) {
    setEmail(demoEmail);
    setPassword(demoPassword);
    setError('');
  }

  return (
    <div className="page-shell">
      <div className="app-frame login-shell">
        <header className="app-header">
          <span className="brand">CampusCare</span>
          <span className="header-role">Masuk</span>
        </header>
        <main className="app-content">
          <h1 className="page-title" style={{ marginBottom: 6 }}>
            Masuk Akun
          </h1>
          <p className="muted" style={{ marginTop: 0, marginBottom: 20 }}>
            Gunakan akun mahasiswa atau petugas untuk mengakses sistem pengaduan.
          </p>

          {error && <div className="alert alert-error">{error}</div>}

          <form onSubmit={handleSubmit}>
            <div className="form-group">
              <label className="form-label" htmlFor="email">
                Email
              </label>
              <input
                id="email"
                type="email"
                className="form-control"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="nama@campus.ac.id"
                required
              />
            </div>

            <div className="form-group">
              <label className="form-label" htmlFor="password">
                Password
              </label>
              <input
                id="password"
                type="password"
                className="form-control"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Masukkan password"
                required
              />
            </div>

            <button type="submit" className="btn btn-primary" style={{ width: '100%' }} disabled={loading}>
              {loading ? 'Memproses...' : 'Masuk'}
            </button>
          </form>

          <div className="demo-box">
            <p className="demo-box-title">Akun Demo Presentasi</p>
            <div className="demo-buttons">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => fillDemo('budi@campus.ac.id', 'mahasiswa123')}
              >
                Budi (Mahasiswa)
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => fillDemo('ani@campus.ac.id', 'mahasiswa123')}
              >
                Ani (Mahasiswa)
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => fillDemo('petugas@campus.ac.id', 'petugas123')}
              >
                Siti (Petugas)
              </button>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
