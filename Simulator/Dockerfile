FROM python:3.11-slim

# OS deps
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates tzdata && rm -rf /var/lib/apt/lists/*

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy the simulator
COPY smart_meter_simulator.py ./

# Defaults (override at deploy)
ENV INTERVAL_SECONDS=5 ASSETS=5

CMD ["python", "-u", "smart_meter_simulator.py"]
