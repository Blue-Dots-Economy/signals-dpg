#!/bin/sh
# One-shot for the exchange stack's aggregator-dpg (docker-compose.aggregator.yml).
# Idempotent; local only.
#   1. Creates the aggregator database in this stack's Postgres when absent.
#   2. Creates the aggregator realm in this stack's Keycloak when absent, from
#      aggregator-dpg's own realm.json, rendered by its own render-realm.sh
#      (kc.sh is stubbed so the script only renders).
#   3. Applies aggregator-dpg's post-import steps (user profile, portal gate).
set -eu

apk add --no-cache curl jq python3 postgresql-client >/dev/null

echo "[agg-init] database ${AGG_DB}"
psql -tAc "SELECT 1 FROM pg_database WHERE datname = '${AGG_DB}'" | grep -q 1 \
  || psql -c "CREATE DATABASE \"${AGG_DB}\""

echo "[agg-init] waiting for keycloak at ${KC_URL}"
i=0
until curl -fsS "${KC_URL}/realms/master" >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -gt 90 ] && { echo "keycloak not reachable" >&2; exit 1; }
  sleep 2
done

token() {
  curl -fsS -d client_id=admin-cli -d grant_type=password \
    -d "username=${KC_BOOTSTRAP_ADMIN_USERNAME}" -d "password=${KC_BOOTSTRAP_ADMIN_PASSWORD}" \
    "${KC_URL}/realms/master/protocol/openid-connect/token" | jq -r .access_token
}

code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(token)" \
  "${KC_URL}/admin/realms/${KEYCLOAK_REALM}")
if [ "$code" = 404 ]; then
  echo "[agg-init] creating realm ${KEYCLOAK_REALM}"
  mkdir -p /opt/keycloak/data /opt/keycloak/bin
  ln -sfn /kc/realms /opt/keycloak/data/import-template
  printf '#!/bin/sh\nexit 0\n' > /opt/keycloak/bin/kc.sh && chmod +x /opt/keycloak/bin/kc.sh
  sh /kc/render-realm.sh start-dev
  curl -fsS -X POST -H "Authorization: Bearer $(token)" -H 'Content-Type: application/json' \
    --data-binary @/opt/keycloak/data/import/realm.json "${KC_URL}/admin/realms"
else
  [ "$code" = 200 ] || { echo "unexpected status $code reading realm" >&2; exit 1; }
  echo "[agg-init] realm ${KEYCLOAK_REALM} exists"
fi

sh /kc/init/apply-user-profile.sh
python3 /kc/init/apply-portal-gate.py
echo "[agg-init] done"
