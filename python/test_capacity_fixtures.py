"""Validate python/capacity.py against the shared resources/capacity-fixtures.json corpus."""

import json
import sys
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import capacity  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
FIXTURES = json.loads((ROOT / "resources" / "capacity-fixtures.json").read_text(encoding="utf-8"))


def operation_from_summary(entry):
    if not isinstance(entry, dict):
        return {"mode": "blur"}
    out = {
        "mode": "delogo",
        "delogo_method": entry["m"],
        "region": {"x": entry["r"][0], "y": entry["r"][1], "w": entry["r"][2], "h": entry["r"][3]},
    }
    if entry.get("f") is not None:
        out["edge_feather"] = entry["f"]
    if entry.get("q") is not None:
        out["temporal_radius"] = entry["q"]
    return out


def job_from_fixture(job):
    return {
        "video_codec": job["videoCodec"],
        "pix_fmt": job["pixFmt"],
        "source_width": job["sourceWidth"],
        "source_height": job["sourceHeight"],
        "operations": [operation_from_summary(op) for op in job["operations"]],
    }


def test_corpus():
    for case in FIXTURES["cases"]:
        jobs = [job_from_fixture(job) for job in case["jobs"]]
        max_pixels = max(
            (job["sourceWidth"] * job["sourceHeight"] for job in case["jobs"]), default=0
        )
        with patch.object(capacity.os, "cpu_count", return_value=case["cpus"]), patch.object(
            capacity, "get_available_ram_mb", return_value=case["availableRamMb"]
        ):
            plan = capacity.plan_capacity(
                case["hwEncoder"],
                case["jobCount"],
                max_pixels,
                has_video_filters=case["hasVideoFilters"],
                encode_profile=case["encodeProfile"],
                jobs=jobs,
                env={"BERU_WORKERS_MODE": case["mode"]},
            )
            job_ram = [
                capacity.estimate_job_ram_mb(
                    job, case["hwEncoder"], case["hasVideoFilters"], case["encodeProfile"]
                )
                for job in jobs
            ]
            workers = capacity.resolve_max_workers(
                case["hwEncoder"],
                case["jobCount"],
                max_pixels,
                has_video_filters=case["hasVideoFilters"],
                encode_profile=case["encodeProfile"],
                jobs=jobs,
                env={"BERU_WORKERS_MODE": case["mode"]},
            )
        expected = case["expected"]
        assert plan["workers"] == expected["workers"], (case["name"], plan)
        assert workers == expected["workers"], (case["name"], workers)
        assert plan["reason"] == expected["reason"], (case["name"], plan)
        assert job_ram == expected["jobRamMb"], (case["name"], job_ram)
        assert plan["per_job_ram_mb"] == max(expected["jobRamMb"]), (case["name"], plan)


if __name__ == "__main__":
    test_corpus()
    print("Shared capacity fixtures passed in Python")
