#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/pins.env
source "${ROOT_DIR}/scripts/pins.env"

IMAGE_TAG="${ALLR_AGENT_IMAGE:-allr-agent:latest}"
BASE_TAG="${HERMES_BASE_IMAGE:-mjx-hermes-agent:${MJX_HERMES_REF:0:12}}"
MJX_DIR="${MJX_HERMES_DIR:-}"
SKIP_BASE="${SKIP_BASE_BUILD:-0}"

if [ "${SKIP_BASE}" != "1" ]; then
    if [ -n "${MJX_DIR}" ]; then
        echo "[allr-agent] Building base image ${BASE_TAG} from local ${MJX_DIR}..."
        docker build -t "${BASE_TAG}" "${MJX_DIR}"
    else
        echo "[allr-agent] Building base image ${BASE_TAG} from ${MJX_HERMES_REPO}#${MJX_HERMES_REF}..."
        docker build -t "${BASE_TAG}" "${MJX_HERMES_REPO}#${MJX_HERMES_REF}"
    fi
fi

echo "[allr-agent] Building ${IMAGE_TAG} on top of ${BASE_TAG} (OpenViking ${OPENVIKING_REF:0:12})..."
docker build \
    --build-arg "HERMES_BASE=${BASE_TAG}" \
    --build-arg "OPENVIKING_REPO=${OPENVIKING_REPO}" \
    --build-arg "OPENVIKING_REF=${OPENVIKING_REF}" \
    -t "${IMAGE_TAG}" \
    "${ROOT_DIR}"

echo "[allr-agent] Built ${IMAGE_TAG}"
