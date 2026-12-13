# Monitoring: Grafana Alloy and Grafana Cloud

Phase 1b of the [PostgreSQL and monitoring plan](../../docs/POSTGRES_MONITORING_PLAN.md),
on the free tiers chosen to keep the budget near $27/month. There is no monitoring
server:
- one **Grafana Alloy** container on the app Droplet collects metrics and sends them to
  the **Grafana Cloud free tier**;
- Grafana Cloud stores the metrics, evaluates the alert rules, routes alerts and hosts
  the dashboards;
- two free outside checks watch the watchers: **healthchecks.io** for the alert
  pipeline, and **UptimeRobot** for the public site.

Nothing here holds a secret or a personal value.

| What | How Alloy reaches it |
| --- | --- |
| Service metrics (`MTL_METRICS_BIND`, `mtl:9464`) | the internal `backend` network |
| Caddy metrics (`caddy:9180`, see `deploy/Caddyfile`) | the `proxy` network |
| Containers (cAdvisor, `cadvisor:8080`) | the internal `monitoring` network |
| Host CPU, memory, disk | the host's `/proc`, `/sys` and `/`, mounted read-only |
| Public `/readyz` and TLS expiry | Alloy's blackbox exporter, over the internet |

No port is published on the host. `mtl` keeps no internet egress; only Alloy joins
the `proxy` network to reach Grafana Cloud.

Files:
- `alloy/`: the agent configuration and the blackbox module. Allowlists keep only the
  series the rules and dashboards use, well under the free tier's series limit.
- `prometheus/`: alert rules (`rules/`) and `promtool` tests (`tests/`).
- `alertmanager/alertmanager.yml.tmpl`: alert routing, rendered with secrets at upload
  time only.
- `grafana/dashboards/`: MTL service, Hosts and containers, Edge and availability.
- `sync_grafana_cloud.py`: uploads rules, routing and dashboards; `check_dashboards.py`
  and `test_sync_grafana_cloud.py` run in CI.

CI's `monitoring` job runs:
- `promtool check rules` and `promtool test rules`;
- the sync script's tests, then `amtool check-config` on the rendered routing;
- the dashboard checker;
- the Alloy config: a format check, then a real start, which fails if any component
  is unhealthy;
- `docker compose config` on the override, and a check that every pinned image exists.

## Before you start (phase 0, [#42](https://github.com/zaifnatra/solana/issues/42))

The account owner creates these free accounts and records the non-secret details on #42:
- **Grafana Cloud** stack, with up to 3 users: the two maintainers and the plan owner.
- **Discord** webhook for the alerts channel.
- **healthchecks.io** check: period 5 minutes, grace 5 minutes.
- **UptimeRobot** HTTPS monitor on `https://MTL_DOMAIN/readyz`, every 5 minutes,
  emailing the same people.
- **SMTP relay** on a free tier (for example Brevo or Resend), for critical-alert email.

In Grafana Cloud, create:
- an access-policy token with only `metrics:write`, for the agent;
- an access-policy token with `rules:read`, `rules:write`, `alerts:read` and
  `alerts:write`, for the sync script;
- a service account with the Editor role, and a token for it, for dashboards.

