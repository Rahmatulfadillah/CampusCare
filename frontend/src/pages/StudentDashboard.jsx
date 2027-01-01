import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { apiRequest } from '../api';
import StatusBadge from '../components/StatusBadge';

export default function StudentDashboard() {
  const [summary, setSummary] = useState({ total: 0, diajukan: 0, diproses: 0, selesai: 0 });
  const [complaints, setComplaints] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const navigate = useNavigate();

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setError('');
      try {
        const [sumRes, listRes] = await Promise.all([
          apiRequest('/complaints/summary'),
          apiRequest('/complaints'),
        ]);
        if (!active) return;
        setSummary(sumRes);
        setComplaints(listRes.data || []);
      } catch (err) {
        if (!active) return;
        setError(err.message);
      } finally {
        if (active) setLoading(false);
      }
    }
    load();
    return () => {
      active = false;
    };
  }, []);

  return (
    <div>
      <div className="page-top">
        <h1 className="page-title">Pengaduan Saya</h1>
        <Link to="/complaints/new" className="btn">
          + Pengaduan Baru
        </Link>
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      <div className="summary-grid">
        <div className="summary-card">
          <div className="summary-label">Total</div>
          <div className="summary-value">{summary.total}</div>
        </div>
        <div className="summary-card">
          <div className="summary-label">Diproses</div>
          <div className="summary-value">{summary.diproses}</div>
        </div>
        <div className="summary-card">
          <div className="summary-label">Selesai</div>
          <div className="summary-value">{summary.selesai}</div>
        </div>
      </div>

      {loading ? (
        <p className="muted">Memuat data pengaduan...</p>
      ) : complaints.length === 0 ? (
        <div className="empty-state">
          Belum ada pengaduan. Klik tombol <strong>+ Pengaduan Baru</strong> untuk mengirim laporan.
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Pengaduan</th>
                <th>Kategori</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {complaints.map((item) => (
                <tr
                  key={item.id}
                  className="clickable"
                  onClick={() => navigate(`/complaints/${item.id}`)}
                >
                  <td>{item.title}</td>
                  <td>{item.category}</td>
                  <td>
                    <StatusBadge status={item.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
