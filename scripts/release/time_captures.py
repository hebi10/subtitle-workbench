"""Run the current paid admission suite twice on the same emulator."""
import hashlib
from pathlib import Path
import subprocess
import sys
import time

VARIANTS = (("light-100", "no", "1.0"), ("dark-160", "yes", "1.6"))
SCREENS = ("time-account.png", "time-import.png")
REMOTE = "/sdcard/Android/data/com.haebi.subtitle/files/editorial-5a-webview/"


def verify(root):
    digests = set()
    for variant, _, _ in VARIANTS:
        for name in SCREENS:
            data = (root / variant / name).read_bytes()
            if not data.startswith(b"\x89PNG\r\n\x1a\n") or b"IEND" not in data[-12:]:
                raise ValueError("Invalid PNG " + variant + "/" + name)
            digests.add(hashlib.sha256(data).digest())
    if len(digests) != 4:
        raise ValueError("Repeated account/import or theme captures")


def adb(*args):
    return subprocess.check_output(["adb", *args], timeout=240, text=True)


def capture(root):
    for variant, night, font in VARIANTS:
        folder = root / variant
        folder.mkdir(parents=True, exist_ok=False)
        adb("shell", "am", "force-stop", "com.haebi.subtitle")
        adb("shell", "settings", "put", "system", "font_scale", font)
        adb("shell", "cmd", "uimode", "night", night)
        time.sleep(2)
        if (adb("shell", "settings", "get", "system", "font_scale").strip() != font
                or night not in adb("shell", "cmd", "uimode", "night").lower().split()):
            raise ValueError("Unexpected theme or font " + variant)
        for screen in SCREENS:
            adb("shell", "rm", "-f", REMOTE + screen)
        log = adb("shell", "am", "instrument", "-w", "-e", "class",
                  "com.haebi.subtitle.PaidAdmissionDeviceTest",
                  "com.haebi.subtitle.test/androidx.test.runner.AndroidJUnitRunner")
        (folder / "paid.log").write_text(log)
        if "OK (3 tests)" not in log:
            raise ValueError("Paid admission tests failed " + variant)
        for screen in SCREENS:
            adb("pull", REMOTE + screen, str(folder / screen))
    verify(root)


if __name__ == "__main__":
    capture(Path(sys.argv[1]))
