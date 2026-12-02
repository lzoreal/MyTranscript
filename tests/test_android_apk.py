import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "check_android_apk.py"
LIBS = (
    "libsherpa-onnx-c-api.so",
    "libonnxruntime.so",
    "libc++_shared.so",
)


def make_apk(path: Path, folders=("arm64-v8a", "x86_64"), extra=()):
    with zipfile.ZipFile(path, "w") as zf:
        for folder in folders:
            for lib in LIBS:
                zf.writestr(f"lib/{folder}/{lib}", b"")
        for name in extra:
            zf.writestr(name, b"")


class AndroidApkCheckTest(unittest.TestCase):
    def run_check(self, apk: Path, *args):
        return subprocess.run(
            [sys.executable, str(SCRIPT), str(apk), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
        )

    def test_full_apk_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            apk = Path(tmp) / "app.apk"
            make_apk(apk)
            done = self.run_check(apk, "--abi", "all")
            self.assertEqual(done.returncode, 0, done.stderr)

    def test_missing_onnxruntime_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            apk = Path(tmp) / "app.apk"
            with zipfile.ZipFile(apk, "w") as zf:
                for folder in ("arm64-v8a", "x86_64"):
                    zf.writestr(f"lib/{folder}/libsherpa-onnx-c-api.so", b"")
                    zf.writestr(f"lib/{folder}/libc++_shared.so", b"")
            done = self.run_check(apk, "--abi", "all")
            self.assertNotEqual(done.returncode, 0)
            self.assertIn("libonnxruntime.so", done.stderr)

    def test_model_weight_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            apk = Path(tmp) / "app.apk"
            make_apk(apk, extra=("assets/whisper/encoder.onnx",))
            done = self.run_check(apk, "--abi", "all")
            self.assertNotEqual(done.returncode, 0)
            self.assertIn(".onnx", done.stderr)


if __name__ == "__main__":
    unittest.main()
