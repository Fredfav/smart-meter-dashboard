#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
O&G Autonomous Simulator — Azure IoT Hub Device
- Emits one JSON message per asset every INTERVAL_SEC seconds
- Incidents: spike bursts (large kWh), cavitation/slugging oscillations, sensor gaps
- C2D control: {"action":"reduce_load","meterId","value":0..1.0}
- Pad-aware: every doc includes padId so rollups/GUI reconcile per pad
- Demo-focused: fewer gaps, stronger spikes, Δ bump → settle for 2 minutes after derate
"""

from __future__ import annotations

import os
import sys
import json
import math
import time
import random
from dataclasses import dataclass
from typing import Dict, List, Tuple, Optional
from datetime import datetime, timedelta, timezone

try:
    from azure.iot.device import IoTHubDeviceClient, Message
except Exception as e:
    print("ERROR: azure-iot-device missing. pip install azure-iot-device", file=sys.stderr)
    raise

# -----------------------------------------------------------------------------
# Config (env)
# -----------------------------------------------------------------------------
IOTHUB_DEVICE_CONNECTION_STRING = (
    os.getenv("IOTHUB_DEVICE_CONNECTION_STRING")
    or os.getenv("IOTHUB_CONNECTION_STRING")
)
TZ_UTC = timezone.utc

def utc_now() -> datetime:
    return datetime.now(TZ_UTC)

# ============================================================================
# Variabilization (kept intact)
# ============================================================================
# (Some legacy presets are commented-out just above; your selected block is below)

# =========================
# Simulation parameters for 2x 30s spikes per 5 mins
# =========================
# sampling
INTERVAL_SEC=5
# baseline (keep values readable; ~20 kWh per 5s tick)
DEFAULT_BASE_KW=15000
# 2 events per 6 min / 5 meters 
SPIKE_RATE_PER_HR=2.0
# Disable other faults to focus on spikes and gaps
FAULT_RATE_PER_HR=0.01
# An event of 30s needs to start every 30s. Rate per meter = (3600/30)/5 meters = 24
GAP_RATE_PER_HR=24.0
# durations (seconds)
SPIKE_DUR_MIN=30
SPIKE_DUR_MAX=30
FAULT_DUR_MIN=45
FAULT_DUR_MAX=90
# gaps (in ticks now; 5s per tick) -> 30 seconds = 6 ticks
GAP_MIN=6
GAP_MAX=6
# feel free to leave the seed; change it to vary the run
SIM_SEED=99

# Your demo assets (aligns with UI)
METERS: List[Dict] = [
    {"meterId": "meter-pump-alpha",   "assetType": "esp_pump",   "padId": "pad-3", "base_kw": 6000},
    {"meterId": "meter-comp-beta",    "assetType": "compressor", "padId": "pad-3", "base_kw": 5800},
    {"meterId": "meter-pipe-epsilon", "assetType": "gathering",  "padId": "pad-2", "base_kw": 5400},
    {"meterId": "meter-well-gamma",   "assetType": "rod_pump",   "padId": "pad-1", "base_kw": 5200},
    {"meterId": "meter-valve-delta",  "assetType": "valve",      "padId": "pad-2", "base_kw": 5000},
]
# ============================================================================

# Helpers kept minimal and local (purely additive)
_rng = random.Random(SIM_SEED)
def clamp(x: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, x))

def diurnal_factor(ts_utc: datetime) -> float:
    # gentle two-hump daily pattern centered on ops hours
    h = ts_utc.hour + ts_utc.minute / 60.0
    return 1.0 + 0.08*math.sin((h-10.5)*math.pi/12.0) + 0.04*math.sin((h-18.5)*math.pi/6.0)

def noise(scale=0.03) -> float:
    return 1.0 + _rng.uniform(-scale, scale)

def per_tick_prob(rate_per_hr: float) -> float:
    # Poisson approx: p ≈ λ * Δt for small Δt
    return max(0.0, min(1.0, rate_per_hr * (INTERVAL_SEC / 3600.0)))

# Demo multipliers: louder spikes, fewer gaps (purely multiplicative; your base knobs unchanged)
P_SPIKE = per_tick_prob(SPIKE_RATE_PER_HR) * 3.0   # more spikes
P_FAULT = per_tick_prob(FAULT_RATE_PER_HR) * 1.5   # some cavitation
P_GAP   = per_tick_prob(GAP_RATE_PER_HR)   * 0.5   # fewer gaps

# -----------------------------------------------------------------------------
# Incidents
# -----------------------------------------------------------------------------
@dataclass
class Fault:
    kind: str
    end_at: datetime
    kw: Dict[str, float]
    phase: float = 0.0

def new_fault(kind: str, now_utc: datetime) -> Fault:
    if kind == "spike":
        dur  = _rng.randint(SPIKE_DUR_MIN, SPIKE_DUR_MAX)
        peak = _rng.uniform(350.0, 700.0)   # kWh at that tick (large burst)
        return Fault("spike", now_utc + timedelta(seconds=dur), {"peak": peak})
    else:
        # cavitation / slugging-like oscillation
        dur     = _rng.randint(90, 240)
        period  = _rng.uniform(10.0, 18.0)
        ampl    = _rng.uniform(0.25, 0.45)
        return Fault("cavitation", now_utc + timedelta(seconds=dur), {"period": period, "amplitude": ampl})

# -----------------------------------------------------------------------------
# Meter state
# -----------------------------------------------------------------------------
class Meter:
    __slots__ = (
        "meterId","assetType","padId","base_kw","load_factor",
        "fault","gap_left","derate_value","derate_until","delta_bump_until",
        "efficiency_factor","_ticks_since_event"
    )
    def __init__(self, cfg: Dict):
        self.meterId     = cfg["meterId"]
        self.assetType   = cfg.get("assetType","unknown")
        self.padId       = cfg.get("padId","pad-1")
        self.base_kw     = float(cfg.get("base_kw", DEFAULT_BASE_KW))
        self.load_factor = 1.0

        self.fault: Optional[Fault] = None
        self.gap_left = 0

        # C2D reduce_load → 5 min derate + 2 min Δ bump window
        self.derate_value     = 0.0
        self.derate_until     = None
        self.delta_bump_until = None

        # Dynamic efficiency factor
        self.efficiency_factor = 1.0

        # pacing (optional)
        self._ticks_since_event = 0

# -----------------------------------------------------------------------------
# Simulator
# -----------------------------------------------------------------------------
class Simulator:
    def __init__(self, meters: List[Dict]):
        self.states: Dict[str, Meter] = {m["meterId"]: Meter(m) for m in meters}
        self.meters = meters
        self.client = None

        # spike cooldown tracker
        self.last_spike_time: Optional[datetime] = None

        # tick length (fallback if INTERVAL_SEC isn’t defined in this module)
        self.interval_sec = globals().get("INTERVAL_SEC", 5)

        # ---- rolling 6-minute budgets (random, not scripted) ----
        self.budget_window_sec = 360
        self.spike_budget_per_window = 2
        self.hole_budget_per_window  = 1
        self.gap_duration_sec = 20  # 20s hole

        # window state
        self._budget_start = None
        self._budget_spike_count = 0
        self._budget_hole_count  = 0
        self._budget_spike_pads  = set()  # ensure spikes hit distinct meters
        self._budget_hole_pad    = None   # ensure hole targets one meter

    # IoT Hub ------------------------------------------------------------
    def connect(self):
        cs = IOTHUB_DEVICE_CONNECTION_STRING
        if not cs:
            print("ERROR: IOTHUB_DEVICE_CONNECTION_STRING not set", file=sys.stderr)
            sys.exit(2)
        # MQTT over WebSockets (443) – friendlier in corp networks
        self.client = IoTHubDeviceClient.create_from_connection_string(cs, websockets=True)
        self.client.on_message_received = self._c2d
        self.client.connect()
        print("[sim] connected", flush=True)

    def disconnect(self):
        try:
            if self.client: self.client.disconnect()
        except Exception:
            pass
        self.client = None

    def send(self, payload: Dict):
        msg = Message(json.dumps(payload))
        msg.content_type = "application/json"
        msg.content_encoding = "utf-8"
        self.client.send_message(msg)

    # C2D: reduce_load ---------------------------------------------------
    def _c2d(self, message):
        try:
            data = message.data.decode("utf-8") if isinstance(message.data, (bytes, bytearray)) else str(message.data)
            body = json.loads(data) if data else {}
        except Exception:
            return
        if (body.get("action") or "").lower() != "reduce_load":
            return
        mid = body.get("meterId") or body.get("assetId")
        if mid not in self.states:
            return
        try:
            v = float(body.get("value", 0.25))
        except Exception:
            v = 0.25
        v = clamp(v, 0.0, 0.25)
        now = utc_now()
        st = self.states[mid]
        st.derate_value = v
        st.derate_until = now + timedelta(minutes=5)
        st.delta_bump_until = now + timedelta(minutes=2)
        print(f"[c2d] reduce_load meter={mid} derate={v:.2f} until {st.derate_until.isoformat()}", flush=True)

    # Incidents ----------------------------------------------------------
    def _maybe_schedule(self, st: Meter, ts: datetime) -> None:
        """Random scheduling with rolling 6-minute caps:
        - ≤2 spikes/window on distinct meters
        - ≤1 gap (20s)/window on a meter that did NOT spike
        - cavitation remains random-chance-only (low rate)
        """
        if getattr(st, "gap_left", 0) > 0:
            return
        if st.fault is not None and ts < st.fault.end_at:
            return

        # roll/reset window
        if self._budget_start is None or (ts - self._budget_start).total_seconds() >= self.budget_window_sec:
            self._budget_start = ts
            self._budget_spike_count = 0
            self._budget_hole_count  = 0
            self._budget_spike_pads  = set()
            self._budget_hole_pad    = None

        spike_prob = getattr(self, "spike_prob", 0.002)
        cavit_prob = getattr(self, "cavitation_prob", 0.0008)
        last_spike_ok = (
            self.last_spike_time is None or
            (ts - self.last_spike_time).total_seconds() >= 360
        )

        # ---- spike (random, capped, distinct meters)
        if (self._budget_spike_count < self.spike_budget_per_window
            and last_spike_ok
            and st.padId not in self._budget_spike_pads
            and _rng.random() < spike_prob):
            peak_kwh = _rng.uniform(8.0, 14.0)
            dur_sec  = _rng.randint(20, 60)
            st.fault = Fault(kind="spike", end_at=ts + timedelta(seconds=dur_sec), kw={"peak": peak_kwh})
            self.last_spike_time = ts
            self._budget_spike_count += 1
            self._budget_spike_pads.add(st.padId)
            return

        # ---- gap (random, capped, not on spiked meter)
        if (self._budget_hole_count < self.hole_budget_per_window
            and st.padId not in self._budget_spike_pads
            and self._budget_hole_pad is None
            and _rng.random() < 0.0015):
            tick_sec = getattr(self, "interval_sec", globals().get("INTERVAL_SEC", 5)) or 5
            ticks = max(1, int(round(self.gap_duration_sec / tick_sec)))
            st.gap_left = ticks
            self._budget_hole_count += 1
            self._budget_hole_pad = st.padId
            return

        # ---- cavitation (random chance only)
        if _rng.random() < cavit_prob:
            period_s  = _rng.uniform(30.0, 60.0)
            amplitude = _rng.uniform(0.35, 0.45)
            dur_sec   = _rng.randint(120, 240)
            st.fault  = Fault(kind="cavitation",
                            end_at=ts + timedelta(seconds=dur_sec),
                            kw={"period": period_s, "amplitude": amplitude})
            return

    def _apply_faults_and_gaps(
    self, st: Meter, ts: datetime, base_kwh: float, derate: float
    ) -> Tuple[float, float, bool, List[str]]:
        """
        Core energy path:
        - eff_kwh: final inlet energy for this tick (post-fault effects)
        - st.efficiency_factor: dynamic, driven by fault kind
        - allocated_kWh_hint rule:
            * spike  -> base_kwh * eff_factor * variance
            * else   -> eff_kwh * eff_factor * variance
        Also sets a short-lived delta_bump window during active faults
        to inflate temperatures/pressures in _tick_one() (loss proxies).
        """
        # 1) artificial missing data gap
        if getattr(st, "gap_left", 0) > 0:
            st.gap_left -= 1
            return 0.0, 0.0, True, ["missing:gap"]

        flags: List[str] = []
        f = st.fault

        # Start with baseline inlet energy
        eff_kwh = base_kwh

        # Clear finished faults
        if f is not None and ts >= f.end_at:
            st.fault = None
            f = None

        if f is None:
            # No active fault: high efficiency, gentle recovery to ~0.99
            target = _rng.uniform(0.98, 0.99)
            st.efficiency_factor = min(target, max(st.efficiency_factor, target - 0.01))
        else:
            # Active fault drives inlet shape and efficiency
            kind = getattr(f, "kind", "")
            if kind == "spike":
                # Huge fixed inlet draw
                eff_kwh = float(f.kw.get("peak", max(0.0, base_kwh) * 30.0))
                flags.append("anomaly:spike")
                # Very low efficiency under spike
                st.efficiency_factor = _rng.uniform(0.05, 0.15)
                # Amplify loss proxies for ~2 minutes
                st.delta_bump_until = max(
                    getattr(st, "delta_bump_until", ts), ts + timedelta(seconds=120)
                )
            else:
                # Cavitation: oscillatory inlet
                per = max(1.0, float(f.kw.get("period", 45.0)))
                amp = max(0.0, min(1.0, float(f.kw.get("amplitude", 0.40))))
                arg = (ts.timestamp() % per) / per * 2.0 * math.pi
                eff_kwh = base_kwh * (1.0 + amp * math.sin(arg))
                flags.append("anomaly:cavitation")
                # Moderate efficiency under cavitation
                st.efficiency_factor = _rng.uniform(0.80, 0.90)
                # Amplify loss proxies for ~2 minutes
                st.delta_bump_until = max(
                    getattr(st, "delta_bump_until", ts), ts + timedelta(seconds=120)
                )

        # inlet cannot be negative
        eff_kwh = max(0.0, eff_kwh)

        # Normal randomness + derate effect
        normal_variance = 0.96 + _rng.uniform(-0.01, 0.01) - 0.04 * derate

        # Allocation rule
        if f is not None and getattr(f, "kind", "") == "spike":
            allocated_kWh_hint = base_kwh * st.efficiency_factor * normal_variance
        else:
            allocated_kWh_hint = eff_kwh * st.efficiency_factor * normal_variance

        # Defensive clamp: allocation in [0, eff_kwh]
        allocated_kWh_hint = min(max(0.0, allocated_kWh_hint), eff_kwh)

        return eff_kwh, allocated_kWh_hint, False, flags


    # One tick for a single meter ---------------------------------------
    def _tick_one(self, st: Meter, ts: datetime) -> Optional[Dict]:
        # operator drift (kept small)
        if _rng.random() < 0.02:
            st.load_factor = clamp(st.load_factor + _rng.uniform(-0.05, 0.05), 0.6, 1.1)

        # incidents
        self._maybe_schedule(st, ts)

        # derate window
        derate = 0.0
        if st.derate_until and ts < st.derate_until:
            derate = st.derate_value
        load_factor = (1.0 - derate) * st.load_factor

        # baseline energy this tick (kWh)
        base_kwh = (
            st.base_kw * load_factor * diurnal_factor(ts) * noise(0.03)
        ) * (INTERVAL_SEC / 3600.0)

        # Apply faults/gaps → authoritative eff_kwh + allocated_kWh_hint
        eff_kwh, allocated_kWh_hint, is_gap, flags = self._apply_faults_and_gaps(
            st, ts, base_kwh, derate
        )
        if is_gap:
            return None

        # === CLAMP: allocation cannot exceed inlet and cannot be negative ===
        allocated_kWh_hint = max(0.0, min(allocated_kWh_hint, eff_kwh))

        # --- metrics/proxies ---
        # instantaneous kW
        power_kw = eff_kwh * (3600.0 / INTERVAL_SEC)

        # temperatures
        inlet_temp_c  = 25.0 + _rng.uniform(-3, 3)
        motor_temp_c  = 55.0 + 0.01*power_kw + _rng.uniform(-2, 2)

        # pressures (baseline)
        if "compressor" in st.assetType:
            s = 4.5 + _rng.uniform(-0.4, 0.4)
            d = s + 8.0 + _rng.uniform(-0.6, 0.6)
        elif st.assetType in ("esp_pump","rod_pump"):
            s = 1.6 + _rng.uniform(-0.2, 0.2)
            d = s + 10.0 + _rng.uniform(-1.0, 1.0)
        else:
            s = 2.2 + _rng.uniform(-0.3, 0.3)
            d = s + 3.0 + _rng.uniform(-0.4, 0.4)

        # transient Δ bump → stronger loss proxies for ~2 minutes
        if st.delta_bump_until and ts < st.delta_bump_until:
            d += 0.6
            s -= 0.20
            motor_temp_c += 2.0
        else:
            d -= 0.18
            s += 0.06

        # clamp pressures
        d = clamp(d, 0.5, 20.0)
        s = clamp(s, 0.1, 10.0)

        # loss proxies (instantaneous kW)
        loss_heat_kW  = max(0.0, 0.08 * (motor_temp_c - inlet_temp_c))
        loss_vents_kW = 0.12 * max(0.0, d - s)

        # Optional amplification during faults
        if flags:
            if "anomaly:spike" in flags:
                loss_heat_kW *= 1.6
                loss_vents_kW *= 1.6
            elif "anomaly:cavitation" in flags:
                loss_heat_kW *= 1.3
                loss_vents_kW *= 1.3

        # ==== ENERGY CONSERVATION OVER THE TICK ====
        # Convert loss kW → kWh for this tick
        tick_h = INTERVAL_SEC / 3600.0
        allocated_kW = allocated_kWh_hint / tick_h  # normalized to instantaneous-equivalent
        loss_heat_kWh  = loss_heat_kW  * tick_h
        loss_vents_kWh = loss_vents_kW * tick_h

        # Total outgoing (allocation + losses) must not exceed inlet
        total_out_kWh = allocated_kWh_hint + loss_heat_kWh + loss_vents_kWh
        if total_out_kWh > eff_kwh:
            # Keep allocation as clamped; scale losses proportionally to fit remainder
            available_for_losses = max(0.0, eff_kwh - allocated_kWh_hint)
            losses_kWh = loss_heat_kWh + loss_vents_kWh
            if losses_kWh > 0.0:
                scale = available_for_losses / losses_kWh
                loss_heat_kWh  *= scale
                loss_vents_kWh *= scale
                # convert back to kW for output consistency
                loss_heat_kW  = loss_heat_kWh  / tick_h
                loss_vents_kW = loss_vents_kWh / tick_h
            else:
                # No losses to scale; nothing to do
                pass

        # flow, vibration (kept modest)
        flow_rate_m3h  = 120.0 + 0.04*power_kw + _rng.uniform(-15, 15)
        vibration_mm_s = 2.0 + 0.002*power_kw + _rng.uniform(-0.5, 0.5)

        payload = {
            "timestamp": ts.replace(tzinfo=TZ_UTC).isoformat().replace("+00:00", "Z"),
            "meterId": st.meterId,
            "padId":   st.padId,
            "assetType": st.assetType,

            "kilowattHour": round(eff_kwh, 3),
            "power_kW":     round(power_kw, 1),

            "inlet_temp_c":  round(inlet_temp_c, 1),
            "motor_temp_c":  round(motor_temp_c, 1),

            "suction_pressure_bar":   round(s, 2),
            "discharge_pressure_bar": round(d, 2),

            "flow_rate_m3h":  round(flow_rate_m3h, 1),
            "vibration_mm_s": round(vibration_mm_s, 2),

            # HINTS
            "efficiency_factor":  round(st.efficiency_factor, 4),
            "allocated_kWh_hint": round(allocated_kWh_hint, 4),

            # loss proxies (instantaneous kW; backend converts to kWh/min)
            # already rescaled to honor energy conservation
            "loss_heat_kW":  round(loss_heat_kW, 3),
            "loss_vents_kW": round(loss_vents_kW, 3),

            "allocated_kW": round(allocated_kW, 3),
        }
        if flags:
            payload["quality"] = {"flags": flags}
        return payload




    # main loop ---------------------------------------------------------
    def run(self):
        self.connect()
        print(f"[sim] start: interval={INTERVAL_SEC}s, assets={len(self.meters)}", flush=True)
        try:
            while True:
                ts = utc_now()
                for m in self.meters:
                    st = self.states[m["meterId"]]
                    doc = self._tick_one(st, ts)
                    if doc:
                        try:
                            #print(json.dumps(doc))
                            self.send(doc)
                        except Exception as e:
                            print("[sim] send error:", e, file=sys.stderr)
                time.sleep(INTERVAL_SEC)
        except KeyboardInterrupt:
            pass
        finally:
            self.disconnect()
            print("[sim] stopped", flush=True)

# -----------------------------------------------------------------------------
# Entrypoint
# -----------------------------------------------------------------------------
if __name__ == "__main__":
    if not IOTHUB_DEVICE_CONNECTION_STRING:
        print("ERROR: set IOTHUB_DEVICE_CONNECTION_STRING", file=sys.stderr)
        sys.exit(1)

    # limit to your configured set (already in METERS)
    sim = Simulator(METERS)
    sim.run()