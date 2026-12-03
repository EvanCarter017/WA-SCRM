# Thin, self-verifying CTWA ad-referral patch layered over the pinned official OpenWA image.
# Keeps the upstream entrypoint, runtime, and user untouched while adding message.adReferral passthrough.
# Build from the repository root:
#   docker build -f deploy/openwa-ctwa/Dockerfile -t wa-scrm-openwa:0.35.0-ctwa .
ARG BASE_IMAGE=ghcr.io/rmyndharis/openwa:0.35.0@sha256:9fd6fa75f4ab615ad7860416918bb2a7fc1449c2306154cefa229528b637346e
FROM ${BASE_IMAGE}
COPY deploy/openwa-ctwa/patch-openwa-ctwa.cjs /tmp/patch-openwa-ctwa.cjs
RUN node /tmp/patch-openwa-ctwa.cjs && rm -f /tmp/patch-openwa-ctwa.cjs
LABEL wa-scrm.openwa.base="0.35.0" \
      wa-scrm.openwa.patch="ctwa-referral-v3"
