"""Run the local CLI without a shell, validating its exit and terminal event."""
import argparse
import json
from pathlib import Path
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source")
    parser.add_argument("--credentials")
    parser.add_argument("--jobs")
    parser.add_argument("--request")
    parser.add_argument("--run-id")
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--browser-manifest")
    parser.add_argument("--adapters")
    parser.add_argument("--cli", default=str(Path(__file__).resolve().parents[1] / "dist" / "cli" / "index.js"))
    args = parser.parse_args()
    if args.jobs:
        if args.source or args.run_id or args.request:
            parser.error("--jobs cannot be combined with single-source options")
        command = ["node", args.cli, "batch", "--jobs", args.jobs, "--data-dir", args.data_dir]
    elif args.run_id:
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
    if args.credentials:
        command += ["--credentials", args.credentials]
    if args.adapters:
        command += ["--adapters", args.adapters]
    if args.browser_manifest:
        command += ["--browser-manifest", args.browser_manifest]
    preflight_error = False
    streams = {}
    summaries = {}
    with subprocess.Popen(command, stdout=subprocess.PIPE, text=True, encoding="utf-8") as process:
        try:
            for line in process.stdout:
                event = json.loads(line)
                if event.get("type") == "error":
                    preflight_error = True
                    continue
                key = None
                if args.jobs:
                    key = event["source_id"]
                    event = event["event"]
                    if not isinstance(key, str) or not key:
                        raise RuntimeError("Invalid source envelope")
                run_id, seq = streams.get(key, (event["run_id"], None if args.run_id else 0))
                if event.get("schema_version") != "4" or type(event.get("seq")) is not int or (seq is not None and event["seq"] != seq + 1):
                    raise RuntimeError("Invalid event version or sequence")
                if args.jobs and seq == 0 and (event["type"] != "run_started" or event["data"]["source_id"] != key):
                    raise RuntimeError("Unexpected first source event")
                if event["run_id"] != run_id or key in summaries:
                    raise RuntimeError("Mixed runs or events after terminal summary")
                streams[key] = (run_id, event["seq"])
                if event["type"] == "record_committed":
                    if args.jobs and event["data"]["source_id"] != key:
                        raise RuntimeError("Mismatched record envelope")
                    print(json.dumps(event["data"], ensure_ascii=False))
                elif event["type"] in ("run_finished", "run_paused"):
                    summaries[key] = event["data"]
            code = process.wait()
        except BaseException:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            raise
    if preflight_error or not streams or set(summaries) != set(streams):
        print("Collector did not deliver a complete terminal summary; inspect local state.", file=sys.stderr)
        return code if code else 4
    exits = {"success": 0, "partial": 3, "failed": 4, "cancelled": 130, None: 5}
    codes = {exits[summary["status"]] for summary in summaries.values()}
    expected = next(value for value in [130, 4, 5, 3, 0] if value in codes)
    if code != expected:
        raise RuntimeError("Exit code and terminal result disagree")
    print(json.dumps(summaries if args.jobs else summaries[None], ensure_ascii=False), file=sys.stderr)
    return code


if __name__ == "__main__":
    sys.exit(main())
