# Thin, self-verifying CTWA ad-referral patch layered over the pinned official OpenWA image.
# Keeps the upstream entrypoint, runtime, and user untouched while adding message.adReferral passthrough.
# Build from the repository root:
#   docker build -f deploy/openwa-ctwa/Dockerfile -t wa-scrm-openwa:0.36.0-ctwa .
ARG BASE_IMAGE=ghcr.io/rmyndharis/openwa:0.36.0@sha256:95e432943dfcbcfe3bf70cee5089ae49f7db6e98bd0fc01c4818331690eaef7d
FROM ${BASE_IMAGE}
COPY deploy/openwa-ctwa/patch-openwa-ctwa.cjs /tmp/patch-openwa-ctwa.cjs
RUN node /tmp/patch-openwa-ctwa.cjs && rm -f /tmp/patch-openwa-ctwa.cjs
LABEL wa-scrm.openwa.base="0.36.0" \
      wa-scrm.openwa.patch="ctwa-referral-v4"
