"""守护架构门禁：平台嗅探、localStorage 用量、能力键两端一致。"""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import check_arch  # noqa: E402


class ArchGateTest(unittest.TestCase):
    def test_arch_clean(self):
        self.assertEqual(check_arch.main(), 0, "架构门禁失败，见上方输出")


if __name__ == "__main__":
    unittest.main()
