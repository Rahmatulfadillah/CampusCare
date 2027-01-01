import React from 'react';

const LABELS = {
  diajukan: 'Diajukan',
  diproses: 'Diproses',
  selesai: 'Selesai',
};

export default function StatusBadge({ status }) {
  const key = String(status || '').toLowerCase();
  const label = LABELS[key] || status;
  return <span className={`status-badge ${key}`}>{label}</span>;
}
