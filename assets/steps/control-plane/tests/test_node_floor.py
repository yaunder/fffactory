#!/usr/bin/env python3

"""Check setup's Node.js floor: the node on PATH, as paseo's `/usr/bin/env` shebang finds it."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "node-floor.sh"
FLOOR = "22.16.0"


class NodeFloorTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.bin = Path(self.temp.name) / "bin"
        self.bin.mkdir()
        # Only bash, which the program's own `#!/usr/bin/env bash` resolves, besides the stand-in node.
        os.symlink(shutil.which("bash"), self.bin / "bash")
        self.env = {"PATH": str(self.bin)}

    def node(self, answer, status=0):
        node = self.bin / "node"
        node.write_text(f"#!/bin/sh\n[ \"$*\" = --version ] || exit 64\n"
                        f"printf '%s\\n' '{answer}'\nexit {status}\n")
        node.chmod(0o755)

    def check(self, *floor):
        return subprocess.run((str(SCRIPT), *floor), env=self.env, text=True, capture_output=True)

    def assert_refused(self, result, *named):
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertTrue(result.stderr.startswith("fffactory Paseo setup: "), result.stderr)
        for text in named:
            self.assertIn(text, result.stderr)

    def test_a_node_at_or_above_the_floor_is_accepted(self):
        for found in ("v22.16.0", "v22.16.1", "v22.23.4", "v22.100.0", "v23.0.0", "v100.0.0"):
            with self.subTest(found=found):
                self.node(found)
                result = self.check(FLOOR)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))

    def test_a_node_below_the_floor_is_refused_naming_both_versions(self):
        for found in ("v22.15.0", "v22.15.9", "v22.9.0", "v21.99.99", "v20.19.5", "v8.0.0"):
            with self.subTest(found=found):
                self.node(found)
                self.assert_refused(self.check(FLOOR), found, FLOOR)

    def test_the_floor_may_carry_a_v_and_each_part_is_compared_as_a_number(self):
        cases = (("v22.16.0", "v22.16.0", True), ("v22.100.0", "22.16.0", True),
                 ("v22.16.0", "22.100.0", False), ("v22.16.10", "22.16.9", True),
                 ("v22.16.9", "22.16.10", False), ("v22.08.0", "22.8.0", True))
        for found, floor, accepted in cases:
            with self.subTest(found=found, floor=floor):
                self.node(found)
                result = self.check(floor)
                if accepted:
                    self.assertEqual((result.returncode, result.stderr), (0, ""))
                else:
                    self.assert_refused(result, found, floor)

    def test_a_node_whose_version_cannot_be_read_is_refused(self):
        # 2**64 + 23 would wrap to 23 in bash's arithmetic and pass for a newer major.
        for answer, status in (("v22.16", 0), ("v22.16.0-rc.1", 0), ("", 0), ("v22.16.0", 1),
                               ("v18446744073709551639.0.0", 0), ("v1234567890.0.0", 0)):
            with self.subTest(answer=answer, status=status):
                self.node(answer, status)
                self.assert_refused(self.check(FLOOR), "cannot read", FLOOR)

    def test_no_node_on_the_path_is_refused(self):
        self.assert_refused(self.check(FLOOR), "cannot read", FLOOR)

    def test_a_missing_or_malformed_floor_is_refused(self):
        self.node("v22.16.0")
        self.assert_refused(self.check(), "floor")
        self.assert_refused(self.check(""), "floor")
        for floor in ("22.16", "22.16.0.1", "latest", ">=22.16.0", "22.1234567890.0"):
            with self.subTest(floor=floor):
                self.assert_refused(self.check(floor), "floor", floor)


if __name__ == "__main__":
    unittest.main()
