import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/**
 * Polls GET /api/getalerts and exposes the newest Open alert + a count.
 * Uses sessionStorage to avoid re-popping the same alert during the demo.
 */
export function usePmAlertFeed(apiBase = "", pollMs = 15000) {
  const [alerts, setAlerts] = useState([]);
  const [latest, setLatest] = useState(null);
  const [count, setCount] = useState(0);
  const seenRef = useRef(new Set());

  // restore seen ids across reloads
  useEffect(() => {
    const raw = sessionStorage.getItem("pm_seen_alert_ids");
    if (raw) {
      try { seenRef.current = new Set(JSON.parse(raw)); } catch {}
    }
  }, []);
  const rememberSeen = () =>
    sessionStorage.setItem("pm_seen_alert_ids", JSON.stringify([...seenRef.current]));

  const getAlertsUrl = useMemo(() => {
    const base = apiBase ? apiBase.replace(/\/$/, "") : "";
    return `${base}/api/getalerts`;
  }, [apiBase]);

  const fetchAlerts = useCallback(async () => {
    const sinceISO = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    try {
      const res = await fetch(`${getAlertsUrl}?since=${encodeURIComponent(sinceISO)}`);
      if (!res.ok) return;
      const arr = await res.json();
      const list = Array.isArray(arr) ? arr : [];
      setAlerts(list);
      setCount(list.length);
      const next = list.find(a => a && a._id && !seenRef.current.has(a._id));
      if (next) setLatest(next);
    } catch {
      /* ignore network error during demo */
    }
  }, [getAlertsUrl]);

  useEffect(() => {
    fetchAlerts();
    const t = setInterval(fetchAlerts, pollMs);
    return () => clearInterval(t);
  }, [fetchAlerts, pollMs]);

  const markSeen = useCallback((id) => {
    if (!id) return;
    seenRef.current.add(id);
    rememberSeen();
  }, []);

  const hasAlert = count > 0;

  return { alerts, latest, count, hasAlert, refresh: fetchAlerts, markSeen };
}
