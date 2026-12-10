#!/usr/bin/env bash
# Brings a machine's platform to the version of this checkout — the first time as well: builds the image of the
# servers, renews the three containers that are always there (the gateway also when only its configuration
# changed), fetches the image of OpenWA when the machine does not have it, and gives the server of every
# sub-site the new image. A sub-site's OpenWA is left alone, so no WhatsApp connection is interrupted.
# Run from anywhere, as a user that may use Docker:
#   bash deploy/upgrade.sh <the machine's settings file>
set -euo pipefail
SETTINGS=$(realpath "${1:?usage: bash deploy/upgrade.sh <settings file>}")
cd "$(dirname "$0")/.."
COMPOSE=(docker compose -f deploy/compose.yml --env-file "$SETTINGS")
IMAGE=$(sed -n 's/^WA_SCRM_SERVER_IMAGE=//p' "$SETTINGS" | tr -d '\r' | sed 's/^["'\'']//;s/["'\'']$//')
IMAGE=${IMAGE:-wa-scrm-server:current}
# The gateway's configuration is tried before anything is changed: one with an error stops the upgrade here.
GATEWAY_IMAGE=$(sed -n 's/^    image: \(nginx:[^ ]*\)$/\1/p' deploy/compose.yml)
docker run --rm --entrypoint nginx -v "$PWD/deploy/gateway.conf:/etc/nginx/nginx.conf:ro" "$GATEWAY_IMAGE" -t -q || { echo "deploy/gateway.conf has an error: nothing was changed" >&2; exit 1; }
echo "building $IMAGE"
docker build -q -f deploy/Dockerfile -t "$IMAGE" . > /dev/null
"${COMPOSE[@]}" up -d
# The gateway reads its configuration when it starts: a container that still has an older one is made anew, and
# one whose file was changed in place is told to read it again.
if ! docker exec wa-scrm-gateway cat /etc/nginx/nginx.conf | cmp -s - deploy/gateway.conf; then
  echo "the gateway gets its new configuration"
  "${COMPOSE[@]}" up -d --force-recreate gateway
else
  docker exec wa-scrm-gateway nginx -s reload || { echo "the gateway could NOT read its configuration again" >&2; exit 1; }
fi
healthy() { [ "$(docker inspect -f '{{.State.Health.Status}}' wa-scrm-provisioner 2> /dev/null)" = healthy ]; }
for i in $(seq 1 60); do
  healthy && break
  sleep 2
done
# Nothing of a sub-site is touched unless the provisioner is there to put it right again.
healthy || { echo "the provisioner is not healthy: the sub-sites are left as they are" >&2; exit 1; }
# The provisioner makes containers, it fetches no image: build the thin CTWA-patched OpenWA image when configured,
# or pull the upstream image when it is missing.
OPENWA=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' wa-scrm-provisioner | sed -n 's/^WA_SCRM_OPENWA_IMAGE=//p')
if [[ "$OPENWA" == wa-scrm-openwa:* ]]; then
  echo "building $OPENWA"
  docker build -q -f deploy/openwa-ctwa/Dockerfile -t "$OPENWA" . > /dev/null
else
  docker image inspect "$OPENWA" > /dev/null 2>&1 || { echo "fetching $OPENWA"; docker pull -q "$OPENWA" > /dev/null; }
