#!/usr/bin/env python3
"""把 Android 叠加层打进 Tauri 生成的 gen/android。

gen/android 是 `tauri android init` 的产物，每次重建都会把 MainActivity.kt 和
AndroidManifest.xml 还原成模板，所以这份改动必须落成脚本，不能手改生成目录。

做三件事（全部幂等，可反复跑）：
1. 拷 `apps/windows/android-overlay/kotlin/*.kt` 到 `app/src/main/java/com/myt/transcript/desktop/`；
2. 清单补权限：FOREGROUND_SERVICE / FOREGROUND_SERVICE_DATA_SYNC / POST_NOTIFICATIONS（WAKE_LOCK 已由构建脚本补）；
3. 清单补 `<service>` 与 audio/video 的「用其他应用打开」过滤器，带标记块防止重复插入。

用法：
  python scripts/patch_android.py            # 打进
  python scripts/patch_android.py --check    # 只校验是否已打进（CI 用，缺了就退出 1）
"""

from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / "apps" / "windows" / "android-overlay" / "kotlin"
GEN = ROOT / "apps" / "windows" / "src-tauri" / "gen" / "android"
PKG_DIR = GEN / "app" / "src" / "main" / "java" / "com" / "myt" / "transcript" / "desktop"
MANIFEST = GEN / "app" / "src" / "main" / "AndroidManifest.xml"
PROGUARD = GEN / "app" / "proguard-rules.pro"

KEEP_MARK = "# myt:android-bridge"
KEEP_BLOCK = """{mark}
# JNI 按类名/方法名直接查这些符号，R8 不能改名或裁掉。
-keep class com.myt.transcript.desktop.ImportBridge {{ *; }}
-keep class com.myt.transcript.desktop.TranscribeService {{ *; }}
-keepclasseswithmembernames class com.myt.transcript.desktop.** {{ native <methods>; }}
""".format(mark=KEEP_MARK)

KOTLIN_FILES = ("MainActivity.kt", "ImportBridge.kt", "TranscribeService.kt")

PERMISSIONS = (
    "android.permission.FOREGROUND_SERVICE",
    "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
    "android.permission.POST_NOTIFICATIONS",
    # 读 isActiveNetworkMetered（「仅 Wi‑Fi 下载」判网络类型）；没有这项会抛
    # SecurityException 直接把进程带走，所以必须在清单里声明。
    "android.permission.ACCESS_NETWORK_STATE",
)

SERVICE_MARK = "<!-- myt:android-fg-service -->"
OPEN_MARK = "<!-- myt:android-open-audio -->"

SERVICE_BLOCK = """        {mark}
        <service
            android:name=".TranscribeService"
            android:exported="false"
            android:foregroundServiceType="dataSync" />
""".format(mark=SERVICE_MARK)

OPEN_BLOCK = """            {mark}
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <action android:name="android.intent.action.SEND" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="audio/*" />
                <data android:mimeType="video/*" />
            </intent-filter>
""".format(mark=OPEN_MARK)


def patch_manifest(text: str) -> str:
    if any(name not in text for name in PERMISSIONS):
        missing = [
            '    <uses-permission android:name="{}" />'.format(name)
            for name in PERMISSIONS
            if name not in text
        ]
        text = text.replace(
            '    <uses-permission android:name="android.permission.WAKE_LOCK" />',
            '    <uses-permission android:name="android.permission.WAKE_LOCK" />\n'
            + "\n".join(missing),
            1,
        )

    if OPEN_MARK not in text:
        anchor = "            </intent-filter>\n        </activity>"
        if anchor not in text:
            raise SystemExit("清单里找不到 activity 的 intent-filter 收尾，模板变了")
        text = text.replace(anchor, "            </intent-filter>\n" + OPEN_BLOCK + "        </activity>", 1)

    if SERVICE_MARK not in text:
        anchor = "\n        <provider"
        if anchor not in text:
            raise SystemExit("清单里找不到 provider，模板变了")
        text = text.replace(anchor, "\n" + SERVICE_BLOCK + anchor, 1)

    return text


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="只校验，不改文件")
    args = parser.parse_args()

    if not GEN.exists():
        raise SystemExit("gen/android 不存在，先跑一次 tauri android init")

    missing = []
    for name in KOTLIN_FILES:
        src = OVERLAY / name
        dst = PKG_DIR / name
        if not src.exists():
            raise SystemExit("叠加层缺文件：{}".format(src))
        if not dst.exists() or dst.read_text(encoding="utf-8") != src.read_text(encoding="utf-8"):
            missing.append(str(dst))

    manifest_src = MANIFEST.read_text(encoding="utf-8")
    patched = patch_manifest(manifest_src)
    if patched != manifest_src:
        missing.append(str(MANIFEST))

    keep_src = PROGUARD.read_text(encoding="utf-8") if PROGUARD.exists() else ""
    if KEEP_MARK not in keep_src:
        missing.append(str(PROGUARD))

    if args.check:
        for path in missing:
            print("未打进：{}".format(path))
        return 1 if missing else 0

    PKG_DIR.mkdir(parents=True, exist_ok=True)
    for name in KOTLIN_FILES:
        shutil.copyfile(OVERLAY / name, PKG_DIR / name)
        print("kotlin  -> {}".format(PKG_DIR / name))
    if patched != manifest_src:
        MANIFEST.write_text(patched, encoding="utf-8")
        print("manifest -> {}".format(MANIFEST))
    else:
        print("manifest 已是最新")
    if KEEP_MARK not in keep_src:
        PROGUARD.parent.mkdir(parents=True, exist_ok=True)
        PROGUARD.write_text(keep_src.rstrip() + "\n\n" + KEEP_BLOCK, encoding="utf-8")
        print("proguard -> {}".format(PROGUARD))
    else:
        print("proguard 已是最新")
    return 0


if __name__ == "__main__":
    sys.exit(main())
