// src/components/TicketPanel.jsx
import { useMemo, useState } from "react";
import {
  Card, CardHeader, CardContent, Chip, Stack, Typography,
  Divider, Button, Collapse, Box
} from "@mui/material";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";

const pillColor = (lvl) =>
  lvl === "Critique" ? "error" : lvl === "Surveillance" ? "warning" : "success";

function buildFabricLink({ workspaceId, reportId, padId, alertId }) {
  const base = `https://app.fabric.microsoft.com/groups/${workspaceId}/reports/${reportId}/ReportSection`;
  const filters = [];
  if (padId)   filters.push(`alerts/padId eq '${padId}'`);
  if (alertId) filters.push(`alerts/id eq '${alertId}'`);
  return filters.length ? `${base}?filter=${encodeURIComponent(filters.join(" and "))}` : base;
}

export default function TicketPanel({
  ticket = {
    assetId: "TX-17",
    severity: "Critique", // "OK" | "Surveillance" | "Critique"
    status: "Open",
    openedAt: new Date().toISOString(),
    padId: "Pad-2",
    alertId: "ALERT-123",
    deltaPct: 4.1,
    windowLabel: "15 min",
  },
  proofs = [
    { name: "suction_pressure_bar", before: 3.2, now: 4.7, unit: "bar", window: "15 min", trend: "+47 %" },
    { name: "allocated_kWh_hint", now: -4.2, unit: "%", window: "15 min", trend: "−4.2 %" },
    { name: "efficiency_factor", now: -12, unit: "%", window: "24 h", trend: "−12 %" },
    // ... d'autres preuves seront tronquées à 3
  ],
  actions = [
    { label: "Réduire la charge", details: "à 25 % pendant 3 min, surveiller Δ en direct" },
    { label: "Créer ticket Critique", details: "inclure les preuves, notifier l’astreinte" },
    // ... d'autres actions seront tronquées à 2
  ],
  links = {
    deltaUrl: "", // URL interne vers la courbe Δ (pad + fenêtre)
    fabric: buildFabricLink({
      workspaceId: import.meta.env.VITE_FABRIC_WORKSPACE_ID,
      reportId: import.meta.env.VITE_FABRIC_REPORT_ID,
      padId: "Pad-2",
      alertId: "ALERT-123",
    }),
  },
}) {
  const [open, setOpen] = useState(true);

  const pourquoi = useMemo(() =>
    `Déséquilibre post-dérate : Δ=${ticket.deltaPct?.toFixed(1)} % (${ticket.windowLabel}), au-dessus du seuil.`
  , [ticket.deltaPct, ticket.windowLabel]);

  const top3 = proofs.slice(0, 3);
  const top2 = actions.slice(0, 2);

  return (
    <Card variant="outlined" sx={{ borderRadius: 2 }}>
      <CardHeader
        title={
          <Stack direction="row" spacing={1} alignItems="center">
            <Chip size="small" color={pillColor(ticket.severity)} label={ticket.severity} />
            <Chip size="small" variant="outlined" label={ticket.status} />
            <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
              Asset: {ticket.assetId}
            </Typography>
            <Typography variant="body2" color="text.secondary">
              | Ouvert {new Date(ticket.openedAt).toUTCString()}
            </Typography>
          </Stack>
        }
        action={
          <Button size="small" onClick={() => setOpen(!open)}>
            {open ? "Replier" : "Détailler"}
          </Button>
        }
      />
      <CardContent sx={{ pt: 0 }}>
        <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
          Pourquoi
        </Typography>
        <Typography variant="body2" sx={{ mb: 1.5 }}>
          {pourquoi}
        </Typography>

        <Collapse in={open} timeout="auto" unmountOnExit>
          <Divider sx={{ mb: 1.5 }} />
          <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
            Preuves
          </Typography>
          <Stack spacing={0.5} sx={{ mb: 1.5 }}>
            {top3.map((p, i) => (
              <Typography key={i} variant="body2">
                • {p.name} : {p.before != null ? `${p.before} → ` : ""}{p.now}{p.unit ? ` ${p.unit}` : ""} ({p.trend}, {p.window})
              </Typography>
            ))}
          </Stack>

          <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
            Actions
          </Typography>
          <Stack spacing={0.5} sx={{ mb: 1.5 }}>
            {top2.map((a, i) => (
              <Typography key={i} variant="body2">• {a.label} — {a.details}</Typography>
            ))}
          </Stack>

          <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
            Liens
          </Typography>
          <Stack direction="row" spacing={1}>
            <Button
              size="small"
              variant="outlined"
              endIcon={<OpenInNewIcon />}
              href={links.deltaUrl || "#"}
              target="_blank" rel="noreferrer"
            >
              Courbe Δ (pad)
            </Button>
            <Button
              size="small"
              variant="outlined"
              endIcon={<OpenInNewIcon />}
              href={links.fabric}
              target="_blank" rel="noreferrer"
            >
              Pad Reconciliation (Fabric)
            </Button>
          </Stack>
        </Collapse>

        {/* Badge métrique à droite */}
        <Box sx={{ mt: 1.5, display: "flex", gap: 1, alignItems: "center" }}>
          <Chip size="small" label={`${ticket.deltaPct?.toFixed(1)} % · Δ (${ticket.windowLabel})`} color={pillColor(ticket.severity)} variant="outlined" />
        </Box>
      </CardContent>
    </Card>
  );
}
