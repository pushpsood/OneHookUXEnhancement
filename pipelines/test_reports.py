"""Validate Node JUnit reports and emit the suite structure expected by Azure."""
import sys
import os
import re
import subprocess
from pathlib import Path
import xml.etree.ElementTree as ET


def feedback_only(target, paths):
    """Exclude the standalone Chrome guide only for isolated feedback changes."""
    if target not in ("validate", "gamma") or not paths:
        return False
    regression = r"backend/src/__tests__/feedback_[a-f0-9]{20}\.test\.ts"
    if any(re.fullmatch(regression, name) for name in paths):
        return all(re.fullmatch(regression, name) or
                   re.fullmatch(r"backend/src/(?:agent|knowledge)/[A-Za-z]+\.ts", name) for name in paths)
    return (any(name.startswith(("automation/review/", "backend/src/feedback/")) for name in paths)
            and all(name.startswith(("automation/review/", "backend/src/feedback/"))
                    or name in ("backend/src/__tests__/feedback.test.ts", "backend/src/__tests__/chatRouting.test.ts",
                                "docs/feedback-and-guardrails.md", "docs/azure-pipelines.md",
                                "pipelines/test.sh", "pipelines/test_reports.py", "pipelines/test_reports_test.py",
                                "pipelines/stage.yml", "azure-pipelines.yml")
                    for name in paths))


def include_browser():
    if os.environ.get("DEPLOY_STAGE") == "prod":
        return True
    root = Path(__file__).resolve().parents[1]
    # The first parent is the previous main commit for an approved bot merge.
    diff = subprocess.run(["git", "diff", "--name-only", "-z", "HEAD^1", "HEAD"],
                          cwd=root, capture_output=True, check=False)
    if diff.returncode:
        return True
    paths = diff.stdout.decode(errors="replace").rstrip("\0").split("\0")
    return not feedback_only(os.environ.get("RELEASE_TARGET"), paths)


def normalize(path):
    # Node emits standalone tests directly under <testsuites>. Azure quietly
    # ignores those and only counts tests under a <testsuite> element.
    source = ET.parse(path)
    cases = source.findall(".//testcase")
    if not cases:
        raise ValueError("empty test suite")
    failures, errors, skipped = (
        sum(case.find(tag) is not None for case in cases)
        for tag in ("failure", "error", "skipped")
    )
    duration = sum(float(case.get("time", "0")) for case in cases)
    root = ET.Element("testsuites")
    suite = ET.SubElement(root, "testsuite", name=path.stem, tests=str(len(cases)),
                          failures=str(failures), errors=str(errors), skipped=str(skipped),
                          time=f"{duration:.6f}")
    for case in cases:
        file = Path(case.get("file", "")).name
        case.set("classname", path.stem + ("." + file if file else ""))
        suite.append(case)
    ET.ElementTree(root).write(path, encoding="utf-8", xml_declaration=True)
    if failures + errors + skipped:
        raise ValueError(f"{failures} failures, {errors} errors, {skipped} skipped")
    return len(cases)


def collect(directory, names):
    issues = []
    for name in names:
        try:
            count = normalize(directory / (name + ".xml"))
            print(f"{name} passed {count} checks")
        except (OSError, ValueError, ET.ParseError) as exc:
            issues.append(f"{name} ({exc})")
    if issues:
        raise ValueError("Missing or unsuccessful test reports for " + ", ".join(issues))


if __name__ == "__main__":
    if sys.argv[1:] == ["--include-browser"]:
        print("yes" if include_browser() else "no")
        sys.exit(0)
    stage, path = sys.argv[1:]
    extra = {"build": "sdk", "release": "live"}[stage]
    collect(Path(path), ["unit", "integration", "stress", extra] + (["browser"] if include_browser() else []))
