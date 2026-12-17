import logging
import threading
from types import SimpleNamespace

import pytest

from agent import io_monitor as io


def test_vm_counters_and_pressure(tmp_path, caplog):
    (tmp_path / "pressure").mkdir()
    (tmp_path / "pressure/io").write_text(
        "some avg10=3.00 total=1100000\nfull avg10=1.00 total=260000\n")
    (tmp_path / "vmstat").write_text("pgpgin 600\npgpgout 300\n")
    (tmp_path / "meminfo").write_text("Dirty: 12 kB\nWriteback: 4 kB\n")
    (tmp_path / "stat").write_text("cpu 1 2 3\nprocs_blocked 2\n")
    io._report(dict(pgpgin=100, pgpgout=50, some=100000, full=10000),
               io._sample(tmp_path), 5)
    assert caplog.records[-1].levelno == logging.WARNING
    for field in ("io_pressure", "read_KiB_s=100.0", "write_KiB_s=50.0",
                  "some_pct=20.0", "full_pct=5.0", "dirty_KiB=12",
                  "writeback_KiB=4", "blocked=2"):
        assert field in caplog.text


def test_gap_without_pressure_counters(tmp_path, caplog):
    (tmp_path / "vmstat").write_text("pgpgin 100\npgpgout 5\n")
    io._report(dict(pgpgin=0, pgpgout=20), io._sample(tmp_path), 10)
    assert "sample_gap" in caplog.text
    assert "read_KiB_s=10.0" in caplog.text
    assert "write_KiB_s" not in caplog.text
    assert "io_pressure" not in caplog.text


def test_normal_sample_and_unavailable(caplog):
    caplog.set_level(logging.INFO)
    io._report({"some": 0}, {"some": 100}, 5)
    assert caplog.records[-1].levelno == logging.INFO
    io._report({}, {}, 5)
    assert "counters_unavailable" in caplog.text


def test_worker_stops_on_startup_failure(monkeypatch):
    monkeypatch.setattr(io, "sys", SimpleNamespace(platform="linux"))
    started = threading.Event()
    monkeypatch.setattr(io, "_sample", lambda proc: started.set() or {})
    with pytest.raises(RuntimeError):
        with io.monitor_vm_io():
            assert started.wait(2)
            worker = next(t for t in threading.enumerate() if t.name == "vm-io-monitor")
            raise RuntimeError
    assert not worker.is_alive()
