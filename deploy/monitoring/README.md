# Monitoring: Prometheus, Alertmanager and Grafana

Phase 1b of the [PostgreSQL and monitoring plan](../../docs/POSTGRES_MONITORING_PLAN.md).
Prometheus, Alertmanager and Grafana run on a small **monitoring Droplet**. Exporters on
the **app Droplet** publish metrics only on its private (VPC) address. Nothing here holds
a secret or a personal value: those live on the Droplets, outside the repository.

| What | Where | Port | Reached by |
| --- | --- | --- | --- |
| Service metrics (`MTL_METRICS_BIND`), through `metrics-relay` | app | 9464 | Prometheus, over the VPC |
| node_exporter | app | 9100 | Prometheus, over the VPC |
| cAdvisor | app | 8081 | Prometheus, over the VPC |
| Caddy metrics | app | 9180 | Prometheus, over the VPC |
| Prometheus | monitoring | 9090 | SSH tunnel only (`127.0.0.1`) |
| Alertmanager | monitoring | 9093 | SSH tunnel only (`127.0.0.1`) |
| Grafana | monitoring | 3000 | SSH tunnel only (`127.0.0.1`) |
| Blackbox exporter, node_exporter | monitoring | none | the stack's own network |

Files:
- `compose.yaml`: the monitoring Droplet's stack.
- `prometheus/`: scrape config, alert rules (`rules/`), and rule tests (`tests/`).
- `alertmanager/`: the routing template, plus `render.sh`, which fills in four non-secret values at start.
- `grafana/`: the data source, dashboard provisioning, and three dashboards (service, hosts and containers, edge).
- `targets.example/`: scrape targets to copy and edit.
- `agents/metrics-relay.conf`: used by `compose.monitoring-agents.yaml` in the repository root.

CI (`monitoring` job) runs:
- `promtool check config`, and `promtool test rules` on the rule tests;
- the blackbox config check;
- `amtool check-config` on the rendered Alertmanager routing;
- the dashboard checker;
- `docker compose config` on both Compose files and `nginx -t` on the relay;
- a check that every pinned image exists.

## Before you start

