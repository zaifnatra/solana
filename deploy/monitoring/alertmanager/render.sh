#!/bin/sh
# Render alertmanager.yml from the template, then start Alertmanager.
# Only these four non-secret values come from the environment; secrets are files.
# RENDER_ONLY=1 renders to /tmp/alertmanager.yml and exits (used by CI).
set -eu

: "${SMTP_SMARTHOST:?Set SMTP_SMARTHOST (host:port)}"
: "${SMTP_USERNAME:?Set SMTP_USERNAME}"
: "${ALERT_EMAIL_FROM:?Set ALERT_EMAIL_FROM}"
: "${ALERT_EMAIL_TO:?Set ALERT_EMAIL_TO (comma-separated)}"

for value in "$SMTP_SMARTHOST" "$SMTP_USERNAME" "$ALERT_EMAIL_FROM" "$ALERT_EMAIL_TO"; do
  case "$value" in
    *"'"* | *"|"* | *"\\"* | *"&"*)
      echo "render.sh: values must not contain ' | \\ or &" >&2
      exit 1
      ;;
  esac
done

sed \
  -e "s|\${SMTP_SMARTHOST}|$SMTP_SMARTHOST|g" \
  -e "s|\${SMTP_USERNAME}|$SMTP_USERNAME|g" \
  -e "s|\${ALERT_EMAIL_FROM}|$ALERT_EMAIL_FROM|g" \
  -e "s|\${ALERT_EMAIL_TO}|$ALERT_EMAIL_TO|g" \
  /etc/alertmanager/alertmanager.yml.tmpl > /tmp/alertmanager.yml

if [ "${RENDER_ONLY:-}" = 1 ]; then
  exit 0
fi
exec /bin/alertmanager \
  --config.file=/tmp/alertmanager.yml \
  --storage.path=/alertmanager \
  "$@"
