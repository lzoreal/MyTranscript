"""静态检查 Android APK 是否真的带上了离线识别所需的 .so，且没有误打模型。

CI 的 android.yml 已做一遍同样的断言；这个脚本给本地/下载回来的 APK 用：

    python scripts/check_android_apk.py path/to/app.apk
    python scripts/check_android_apk.py path/to/app.apk --abi all

不依赖 aapt2，只看 zip 目录结构：
- 每个选中的 ABI 必须有 libsherpa-onnx-c-api.so、libonnxruntime.so、libc++_shared.so
- APK 里不得出现 .onnx
"""

from __future__ import annotations

import argparse
import sys
import zipfile
from pathlib import Path

ABIS = {"aarch64": "arm64-v8a", "x86_64": "x86_64"}
LIBS = ("libsherpa-onnx-c-api.so", "libonnxruntime.so", "libc++_shared.so")


def inspect(apk: Path, abi: str = "all") -> list[str]:
    errors: list[str] = []
    if abi == "all":
        want = list(ABIS.values())
    else:
        want = [ABIS[abi]]

    with zipfile.ZipFile(apk) as zf:
        names = zf.namelist()
        for folder in want:
            for lib in LIBS:
                path = f"lib/{folder}/{lib}"
                if path not in names:
                    errors.append(f"缺 {path}")
        if any(name.lower().endswith(".onnx") for name in names):
            bad = [name for name in names if name.lower().endswith(".onnx")][:3]
            errors.append("APK 里出现了 .onnx 模型：" + "、".join(bad))
        print(f"APK {apk.name}  {apk.stat().st_size / 1024 / 1024:.1f} MB")
        for folder in want:
            got = [name for name in names if name.startswith(f"lib/{folder}/")]
            print(f"  {folder}: " + (", ".join(got) if got else "（空）"))
    return errors


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("apk", type=Path)
    parser.add_argument("--abi", choices=["all", "aarch64", "x86_64"], default="all")
    args = parser.parse_args()
    errors = inspect(args.apk, args.abi)
    if errors:
        for err in errors:
            print("ERROR: " + err, file=sys.stderr)
        return 1
    print("OK: .so 与模型过滤都通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
