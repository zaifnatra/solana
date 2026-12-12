"""Run: python3 -m unittest discover -s deploy/monitoring -p 'test_*.py'"""

import json
import pathlib
import re
import tempfile
import unittest
import unittest.mock

import sync_grafana_cloud as sync

ROUTING_ENV = {
    "SMTP_SMARTHOST": "smtp.example.test:587",
    "SMTP_USERNAME": "alerts@example.test",
    "SMTP_PASSWORD": "p'a\"s|s&w\\o rd",
    "ALERT_EMAIL_FROM": "alerts@example.test",
    "ALERT_EMAIL_TO": "a@example.test, b@example.test",
    "CHAT_WEBHOOK_URL": "https://discord.example.test/api/webhooks/1/abc",
    "HEARTBEAT_URL": "https://hc-ping.example.test/uuid",
}


def scalar(rendered, key):
    """The first value of `key:` in the rendered YAML, decoded as a JSON string."""
    match = re.search(rf"^\s*(?:- )?{key}: (\".*\")$", rendered, re.M)
    return json.loads(match.group(1))


class RenderTest(unittest.TestCase):
    def setUp(self):
        self.template = sync.TEMPLATE.read_text(encoding="utf-8")

    def test_every_value_is_quoted_and_round_trips(self):
        rendered = sync.render_alertmanager(self.template, ROUTING_ENV)
        self.assertNotIn("${", rendered)
        self.assertEqual(scalar(rendered, "smtp_auth_password"), ROUTING_ENV["SMTP_PASSWORD"])
        self.assertEqual(scalar(rendered, "to"), ROUTING_ENV["ALERT_EMAIL_TO"])
        self.assertEqual(scalar(rendered, "webhook_url"), ROUTING_ENV["CHAT_WEBHOOK_URL"])
        self.assertEqual(scalar(rendered, "url"), ROUTING_ENV["HEARTBEAT_URL"])

    def test_missing_values_are_named_without_values(self):
        env = dict(ROUTING_ENV, SMTP_PASSWORD="", HEARTBEAT_URL="")
        with self.assertRaises(sync.ConfigError) as caught:
            sync.render_alertmanager(self.template, env)
        self.assertEqual(str(caught.exception), "Set HEARTBEAT_URL, SMTP_PASSWORD")

    def test_multiline_values_are_rejected_without_echoing_them(self):
        env = dict(ROUTING_ENV, SMTP_PASSWORD="secret\nroute: {}")
        with self.assertRaises(sync.ConfigError) as caught:
            sync.render_alertmanager(self.template, env)
        self.assertNotIn("secret", str(caught.exception))

    def test_template_has_only_known_placeholders(self):
        self.assertEqual(
            set(sync.PLACEHOLDER.findall(self.template)), set(ROUTING_ENV)
        )


class RulesTest(unittest.TestCase):
    def test_rules_get_a_namespace(self):
        text = sync.namespaced_rules(sync.RULES.read_text(encoding="utf-8"))
        self.assertTrue(text.startswith("namespace: mtl\n"))
        self.assertRegex(text, r"(?m)^groups:$")


class RenderOnlyTest(unittest.TestCase):
    def test_render_only_writes_private_files_without_upload_credentials(self):
        with tempfile.TemporaryDirectory() as out, unittest.mock.patch.dict(
            sync.os.environ, ROUTING_ENV, clear=True
        ):
            self.assertEqual(sync.main(["--render-only", out]), 0)
            names = sorted(p.name for p in pathlib.Path(out).iterdir())
            self.assertEqual(names, ["alertmanager.yml", "rules.yml"])

    def test_upload_requires_credentials(self):
        with unittest.mock.patch.dict(sync.os.environ, ROUTING_ENV, clear=True):
            self.assertEqual(sync.main([]), 2)


if __name__ == "__main__":
    unittest.main()
