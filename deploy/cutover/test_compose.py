"""Render overlays with fake configuration; never starts an app or database."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


@unittest.skipUnless(shutil.which('docker'), 'Docker Compose unavailable; CI validates overlays')
class ComposeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.ca = Path(self.temp.name) / 'ca.crt'
        self.ca.write_text('FAKE CONFIG-RENDER CA; NEVER CONNECT\n')
        self.env = {key: value for key, value in os.environ.items()
                    if not key.startswith(('MTL_', 'COMPOSE_'))}
        self.env.update(MTL_IMAGE='ghcr.io/mtl/service@sha256:' + 'b' * 64,
                        MTL_DOMAIN='example.test', ACME_EMAIL='test@example.test',
                        MTL_DATABASE_URL='postgresql://test:fake@private.example.test:25060/mtl?sslmode=require',
                        MTL_DATABASE_CA_HOST_FILE=str(self.ca), MTL_DATABASE_POOL_SIZE='8')

    def render(self, *overlays, env=None):
        args = ['docker', 'compose', '--env-file', '/dev/null', '-f', 'compose.production.yaml']
        for overlay in overlays:
            args.extend(['-f', overlay])
        return subprocess.run(args + ['config', '--format', 'json'], cwd=ROOT,
                              env=env or self.env, capture_output=True, text=True, check=False)

    def test_postgres_detaches_sqlite_and_keeps_metrics_private(self):
        result = self.render('compose.postgres.yaml')
        self.assertEqual(0, result.returncode, result.stderr)
        config = json.loads(result.stdout)
        mtl = config['services']['mtl']
        self.assertEqual({'/run/mtl/database-ca.crt', '/run/mtl/start-postgres.sh'},
                         {mount['target'] for mount in mtl['volumes']})
        self.assertEqual(['/bin/sh', '/run/mtl/start-postgres.sh'], mtl['entrypoint'])
        self.assertTrue(mtl['volumes'][0]['read_only'])
        self.assertFalse(mtl['volumes'][0].get('bind', {}).get('create_host_path', False))
        # Compose omits unused volumes from normalized output; the base
        # configuration still declares the retained volume (checked below).
        self.assertEqual({'backend', 'database'}, set(mtl['networks']))
        self.assertTrue(config['networks']['backend']['internal'])
        self.assertFalse(config['networks']['database'].get('internal', False))
        self.assertFalse(config['networks']['database']['enable_ipv6'])
        self.assertEqual('172.30.252.10', mtl['networks']['database']['ipv4_address'])
        self.assertFalse(mtl.get('ports'))
        self.assertEqual('0', mtl['environment']['MTL_ALLOW_INSECURE_LOCAL_DB'])
        self.assertEqual('0.0.0.0:9464', mtl['environment']['MTL_METRICS_BIND'])

    def test_default_production_is_still_sqlite(self):
        result = self.render()
        self.assertEqual(0, result.returncode, result.stderr)
        config = json.loads(result.stdout)
        self.assertEqual('/data', config['services']['mtl']['volumes'][0]['target'])
        self.assertEqual('mtl-production-data', config['volumes']['mtl-data']['name'])
        self.assertNotIn('MTL_DATABASE_URL', config['services']['mtl']['environment'])
        self.assertNotIn('database', config['networks'])

    def test_required_postgres_settings_cannot_be_omitted(self):
        for variable in ('MTL_DATABASE_URL', 'MTL_DATABASE_CA_HOST_FILE', 'MTL_DATABASE_POOL_SIZE'):
            with self.subTest(variable=variable):
                env = dict(self.env)
                env.pop(variable)
                result = self.render('compose.postgres.yaml', env=env)
                self.assertNotEqual(0, result.returncode)

    def test_maintenance_preserves_ca_and_caddy_data_for_both_backends(self):
        for before in ((), ('compose.postgres.yaml',)):
            with self.subTest(before=before):
                result = self.render(*before, 'deploy/cutover/compose.maintenance.yaml')
                self.assertEqual(0, result.returncode, result.stderr)
                config = json.loads(result.stdout)
                gateway = config['services']['gateway']['volumes']
                self.assertEqual(1, len(gateway))
                self.assertTrue(gateway[0]['source'].endswith('nginx.maintenance.conf'))
                caddy = config['services']['caddy']['volumes']
                self.assertEqual({'/etc/caddy/Caddyfile', '/data', '/config'}, {v['target'] for v in caddy})
                self.assertTrue(next(v for v in caddy if v['target'] == '/etc/caddy/Caddyfile')['source']
                                .endswith('Caddyfile.maintenance'))

    def test_proxy_syntax(self):
        commands = [
            ['docker', 'run', '--rm', '-v', f'{ROOT}/deploy/cutover/Caddyfile.maintenance:/etc/caddy/Caddyfile:ro',
             '-e', 'MTL_DOMAIN=example.test', '-e', 'ACME_EMAIL=test@example.test',
             'caddy:2.11-alpine', 'caddy', 'validate', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile'],
            ['docker', 'run', '--rm', '--user', '101:101', '--read-only', '--cap-drop', 'ALL',
             '--tmpfs', '/tmp:size=16m,noexec,nosuid',
             '-v', f'{ROOT}/deploy/cutover/nginx.maintenance.conf:/etc/nginx/nginx.conf:ro',
             '--entrypoint', 'nginx', 'nginx:1.28-alpine', '-t'],
        ]
        for command in commands:
            with self.subTest(image=command[-3:]):
                result = subprocess.run(command, capture_output=True, text=True, check=False)
                self.assertEqual(0, result.returncode, result.stderr)


if __name__ == '__main__':
    unittest.main()
