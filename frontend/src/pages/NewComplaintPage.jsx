import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { apiRequest } from '../api';

const CATEGORIES = ['Akademik', 'Administrasi', 'Fasilitas', 'Infrastruktur'];

export default function NewComplaintPage() {
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('Fasilitas');
  const [description, setDescription] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const res = await apiRequest('/complaints', {
        method: 'POST',
        body: JSON.stringify({ title, category, description }),
      });
      navigate(`/complaints/${res.data.id}`);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div>
      <div className="page-top">
        <h1 className="page-title">Pengaduan Baru</h1>
        <Link to="/" className="btn">
          ← Kembali
        </Link>
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      <div className="form-card">
        <form onSubmit={handleSubmit}>
          <div className="form-group">
            <label className="form-label" htmlFor="title">
              Judul Pengaduan
            </label>
            <input
              id="title"
              type="text"
              className="form-control"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Contoh: Proyektor ruang kelas tidak menyala"
              required
              minLength={3}
              maxLength={200}
            />
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="category">
              Kategori
            </label>
            <select
              id="category"
              className="form-control"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              {CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="description">
              Deskripsi
            </label>
            <textarea
              id="description"
              className="form-control"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Jelaskan lokasi, waktu kejadian, dan detail permasalahan..."
              required
              minLength={5}
            />
          </div>

          <div style={{ display: 'flex', gap: 10 }}>
            <button type="submit" className="btn btn-primary" disabled={loading}>
              {loading ? 'Mengirim...' : 'Kirim Pengaduan'}
            </button>
            <Link to="/" className="btn">
              Batal
            </Link>
          </div>
        </form>
      </div>
    </div>
  );
}
