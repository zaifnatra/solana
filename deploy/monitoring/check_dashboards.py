"""Check the Grafana dashboards before sync_grafana_cloud.py uploads them.

Run from the repository root: python3 deploy/monitoring/check_dashboards.py
"""

import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent
DATASOURCE_UID = "${datasource}"


def check(path, seen_uids):
    errors = []
    try:
        dashboard = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        return [f"{path.name}: invalid JSON: {error}"]
    uid = dashboard.get("uid")
    if not uid or not dashboard.get("title"):
        errors.append(f"{path.name}: needs a uid and a title")
    elif uid in seen_uids:
        errors.append(f"{path.name}: uid {uid!r} is also used by {seen_uids[uid]}")
    else:
        seen_uids[uid] = path.name
    variables = dashboard.get("templating", {}).get("list", [])
    if not any(v.get("name") == "datasource" and v.get("type") == "datasource" for v in variables):
        errors.append(f"{path.name}: needs a 'datasource' variable of type datasource")
    panel_ids = set()
    for panel in dashboard.get("panels", []):
        name = f"{path.name} panel {panel.get('title')!r}"
        if panel.get("id") in panel_ids:
            errors.append(f"{name}: duplicate panel id {panel.get('id')}")
        panel_ids.add(panel.get("id"))
        if panel.get("datasource", {}).get("uid") != DATASOURCE_UID:
            errors.append(f"{name}: must use the data source variable {DATASOURCE_UID!r}")
        targets = panel.get("targets") or []
        if not targets or not all(t.get("expr", "").strip() for t in targets):
            errors.append(f"{name}: every panel needs at least one non-empty query")
        grid = panel.get("gridPos", {})
        if grid.get("x", 0) + grid.get("w", 0) > 24:
            errors.append(f"{name}: wider than the 24-column grid")
    if not panel_ids:
        errors.append(f"{path.name}: has no panels")
    return errors


def main():
    seen = {}
    errors = []
    paths = sorted((ROOT / "grafana" / "dashboards").glob("*.json"))
    for path in paths:
        errors.extend(check(path, seen))
    for error in errors:
        print(error, file=sys.stderr)
    print(f"Checked {len(paths)} dashboards")
    return 1 if errors or not paths else 0


if __name__ == "__main__":
    sys.exit(main())
