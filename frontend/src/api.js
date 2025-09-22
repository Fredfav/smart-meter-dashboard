const CLOUD_FN = 'https://leafy-smart-meters-ff.azurewebsites.net';

function resolveApiBase() {
  // 1) runtime config loaded from /config.json (or query/localStorage override)
  const fromCfg = (window.__CONFIG__ && window.__CONFIG__.apiBase) || '';

  // 2) dev env (VITE) if set
  const fromEnv = import.meta.env?.VITE_API_BASE_URL || '';

  // 3) auto cloud default if we’re on Azure Static Web Apps
  const onSwa = location.hostname.endsWith('.azurestaticapps.net');

  // 4) assemble base (no trailing '/api')
  let base = fromCfg || fromEnv || (onSwa ? CLOUD_FN : '') || '';
  base = base.replace(/\/api\/?$/, '');  // remove any trailing "/api" or "/api/"

  // 5) final fallback: (empty string yields relative '/api' calls)
  return base;
}

export const API_BASE = resolveApiBase();

export async function getJson(url, init) {
  const res = await fetch(url, init);
  const ct = res.headers.get('content-type') || '';
  const txt = await res.text();
  if (!res.ok || !ct.includes('application/json')) {
    throw new Error(`API ${res.status} (${ct})\n${url}\n${txt.slice(0,200)}`);
  }
  return JSON.parse(txt);
}

// Safety net: rewrite stray '/api/...' calls in prod to the resolved base
if (import.meta.env.PROD) {
  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    let url = input;
    if (typeof url === 'string' && url.startsWith('/api/') && API_BASE) {
      // Prepend base URL (ensuring no double "/api")
      url = API_BASE.replace(/\/$/, '') + url;
    } else if (url instanceof URL && url.pathname.startsWith('/api/') && API_BASE) {
      // Handle URL object similarly
      url = new URL(API_BASE.replace(/\/$/, '') + url.pathname + url.search);
    }
    return origFetch(url, init);
  };
  console.log('[API_BASE]', API_BASE);
}
