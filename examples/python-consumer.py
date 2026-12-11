"""Run the local CLI without a shell, validating its exit and terminal event."""
import argparse
import json
from pathlib import Path
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source")
    parser.add_argument("--request")
    parser.add_argument("--run-id")
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--browser-manifest")
    parser.add_argument("--adapters")
    parser.add_argument("--cli", default=str(Path(__file__).resolve().parents[1] / "dist" / "cli" / "index.js"))
    args = parser.parse_args()
    if args.run_id:
        command = ["node", args.cli, "resume", "--run-id", args.run_id, "--data-dir", args.data_dir]
        if args.source:
            command += ["--source", args.source]
    else:
        if not args.source:
            parser.error("--source is required unless --run-id resumes a run")
        command = ["node", args.cli, "collect", "--source", args.source,
                   "--data-dir", args.data_dir]
        if args.request:
            command += ["--request", args.request]
    if args.adapters:
        command += ["--adapters", args.adapters]
    if args.browser_manifest:
        command += ["--browser-manifest", args.browser_manifest]
    terminal = None
    preflight_error = False
    seq = None if args.run_id else 0
    run_id = None
    with subprocess.Popen(command, stdout=subprocess.PIPE, text=True, encoding="utf-8") as process:
        try:
            for line in process.stdout:
                event = json.loads(line)
                if event.get("type") == "error":
                    preflight_error = True
                    continue
                if event.get("schema_version") != "4" or not isinstance(event.get("seq"), int) or (seq is not None and event.get("seq") != seq + 1):
                    raise RuntimeError("Invalid event version or sequence")
                if run_id is None:
                    run_id = event["run_id"]
                if event["run_id"] != run_id or terminal is not None:
                    raise RuntimeError("Mixed runs or events after terminal summary")
                seq = event["seq"]
                if event["type"] == "record_committed":
                    print(json.dumps(event["data"], ensure_ascii=False))
                elif event["type"] in ("run_finished", "run_paused"):
                    terminal = event["data"]
            code = process.wait()
        except BaseException:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            raise
    if preflight_error or terminal is None:
        print("Collector did not deliver a complete terminal summary; inspect local state.", file=sys.stderr)
        return code if code else 4
    expected = {"success": 0, "partial": 3, "failed": 4, "cancelled": 130, None: 5}[terminal["status"]]
    if code != expected:
        raise RuntimeError("Exit code and terminal result disagree")
    print(json.dumps(terminal, ensure_ascii=False), file=sys.stderr)
    return code


if __name__ == "__main__":
    sys.exit(main())
