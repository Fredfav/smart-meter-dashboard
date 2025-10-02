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

# --- utilization signal: diurnal + autocorrelated noise ---
def diurnal_util(ts: datetime) -> float:
    # simple 24h cosine: peak ~15:00 UTC (phase shift)
    hour = (ts.timestamp() / 3600.0) % 24.0
    return 0.85 + 0.10 * math.cos((hour - 15.0) / 24.0 * 2.0 * math.pi)  # 0.75..0.95

def ar1(prev: float, sigma: float = 0.02, phi: float = 0.85) -> float:
    # bounded, mean-reverting jitter around 0
    return clamp(phi * prev + _rng.gauss(0.0, sigma), -0.2, 0.2)

def clamp01(x: float) -> float:
    return 0.0 if x < 0 else (1.0 if x > 1.0 else x)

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
        "efficiency_factor","_ticks_since_event",
        "_u_prev","_last_kw"  # ← new slots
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

        # Dynamic efficiency (kept for hints/compat)
        self.efficiency_factor = 1.0

        # pacing / counters
        self._ticks_since_event = 0

        # NEW: states for utilization + ramp model
        self._u_prev  = 0.0   # AR(1) jitter state
        self._last_kw = 0.0   # last inlet power (kW) for ramp limiting     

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
        if getattr(st, "gap_left", 0) > 0: return
        if st.fault is not None and ts < st.fault.end_at: return

        wnd_sec = getattr(self, "budget_window_sec", 360)
        if not hasattr(self, "_window_start") or (ts - self._window_start).total_seconds() >= wnd_sec:
            self._window_start = ts
            self._window_plan = {"spikes": [], "hole": None}

            meter_ids = list(self.states.keys())
            _rng.shuffle(meter_ids)

            spike_meters = meter_ids[:2] if len(meter_ids) >= 2 else meter_ids[:]
            hole_meter = next((m for m in meter_ids if m not in spike_meters), meter_ids[0] if meter_ids else None)

            def jitter_time():
                hi = max(6.0, wnd_sec - 5.0)
                return self._window_start + timedelta(seconds=_rng.uniform(5.0, hi))

            t1 = jitter_time()
            t2 = jitter_time()
            if abs((t2 - t1).total_seconds()) < 5.0:
                t2 += timedelta(seconds=5.0)

            for mid, at in zip(spike_meters, [t1, t2][:len(spike_meters)]):
                self._window_plan["spikes"].append({
                    "meter": mid, "at": at,
                    "dur": _rng.randint(20, 60),
                    "peak": _rng.uniform(0.92, 1.00),  # peak as fraction of nameplate
                    "done": False,
                })

            if hole_meter:
                tick_sec = getattr(self, "interval_sec", globals().get("INTERVAL_SEC", 5)) or 5
                ticks = max(1, int(round(getattr(self, "gap_duration_sec", 20) / tick_sec)))
                self._window_plan["hole"] = {"meter": hole_meter, "at": jitter_time(), "ticks": ticks, "done": False}

        plan = getattr(self, "_window_plan", None)
        if not plan: return

        for sp in plan["spikes"]:
            if (not sp["done"]) and st.meterId == sp["meter"] and ts >= sp["at"]:
                # spike to near-nameplate via fault; inlet will still be capped by base_kw
                st.fault = Fault(kind="spike", end_at=ts + timedelta(seconds=sp["dur"]),
                                kw={"peak_frac": sp["peak"]})
                sp["done"] = True
                return

        hole = plan.get("hole")
        if hole and (not hole["done"]) and st.meterId == hole["meter"] and ts >= hole["at"]:
            st.gap_left = hole["ticks"]
            hole["done"] = True
            return


    def _apply_faults_and_gaps(self, st: Meter, ts: datetime, base_kwh: float, derate: float) -> Tuple[float, float, bool, List[str]]:
        """
        Compute final inlet energy (eff_kwh) and anomaly flags.
        Allocation is NOT decided here anymore; it's derived in _tick_one
        as inlet minus losses to guarantee conservation.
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
            # No active fault: high efficiency target (we keep this for other UI hints)
            target = _rng.uniform(0.98, 0.99)
            st.efficiency_factor = min(target, max(st.efficiency_factor, target - 0.01))
        else:
            kind = getattr(f, "kind", "")
            if kind == "spike":
                # Big, fixed inlet draw during spike
                eff_kwh = float(f.kw.get("peak", max(0.0, base_kwh) * 30.0))
                flags.append("anomaly:spike")
                st.efficiency_factor = _rng.uniform(0.05, 0.15)
                # 2-minute loss proxy bump
                prior = getattr(st, "delta_bump_until", None) or ts
                st.delta_bump_until = max(prior, ts + timedelta(seconds=120))
            else:
                # Cavitation: oscillatory inlet around baseline
                per = max(1.0, float(f.kw.get("period", 45.0)))
                amp = max(0.0, min(1.0, float(f.kw.get("amplitude", 0.40))))
                arg = (ts.timestamp() % per) / per * 2.0 * math.pi
                eff_kwh = base_kwh * (1.0 + amp * math.sin(arg))
                flags.append("anomaly:cavitation")
                st.efficiency_factor = _rng.uniform(0.80, 0.90)
                st.delta_bump_until = max(getattr(st, "delta_bump_until", ts), ts + timedelta(seconds=120))

        # Inlet cannot be negative
        eff_kwh = max(0.0, eff_kwh)

        # Placeholder for backward compatibility — will be overridden in _tick_one
        allocated_placeholder = 0.0

        return eff_kwh, allocated_placeholder, False, flags

    # One tick for a single meter ---------------------------------------
    def _tick_one(self, st: Meter, ts: datetime) -> Optional[Dict]:
        if _rng.random() < 0.02:
            st.load_factor = clamp(st.load_factor + _rng.uniform(-0.05, 0.05), 0.6, 1.1)

        self._maybe_schedule(st, ts)

        derate = 0.0
        if st.derate_until and ts < st.derate_until:
            derate = st.derate_value
        tick_sec = globals().get("INTERVAL_SEC", 5)
        tick_h   = tick_sec / 3600.0

        # --- Utilization model: diurnal × operator LF × AR(1) jitter
        u_det  = diurnal_util(ts) * (1.0 - derate) * st.load_factor            # 0.45..1.1 approx with LF
        st._u_prev = ar1(st._u_prev, sigma=0.015, phi=0.90)
        u = clamp01(u_det + st._u_prev)                                        # 0..1 utilization

        # --- Nameplate power target (kW)
        target_kW = st.base_kw * (0.65 + 0.35 * u)                             # ~65–100% of nameplate

        # --- Spikes force target near nameplate for a short duration
        if st.fault and ts < st.fault.end_at and getattr(st.fault, "kind", "") == "spike":
            frac = float(st.fault.kw.get("peak_frac", 0.96))
            target_kW = max(target_kW, st.base_kw * frac)

        # --- Ramp limiting (physical inertia)
        max_ramp = 0.08 * st.base_kw                                           # 8% nameplate per tick
        inlet_kW = st._last_kw + clamp(target_kW - st._last_kw, -max_ramp, max_ramp)
        inlet_kW = clamp(inlet_kW, 0.0, st.base_kw)                            # HARD cap by nameplate
        st._last_kw = inlet_kW

        # --- Convert to energy for the tick
        inlet_kWh = inlet_kW * tick_h

        # --- Temperatures (rough thermal model)
        ambient_c    = 25.0 + _rng.uniform(-3, 3)
        motor_temp_c = ambient_c + 30.0 + 0.004 * inlet_kW + _rng.uniform(-1.5, 1.5)

        # --- Pressures (asset-type baseline deltas)
        if "compressor" in st.assetType:
            s = 4.5 + _rng.uniform(-0.4, 0.4);  d = s + 8.0 + _rng.uniform(-0.6, 0.6)
        elif st.assetType in ("esp_pump","rod_pump"):
            s = 1.6 + _rng.uniform(-0.2, 0.2);  d = s + 10.0 + _rng.uniform(-1.0, 1.0)
        else:
            s = 2.2 + _rng.uniform(-0.3, 0.3);  d = s + 3.0 + _rng.uniform(-0.4, 0.4)
        s, d = clamp(s, 0.1, 10.0), clamp(d, 0.5, 20.0)

        # --- Fault proxy bump (short-lived)
        if st.fault and ts < st.fault.end_at:
            motor_temp_c += 2.0
            d += 0.6; s -= 0.2

        # --- Losses (kW): sensible heat + throttling/vents
        loss_heat_kW  = max(0.0, 0.06 * (motor_temp_c - ambient_c))            # ~linear heat loss
        loss_vents_kW = 0.10 * max(0.0, d - s)                                 # pressure differential

        # Prevent losses from exceeding inlet at power level
        total_loss_kW = loss_heat_kW + loss_vents_kW
        if total_loss_kW > inlet_kW and inlet_kW > 0.0:
            scale = inlet_kW / total_loss_kW
            loss_heat_kW *= scale; loss_vents_kW *= scale
            total_loss_kW = inlet_kW

        # kWh for this tick
        loss_heat_kWh  = loss_heat_kW  * tick_h
        loss_vents_kWh = loss_vents_kW * tick_h
        total_losses_kWh = loss_heat_kWh + loss_vents_kWh

        # --- Allocation = inlet − losses (never negative)
        allocated_kWh = max(0.0, inlet_kWh - total_losses_kWh)
        allocated_kW  = allocated_kWh / tick_h if tick_h > 0 else 0.0

        # --- Minor telemetry
        flow_rate_m3h  = 120.0 + 0.03 * inlet_kW + _rng.uniform(-12, 12)
        vibration_mm_s = 2.0 + 0.0015 * inlet_kW + _rng.uniform(-0.4, 0.4)

        payload = {
            "timestamp": ts.replace(tzinfo=TZ_UTC).isoformat().replace("+00:00", "Z"),
            "meterId": st.meterId, "padId": st.padId, "assetType": st.assetType,
            "kilowattHour": round(inlet_kWh, 3),     # inlet energy for this tick
            "power_kW":     round(inlet_kW, 1),      # inlet instantaneous power (capped)
            "allocated_kWh_hint": round(allocated_kWh, 4),
            "allocated_kW":       round(allocated_kW, 3),
            "loss_heat_kW":       round(loss_heat_kW, 3),
            "loss_vents_kW":      round(loss_vents_kW, 3),
            "inlet_temp_c": round(ambient_c, 1), "motor_temp_c": round(motor_temp_c, 1),
            "suction_pressure_bar": round(s, 2), "discharge_pressure_bar": round(d, 2),
            "flow_rate_m3h": round(flow_rate_m3h, 1), "vibration_mm_s": round(vibration_mm_s, 2),
        }
        if st.fault and ts < st.fault.end_at:
            payload["quality"] = {"flags": [f"anomaly:{getattr(st.fault,'kind','unknown')}"]}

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