Phase 0 ([#42](https://github.com/zaifnatra/solana/issues/42)) must be done: the
monitoring Droplet with an attached Volume, Cloud Firewall rules, the alerts chat channel,
and the external heartbeat check. The app must run an image that includes the
service metrics listener ([#52](https://github.com/zaifnatra/solana/pull/52)).
Otherwise the `mtl` target stays down.

## App Droplet

1. Add `MTL_PRIVATE_IP` (the app Droplet's VPC address) to `deploy/production.env`.
2. Start production together with the agents:

   ```sh
   docker compose --env-file deploy/production.env \
     -f compose.production.yaml -f compose.monitoring-agents.yaml up -d --wait
   ```

   Always pass both files from now on, including for upgrades. Otherwise the
   agents stop, and `mtl` loses `MTL_METRICS_BIND`.
3. Cloud Firewall: allow inbound 9464, 9100, 8081 and 9180 **only from the monitoring
   Droplet** (by tag). The public firewall stays 80/443 (+ SSH from operators).
4. From the monitoring Droplet, check:
   `curl -s http://APP_PRIVATE_IP:9464/metrics | head`. From anywhere else, the same
   request must fail.

`mtl` stays on the internal `backend` network with no internet egress; `metrics-relay`
is the only thing that publishes its metrics port, and serves nothing but `/metrics`.

## Monitoring Droplet

Install Docker Engine with the Compose plugin, mount the Volume at `/mnt/mtl_monitoring`,
and check out this repository at the commit you deploy.

```sh
# Data directories, owned by each image's user.
sudo install -d -o 65534 -g 65534 /mnt/mtl_monitoring/prometheus /mnt/mtl_monitoring/alertmanager
sudo install -d -o 472 -g 0 /mnt/mtl_monitoring/grafana

# Configuration outside the repository. Only root can list it; containers read the
# individual files through bind mounts.
sudo install -d -m 0700 /etc/mtl-monitoring /etc/mtl-monitoring/secrets
sudo install -d -m 0755 /etc/mtl-monitoring/targets
sudo cp deploy/monitoring/monitoring.env.example /etc/mtl-monitoring/monitoring.env
sudo cp deploy/monitoring/targets.example/*.yml /etc/mtl-monitoring/targets/
```

Edit `/etc/mtl-monitoring/monitoring.env` (SMTP relay, sender, recipients) and replace
`10.0.0.2` and `trade.example.com` in the target files. Then create one file per secret.
Paste each value at the prompt, so it doesn't end up in your shell history:

```sh
for name in chat_webhook_url smtp_password heartbeat_url grafana_admin_password; do
  printf '%s: ' "$name"; IFS= read -r value
  printf '%s' "$value" | sudo tee "/etc/mtl-monitoring/secrets/$name" > /dev/null
  sudo chmod 0444 "/etc/mtl-monitoring/secrets/$name"
done
```

| Secret | Value |
| --- | --- |
| `chat_webhook_url` | The alerts channel's Discord webhook URL |
| `smtp_password` | The SMTP relay password, for critical-alert email |
| `heartbeat_url` | The external heartbeat check's ping URL (for example healthchecks.io). Set the check's period to 5 minutes and grace to 5 minutes |
| `grafana_admin_password` | A long random password for the Grafana `admin` user |

Start the stack:

```sh
docker compose --env-file /etc/mtl-monitoring/monitoring.env -f deploy/monitoring/compose.yaml up -d
```

Open the UIs through a tunnel from your own machine:

```sh
ssh -N -L 3000:127.0.0.1:3000 -L 9090:127.0.0.1:9090 -L 9093:127.0.0.1:9093 USER@MONITORING_DROPLET
```

Then Grafana is at `http://localhost:3000`, under the **MTL Minted** folder;
Prometheus targets are at `http://localhost:9090/targets`.

**Using Slack instead of Discord:** replace each `discord_configs` block in
`alertmanager/alertmanager.yml.tmpl` with `slack_configs`, using
`api_url_file: /run/secrets/chat_webhook_url` and `channel: '#mtl-alerts'`.

### Changing configuration

- **Target files** in `/etc/mtl-monitoring/targets/` reload by themselves.
- **Rules or scrape config:** pull the new commit, then run `docker compose ... kill -s SIGHUP prometheus`.
- **Alertmanager routing or secrets:** run `docker compose ... restart alertmanager`.
- **Grafana dashboards** are read-only in the UI. Change the JSON in `grafana/dashboards/`, in a PR.

## Alert routing

| Severity | Goes to | Repeats |
| --- | --- | --- |
| `critical` | Chat channel and email | Every 4 hours until resolved |
| `warning` | Chat channel, grouped by alert name | Every 24 hours |
| `watchdog` | External heartbeat check only | Every minute; the check emails if it stops |

DigitalOcean's own alert policies (Droplet CPU, memory and disk) and the billing alert
are set in the control panel in phase 0. They still work when this Droplet is down.

## Drill

Do this once after setup, and again after any routing change. Record the result on
[#44](https://github.com/zaifnatra/solana/issues/44).

1. **Warning:** stop the service, using both Compose files:
   `docker compose ... stop mtl`.
   - After 5 minutes, `TargetDown` for `mtl` posts in chat.
   - After 2 minutes, `SiteDown` is critical and also emails.
   - Start the service again; both resolve.
2. **Disk:** on the monitoring Droplet, fill a test file until the root filesystem is
   over 90%, for example
   `fallocate -l NNG /var/tmp/fill` (compute the size from `df -h /`).
   - After 15 minutes, expect `DiskFilling` only if usage is between 80% and 90%.
   - Over 90%, expect `DiskFull` (critical) after 5 minutes.
   - Delete the file afterwards.
3. **Heartbeat:** stop Alertmanager for longer than the check's period plus grace
   (`docker compose ... stop alertmanager`). The heartbeat service emails. Start it again.

## Runbook

### Site down

The public `/readyz` check has failed for 2 minutes.
1. Check `docker compose ... ps` on the app Droplet.
2. Check `curl -s http://127.0.0.1:8080/readyz` from inside the gateway container.
3. Check the logs of `caddy`, `gateway` and `mtl`.
4. If storage is the cause, follow [Backup and recovery](../../docs/DEPLOYMENT.md#backup-and-recovery).

### TLS certificate expiring

Caddy renews certificates by itself well before 14 days. If this fires, look at the
`caddy` logs for ACME errors (DNS, rate limits, port 80 blocked).

### Target down

Prometheus can't scrape a target for 5 minutes.
1. Check the target's error at `/targets`.
2. Usually the cause is a stopped container, or an app started without `compose.monitoring-agents.yaml`.
3. Otherwise check the firewall, or a changed private IP in a target file.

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

Grow the Volume if the data is legitimate.

### Watchdog

This one isn't a problem: it always fires so that the heartbeat keeps arriving. If the
heartbeat service emails, the monitoring Droplet, Prometheus or Alertmanager is down.
