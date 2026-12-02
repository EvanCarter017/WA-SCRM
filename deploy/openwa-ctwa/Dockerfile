# Thin, self-verifying CTWA ad-referral patch layered over the pinned official OpenWA image.
# Keeps the upstream entrypoint, runtime, and user untouched while adding message.adReferral passthrough.
# Build from the repository root:
#   docker build -f deploy/openwa-ctwa/Dockerfile -t wa-scrm-openwa:0.33.0-ctwa .
ARG BASE_IMAGE=ghcr.io/rmyndharis/openwa:0.33.0@sha256:817b2ae9d6f8db9e5abeb7b87b55a0041da52369969f58c9d88dd99134dff8bb
FROM ${BASE_IMAGE}
COPY deploy/openwa-ctwa/patch-openwa-ctwa.cjs /tmp/patch-openwa-ctwa.cjs
RUN node /tmp/patch-openwa-ctwa.cjs && rm -f /tmp/patch-openwa-ctwa.cjs
LABEL wa-scrm.openwa.base="0.33.0" \
      wa-scrm.openwa.patch="ctwa-referral-v2"