fi
# Optional explicit OpenWA rollout: pass --renew-openwa [site] [slot] to recreate running OpenWA container(s) onto the
# new patched image while keeping their named Docker volumes (WhatsApp auth sessions stay signed in, zero QR re-scan).
RENEW_OPENWA="${2:-}"
RENEW_SITE="${3:-}"
RENEW_SLOT="${4:-}"
# The sub-sites, each known by its OpenWA container(s) (primary slot 1 + optional extra slots s2..s8).
# Deduplicate by wa-scrm.site so multi-OpenWA sub-sites have their server renewed ONCE, and leave ALL OpenWA containers
# untouched unless --renew-openwa is explicitly passed.
answers() { [ "$(docker container inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "wa-scrm-site-$1" 2> /dev/null)" = healthy ]; }
LEFT=0
while read -r SITE STATE; do
  [[ "$SITE" =~ ^[a-z0-9][a-z0-9-]{0,39}$ ]] || continue
  WANT_OPENWA_RENEW=0
  if [ "$RENEW_OPENWA" = "--renew-openwa" ]; then
    if [ -n "$RENEW_SITE" ] && [ "$SITE" != "$RENEW_SITE" ]; then
      continue
    fi
    WANT_OPENWA_RENEW=1
  fi
  if [ "$STATE" = running ] || [ "$STATE" = restarting ]; then
    if ! docker container inspect -f '{{.State.Running}}' "wa-scrm-openwa-$SITE" 2> /dev/null | grep -q true; then
      echo "sub-site $SITE: its primary OpenWA is no longer running; skipping site renewal" >&2
      LEFT=1
      continue
    fi
  fi
  docker stop -t 10 "wa-scrm-site-$SITE" > /dev/null 2>&1 || true
  docker rm -f "wa-scrm-site-$SITE" > /dev/null 2>&1 || true
  # A server that could not be taken away would be started again as it is, with the old image.
  if docker container inspect "wa-scrm-site-$SITE" > /dev/null 2>&1; then echo "sub-site $SITE: its old server could NOT be removed" >&2; LEFT=1; continue; fi
  if [ "$WANT_OPENWA_RENEW" = 1 ]; then
    OPENWA_TARGETS=()
    if [ -n "$RENEW_SLOT" ]; then
      if [ "$RENEW_SLOT" = "1" ]; then
        OPENWA_TARGETS=("wa-scrm-openwa-$SITE")
      else
        OPENWA_TARGETS=("wa-scrm-openwa-$SITE-$RENEW_SLOT")
      fi
    else
      while IFS= read -r CTR; do
        [ -n "$CTR" ] && OPENWA_TARGETS+=("$CTR")
      done < <(docker ps -a --filter "label=wa-scrm.site=$SITE" --filter "label=wa-scrm.part=openwa" --format '{{.Names}}' | sort)
    fi
    RENEW_ERR=0
    for OPENWA_CTR in "${OPENWA_TARGETS[@]}"; do
      echo "renewing openwa $OPENWA_CTR -> $OPENWA"
      docker stop -t 15 "$OPENWA_CTR" > /dev/null 2>&1 || true
      docker rm -f "$OPENWA_CTR" > /dev/null 2>&1 || true
      if docker container inspect "$OPENWA_CTR" > /dev/null 2>&1; then
        echo "sub-site $SITE: old OpenWA $OPENWA_CTR could NOT be removed" >&2
        RENEW_ERR=1
      fi
    done
    if [ "$RENEW_ERR" = 1 ]; then LEFT=1; continue; fi
  fi
  if [ "$STATE" != running ] && [ "$STATE" != restarting ]; then
    echo "sub-site $SITE is stopped; it gets the new image when it is started"
    continue
  fi
  docker exec -e SITE="$SITE" wa-scrm-master node -e "const secret=require('fs').readFileSync('/run/wa-scrm/provisioner.secret','utf8').trim();fetch('http://wa-scrm-provisioner:8090/sites/'+process.env.SITE+'/start',{method:'POST',headers:{Authorization:'Bearer '+secret}}).then(r=>{if(r.status!==202)console.error('sub-site',process.env.SITE,'was NOT started: the provisioner answered',r.status);process.exit(r.status===202?0:1)},()=>{console.error('sub-site',process.env.SITE,'was NOT started: the provisioner did not answer');process.exit(1)})" < /dev/null || { LEFT=1; continue; }
  WAIT_LOOPS=90
  [ "$WANT_OPENWA_RENEW" = 1 ] && WAIT_LOOPS=130
  for i in $(seq 1 "$WAIT_LOOPS"); do
    answers "$SITE" && break
    sleep 2
  done
  if answers "$SITE"; then echo "sub-site $SITE renewed"; else echo "sub-site $SITE: its new server does NOT answer" >&2; LEFT=1; fi
done < <(docker ps -a --filter label=wa-scrm.part=openwa --format '{{.Label "wa-scrm.site"}} {{.State}}' | awk '
  {
    site = $1; st = $2;
    if (!(site in agg)) agg[site] = st;
    if (st == "running" || st == "restarting") agg[site] = st;
  }
  END { for (s in agg) print s, agg[s]; }
' | sort)
[ "$LEFT" = 0 ] || { echo "not every sub-site was started again: see above, then run this script once more" >&2; exit 1; }
# Post-deploy verification: confirm image parity across master/provisioner/sub-sites and sub-site DB invariants (<1s).
TARGET_IMG_ID=$(docker image inspect -f '{{.Id}}' "$IMAGE")
SKEW=0
for CTR in wa-scrm-master wa-scrm-provisioner $(docker ps --filter name='^wa-scrm-site-' --format '{{.Names}}'); do
  CTR_IMG_ID=$(docker container inspect -f '{{.Image}}' "$CTR" 2> /dev/null || true)
  if [ "$CTR_IMG_ID" != "$TARGET_IMG_ID" ]; then
    echo "image mismatch: $CTR is not on $IMAGE" >&2
    SKEW=1
  fi
done
[ "$SKEW" = 0 ] || { echo "post-deploy image parity check failed" >&2; exit 1; }
docker exec wa-scrm-master node work/wa-replica/health-audit.cjs /data || { echo "post-deploy health audit failed" >&2; exit 1; }
echo "done"
