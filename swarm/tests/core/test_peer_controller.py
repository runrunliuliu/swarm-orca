"""The controller entry: an unreadable assignment never becomes an owner action."""

from pathlib import Path
import tempfile
import unittest

import peer_controller


class ControllerEntryTest(unittest.TestCase):
    def test_a_missing_assignment_is_refused(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp).resolve() / "missing.json"
            self.assertEqual(peer_controller.main(["--assignment", str(target)]), 1)


if __name__ == "__main__":
    unittest.main()
