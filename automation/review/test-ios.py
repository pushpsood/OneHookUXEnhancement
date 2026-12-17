"""Warm the hosted simulator before sign-in and verify one real gamma journey."""
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import urllib.request


def device():
    if os.environ.get("OH_GAMMA_MOBILE") == "1":
        return subprocess.check_output([sys.executable, str(Path(__file__).with_name("mac-simulator.py")), "device"], text=True).strip()
    raw = subprocess.check_output(["xcrun", "simctl", "list", "devices", "available", "-j"], timeout=90)
    for runtime, phones in reversed(list(json.loads(raw)["devices"].items())):
        if "iOS-26" in runtime:
            for phone in phones:
                if phone["name"].startswith("iPhone"):
                    return phone["udid"]
    raise RuntimeError("No iOS 26 iPhone simulator")


def revision():
    expected = os.environ["EXPECT_REVISION"]
    if not re.fullmatch("[a-f0-9]{40}", expected):
        raise ValueError("Missing pinned release")
    with urllib.request.urlopen("https://chatbot.gamma.onehook.club/health", timeout=15) as response:
        if response.status != 200 or response.headers["x-onehook-revision"] != expected:
            raise RuntimeError("Gamma changed during verification")


def configure(products, fixture):
    run, = products.glob("OneHook Gamma*.xctestrun")
    data = plistlib.loads(run.read_bytes())
    legacy = [{"TestTargets": [v for k, v in data.items() if k == "OneHookTests"]}]
    targets = [
        target
        for config in data.get("TestConfigurations", legacy)
        for target in config["TestTargets"]
        if target.get("BlueprintName") == "OneHookTests" or "OneHookTests.xctest" in target.get("TestBundlePath", "")
    ]
    if not targets:
        raise RuntimeError("No app test target in simulator products")
    for target in targets:
        target.setdefault("EnvironmentVariables", {})["ONEHOOK_GAMMA_FEEDBACK_FILE"] = str(fixture)
        for key in ["OH_PROMPT", "OH_EXPECT", "OH_JOURNEY", "OH_EXERCISE"]:
            target["EnvironmentVariables"][key] = os.environ[key]
    output = products / "refinement.xctestrun"
    output.write_bytes(plistlib.dumps(data))
    return output


def test(tmp):
    revision()
    run = configure(tmp / "xcode/Build/Products", Path(os.environ["ONEHOOK_GAMMA_TEST_FILE"]).resolve())
    log = tmp / "ios-test.log"
    try:
        with log.open("w") as out:
            result = subprocess.run([
                "xcodebuild", "test-without-building", "-xctestrun", str(run),
                "-destination", "platform=iOS Simulator,id=" + (tmp / "device").read_text(),
                "-parallel-testing-enabled", "NO",
                "-only-testing:OneHookTests/MrOneHookGammaTests/testNoSaveRefinement",
            ], stdout=out, stderr=out, timeout=720)
    finally:
        run.unlink(missing_ok=True)
        lines = log.read_text(errors="replace").splitlines()
        # Application logs may contain private content. Keep only XCTest progress and errors.
        for line in lines:
            if re.search("Test Case|Executed |XCTAssert|XCTUnwrap|TEST |xcodebuild: error:|Failed to launch", line):
                print(re.sub(r"[A-Za-z0-9_=-]{35,}", "[redacted]", line)[:300], flush=True)
        log.unlink()
    revision()
    if result.returncode or not any("Executed 1 test, with 0 failures" in line for line in lines):
        raise RuntimeError("Simulator did not pass the Discover journey")


def main(mode):
    tmp = Path(os.environ["AGENT_TEMPDIRECTORY"])
    if mode == "device":
        print(device())
    elif mode == "boot":
        identifier = device()
        subprocess.run(["xcrun", "simctl", "bootstatus", identifier, "-b"], check=True, timeout=600)
        (tmp / "device").write_text(identifier)
    elif mode == "test":
        test(tmp)
    else:
        raise ValueError("Unknown simulator operation")


if __name__ == "__main__":
    main(sys.argv[1])
