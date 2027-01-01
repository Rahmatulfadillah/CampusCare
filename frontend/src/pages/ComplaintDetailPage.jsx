import React, { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { apiRequest } from '../api';
import StatusBadge from '../components/StatusBadge';

const NEXT_STATUS = {
  diajukan: 'diproses',
  diproses: 'selesai',
};

function formatDate(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString('id-ID', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export default function ComplaintDetailPage({ user }) {
  const { id } = useParams();
  const [complaint, setComplaint] = useState(null);
  const [history, setHistory] = useState([]);
  const [historyError, setHistoryError] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');

  const [selectedStatus, setSelectedStatus] = useState('diproses');
  const [statusNote, setStatusNote] = useState('');
  const [responseNote, setResponseNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    setHistoryError('');
    try {
      const compRes = await apiRequest(`/complaints/${id}`);
      const c = compRes.data;
      setComplaint(c);
      setSelectedStatus(NEXT_STATUS[c.status] || c.status);

      // Load history separately so complaint detail stays readable even if Resolution Service is down
      try {
        const histRes = await apiRequest(`/complaints/${id}/history`);
        setHistory(histRes.data || []);
      } catch (hErr) {
        setHistoryError(hErr.message);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  async function handleStatusSubmit(e) {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    setFeedback('');
    try {
      await apiRequest(`/complaints/${id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: selectedStatus, note: statusNote }),
      });
      setStatusNote('');
      setFeedback('Status pengaduan berhasil diperbarui dan dicatat di riwayat.');
      await loadData();
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResponseSubmit(e) {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    setFeedback('');
    try {
      await apiRequest(`/complaints/${id}/responses`, {
        method: 'POST',
        body: JSON.stringify({ note: responseNote }),
      });
      setResponseNote('');
      setFeedback('Tanggapan berhasil ditambahkan ke riwayat.');
      await loadData();
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return <p className="muted">Memuat detail pengaduan...</p>;
  }

  if (!complaint) {
    return (
      <div>
        <div className="page-top">
          <h1 className="page-title">Detail Pengaduan</h1>
          <Link to="/" className="btn">
            ← Kembali
          </Link>
        </div>
        <div className="alert alert-error">{error || 'Pengaduan tidak ditemukan.'}</div>
      </div>
    );
  }

  return (
    <div>
      <div className="page-top">
        <h1 className="page-title">{complaint.title}</h1>
        <Link to="/" className="btn">
          ← Kembali
        </Link>
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {feedback && <div className="alert">{feedback}</div>}

      <div className="detail-meta">
        <div>
          <div className="detail-meta-label">Kategori</div>
          <strong>{complaint.category}</strong>
        </div>
        <div>
          <div className="detail-meta-label">Status Saat Ini</div>
          <StatusBadge status={complaint.status} />
        </div>
        <div>
          <div className="detail-meta-label">Pelapor / Waktu</div>
          <div>
            <strong>{complaint.studentName}</strong>
            <div className="muted">{formatDate(complaint.createdAt)}</div>
          </div>
        </div>
      </div>

      <div className="detail-description">{complaint.description}</div>

      <h2 className="section-title">Riwayat Tindak Lanjut</h2>

      {historyError ? (
        <div className="alert alert-error">
          Riwayat belum dapat dimuat: {historyError}
        </div>
      ) : history.length === 0 ? (
        <div className="empty-state">
          Riwayat awal sedang diproses oleh sistem antrean pesan. Muat ulang beberapa saat lagi.
        </div>
      ) : (
        <ul className="timeline">
          {history.map((item) => (
            <li key={item.id} className="timeline-item">
              <div className="timeline-head">
                <span>
                  <span className="timeline-actor">{item.actorName}</span>{' '}
                  ({item.actorRole})
                  {item.newStatus && (
                    <>
                      {' '}
                      · <StatusBadge status={item.newStatus} />
                    </>
                  )}
                </span>
                <span>{formatDate(item.createdAt)}</span>
              </div>
              <p className="timeline-note">{item.note}</p>
            </li>
          ))}
        </ul>
      )}

      {user?.role === 'petugas' && (
        <div className="action-grid">
          <div className="form-card">
            <h3 style={{ marginTop: 0, marginBottom: 14 }}>Perbarui Status</h3>
            <form onSubmit={handleStatusSubmit}>
              <div className="form-group">
                <label className="form-label" htmlFor="status">
                  Status Baru
                </label>
                <select
                  id="status"
                  className="form-control"
                  value={selectedStatus}
                  onChange={(e) => setSelectedStatus(e.target.value)}
                >
                  <option value="diajukan">Diajukan</option>
                  <option value="diproses">Diproses</option>
                  <option value="selesai">Selesai</option>
                </select>
                <span className="muted">
                  Alur wajib berurutan: diajukan → diproses → selesai.
                </span>
              </div>
              <div className="form-group">
                <label className="form-label" htmlFor="statusNote">
                  Catatan (opsional)
                </label>
                <textarea
                  id="statusNote"
                  className="form-control"
                  style={{ minHeight: 80 }}
                  value={statusNote}
                  onChange={(e) => setStatusNote(e.target.value)}
                  placeholder="Catatan tindak lanjut perubahan status..."
                />
              </div>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                Simpan Status
              </button>
            </form>
          </div>

          <div className="form-card">
            <h3 style={{ marginTop: 0, marginBottom: 14 }}>Beri Tanggapan</h3>
            <form onSubmit={handleResponseSubmit}>
              <div className="form-group">
                <label className="form-label" htmlFor="responseNote">
                  Pesan Tanggapan
                </label>
                <textarea
                  id="responseNote"
                  className="form-control"
                  style={{ minHeight: 132 }}
                  value={responseNote}
                  onChange={(e) => setResponseNote(e.target.value)}
                  placeholder="Tulis tanggapan atau pembaruan untuk mahasiswa..."
                  required
                  minLength={2}
                />
              </div>
              <button type="submit" className="btn" disabled={submitting}>
                Kirim Tanggapan
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
