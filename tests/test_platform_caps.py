"""平台能力表的行为测试（断言在 tests/platform-caps.test.mjs）。"""
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
CASE = ROOT / "tests" / "platform-caps.test.mjs"


class PlatformCapsTests(unittest.TestCase):
    def test_caps_fail_closed(self):
        proc = subprocess.run(
            ["node", str(CASE)],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("platform caps OK", proc.stdout)


if __name__ == "__main__":
    unittest.main()
