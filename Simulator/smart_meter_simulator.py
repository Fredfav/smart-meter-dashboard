#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
O&G Autonomous Simulator — Azure IoT Hub Device

- Uses IOTHUB_DEVICE_CONNECTION_STRING (device key) to connect
- Emits one JSON message per asset every INTERVAL_SEC seconds
- Random, self-scheduled incidents per asset:
    * Spike bursts (large, short kWh)
    * Cavitation/slugging oscillations (±25–45% for 1.5–4 min)
    * Sensor gaps (skip send for 1–6 intervals)
- Adds realistic O&G metrics (power, pressures, flow, motor temps, vibration)
- Keeps your existing fields:
    meterId, timestamp (UTC ISO), kilowattHour
- Optional C2D command supported (non-disruptive):
    {"action":"reduce_load","meterId","value":0..1.1}
"""

import os, logging
import sys
import time
import json
import math
import random
from typing import Dict, List, Optional, Tuple
from datetime import datetime, timezone, timedelta

from azure.iot.device import IoTHubDeviceClient, Message, ProxyOptions

# ---- logging to see what's happening (optional but helpful)
logging.basicConfig(level=logging.INFO)
logging.getLogger("azure.iot.device").setLevel(logging.WARNING)

# =========================
# Config (env overridable)
# =========================
#IOTHUB_DEVICE_CONNECTION_STRING = os.getenv("IOTHUB_DEVICE_CONNECTION_STRING", "")
IOTHUB_DEVICE_CONNECTION_STRING = "HostName=EnergyIotHub17649.azure-devices.net;DeviceId=meter-sim-1;SharedAccessKey=nRPlUtQ3TNBgl5bAFosnCYgvtBDJ0jAfmndTd74Bb6U="
if not IOTHUB_DEVICE_CONNECTION_STRING:
    print("ERROR: IOTHUB_DEVICE_CONNECTION_STRING not set", file=sys.stderr)
    sys.exit(1)

# Default values (tweak here)
#INTERVAL_SEC        = int(os.getenv("INTERVAL_SEC", "5"))   # emit period (seconds)
#SIM_SEED            = int(os.getenv("SIM_SEED", "42"))       # deterministic-ish
#FAULT_RATE_PER_HR   = float(os.getenv("FAULT_RATE_PER_HR", "0.35"))  # cavitation per meter-hour
#SPIKE_RATE_PER_HR   = float(os.getenv("SPIKE_RATE_PER_HR", "0.25"))  # spikes per meter-hour
#GAP_RATE_PER_HR     = float(os.getenv("GAP_RATE_PER_HR", "0.20"))    # missing intervals per meter-hour
#FAULT_DUR_MIN       = int(os.getenv("FAULT_DUR_MIN", "90"))
#FAULT_DUR_MAX       = int(os.getenv("FAULT_DUR_MAX", "240"))
#SPIKE_DUR_MIN       = int(os.getenv("SPIKE_DUR_MIN", "30"))
#SPIKE_DUR_MAX       = int(os.getenv("SPIKE_DUR_MAX", "120"))
#GAP_MIN             = int(os.getenv("GAP_MIN", "1"))
#GAP_MAX             = int(os.getenv("GAP_MAX", "6"))
#DEFAULT_BASE_KW     = float(os.getenv("DEFAULT_BASE_KW", "6000"))    # ≈100 kWh/min at 60s

# =========================
# Simulation parameters for Executive-friendly (calm with occasional drama)
# =========================
# sampling
#INTERVAL_SEC=5
# baseline (keep values readable; ~20 kWh per 5s tick)
#DEFAULT_BASE_KW=12000
# correct for 12 ticks/min (original / 12)
#FAULT_RATE_PER_HR=0.03     # was 0.35 → 0.35/12 ≈ 0.029
#SPIKE_RATE_PER_HR=0.021    # was 0.25 → 0.25/12 ≈ 0.021
#GAP_RATE_PER_HR=0.017      # was 0.20 → 0.20/12 ≈ 0.017
# durations (seconds) – keep about the same
#FAULT_DUR_MIN=90
#FAULT_DUR_MAX=240
#SPIKE_DUR_MIN=30
#SPIKE_DUR_MAX=90
# gaps (in ticks now; 5s per tick) → 1–3 minutes
#GAP_MIN=12
#GAP_MAX=36
# feel free to leave the seed; change it to vary the run
#SIM_SEED=42

# =========================
# Simulation parameters Lively demo floor (more visible motion + more frequent incidents)
# =========================
# sampling
INTERVAL_SEC=5
# baseline (keep values readable; ~20 kWh per 5s tick)
DEFAULT_BASE_KW=15000
# correct for 12 ticks/min (original / 12)
SPIKE_RATE_PER_HR=2.0
FAULT_RATE_PER_HR=1.0
GAP_RATE_PER_HR=0.35
# durations (seconds) – keep about the same
SPIKE_DUR_MIN=10
SPIKE_DUR_MAX=20
FAULT_DUR_MIN=45
FAULT_DUR_MAX=90
# gaps (in ticks now; 5s per tick) → 1–3 minutes
GAP_MIN=6
GAP_MAX=18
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

# =========================
# Mechanics (no IoT changes)
# =========================
_rng = random.Random(SIM_SEED)

class Fault:
    __slots__ = ("kind", "end_at", "kw", "phase")
    def __init__(self, kind: str, end_at: datetime, **kw):
        self.kind  = kind               # "spike" | "cavitation"
        self.end_at= end_at
        self.kw    = kw                 # spike: peak; cavitation: amplitude, period
        self.phase = 0.0

class MeterState:
    __slots__ = ("meterId","assetType","padId","base_kw","load_factor","fault","gap_left")
    def __init__(self, cfg: Dict):
        self.meterId     = cfg["meterId"]
        self.assetType   = cfg.get("assetType","unknown")
        self.padId       = cfg.get("padId","pad-1")
        self.base_kw     = float(cfg.get("base_kw", DEFAULT_BASE_KW))
        self.load_factor = 1.0
        self.fault: Optional[Fault] = None
        self.gap_left    = 0

def poisson_minute(rate_per_hr: float) -> bool:
    return rate_per_hr > 0 and (_rng.random() < (rate_per_hr / 60.0))

def diurnal_factor(ts_utc: datetime) -> float:
    h = ts_utc.hour + ts_utc.minute / 60.0
    # gentle two-hump daily pattern centered on ops hours
    return 1.0 + 0.08*math.sin((h-10.5)*math.pi/12.0) + 0.04*math.sin((h-18.5)*math.pi/6.0)

def noise(scale=0.03) -> float:
    return 1.0 + _rng.uniform(-scale, scale)

def new_fault(kind: str, now_utc: datetime) -> Fault:
    if kind == "spike":
        dur  = _rng.randint(SPIKE_DUR_MIN, SPIKE_DUR_MAX)
        peak = _rng.uniform(400.0, 700.0)   # kWh at that tick (matches your 512–520 visuals)
        return Fault("spike", now_utc + timedelta(seconds=dur), peak=peak)
    else:
        dur = _rng.randint(FAULT_DUR_MIN, FAULT_DUR_MAX)
        amp = _rng.uniform(0.25, 0.45)      # ±25–45%
        per = _rng.uniform(25.0, 45.0)      # seconds/osc
        return Fault("cavitation", now_utc + timedelta(seconds=dur), amplitude=amp, period=per)

def maybe_schedule_incident(st: MeterState, now_utc: datetime):
    if st.fault is None and poisson_minute(FAULT_RATE_PER_HR + SPIKE_RATE_PER_HR):
        if _rng.random() < (FAULT_RATE_PER_HR / max(1e-9, FAULT_RATE_PER_HR + SPIKE_RATE_PER_HR)):
            st.fault = new_fault("cavitation", now_utc)
        else:
            st.fault = new_fault("spike", now_utc)
    if st.gap_left <= 0 and poisson_minute(GAP_RATE_PER_HR):
        st.gap_left = _rng.randint(GAP_MIN, GAP_MAX)

def apply_faults_and_gaps(st: MeterState, ts_utc: datetime, base_kwh: float) -> Tuple[float,bool,List[str]]:
    """Return (effective_kwh, is_gap, flags[]) — skip send when is_gap=True."""
    if st.gap_left > 0:
        st.gap_left -= 1
        return 0.0, True, ["missing:simulated_gap"]

    v = base_kwh
    flags: List[str] = []
    f = st.fault
    if f is not None:
        if ts_utc >= f.end_at:
            st.fault = None
        else:
            if f.kind == "spike":
                v = float(f.kw["peak"])
                flags.append("anomaly:spike")
            else:
                per = max(1.0, float(f.kw["period"]))
                f.phase = (f.phase + (2.0*math.pi*(INTERVAL_SEC/per))) % (2.0*math.pi)
                amp = max(0.0, min(1.0, float(f.kw["amplitude"])))
                v = v * (1.0 + amp*math.sin(f.phase))
                flags.append("anomaly:cavitation")
    return max(0.0, v), False, flags

def synthesize_metrics(assetType: str, eff_kwh: float) -> Dict:
    """Add realistic O&G metrics (safe; UI ignores unknown keys)."""
    power_kw = eff_kwh * (3600.0 / INTERVAL_SEC)
    m = {
        "power_kW":        round(power_kw, 1),
        "motor_current_a": round(1.5 * power_kw, 1),
        "motor_temp_c":    round(55.0 + 0.01*power_kw + _rng.uniform(-2, 2), 1),
        "vibration_mm_s":  round(2.0 + 0.002*power_kw + _rng.uniform(-0.5, 0.5), 2),
        "bearing_temp_c":  round(50.0 + 0.008*power_kw + _rng.uniform(-1.5, 1.5), 1),
        "inlet_temp_c":    round(25.0 + _rng.uniform(-3, 3), 1),
        "outlet_temp_c":   round(30.0 + 0.003*power_kw + _rng.uniform(-2, 2), 1),
    }
    if assetType == "compressor":
        s = 4.5 + _rng.uniform(-0.4, 0.4)
        d = s + 8.0 + _rng.uniform(-0.6, 0.6)
        q = 200.0 + 0.05*power_kw + _rng.uniform(-20, 20)
    elif assetType in ("esp_pump", "rod_pump"):
        s = 1.6 + _rng.uniform(-0.2, 0.2)
        d = s + 10.0 + _rng.uniform(-1.0, 1.0)
        q = 120.0 + 0.04*power_kw + _rng.uniform(-15, 15)
    else:
        s = 2.2 + _rng.uniform(-0.3, 0.3)
        d = s + 3.0 + _rng.uniform(-0.4, 0.4)
        q = 80.0 + 0.02*power_kw + _rng.uniform(-10, 10)
    m.update({
        "suction_pressure_bar":   round(s, 2),
        "discharge_pressure_bar": round(d, 2),
        "flow_rate_m3h":          round(q, 1),
    })
    return m

# =========================
# Simulator (IoT intact)
# =========================
class Simulator:
    def __init__(self, meters: List[Dict]):
        self.client: Optional[IoTHubDeviceClient] = None
        self.states: Dict[str, MeterState] = {m["meterId"]: MeterState(m) for m in meters}
        self.meters = meters

    def connect(self):
        self.client = IoTHubDeviceClient.create_from_connection_string(IOTHUB_DEVICE_CONNECTION_STRING)
        self.client.on_message_received = self._c2d_handler  # optional steering, harmless if unused
        self.client.connect()
        print("[sim] connected to IoT Hub", flush=True)

    def disconnect(self):
        try:
            if self.client:
                self.client.disconnect()
        except Exception:
            pass
        self.client = None

    def send(self, payload: Dict):
        msg = Message(json.dumps(payload))
        msg.content_encoding = "utf-8"
        msg.content_type = "application/json"
        msg.custom_properties["meterId"] = payload.get("meterId","")
        msg.custom_properties["schema"]  = "meter_reading_v1"
        self.client.send_message(msg)

    # Optional: live C2D reduce_load (won’t be used in your auto demo, but compatible)
    def _c2d_handler(self, message):
        try:
            body = json.loads(message.data.decode("utf-8"))
        except Exception:
            return
        if body.get("action") == "reduce_load":
            mid = body.get("meterId")
            if mid in self.states:
                try:
                    val = float(body.get("value", 1.0))
                    self.states[mid].load_factor = max(0.0, min(1.1, val))
                    print(f"[c2d] reduce_load {mid} → {self.states[mid].load_factor}", flush=True)
                except Exception:
                    pass

    def tick(self, ts_utc: datetime):
        for m in self.meters:
            st = self.states[m["meterId"]]

            # gentle operator drift
            if _rng.random() < 0.02:
                st.load_factor = max(0.6, min(1.1, st.load_factor + _rng.uniform(-0.05, 0.05)))

            # schedule incidents
            maybe_schedule_incident(st, ts_utc)

            # baseline energy: (kW * sec) / 3600
            base_kwh = (st.base_kw * st.load_factor * diurnal_factor(ts_utc) * noise(0.03)) * (INTERVAL_SEC / 3600.0)
            eff_kwh, is_gap, flags = apply_faults_and_gaps(st, ts_utc, base_kwh)

            if is_gap:
                continue  # natural missing point: do not send anything

            payload = {
                "meterId":      m["meterId"],
                "assetType":    st.assetType,
                "padId":        st.padId,
                "timestamp":    ts_utc.isoformat().replace("+00:00", "Z"),
                "kilowattHour": round(eff_kwh, 3),
                **synthesize_metrics(st.assetType, eff_kwh),
            }
            if flags:
                payload["quality"] = {"flags": flags}

            self.send(payload)

    def run(self):
        print(f"[sim] start: interval={INTERVAL_SEC}s, assets={len(self.meters)}", flush=True)
        while True:
            try:
                if self.client is None:
                    self.connect()

                ts = datetime.now(timezone.utc)
                self.tick(ts)
                time.sleep(INTERVAL_SEC)

            except KeyboardInterrupt:
                print("\n[sim] stopped by user.", flush=True)
                break
            except Exception as e:
                print("[sim] loop/send error:", repr(e), file=sys.stderr)
                self.disconnect()
                time.sleep(1.0)


# =========================
# Entrypoint
# =========================
if __name__ == "__main__":
    sim = Simulator(METERS)
    sim.run()
