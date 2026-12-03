"""Journal: append-only records, one writer, and reservations folded from evidence."""

import os
from pathlib import Path
import tempfile
import unittest

from peer_swarm.errors import Refusal
from peer_swarm.journal import (CONTROLLER_RECLAIMED, RESERVATION_RELEASED,
                                RESERVATION_REQUESTED, ReservationBook, open_journal,
                                peak_workers)

HASH = "a" * 64


class JournalTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.state = Path(self.temp.name).resolve() / ".peer-trial"
        self.journal = open_journal(self.state, plan_sha256=HASH)

    def test_records_are_appended_with_sequence_and_the_last_state_wins(self):
        self.journal.append(state="prepared", event="trial_prepared")
        self.journal.transition("provisioning", event="provisioning_started")
        records = self.journal.records()
        self.assertEqual([record["seq"] for record in records], [1, 2])
        self.assertEqual(self.journal.state(), "provisioning")
        self.assertEqual(records[-1]["planSha256"], HASH)
        self.assertIn("observedAt", records[-1])

    def test_a_skipped_or_rewound_state_is_refused(self):
        self.journal.append(state="prepared", event="trial_prepared")
        with self.assertRaises(Refusal) as raised:
            self.journal.transition("running", event="skip")
        self.assertEqual(raised.exception.code, "peer_state_transition_invalid")

    def test_a_torn_tail_is_reported_and_the_next_append_terminates_it(self):
        self.journal.append(state="prepared", event="trial_prepared")
        with (self.state / "journal.v1.jsonl").open("ab") as stream:
            stream.write(b'{"schemaVersion":1,"state":"run')
        records, gaps = self.journal.read()
        self.assertEqual(len(records), 1)
        self.assertTrue(gaps and gaps[0]["trailing"])
        self.journal.append(state="prepared", event="trial_prepared")
        records, gaps = self.journal.read()
        self.assertEqual(len(records), 2)
        self.assertTrue(all(not gap["trailing"] for gap in gaps))
        self.assertEqual(self.journal.last()["event"], "trial_prepared")

    def test_a_second_scheduler_is_refused_before_any_effect(self):
        with self.journal.holder():
            with self.assertRaises(Refusal) as raised:
                with self.journal.holder():
                    pass
        self.assertEqual(raised.exception.code, "peer_scheduler_exists")

    def test_a_state_directory_nobody_owns_privately_is_refused(self):
        os.chmod(self.state, 0o755)
        self.addCleanup(os.chmod, self.state, 0o700)
        with self.assertRaises(Refusal) as raised:
            open_journal(self.state, plan_sha256=HASH)
        self.assertEqual(raised.exception.code, "peer_state_dir_invalid")


class ReservationBookTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.state = Path(self.temp.name).resolve() / ".peer-trial"
        self.journal = open_journal(self.state, plan_sha256=HASH)
        self.journal.append(state="running", event="trial_prepared")
        self.journal.append(state="running", event=RESERVATION_REQUESTED,
                            details={"reservationId": "slot-00",
                                     "members": ["peer-1", "peer-2"],
                                     "controllerSlot": True, "group": "team-a"})
        self.journal.append(state="running", event="worker_start_unknown",
                            details={"reservationId": "slot-00", "memberId": "peer-2",
                                     "reason": "timeout"})

    def book(self):
        return ReservationBook(self.journal.records())

    def test_an_unknown_start_keeps_its_slots(self):
        book = self.book()
        self.assertEqual(book.worker_slots_used(), 2)
        self.assertEqual(book.controller_slots_used(), 1)
        self.assertEqual(book.unresolved("slot-00"), ["peer-2"])
        with self.assertRaises(Refusal) as raised:
            book.release("slot-00", evidence={"released": ["peer-1"]})
        self.assertEqual(raised.exception.code, "peer_release_unproven")

    def test_release_needs_evidence_and_frees_only_after_it(self):
        with self.assertRaises(Refusal):
            self.book().release("slot-00", evidence={})
        # The unknown start still blocks even good-looking evidence.
        with self.assertRaises(Refusal) as raised:
            self.book().release("slot-00", evidence={"released": ["peer-1", "peer-2"]})
        self.assertEqual(raised.exception.details.get("reason"),
                         "unknown_start_still_occupies_slot")

    def test_a_clean_release_frees_the_worker_slots(self):
        state = Path(self.temp.name).resolve() / ".peer-trial-clean"
        journal = open_journal(state, plan_sha256=HASH)
        journal.append(state="running", event="trial_prepared")
        journal.append(state="running", event=RESERVATION_REQUESTED,
                       details={"reservationId": "slot-00",
                                "members": ["peer-1", "peer-2"],
                                "controllerSlot": True, "group": "team-a"})
        book = ReservationBook(journal.records())
        self.assertEqual(book.worker_slots_used(), 2)
        journal.append(state="running", event=RESERVATION_RELEASED,
                       details={"reservationId": "slot-00",
                                "evidence": {"released": ["peer-1", "peer-2"]}})
        self.assertEqual(ReservationBook(journal.records()).worker_slots_used(), 0)

    def test_a_controller_slot_needs_positive_reclaim_evidence(self):
        with self.assertRaises(Refusal) as raised:
            self.book().reclaim_controller("slot-00", evidence={})
        self.assertEqual(raised.exception.code, "peer_release_unproven")
        self.journal.append(state="running", event=CONTROLLER_RECLAIMED,
                            details={"reservationId": "slot-00",
                                     "evidence": {"ptyKilled": True}})
        self.assertEqual(self.book().controller_slots_used(), 0)

    def test_a_release_written_without_evidence_is_refused_on_read(self):
        self.journal.append(state="running", event=RESERVATION_RELEASED,
                            details={"reservationId": "slot-00", "evidence": {}})
        with self.assertRaises(Refusal) as raised:
            self.book()
        self.assertEqual(raised.exception.code, "peer_release_unproven")

    def test_peak_counts_the_high_water_of_both_scopes(self):
        self.journal.append(state="running", event=RESERVATION_REQUESTED,
                            details={"reservationId": "slot-01",
                                     "members": ["peer-3", "peer-4"],
                                     "controllerSlot": True, "group": "team-b"})
        self.journal.append(state="running", event=RESERVATION_RELEASED,
                            details={"reservationId": "slot-01",
                                     "evidence": {"released": ["peer-3", "peer-4"]}})
        peak, controllers = peak_workers(self.journal.records())
        self.assertEqual(peak, 4)
        self.assertEqual(controllers, 2)


if __name__ == "__main__":
    unittest.main()
