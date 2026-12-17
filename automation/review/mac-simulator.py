"""Operate only the build account's reusable Gamma simulator."""
import json
import os
from pathlib import Path
import subprocess
import sys


def sim(*args, timeout=90):
    return subprocess.check_output(["xcrun", "simctl", *args], timeout=timeout, text=True).strip()


def device():
    if os.getuid() == 0 or Path.home() != Path("/Users/ohgamma"):
        raise RuntimeError("Wrong simulator account")
    devices = json.loads(sim("list", "devices", "available", "-j"))["devices"]
    versions = [v for v in devices if v.rsplit(".", 1)[-1].startswith("iOS-26-")]
    runtime = max(versions, key=lambda v: tuple(map(int, v.split("iOS-")[1].split("-"))))
    name = "OneHook Gamma CI"
    for item in devices[runtime]:
        if item["name"] == name:
            print("Reusing same simulator", item["state"], file=sys.stderr)
            return item["udid"]
    model = next(d["deviceTypeIdentifier"] for d in devices[runtime] if d["name"].startswith("iPhone"))
    print("Creating dedicated Gamma simulator", file=sys.stderr)
    return sim("create", name, model, runtime)


if __name__ == "__main__":
    identifier = device()
    if sys.argv[1] == "boot":
        sim("bootstatus", identifier, "-b", timeout=480)
        (Path(os.environ["AGENT_TEMPDIRECTORY"]) / "device").write_text(identifier)
        print("Gamma simulator booted")
    else:
        print(identifier)