The app must run an image that includes `MTL_METRICS_BIND` ([#52](https://github.com/zaifnatra/solana/pull/52)).

## App Droplet: start the agent

1. Add `GRAFANA_CLOUD_PROM_URL` and `GRAFANA_CLOUD_PROM_USER` to
   `deploy/production.env`. They're the remote-write URL and the numeric user from
   the stack's Prometheus details.
2. Save the `metrics:write` token as a root-only file. Paste it at the prompt, so it
   stays out of your shell history:

   ```sh
   sudo install -d -m 0700 /etc/mtl
   printf 'token: '; IFS= read -r token
   printf '%s' "$token" | sudo tee /etc/mtl/grafana_cloud_token > /dev/null; unset token
   sudo chmod 0444 /etc/mtl/grafana_cloud_token
   ```

   The directory is root-only. The file is world-readable so the container can read
   it through its bind mount.
3. Start production together with the agent:

   ```sh
   docker compose --env-file deploy/production.env \
     -f compose.production.yaml -f compose.monitoring-agents.yaml up -d --wait
   ```

   Always pass both files from now on, including for upgrades. Otherwise the agent
   stops, and `mtl` loses `MTL_METRICS_BIND`.
4. In Grafana Cloud's Explore, `up{host="app"}` should show the `mtl`, `caddy`,
   `cadvisor`, `node` and `blackbox-https` jobs within two minutes.

## Upload rules, routing and dashboards

Run this from a checkout of the merged commit, on any machine with Docker and
Python 3, after every change to `deploy/monitoring/`. Keep the values in a private
file outside the repository (`chmod 600`), and load it with `set -a; . FILE; set +a`.

| Variable | Value |
| --- | --- |
| `MIMIR_ADDRESS`, `MIMIR_TENANT_ID` | The stack's Prometheus URL (without `/api/prom/push`) and its numeric user |
| `MIMIR_ALERTMANAGER_ADDRESS`, `MIMIR_ALERTMANAGER_TENANT_ID` | The stack's Alertmanager URL and its numeric user |
| `MIMIR_API_KEY` | The rules and alerts access-policy token |
| `GRAFANA_URL`, `GRAFANA_SA_TOKEN` | `https://YOURSTACK.grafana.net` and the service account token |
| `CHAT_WEBHOOK_URL` | The Discord webhook URL |
| `SMTP_SMARTHOST`, `SMTP_USERNAME`, `SMTP_PASSWORD` | The SMTP relay (`host:587`) and its login |
| `ALERT_EMAIL_FROM`, `ALERT_EMAIL_TO` | Sender, and comma-separated recipients (maintainers and plan owner) |
| `HEARTBEAT_URL` | The healthchecks.io ping URL |

```sh
python3 deploy/monitoring/sync_grafana_cloud.py
```

The script:
- renders the routing into a private temporary directory and deletes it afterwards;
- passes credentials to `mimirtool` by name, so they don't appear on the command line;
- uploads the dashboards into the **MTL Minted** folder.

Dashboards are reviewed like code: change the JSON in a PR, then sync again.

**Using Slack instead of Discord:** in the template, replace each `discord_configs`
block with `slack_configs` (`api_url: ${CHAT_WEBHOOK_URL}`, `channel: '#mtl-alerts'`).

## Alert routing

| Severity | Goes to | Repeats |
| --- | --- | --- |
| `critical` | Chat and email | Every 4 hours until resolved |
| `warning` | Chat, grouped by alert name | Every 24 hours |
| `watchdog` | healthchecks.io only | Every minute; healthchecks.io emails if it stops |

UptimeRobot, DigitalOcean's alert policies and the billing alert email on their own,
independently of Grafana Cloud.

## Drill

Do this once after setup, and again after any routing change. Record the result on
[#55](https://github.com/zaifnatra/solana/issues/55). Don't fill the production disk:
the disk alerts are covered by the rule tests.

1. **Service down:** stop the service, using both Compose files:
   `docker compose ... stop mtl`.
   - Within about 5 minutes, `TargetDown` posts in chat.
   - `SiteDown` is critical and also emails.
   - UptimeRobot emails separately.
   - Start the service again; everything resolves.
2. **Agent down:** run `docker compose ... stop alloy`. After about 5 minutes,
   `AppMetricsMissing` is critical (chat and email). Start it again.
3. **Heartbeat:** in Grafana Cloud's Alertmanager, add a 20-minute silence for
   `alertname="Watchdog"`. healthchecks.io emails. Remove the silence.

## Runbook

### Site down

The public `/readyz` check has failed for 2 minutes.
1. Check `docker compose ... ps` on the app Droplet.
2. Check the logs of `caddy`, `gateway` and `mtl`.
3. If storage is the cause, follow [Backup and recovery](../../docs/DEPLOYMENT.md#backup-and-recovery).

### App metrics missing

Grafana Cloud has received no `mtl` metrics for 5 minutes.
- **Droplet unreachable:** check the DigitalOcean console. UptimeRobot will usually have
  emailed too.
- **Droplet up:** check `docker compose ... ps` and `logs alloy`. A rejected token
  shows as 401 errors in Alloy's logs.

### TLS certificate expiring

Caddy renews certificates by itself well before 14 days. If this fires, look at the
`caddy` logs for ACME errors (DNS, rate limits, port 80 blocked).

### Target down

Alloy can't scrape a target for 5 minutes.
1. Check the `job` label.
2. Usually the cause is a stopped container, or production started without
   `compose.monitoring-agents.yaml`.
3. Check `docker compose ... logs alloy`.

### High error rate

More than 2% of service requests returned 5xx for 10 minutes.
1. In the **MTL service** dashboard, find the route.
2. In the `mtl` logs, look for `database operation failed`.

### Slow orders

p95 latency on `/api/v1/orders` has been above 1 second for 10 minutes.
1. Compare with container CPU and memory.
2. Check admission rejections (`busy` means all 64 permits are in use).

### Container memory high

The `mtl` container has been above 90% of its 512 MB limit for 10 minutes. Check
whether usage keeps rising (a leak) or follows traffic. Restart it if it's close to
being killed, and open an issue.

### Disk filling or full

Check `df -h` and `docker system df`. Common causes:
- container logs (capped at 30 MB per container);
- old images: run `docker image prune` after confirming the rollback image is kept;
- backups.

Resize the Droplet's disk if the data is legitimate.

### Watchdog

This one isn't a problem: it always fires so that the heartbeat keeps arriving. If
healthchecks.io emails, the alert pipeline itself is broken. Check:
- that a silence or a sync didn't remove the heartbeat route;
- [Grafana Cloud's status page](https://status.grafana.com/).

## PostgreSQL recovery monitoring

The [database recovery override](../database/README.md) adds private PostgreSQL
and backup-job targets to Alloy. Targets remain empty unless that override sets
`MTL_POSTGRES_MONITORING_ENABLED=1`; existing SQLite deployments are unaffected.
Its alert rules ship in the same `mtl.yml` and are synced with the existing command.
Run the first dump and restore before activation, then test the database alerts and
job-metric failure alert. No exporter or backup-metric port is published on the host.
