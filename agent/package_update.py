"""Standalone worker. Only use the standard library while replacing AgentSquid."""
import json
import subprocess
import sys
from pathlib import Path


def run(state, job, cli, command):
    def report(phase):
        tmp = state.with_suffix(".tmp")
        tmp.write_text(json.dumps({"id": job, "phase": phase}))
        tmp.replace(state)

    for phase, args, timeout in (
        ("installing", command, 180),
        ("stopping", [cli, "stop"], 40),
        ("starting", [cli, "start"], 60),
    ):
        report(phase)
        try:
            # Lifecycle output can include a pairing URL. Keep it out of the log.
            subprocess.run(args, check=True, timeout=timeout,
                           stdout=None if phase == "installing" else subprocess.DEVNULL)
        except (OSError, subprocess.SubprocessError) as exc:
            print(exc, file=sys.stderr)
            report(phase + " failed")
            return 1
    report("done")
    return 0


if __name__ == "__main__":
    sys.exit(run(Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4:]))
