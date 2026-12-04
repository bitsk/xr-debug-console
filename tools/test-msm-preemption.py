#!/usr/bin/env python3
"""Regression tests for hardware counter domains and conservative wait bounds."""
import gzip
import json
from pathlib import Path
import tempfile
import unittest

from msm_preemption import report


class PreemptionTiming(unittest.TestCase):
    def test_single_ring_wait_and_missing_flip_with_distinct_counters(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "capture"
            path.with_suffix(".json").write_text(json.dumps({
                "segments_seconds": {"desktop": [0, .1]},
                "onset_bounds_ns": [10**9, 10**9],
                "renderer_tids": [12]
            }))
            log = Path(root) / "gpu.log"
            log.write_text('GPU_LONG_READY {"tids":[13],"size":128}\n'
                           'GPU_LONG {"start_ns":1000000000,"finish_ns":1026000000,"gpu_ns":18000000}\n')
            # The CP context counter at start/end has a different origin from
            # the global MMIO counter sampled by the host during the flush.
            events = [
                ("1.000100", "msm_gpu_submit", "id=2 pid=13 ring=0 bos=1 cmds=1"),
                ("1.000101", "msm_gpu_submit_flush", "id=2 pid=13 ring=0:3 ticks=500000"),
                ("1.005100", "msm_gpu_submit", "id=3 pid=12 ring=0 bos=1 cmds=1"),
                ("1.005101", "msm_gpu_submit_flush", "id=3 pid=12 ring=0:4 ticks=505000"),
                ("1.010000", "drm_vblank_event", "crtc=0, seq=18, time=1010000000"),
                ("1.020000", "msm_gpu_submit_retired", "id=2 pid=13 ring=0:3 elapsed=18000000 ns mhz=500 start=1011 end=19011"),
                ("1.024000", "msm_gpu_submit_retired", "id=3 pid=12 ring=0:4 elapsed=3000000 ns mhz=500 start=20011 end=23011"),
            ]
            trace = "\n".join(f"worker [000] {ts}: {kind}: {fields}" for ts, kind, fields in events)
            path.with_suffix(".trace.gz").write_bytes(gzip.compress(trace.encode()))
            frames = Path(root) / "frames.gz"
            frames.write_bytes(gzip.compress(json.dumps([dict(scene="desktop",
                present_by_physical_vblank=[0])]).encode()))
            data = report(path, log, frames)["segments"]["desktop"]
            self.assertEqual(data["counter_order_violations"], 2)
            self.assertIsNone(data["direct_flush_to_start_ms"])
            self.assertAlmostEqual(data["direct_queue_delay_lower_bound_ms"]["max"], 12.999)
            self.assertEqual(data["physical"]["missed_during_proven_block"], 1)
            self.assertEqual(data["direct_irq"], 0)
            self.assertTrue(data["median_in_15_30_ms"])
            with self.assertRaisesRegex(ValueError, "lost trace events"):
                path.with_suffix(".trace.gz").write_bytes(gzip.compress(
                    ("# entries-in-buffer/entries-written: 5/12\n"+trace).encode()))
                report(path, log)


if __name__ == "__main__":
    unittest.main()
