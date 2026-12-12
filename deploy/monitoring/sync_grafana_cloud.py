"""Upload MTL Minted's alert rules, Alertmanager routing and dashboards to Grafana Cloud.

Run from the repository root on a machine with Docker, with credentials in the
environment (never in the repository or on the command line):

    python3 deploy/monitoring/sync_grafana_cloud.py

CI runs `--render-only DIR`, which needs no credentials or network: it writes the
namespaced rule file and an Alertmanager config rendered from whatever is set.
See README.md in this directory for the variables.
"""

import argparse
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
RULES = ROOT / "prometheus" / "rules" / "mtl.yml"
TEMPLATE = ROOT / "alertmanager" / "alertmanager.yml.tmpl"
DASHBOARDS = ROOT / "grafana" / "dashboards"
MIMIRTOOL_IMAGE = "grafana/mimirtool:2.16.0"
NAMESPACE = "mtl"
FOLDER_UID = "mtl"
FOLDER_TITLE = "MTL Minted"
PLACEHOLDER = re.compile(r"\$\{([A-Z0-9_]+)\}")
UPLOAD_VARIABLES = (
    "MIMIR_ADDRESS",
    "MIMIR_TENANT_ID",
    "MIMIR_ALERTMANAGER_ADDRESS",
    "MIMIR_ALERTMANAGER_TENANT_ID",
    "MIMIR_API_KEY",
    "GRAFANA_URL",
    "GRAFANA_SA_TOKEN",
)


class ConfigError(Exception):
    """A missing or unusable setting; the message never contains a secret value."""


def render_alertmanager(template, env):
    """Fill every placeholder with the variable's value as a quoted YAML string."""
    names = sorted(set(PLACEHOLDER.findall(template)))
    missing = [name for name in names if not env.get(name)]
    if missing:
        raise ConfigError("Set " + ", ".join(missing))
    for name in names:
        if "\n" in env[name] or "\r" in env[name]:
            raise ConfigError(f"{name} must be a single line")
    # A JSON string is a valid double-quoted YAML scalar, so any character is safe.
    return PLACEHOLDER.sub(lambda match: json.dumps(env[match.group(1)]), template)


def namespaced_rules(rules_text):
    """mimirtool expects a `namespace:` key next to the Prometheus `groups:`."""
    return f"namespace: {NAMESPACE}\n{rules_text}"


def write_private(path, text):
    path.write_text(text, encoding="utf-8")
    path.chmod(0o600)


def mimirtool(args, workdir, address, tenant):
    env = dict(os.environ, MIMIR_ADDRESS=address, MIMIR_TENANT_ID=tenant)
    command = ["docker", "run", "--rm", "-v", f"{workdir}:/work:ro"]
    if hasattr(os, "getuid"):
        # Same user as the private temporary directory, so the container can read it.
        command += ["--user", f"{os.getuid()}:{os.getgid()}"]
    # Pass credentials by name so their values never appear in the process list.
    for name in ("MIMIR_ADDRESS", "MIMIR_TENANT_ID", "MIMIR_API_KEY"):
        command += ["-e", name]
    subprocess.run(command + [MIMIRTOOL_IMAGE, *args], env=env, check=True)


def grafana(method, url, token, path, body):
    request = urllib.request.Request(
        url.rstrip("/") + path,
        data=json.dumps(body).encode(),
        method=method,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def upload_dashboards(url, token):
    try:
        grafana("POST", url, token, "/api/folders", {"uid": FOLDER_UID, "title": FOLDER_TITLE})
    except urllib.error.HTTPError as error:
        if error.code not in (409, 412):  # the folder already exists
            raise
    paths = sorted(DASHBOARDS.glob("*.json"))
    for path in paths:
        dashboard = json.loads(path.read_text(encoding="utf-8"))
        dashboard["id"] = None
        grafana(
            "POST",
            url,
            token,
            "/api/dashboards/db",
            {
                "dashboard": dashboard,
                "folderUid": FOLDER_UID,
                "overwrite": True,
                "message": "Synced from deploy/monitoring",
            },
        )
        print(f"Uploaded dashboard {dashboard['title']!r}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--render-only",
        metavar="DIR",
        help="write the namespaced rules and rendered Alertmanager config to DIR and stop",
    )
    args = parser.parse_args(argv)
    try:
        rules = namespaced_rules(RULES.read_text(encoding="utf-8"))
        routing = render_alertmanager(TEMPLATE.read_text(encoding="utf-8"), os.environ)
        if args.render_only:
            out = pathlib.Path(args.render_only)
            out.mkdir(parents=True, exist_ok=True)
            write_private(out / "rules.yml", rules)
            write_private(out / "alertmanager.yml", routing)
            print(f"Rendered rules and Alertmanager config into {out}")
            return 0
        missing = [name for name in UPLOAD_VARIABLES if not os.environ.get(name)]
        if missing:
            raise ConfigError("Set " + ", ".join(missing))
        if not os.environ["GRAFANA_URL"].startswith("https://"):
            raise ConfigError("GRAFANA_URL must start with https://")
    except ConfigError as error:
        print(f"sync_grafana_cloud: {error}", file=sys.stderr)
        return 2

    with tempfile.TemporaryDirectory(prefix="mtl-grafana-cloud-") as workdir:
        work = pathlib.Path(workdir)
        write_private(work / "rules.yml", rules)
        write_private(work / "alertmanager.yml", routing)
        mimirtool(
            ["rules", "sync", "--rule-files=/work/rules.yml"],
            workdir,
            os.environ["MIMIR_ADDRESS"],
            os.environ["MIMIR_TENANT_ID"],
        )
        print(f"Synced alert rules into namespace {NAMESPACE!r}")
        mimirtool(
            ["alertmanager", "load", "/work/alertmanager.yml"],
            workdir,
            os.environ["MIMIR_ALERTMANAGER_ADDRESS"],
            os.environ["MIMIR_ALERTMANAGER_TENANT_ID"],
        )
        print("Loaded Alertmanager routing")
    upload_dashboards(os.environ["GRAFANA_URL"], os.environ["GRAFANA_SA_TOKEN"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
