"""Run with python3 -B pipelines/test_reports_test.py."""
import tempfile
import unittest
from pathlib import Path
import xml.etree.ElementTree as ET

from test_reports import normalize, collect, feedback_only


class ReportTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.report = self.directory / "unit.xml"

    def test_azure_sees_every_case_including_flat_and_nested_node_output(self):
        self.report.write_text('<testsuites><testcase name="first" time="0.25"/>'
                               '<testsuite name="other"><testcase name="second" time="0.5"/>'
                               '</testsuite></testsuites>')
        self.assertEqual(normalize(self.report), 2)
        self.assertEqual(normalize(self.report), 2)
        xml = ET.parse(self.report)
        self.assertEqual(len(xml.findall("./testsuite/testcase")), 2)
        self.assertEqual(xml.find("./testsuite").get("time"), "0.750000")

    def test_failed_or_skipped_results_still_publish_but_fail_the_gate(self):
        for marker in ["failure", "error", "skipped"]:
            with self.subTest(marker=marker):
                self.report.write_text(f'<testsuites><testcase name="test"><{marker}/></testcase></testsuites>')
                with self.assertRaises(ValueError):
                    normalize(self.report)
                self.assertIsNotNone(ET.parse(self.report).find("./testsuite/testcase/" + marker))

    def test_missing_empty_or_invalid_xml_fails(self):
        for invalid in [None, "", "<testsuites/>", "<broken>"]:
            if invalid is not None:
                self.report.write_text(invalid)
            with self.assertRaises((OSError, ValueError, ET.ParseError)):
                normalize(self.report)

    def test_missing_suite_cannot_be_hidden_by_other_successes(self):
        self.report.write_text('<testsuites><testcase name="ok"/></testsuites>')
        with self.assertRaises(ValueError):
            collect(self.directory, ["unit", "integration"])


class FeedbackSuites(unittest.TestCase):
    def test_only_feedback_scoped_changes_skip_guide(self):
        changes = ["backend/src/agent/discover.ts", "backend/src/__tests__/feedback_" + "a" * 20 + ".test.ts"]
        self.assertTrue(feedback_only("validate", changes))
        self.assertTrue(feedback_only("gamma", changes))
        self.assertTrue(feedback_only("gamma", ["automation/review/workflow.mjs"]))
        for target in [None, "prod", "production"]:
            self.assertFalse(feedback_only(target, changes))
        for other in [[], changes[:1], changes + ["backend/src/static/guide/index.html"],
                      changes + ["backend/src/app.ts"], ["backend/src/__tests__/feedback_other.test.ts"]]:
            self.assertFalse(feedback_only("gamma", other))


if __name__ == "__main__":
    unittest.main()
