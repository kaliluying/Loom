# pyright: reportAttributeAccessIssue=none
"""Background shell tasks owned by a session.

A background task outlives the tool call that started it and is stopped
when its session stops, so it has its own lifecycle; it lives here and
HostStore mixes the class in.
"""

import os
import shutil
import signal
import subprocess
import threading
import time
from typing import Any


MAX_BACKGROUND_TASKS_PER_SESSION = 10
MAX_BACKGROUND_TASKS_TOTAL = 64


class BackgroundTaskMixin:
    """Background shell tasks of one Host store."""

    def start_background_task(self, session_id: str, command: str, shell_id: str) -> dict[str, Any]:
        if shell_id != "bash":
            raise ValueError(f"unknown command shell id '{shell_id}'")
        session = self.get_session(session_id)
        executable = shutil.which("bash") or "/bin/bash"
        task_id = self._id("background")
        with self._background_lock:
            running = [task for task in self._background_tasks.values() if task["state"] == "running"]
            running_here = sum(task["sessionId"] == session_id for task in running)
            if running_here >= MAX_BACKGROUND_TASKS_PER_SESSION:
                raise ValueError("maximum background tasks for this session reached; stop one first")
            if len(running) >= MAX_BACKGROUND_TASKS_TOTAL:
                raise ValueError("maximum background tasks reached; stop one first")
            process = subprocess.Popen(
                [executable, "-lc", command],
                cwd=str(self._session_workspace(session)),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
            task: dict[str, Any] = {
                "id": task_id, "sessionId": session_id, "command": command,
                "commandShellId": shell_id, "process": process,
                "startedAt": time.monotonic(), "state": "running", "exitCode": None,
                "stdout": [], "stderr": [], "stdoutBytes": 0, "stderrBytes": 0,
                "truncated": False,
            }
            self._background_tasks[task_id] = task

        def drain(stream: Any, key: str, bytes_key: str) -> None:
            try:
                while True:
                    chunk = stream.read(8192)
                    if not chunk:
                        break
                    text = chunk.decode("utf-8", errors="replace")
                    with self._background_lock:
                        task[key].append(text)
                        task[bytes_key] += len(chunk)
                        while task[bytes_key] > 256 * 1024 and len(task[key]) > 1:
                            task[bytes_key] -= len(task[key].pop(0).encode("utf-8"))
                            task["truncated"] = True
            finally:
                stream.close()

        def supervise() -> None:
            readers = [
                threading.Thread(target=drain, args=(process.stdout, "stdout", "stdoutBytes"), daemon=True),
                threading.Thread(target=drain, args=(process.stderr, "stderr", "stderrBytes"), daemon=True),
            ]
            for reader in readers:
                reader.start()
            exit_code = process.wait()
            for reader in readers:
                reader.join(timeout=1)
            with self._background_lock:
                task["exitCode"] = exit_code
                task["state"] = "stopped" if task.get("stopRequested") else ("exited" if exit_code == 0 else "failed")

        threading.Thread(target=supervise, daemon=True).start()
        return {
            "backgroundTaskId": task_id,
            "command": command,
            "commandShellId": shell_id,
        }

    def list_background_tasks(self) -> dict[str, Any]:
        with self._background_lock:
            tasks = sorted(self._background_tasks.values(), key=lambda item: item["id"], reverse=True)
            return {
                "tasks": [{
                    "id": task["id"], "sessionId": task["sessionId"],
                    "command": task["command"], "commandShellId": task["commandShellId"],
                    "state": task["state"],
                    "elapsedMs": int((time.monotonic() - task["startedAt"]) * 1000),
                    "exitCode": task["exitCode"],
                } for task in tasks],
                "version": int(time.monotonic() * 1000),
            }

    def background_task_output(self, task_id: str) -> dict[str, Any]:
        with self._background_lock:
            task = self._background_tasks.get(task_id)
            if task is None:
                raise KeyError("task not found")
            return {
                "id": task["id"], "state": task["state"], "exitCode": task["exitCode"],
                "stdout": "".join(task["stdout"]), "stderr": "".join(task["stderr"]),
                "truncated": task["truncated"],
            }

    def stop_background_task(self, task_id: str) -> dict[str, Any]:
        with self._background_lock:
            task = self._background_tasks.get(task_id)
            if task is None:
                return {"ok": True, "found": False}
            process = task["process"]
            if task["state"] != "running":
                return {"ok": True, "found": False}
            task["stopRequested"] = True
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except (OSError, ProcessLookupError):
                process.kill()
            return {"ok": True, "found": True}

    def stop_session_background_tasks(self, session_id: str) -> None:
        with self._background_lock:
            for task in self._background_tasks.values():
                process = task["process"]
                if task["sessionId"] != session_id or task["state"] != "running":
                    continue
                task["stopRequested"] = True
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except (OSError, ProcessLookupError):
                    process.kill()
