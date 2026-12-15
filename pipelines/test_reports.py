"""Validate Node JUnit reports and emit the suite structure expected by Azure."""
import sys
from pathlib import Path
import xml.etree.ElementTree as ET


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
    stage, path = sys.argv[1:]
    extra = {"build": "sdk", "release": "live"}[stage]
    collect(Path(path), ["unit", "integration", "stress", "browser", extra])
