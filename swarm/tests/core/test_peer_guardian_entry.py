"""The timer entry writes an intent for a live controller and claims nothing else."""

import json
from pathlib import Path
import tempfile
import unittest

import peer_guardian_entry


class GuardianEntryTest(unittest.TestCase):
    def test_it_appends_one_cutoff_intent(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp).resolve() / "intents.jsonl"
            self.assertEqual(peer_guardian_entry.main(["--notify", str(target)]), 0)
            records = [json.loads(line) for line in
                       target.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(len(records), 1)
            self.assertEqual(records[0]["intent"], "cutoff")


if __name__ == "__main__":
    unittest.main()
