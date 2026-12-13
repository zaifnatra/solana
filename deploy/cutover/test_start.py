"""Exercise the real opt-in startup guard without running a service or database."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('start-postgres.sh')


class StartupTests(unittest.TestCase):
    def test_invalid_pool_never_executes_service_or_prints_environment(self):
        for value in ('', '0', '9', '16', '01', '-1', '1.0', 'secret-value'):
            with self.subTest(value=value):
                env = dict(os.environ, MTL_DATABASE_POOL_SIZE=value,
                           MTL_DATABASE_URL='SECRET-CONNECTION-STRING')
                result = subprocess.run(['sh', str(SCRIPT)], env=env, capture_output=True, text=True)
                self.assertEqual(78, result.returncode)
                self.assertIn('between 1 and 8', result.stderr)
                self.assertNotIn('secret', result.stderr.lower())
                self.assertEqual('', result.stdout)

    def test_allowed_pool_executes_service_with_its_arguments(self):
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / 'mtl-service'
            binary.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\nexit 42\n')
            binary.chmod(0o755)
            for value in range(1, 9):
                with self.subTest(value=value):
                    env = dict(os.environ, MTL_DATABASE_POOL_SIZE=str(value),
                               PATH=directory + os.pathsep + os.environ['PATH'])
                    result = subprocess.run(['sh', str(SCRIPT), 'first', 'two words'],
                                            env=env, capture_output=True, text=True)
                    self.assertEqual(42, result.returncode)
                    self.assertEqual('first\ntwo words\n', result.stdout)
                    self.assertEqual('', result.stderr)


if __name__ == '__main__':
    unittest.main()
