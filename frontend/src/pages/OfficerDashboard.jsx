import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { apiRequest } from '../api';
import StatusBadge from '../components/StatusBadge';

const CATEGORIES = ['Akademik', 'Administrasi', 'Fasilitas', 'Infrastruktur'];

export default function OfficerDashboard() {
  const [summary, setSummary] = useState({ total: 0, diajukan: 0, diproses: 0, selesai: 0 });
  const [complaints, setComplaints] = useState([]);
  const [statusFilter, setStatusFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const navigate = useNavigate();

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setError('');
      try {
        const params = new URLSearchParams();
        if (statusFilter) params.set('status', statusFilter);
        if (categoryFilter) params.set('category', categoryFilter);
        const query = params.toString() ? `?${params.toString()}` : '';

        const [sumRes, listRes] = await Promise.all([
          apiRequest('/complaints/summary'),
          apiRequest(`/complaints${query}`),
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
  }, [statusFilter, categoryFilter]);

  return (
    <div>
      <div className="page-top">
        <h1 className="page-title">Semua Pengaduan</h1>
        <span className="muted">Panel Tindak Lanjut Petugas</span>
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

      <div className="filter-bar">
        <select
          className="form-control"
          style={{ width: 'auto', minWidth: 160 }}
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="">Semua Status</option>
          <option value="diajukan">Diajukan</option>
          <option value="diproses">Diproses</option>
          <option value="selesai">Selesai</option>
        </select>

        <select
          className="form-control"
          style={{ width: 'auto', minWidth: 180 }}
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
        >
          <option value="">Semua Kategori</option>
          {CATEGORIES.map((cat) => (
            <option key={cat} value={cat}>
              {cat}
            </option>
          ))}
        </select>
      </div>

      {loading ? (
        <p className="muted">Memuat semua pengaduan...</p>
      ) : complaints.length === 0 ? (
        <div className="empty-state">Tidak ada pengaduan yang sesuai dengan filter.</div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Pengaduan</th>
                <th>Pelapor</th>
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
                  <td>{item.studentName}</td>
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
