#!/usr/bin/env bash
set -euo pipefail

# ---- inputs ----
RG="rg-energy-azure"
APP="smart-meter-sim"
ACR_NAME="rgenergyacr9358"                       # e.g., rgenergyacr9358.azurecr.io
IMAGE_NAME="smart-meter-sim"
TAG="$(date +%Y%m%d-%H%M%S)"                     # immutable tag
LOGIN_SERVER="$(az acr show -n "$ACR_NAME" --query loginServer -o tsv)"
IMAGE="${LOGIN_SERVER}/${IMAGE_NAME}:${TAG}"

echo "Building image in ACR: ${IMAGE}"

# ---- build & push in ACR (no local Docker) ----
az acr build \
  --registry "$ACR_NAME" \
  --image "$IMAGE" \
  .

# ---- update Container App to the new image (creates new revision) ----
az containerapp update \
  --resource-group "$RG" \
  --name "$APP" \
  --image "$IMAGE"

# (optional) Verify active revision uses the new tag
az containerapp revision list \
  --resource-group "$RG" \
  --name "$APP" \
  --query "[0].properties.template.containers[0].image" -o tsv
