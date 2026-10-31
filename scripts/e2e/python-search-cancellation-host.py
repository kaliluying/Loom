"""Run the real Host with a deterministic active-search cancellation barrier."""

import json
import sys
import threading
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "apps" / "python-host"))

from pi_host import workspace_search
from pi_host.server import HostControlServicer, main

request_done = threading.Event()
execute_tool = HostControlServicer.ExecuteTool
read_candidate = workspace_search._read_candidate


async def observe_request(self, request, context):
    if request.tool_name == "Grep" and json.loads(request.args_json).get("path") == "cancel-regex.txt":
        context.add_done_callback(lambda _: request_done.set())
    return await execute_tool(self, request, context)


def pause_after_read(root, path, max_bytes):
    data = read_candidate(root, path, max_bytes)
    if path.name == "cancel-regex.txt":
        marker = Path(sys.argv[sys.argv.index("--socket") + 1]).parent / "search-started"
        marker.touch()
        if not request_done.wait(10):
            raise RuntimeError("fixture did not receive RPC cancellation")
    return data


if __name__ == "__main__":
    with patch.object(HostControlServicer, "ExecuteTool", observe_request), patch.object(
        workspace_search, "_read_candidate", pause_after_read,
    ):
        main()
