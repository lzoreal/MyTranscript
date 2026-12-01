"""本地存储层迁移与损坏保全的行为测试（断言在 tests/store-migrations.test.mjs）。"""
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
CASE = ROOT / "tests" / "store-migrations.test.mjs"


class StoreMigrationTests(unittest.TestCase):
    def test_migrations_and_quarantine(self):
        proc = subprocess.run(
            ["node", str(CASE)],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("store migrations OK", proc.stdout)


if __name__ == "__main__":
    unittest.main()
