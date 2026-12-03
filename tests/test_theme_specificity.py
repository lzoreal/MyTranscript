"""权重治理脚本本身要能变红。

97a99f67 那次事故（侧栏静置态选择器降权被基础规则盖掉）在源码里看不出来，
所以补了 scripts/check_theme_specificity.mjs。这里锁两件事：
1) 现在的 themes/ 是干净的；
2) 把事故选择器改回去，脚本必须报红并指名 .sidebar.is-idle —— 否则它就是摆设。
"""

import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "check_theme_specificity.mjs"


def run(*args):
    return subprocess.run(
        ["node", str(SCRIPT), *[str(a) for a in args]],
        cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace",
    )


class ThemeSpecificityTest(unittest.TestCase):
    def test_theme_css_is_clean(self):
        proc = run()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_script_catches_the_97a99f67_regression(self):
        css = (ROOT / "themes" / "folia-poster.css").read_text(encoding="utf-8")
        broken = "html[data-theme] .sidebar.is-idle {"
        fixed = "html[data-theme] body:not(.nav-collapsed) .sidebar.is-idle {"
        self.assertIn(fixed, css, "侧栏静置态选择器被改回了低权重写法")
        with tempfile.TemporaryDirectory() as tmp:
            fixture = Path(tmp) / "folia-broken.css"
            # 同时塞一条基础规则，模拟当年的两份规则并存
            fixture.write_text(
                css.replace(fixed, broken)
                + "\nhtml[data-theme] body:not(.nav-collapsed) .sidebar { transform: translateY(-245px); }\n",
                encoding="utf-8",
            )
            proc = run(fixture)
        out = proc.stdout + proc.stderr
        self.assertNotEqual(proc.returncode, 0, "降权以后脚本没报红，等于没装门禁：\n" + out)
        self.assertIn(".sidebar.is-idle", out)
        self.assertRegex(out, r"opacity|visibility|pointer-events")


if __name__ == "__main__":
    sys.exit(0 if unittest.main(exit=False, verbosity=2).result.wasSuccessful() else 1)
