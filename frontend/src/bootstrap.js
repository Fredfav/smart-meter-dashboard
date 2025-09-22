async function loadConfig() {
  try {
    const res = await fetch('/config.json', { cache: 'no-store' });
    const cfg = await res.json();
    window.__CONFIG__ = cfg || {};
  } catch {
    window.__CONFIG__ = {};
  }
}

// Allow ad-hoc overrides without rebuilds
function applyOverrides() {
  const q = new URLSearchParams(window.location.search);
  const qp = q.get('api') || q.get('apiBase');
  const ls = localStorage.getItem('API_BASE_OVERRIDE');
  window.__CONFIG__.apiBase =
    qp || ls || window.__CONFIG__.apiBase || '';  // may be empty; helper will fallback
}

await loadConfig();
applyOverrides();

// Now start the app
import('./main.jsx');
