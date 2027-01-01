const TOKEN_KEY = 'campuscare_token';
const USER_KEY = 'campuscare_user';

export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}

export function getStoredUser() {
  try {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveSession(token, user) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

export async function apiRequest(path, options = {}) {
  const token = getToken();
  const headers = {
    'content-type': 'application/json',
    ...(options.headers || {}),
  };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }

  const response = await fetch(`/api${path}`, {
    ...options,
    headers,
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const error = new Error(data?.message || `Permintaan gagal (HTTP ${response.status}).`);
    error.status = response.status;
    error.code = data?.error || 'REQUEST_ERROR';
    error.correlationId = data?.correlationId || response.headers.get('x-correlation-id');
    throw error;
  }

  return data;
}
