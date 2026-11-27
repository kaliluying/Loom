from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import os
import secrets
import signal
import stat
import sys
import threading
from pathlib import Path

import grpc

from agent_host.v1 import host_pb2, host_pb2_grpc
from .session_history import project_session_window
from .store import HostStore, WorktreeError
from .workspace_edit import EditError

PROTOCOL_VERSION = 1
HOST_VERSION = "python-host-vslice-0.1"
MAX_SUBSCRIPTIONS = 16
MAX_SESSION_SUBSCRIPTIONS = 4
EVENT_WRITE_TIMEOUT_SECONDS = 1


def _strict_json_loads(raw: str):
    def reject_constant(value: str):
        raise ValueError(f"non-standard JSON constant: {value}")

    return json.loads(raw, parse_constant=reject_constant)


def _session_message(row, messages=(), compactions=()):
    keys = row.keys() if hasattr(row, "keys") else ()
    deleted_at_ms = (
        row["deleted_at_ms"]
        if "deleted_at_ms" in keys and row["deleted_at_ms"] is not None
        else 0
    )
    message_count = row["message_count"] if "message_count" in keys else len(messages)
    comp_list = compactions if compactions else (row["compactions"] if "compactions" in keys else ())
    mode = row["mode"] if "mode" in keys else "agent"
    permission_mode = row["permission_mode"] if "permission_mode" in keys else "inherit"
    worktree = None
    if "worktree_branch" in keys and row["worktree_branch"]:
        worktree = {
            "branch": row["worktree_branch"],
            "status": row["worktree_status"] or "active",
            "setupStatus": row["worktree_setup_status"] or "none",
        }
    return host_pb2.Session(
        id=row["id"],
        project_root=row["project_root"],
        title=row["title"],
        status=row["status"],
        created_at_ms=row["created_at_ms"],
        updated_at_ms=row["updated_at_ms"],
        messages_json=[json.dumps(message, sort_keys=True, separators=(",", ":")) for message in messages],
        message_count=message_count,
        deleted_at_ms=deleted_at_ms,
        compactions_json=[json.dumps(c, sort_keys=True, separators=(",", ":")) for c in comp_list],
        mode=mode,
        permission_mode=permission_mode,
        scheduled_run=bool(row["scheduled_run"]) if "scheduled_run" in keys else False,
        worktree_json=json.dumps(worktree, sort_keys=True, separators=(",", ":")) if worktree else "",
    )


def _turn_result_message(result):
    return host_pb2.TurnResult(
        turn_id=result["turnId"],
        session_id=result["sessionId"],
        task_id=result.get("taskId", ""),
        status=result["status"],
        runtime_generation=result["runtimeGeneration"],
        messages_json=[json.dumps(message, sort_keys=True, separators=(",", ":")) for message in result.get("messages", [])],
        usage_json=json.dumps(result["usage"], sort_keys=True, separators=(",", ":")) if result.get("usage") is not None else "",
        notification_json=json.dumps(result["notification"], sort_keys=True, separators=(",", ":")) if result.get("notification") is not None else "",
        error_code=result.get("errorCode") or "",
        result_hash=result.get("resultHash") or "",
        event_revision=result.get("eventRevision", 0),
    )


def _task_message(row, *, lease=False):
    return host_pb2.ExecutionTask(
        session_id=row["session_id"], turn_id=row["turn_id"], task_id=row["id"],
        parent_tool_call_id=row["parent_tool_call_id"], runtime_generation=row["runtime_generation"],
        owner=row["owner"], lease_token=row["lease_token"] if lease else "",
        lease_expires_at_ms=row["lease_expires_at_ms"], status=row["status"],
        report=row["report"], error_code=row["error_code"],
    )


def _turn_admission_message(turn):
    return host_pb2.TurnAdmission(
        found=turn.get("found", True),
        turn_id=turn.get("id", ""),
        session_id=turn.get("session_id", ""),
        task_id=turn.get("task_id") or "",
        runtime_generation=turn.get("runtime_generation", 0),
        owner=turn.get("owner", ""),
        lease_token=turn.get("lease_token", ""),
        lease_expires_at_ms=turn.get("lease_expires_at_ms", 0),
        status=turn.get("status", ""),
        queue_position=turn.get("queue_position", 0),
    )


def _turn_cancellation_message(result):
    return host_pb2.TurnCancellation(
        turn_id=result["turnId"],
        session_id=result["sessionId"],
        task_id=result.get("taskId", ""),
        status=result["status"],
        cancellation_requested=result["cancellationRequested"],
        runtime_generation=result["runtimeGeneration"],
        event_revision=result.get("eventRevision", 0),
        result_hash=result.get("resultHash", ""),
    )


def _turn_state_message(turn):
    result = json.loads(turn["result_json"]) if turn["result_json"] else {}
    return host_pb2.TurnState(
        turn_id=turn["id"],
        session_id=turn["session_id"],
        task_id=turn["task_id"] or "",
        status=turn["status"],
        runtime_generation=turn["runtime_generation"],
        owner=turn["owner"],
        lease_expires_at_ms=turn["lease_expires_at_ms"],
        error_code=turn["error_code"] or "",
        result_hash=result.get("resultHash", ""),
        queue_position=turn["queue_position"],
    )


def _event_message(row):
    return host_pb2.HostEvent(
        event_id=row["event_id"],
        revision=row["revision"],
        type=row["type"],
        session_id=row["session_id"],
        payload_json=row["payload_json"],
        terminal=bool(row["terminal"]),
    )


def _mcp_server_message(server: dict[str, Any]) -> host_pb2.McpServerRecord:
    return host_pb2.McpServerRecord(
        id=str(server.get("id") or ""),
        label=str(server.get("label") or ""),
        transport=str(server.get("transport") or "stdio"),
        command=str(server.get("command") or ""),
        args=list(server.get("args") or []),
        env=dict(server.get("env") or {}),
        url=str(server.get("url") or ""),
        headers=dict(server.get("headers") or {}),
        timeout_seconds=int(server.get("timeout_seconds") or 0),
        enabled=bool(server.get("enabled", True)),
        scope_json=str(server.get("scope_json") or "{}"),
        description=str(server.get("description") or ""),
        level=str(server.get("level") or "global"),
        project_path=str(server.get("project_path") or ""),
        created_at_ms=int(server.get("created_at_ms") or 0),
        updated_at_ms=int(server.get("updated_at_ms") or 0),
    )

def _artifact_message(value):
    return host_pb2.Artifact(
        id=value["id"], session_id=value["sessionId"], size=value["size"],
        sha256=value["sha256"], media_type=value["mediaType"],
    )


def _project_group_message(group):
    message = host_pb2.ProjectGroup(
        id=group["id"],
        name=group["name"],
        primary_path=group["primaryPath"],
        created_at_ms=group["createdAt"],
        updated_at_ms=group["updatedAt"],
        pinned=group["pinned"],
        last_opened_at_ms=group["lastOpenedAt"],
        legacy=group.get("legacy", False),
        detached_paths=group.get("detachedPaths", []),
    )
    message.roots.extend(
        host_pb2.ProjectGroupRoot(
            path=root["path"], name=root["name"], position=root["position"]
        )
        for root in group["roots"]
    )
    return message


def _credential_message(record: dict[str, Any]) -> host_pb2.CredentialRecord:
    return host_pb2.CredentialRecord(
        credential_id=record["id"],
        credential_type=record.get("credential_type", "user"),
        purpose=record.get("purpose", ""),
        secret_ref=record.get("secret_ref", ""),
        has_secret=bool(record.get("has_secret", False)),
        description=record.get("description", ""),
        created_at_ms=record["created_at_ms"],
        updated_at_ms=record["updated_at_ms"],
    )


def _provider_message(provider: dict[str, Any]) -> host_pb2.ProviderRecord:
    return host_pb2.ProviderRecord(
        id=str(provider.get("id") or ""),
        name=str(provider.get("name") or ""),
        vendor_key=str(provider.get("vendor_key") or "custom"),
        base_url=str(provider.get("base_url") or ""),
        api_style=str(provider.get("api_style") or ""),
        auth_kind=str(provider.get("auth_kind") or "api_key_and_base_url"),
        secret_ref=str(provider.get("secret_ref") or ""),
        has_secret=bool(provider.get("has_secret", False)),
        models_json=str(provider.get("models_json") or "[]"),
        default_model_id=str(provider.get("default_model_id") or ""),
        config_json=str(provider.get("config_json") or "{}"),
        enabled=bool(provider.get("enabled", True)),
        created_at_ms=int(provider.get("created_at_ms") or 0),
        updated_at_ms=int(provider.get("updated_at_ms") or 0),
    )


def _queue_message(entry: dict[str, Any]) -> host_pb2.QueueEntry:
    return host_pb2.QueueEntry(
        id=entry["id"],
        session_id=entry["sessionId"],
        principal=entry["principal"],
        idempotency_key=entry.get("idempotencyKey") or "",
        input_hash=entry["inputHash"],
        content=entry["content"],
        attachments_json=json.dumps(entry.get("attachments"), separators=(",", ":")) if entry.get("attachments") is not None else "",
        session_message_id=entry.get("sessionMessageId") or "",
        user_message_id=entry.get("userMessageId") or "",
        voice_origin_json=json.dumps(entry.get("voice_origin"), separators=(",", ":")) if entry.get("voice_origin") is not None else "",
        permission_mode=entry["permissionMode"],
        position=entry["position"],
        priority=entry.get("priority") if entry.get("priority") is not None else 0,
        created_at=entry["createdAt"],
    )


def _private_directory(path: Path) -> None:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.stat()
    if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
        raise PermissionError("Python Host requires owner-only state directories")


class HostControlServicer(host_pb2_grpc.HostControlServicer):
    def __init__(self, store: HostStore, auth_token: str, *, fail_commit_once: bool = False) -> None:
        if len(auth_token) != 64 or any(char not in "0123456789abcdef" for char in auth_token):
            raise ValueError("Host bootstrap requires a 256-bit token")
        self._store = store
        self._auth_token = auth_token
        # Test launchers may inject one internal SQLite commit failure. There
        # is deliberately no RPC or model-controlled trigger for this seam.
        self._fail_commit_once = fail_commit_once
        self._subscriptions: dict[str, int] = {}
        self._notification_queues: set[asyncio.Queue[tuple[str, str]]] = set()
        self._loop = asyncio.get_running_loop()

    def notify(self, method: str, params: dict) -> None:
        value = (method, json.dumps(params, sort_keys=True, separators=(",", ":")))
        def publish() -> None:
            for queue in tuple(self._notification_queues):
                try:
                    queue.put_nowait(value)
                except asyncio.QueueFull:
                    pass

        self._loop.call_soon_threadsafe(publish)

    async def _authorize(self, context) -> None:
        tokens = [
            value for key, value in context.invocation_metadata() if key == "x-pi-host-token"
        ]
        if len(tokens) != 1 or not secrets.compare_digest(tokens[0], self._auth_token):
            await context.abort(grpc.StatusCode.UNAUTHENTICATED, "trusted Host client required")

    async def Health(self, request, context):
        await self._authorize(context)
        return host_pb2.HealthResponse(
            status="SERVING", host_version=HOST_VERSION, protocol_version=PROTOCOL_VERSION
        )

    async def Handshake(self, request, context):
        await self._authorize(context)
        if request.protocol_version != PROTOCOL_VERSION:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, "unsupported protocol version")
        if request.principal != "electron-main":
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, "unsupported client principal")
        return host_pb2.HandshakeResponse(
            protocol_version=PROTOCOL_VERSION,
            host_version=HOST_VERSION,
            server_principal="python-host",
            capabilities=[
                "sessions", "workspace.read", "workspace.search", "workspace.write", "workspace.edit", "workspace.shell", "capabilities.revoke", "events.snapshot",
                "events.subscribe", "project.groups", "turn.lease", "turn.queue", "turn.cancel", "task.lease", "artifacts.read",
                "providers", "credentials.provider", "provider.secret", "credentials.user", "credentials.mcp", "network.outbound",
                "browser", "mcp", "mcp.servers", "mcp.call", "plugin", "plugin.call", "credentials.plugin",
                "config-sync", "turn.durable-prompt", "sessions.history-window",
            ],
        )

    async def ListProjectGroups(self, request, context):
        await self._authorize(context)
        return host_pb2.ProjectGroups(
            groups=[_project_group_message(group) for group in self._store.list_project_groups()]
        )

    async def GetSettings(self, request, context):
        await self._authorize(context)
        settings = self._store.get_setting("app")
        return host_pb2.SettingsResponse(
            settings_json=json.dumps(settings if isinstance(settings, dict) else {}, separators=(",", ":"), allow_nan=False)
        )

    async def SetSettings(self, request, context):
        await self._authorize(context)
        try:
            settings = _strict_json_loads(request.settings_json)
        except (TypeError, ValueError):
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "invalid settings JSON")
        if not isinstance(settings, dict):
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "settings must be an object")
        settings = self._store.update_setting("app", settings)
        return host_pb2.SettingsResponse(
            settings_json=json.dumps(settings, separators=(",", ":"), allow_nan=False)
        )

    async def GetState(self, request, context):
        await self._authorize(context)
        found, value = self._store.get_state_entry(request.namespace, request.key)
        return host_pb2.StateResponse(
            found=found,
            value_json=json.dumps(value, separators=(",", ":"), allow_nan=False) if found else "",
        )

    async def UpdateState(self, request, context):
        await self._authorize(context)
        try:
            value = _strict_json_loads(request.value_json)
            value = self._store.update_state(
                request.namespace,
                request.key,
                value,
                merge_object=request.merge_object,
            )
        except (TypeError, ValueError, json.JSONDecodeError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        return host_pb2.StateResponse(
            found=True, value_json=json.dumps(value, separators=(",", ":"), allow_nan=False)
        )

    async def DeleteState(self, request, context):
        await self._authorize(context)
        return host_pb2.DeleteStateResponse(
            deleted=self._store.delete_state(request.namespace, request.key)
        )

    async def CreateProjectGroup(self, request, context):
        await self._authorize(context)
        try:
            group = self._store.create_project_group(request.name, list(request.folders))
            return host_pb2.ProjectGroupResponse(group=_project_group_message(group))
        except (ValueError, OSError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def UpdateProjectGroup(self, request, context):
        await self._authorize(context)
        try:
            group = self._store.update_project_group(
                request.group_id,
                request.name,
                list(request.folders),
                request.primary or None,
            )
            return host_pb2.ProjectGroupResponse(group=_project_group_message(group))
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
        except (ValueError, OSError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def RenameProjectGroup(self, request, context):
        await self._authorize(context)
        try:
            group = self._store.rename_project_group(request.group_id, request.name)
            return host_pb2.ProjectGroupResponse(group=_project_group_message(group))
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except (ValueError, OSError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def GetProjectGroupMemory(self, request, context):
        await self._authorize(context)
        try:
            memory = self._store.get_project_group_memory(request.group_id)
            return host_pb2.ProjectMemoryResponse(memory_json=json.dumps(memory, sort_keys=True))
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))

    async def SetProjectGroupMemory(self, request, context):
        await self._authorize(context)
        try:
            entries = json.loads(request.entries_json)
            memory = self._store.set_project_group_memory(request.group_id, entries)
            return host_pb2.ProjectMemoryResponse(memory_json=json.dumps(memory, sort_keys=True))
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except (ValueError, OSError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def GetProjectGroupInstructions(self, request, context):
        await self._authorize(context)
        try:
            return host_pb2.ProjectInstructionsResponse(
                content=self._store.get_project_group_instructions(request.group_id)
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))

    async def SetProjectGroupInstructions(self, request, context):
        await self._authorize(context)
        try:
            return host_pb2.ProjectInstructionsResponse(
                content=self._store.set_project_group_instructions(
                    request.group_id, request.content
                )
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except (ValueError, OSError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def GetProjectGroupContext(self, request, context):
        await self._authorize(context)
        try:
            value = self._store.project_group_context(request.path)
            if value is None:
                return host_pb2.ProjectGroupContextResponse(found=False)
            context_message = host_pb2.ProjectGroupContext(
                group_id=value["groupId"],
                instructions=value["instructions"],
                memory_json=json.dumps(value["memory"], sort_keys=True),
            )
            context_message.roots.extend(
                host_pb2.ProjectGroupRoot(
                    path=root["path"], name=root["name"], position=root["position"]
                )
                for root in value["roots"]
            )
            return host_pb2.ProjectGroupContextResponse(found=True, context=context_message)
        except (ValueError, OSError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def ReplaceProjectGroupSessionRoots(self, request, context):
        await self._authorize(context)
        try:
            self._store.replace_project_group_session_roots(list(request.session_roots))
            return host_pb2.ReplaceProjectGroupSessionRootsResponse(replaced=True)
        except (TypeError, ValueError, OSError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def CreateSession(self, request, context):
        await self._authorize(context)
        try:
            return _session_message(await asyncio.to_thread(
                self._store.create_session,
                request.project_root, request.title, request.idempotency_key, request.isolated,
            ))
        except WorktreeError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, f"{error.code}: {error.message}")
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
                return
            await context.abort(grpc.StatusCode.INTERNAL, str(error))
        except (ValueError, OSError):
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "invalid session request")

    async def GetSession(self, request, context):
        await self._authorize(context)
        try:
            if request.metadata_only:
                return self._session_metadata(request.session_id)
            if not request.HasField("window"):
                detail = self._store.get_session_detail(
                    request.session_id,
                    exclude_turn_id=request.runtime_history_turn_id,
                    exclude_user_message_id=request.runtime_history_user_message_id,
                )
                return _session_message(detail, detail["messages"], detail.get("compactions", ()))
            window = request.window
            around = window.message_around.strip()
            before = window.message_before if window.HasField("message_before") else None
            limit = window.message_limit if window.HasField("message_limit") else 100
            content_limit = window.content_limit if window.HasField("content_limit") else (64 * 1024 if around else None)
            if (not limit or content_limit == 0 or
                    (around and (before is not None or not window.HasField("message_limit")))):
                raise ValueError("invalid session history window")
            with self._store.session_transcript_window(request.session_id, before, around, limit) as rows:
                if rows is None:
                    return host_pb2.Session()
                response = self._session_metadata(request.session_id, rows[0])
                return project_session_window(
                    response, rows, content_limit, self._store.list_compactions(request.session_id, display=True),
                )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except OverflowError as error:
            await context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED, str(error))

    def _session_metadata(self, session_id, session=None):
        response = _session_message(session if session is not None else self._store.get_session(session_id))
        active = self._store.active_session_turn(session_id)
        if active:
            response.active_turn_id = active["id"]
            response.active_turn_status = active["status"]
        return response

    async def ListSessions(self, request, context):
        await self._authorize(context)
        include_archived = (
            request.include_archived
            if request.HasField("include_archived")
            else True
        )
        include_deleted = (
            request.include_deleted
            if request.HasField("include_deleted")
            else False
        )
        return host_pb2.Sessions(
            sessions=[
                _session_message(row)
                for row in self._store.list_sessions(
                    include_archived=include_archived,
                    include_deleted=include_deleted,
                    project_root=request.project_root,
                )
            ]
        )

    async def RenameSession(self, request, context):
        await self._authorize(context)
        try:
            session = self._store.rename_session(
                request.session_id, request.title, request.idempotency_key
            )
            return _session_message(session)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
            else:
                await context.abort(grpc.StatusCode.INTERNAL, str(error))

    async def ArchiveSession(self, request, context):
        await self._authorize(context)
        try:
            session = self._store.archive_session(
                request.session_id, request.idempotency_key
            )
            return _session_message(session)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
            else:
                await context.abort(grpc.StatusCode.INTERNAL, str(error))

    async def RestoreSession(self, request, context):
        await self._authorize(context)
        try:
            session = self._store.restore_session(
                request.session_id, request.idempotency_key
            )
            return _session_message(session)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
            else:
                await context.abort(grpc.StatusCode.INTERNAL, str(error))

    async def DeleteSession(self, request, context):
        await self._authorize(context)
        try:
            res = await asyncio.to_thread(
                self._store.delete_session,
                request.session_id,
                request.mode or "trash",
                request.idempotency_key,
            )
            return host_pb2.DeleteSessionResponse(
                ok=bool(res.get("ok")),
                session_id=str(res.get("sessionId", "")),
                mode=str(res.get("mode", "")),
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
            else:
                await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))

    async def MoveSessionProject(self, request, context):
        await self._authorize(context)
        try:
            session = await asyncio.to_thread(
                self._store.move_session_project,
                request.session_id,
                request.project_root,
                request.idempotency_key,
            )
            return _session_message(session)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
            else:
                await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))

    async def SearchSessions(self, request, context):
        await self._authorize(context)
        try:
            result = await asyncio.to_thread(
                self._store.search_sessions,
                request.query,
                offset=request.offset,
                limit=request.limit or 30,
                include_archived=request.include_archived,
            )
            hits = []
            for hit in result.get("hits", []):
                session_proto = _session_message(hit["session"])
                matches_proto = [
                    host_pb2.SessionMessageMatch(
                        message_id=m["messageId"],
                        role=m["role"],
                        created_at=m["createdAt"],
                        snippet=m["snippet"],
                    )
                    for m in hit.get("matches", [])
                ]
                hits.append(
                    host_pb2.SessionMatch(
                        session=session_proto,
                        project_name=hit.get("projectName", ""),
                        metadata_match=bool(hit.get("metadataMatch", False)),
                        message_count=int(hit.get("messageCount", 0)),
                        matches=matches_proto,
                    )
                )
            next_offset = result.get("nextOffset")
            return host_pb2.SearchSessionsResponse(
                hits=hits,
                next_offset=next_offset if next_offset is not None else 0,
                has_more=next_offset is not None,
            )
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def _config_sync_call(self, method: str, request, context):
        await self._authorize(context)
        try:
            params = _strict_json_loads(request.params_json or "{}")
        except (TypeError, ValueError, json.JSONDecodeError):
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "invalid config sync parameters")
        if not isinstance(params, dict):
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "config sync parameters must be an object")
        try:
            if method == "configSync.getState":
                result = await asyncio.to_thread(self._store.config_sync.state)
            elif method == "configSync.test":
                result = await asyncio.to_thread(self._store.config_sync.test, params)
            elif method == "configSync.configure":
                result = await asyncio.to_thread(self._store.config_sync.configure, params)
            elif method == "configSync.syncNow":
                result = await asyncio.to_thread(self._store.config_sync.sync_now)
            elif method == "configSync.pause":
                result = await asyncio.to_thread(self._store.config_sync.pause, bool(params.get("paused", True)))
            elif method == "configSync.unlock":
                result = await asyncio.to_thread(self._store.config_sync.unlock, params)
            elif method == "configSync.approve":
                result = await asyncio.to_thread(self._store.config_sync.approve, params)
            elif method == "configSync.reject":
                result = await asyncio.to_thread(self._store.config_sync.reject, params)
            elif method == "configSync.mapProject":
                result = await asyncio.to_thread(self._store.config_sync.map_project, params)
            elif method == "configSync.listHistory":
                result = await asyncio.to_thread(self._store.config_sync.list_history)
            elif method == "configSync.restore":
                result = await asyncio.to_thread(self._store.config_sync.restore, params)
            elif method == "configSync.changePassword":
                result = await asyncio.to_thread(self._store.config_sync.change_password, params)
            elif method == "configSync.disconnect":
                result = await asyncio.to_thread(self._store.config_sync.disconnect)
            else:
                await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "unknown config sync method")
            return host_pb2.ConfigSyncResponse(
                result_json=json.dumps(result, sort_keys=True, separators=(",", ":"), allow_nan=False)
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, str(error))
        except ValueError as error:
            message = str(error)
            if message.startswith("CONFIG_SYNC_AUTH"):
                code = grpc.StatusCode.UNAUTHENTICATED
            elif message.startswith("CONFIG_SYNC_NETWORK") or message.startswith("CONFIG_SYNC_REMOTE"):
                code = grpc.StatusCode.UNAVAILABLE
            elif message.startswith("CONFIG_SYNC_LIMIT_EXCEEDED"):
                code = grpc.StatusCode.RESOURCE_EXHAUSTED
            elif message.startswith("CONFIG_SYNC_LOCKED"):
                code = grpc.StatusCode.FAILED_PRECONDITION
            elif message.startswith("CONFIG_SYNC_CONFLICT"):
                code = grpc.StatusCode.ABORTED
            elif message.startswith("CONFIG_SYNC_TIMEOUT"):
                code = grpc.StatusCode.DEADLINE_EXCEEDED
            else:
                code = grpc.StatusCode.INVALID_ARGUMENT
            await context.abort(code, message)

    async def ConfigSyncGetState(self, request, context):
        return await self._config_sync_call("configSync.getState", request, context)

    async def ConfigSyncTest(self, request, context):
        return await self._config_sync_call("configSync.test", request, context)

    async def ConfigSyncConfigure(self, request, context):
        return await self._config_sync_call("configSync.configure", request, context)

    async def ConfigSyncSyncNow(self, request, context):
        return await self._config_sync_call("configSync.syncNow", request, context)

    async def ConfigSyncPause(self, request, context):
        return await self._config_sync_call("configSync.pause", request, context)

    async def ConfigSyncUnlock(self, request, context):
        return await self._config_sync_call("configSync.unlock", request, context)

    async def ConfigSyncApprove(self, request, context):
        return await self._config_sync_call("configSync.approve", request, context)

    async def ConfigSyncReject(self, request, context):
        return await self._config_sync_call("configSync.reject", request, context)

    async def ConfigSyncMapProject(self, request, context):
        return await self._config_sync_call("configSync.mapProject", request, context)

    async def ConfigSyncListHistory(self, request, context):
        return await self._config_sync_call("configSync.listHistory", request, context)

    async def ConfigSyncRestore(self, request, context):
        return await self._config_sync_call("configSync.restore", request, context)

    async def ConfigSyncChangePassword(self, request, context):
        return await self._config_sync_call("configSync.changePassword", request, context)

    async def ConfigSyncDisconnect(self, request, context):
        return await self._config_sync_call("configSync.disconnect", request, context)

    async def ExecuteDesktopRpc(self, request, context):
        await self._authorize(context)
        if not request.method or len(request.method) > 128:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "desktop RPC method is required")
        try:
            params = _strict_json_loads(request.params_json or "{}")
        except (TypeError, ValueError, json.JSONDecodeError):
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "invalid desktop RPC parameters")
        if not isinstance(params, dict):
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "desktop RPC parameters must be an object")
        try:
            result = await asyncio.to_thread(self._store._desktop_rpc, request.method, params)
            return host_pb2.DesktopRpcResponse(
                result_json=json.dumps(result, sort_keys=True, separators=(",", ":"), allow_nan=False)
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except NotImplementedError as error:
            await context.abort(grpc.StatusCode.UNIMPLEMENTED, str(error))
        except WorktreeError as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, f"{error.code}: {error.message}")
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
            else:
                await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))

    async def _task_operation(self, context, operation, *, lease=False):
        await self._authorize(context)
        try:
            return _task_message(operation(), lease=lease)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
        except OverflowError as error:
            await context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED, str(error))
        except RuntimeError as error:
            await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def BeginTask(self, request, context):
        return await self._task_operation(context, lambda: self._store.begin_task(
            request.turn_id, request.session_id, request.task_id, request.parent_tool_call_id,
            request.runtime_generation, request.owner, request.lease_token,
        ), lease=True)

    async def RenewTaskLease(self, request, context):
        return await self._task_operation(context, lambda: self._store.renew_task_lease(
            request.turn_id, request.session_id, request.task_id, request.runtime_generation,
            request.owner, request.lease_token,
        ), lease=True)

    async def CommitTaskResult(self, request, context):
        lease = request.lease
        return await self._task_operation(context, lambda: self._store.commit_task_result(
            lease.turn_id, lease.session_id, lease.task_id, lease.runtime_generation,
            lease.owner, lease.lease_token, request.status, request.report, request.error_code,
        ))

    async def GetTask(self, request, context):
        return await self._task_operation(context, lambda: self._store.get_task(
            request.session_id, request.task_id,
        ))

    async def BeginTurn(self, request, context):
        await self._authorize(context)
        try:
            user_message = _strict_json_loads(request.user_message_json) if request.HasField("user_message_json") else None
            if request.HasField("user_message_json") and not isinstance(user_message, dict):
                raise ValueError("admitted user message must be a JSON object")
            turn = self._store.begin_turn(
                request.session_id,
                runtime_generation=request.runtime_generation,
                owner=request.owner,
                task_id=request.task_id,
                idempotency_key=request.idempotency_key,
                user_message=user_message,
                session_message_id=request.session_message_id,
            )
            return _turn_admission_message(turn)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except RuntimeError as error:
            if str(error) in {"TURN_BUSY", "TURN_QUEUE_PENDING"}:
                await context.abort(grpc.StatusCode.ABORTED, str(error))
                return
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
                return
            if str(error).startswith("CONFLICT:"):
                await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
                return
            await context.abort(grpc.StatusCode.INTERNAL, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def EnqueueTurn(self, request, context):
        await self._authorize(context)
        try:
            turn = self._store.enqueue_turn(
                request.session_id,
                runtime_generation=request.runtime_generation,
                owner=request.owner,
                task_id=request.task_id,
                idempotency_key=request.idempotency_key,
            )
            return _turn_admission_message(turn)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
            elif str(error) == "TURN_QUEUE_FULL":
                await context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED, str(error))
            else:
                await context.abort(grpc.StatusCode.INTERNAL, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def StartNextTurn(self, request, context):
        await self._authorize(context)
        try:
            turn = self._store.start_next_turn(
                request.session_id,
                runtime_generation=request.runtime_generation,
                owner=request.owner,
                turn_id=request.turn_id,
                idempotency_key=request.idempotency_key,
            )
            return _turn_admission_message(turn)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
            elif str(error) in {"TURN_BUSY", "TURN_NOT_QUEUED"}:
                await context.abort(grpc.StatusCode.ABORTED, str(error))
            else:
                await context.abort(grpc.StatusCode.INTERNAL, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def CancelTurn(self, request, context):
        await self._authorize(context)
        try:
            result = self._store.cancel_turn(
                request.turn_id,
                request.session_id,
                runtime_generation=request.runtime_generation,
                owner=request.owner,
                lease_token=request.lease_token,
                idempotency_key=request.idempotency_key,
            )
            return _turn_cancellation_message(result)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
            else:
                await context.abort(grpc.StatusCode.INTERNAL, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def RenewTurnLease(self, request, context):
        await self._authorize(context)
        try:
            turn = self._store.renew_turn_lease(
                request.turn_id,
                request.session_id,
                request.task_id,
                request.runtime_generation,
                request.owner,
                request.lease_token,
            )
            return _turn_admission_message(turn)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def ReconnectTurn(self, request, context):
        await self._authorize(context)
        try:
            turn = self._store.reconnect_turn(
                request.turn_id,
                request.session_id,
                request.task_id,
                request.runtime_generation,
                request.owner,
                request.lease_token,
            )
            return _turn_admission_message(turn)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def CommitTurnResult(self, request, context):
        await self._authorize(context)
        try:
            if self._fail_commit_once:
                self._fail_commit_once = False
                raise OSError("injected turn commit failure")
            messages = [_strict_json_loads(item) for item in request.messages_json]
            proposal = {
                "turnId": request.turn_id,
                "sessionId": request.session_id,
                "runtimeGeneration": request.runtime_generation,
                "owner": request.owner,
                "leaseToken": request.lease_token,
                "taskId": request.task_id,
                "status": request.status,
                "messages": messages,
            }
            if request.usage_json:
                proposal["usage"] = _strict_json_loads(request.usage_json)
            if request.notification_json:
                proposal["notification"] = _strict_json_loads(request.notification_json)
            if request.error_code:
                proposal["errorCode"] = request.error_code
            return _turn_result_message(self._store.commit_turn_result(proposal))
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
                return
            await context.abort(grpc.StatusCode.INTERNAL, str(error))
        except (TypeError, json.JSONDecodeError, ValueError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except OSError as error:
            await context.abort(grpc.StatusCode.INTERNAL, str(error))

    async def AppendMessage(self, request, context):
        await self._authorize(context)
        try:
            message = _strict_json_loads(request.message_json)
            result = self._store.append_message(request.session_id, message, request.turn_id)
            return host_pb2.AppendMessageResponse(
                ok=bool(result["ok"]), duplicate=bool(result["duplicate"])
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except (TypeError, json.JSONDecodeError, ValueError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def RecordUsage(self, request, context):
        await self._authorize(context)
        try:
            usage = _strict_json_loads(request.usage_json)
            return host_pb2.RecordUsageResponse(
                ok=self._store.record_usage(request.session_id, request.turn_id, usage)
            )
        except (TypeError, json.JSONDecodeError, ValueError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def SaveInflightMessage(self, request, context):
        await self._authorize(context)
        try:
            message = _strict_json_loads(request.message_json)
            saved = self._store.save_inflight_message(
                request.session_id, request.turn_id, message
            )
            return host_pb2.SaveInflightMessageResponse(ok=True, saved=saved)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except (TypeError, json.JSONDecodeError, ValueError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def RecoverInflightMessages(self, request, context):
        await self._authorize(context)
        try:
            return host_pb2.RecoverInflightMessagesResponse(
                ok=True, count=self._store.recover_inflight_messages()
            )
        except OSError as error:
            await context.abort(grpc.StatusCode.INTERNAL, str(error))

    async def QueuePush(self, request, context):
        await self._authorize(context)
        try:
            result = self._store.queue_push({
                "id": request.id,
                "sessionId": request.session_id,
                "principal": request.principal,
                "idempotencyKey": request.idempotency_key or None,
                "inputHash": request.input_hash,
                "content": request.content,
                "attachments": _strict_json_loads(request.attachments_json) if request.attachments_json else None,
                "sessionMessageId": request.session_message_id or None,
                "userMessageId": request.user_message_id or None,
                "voiceOrigin": _strict_json_loads(request.voice_origin_json) if request.voice_origin_json else None,
                "permissionMode": request.permission_mode,
            })
            return _queue_message(result)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except RuntimeError as error:
            await context.abort(grpc.StatusCode.ALREADY_EXISTS if str(error) == "IDEMPOTENCY_CONFLICT" else grpc.StatusCode.RESOURCE_EXHAUSTED, str(error))
        except (TypeError, ValueError, json.JSONDecodeError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def QueueList(self, request, context):
        await self._authorize(context)
        return host_pb2.QueueEntries(entries=[
            _queue_message(entry) for entry in self._store.queue_list(request.session_id)
        ])

    async def QueueRemove(self, request, context):
        await self._authorize(context)
        return host_pb2.QueueRemoveResponse(removed=self._store.queue_remove(request.id))

    async def QueuePrioritize(self, request, context):
        await self._authorize(context)
        try:
            return _queue_message(self._store.queue_prioritize(request.id))
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))

    async def QueueReorder(self, request, context):
        await self._authorize(context)
        try:
            return host_pb2.QueueReorderResponse(
                moved=self._store.queue_reorder(request.id, request.direction)
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def ListNotifications(self, request, context):
        await self._authorize(context)
        result = self._store.list_notifications(
            unread_only=request.unread_only, limit=request.limit or 50
        )
        return host_pb2.NotificationsResponse(
            notifications=[host_pb2.NotificationRecord(
                id=item["id"], kind=item["kind"], session_id=item["sessionId"],
                session_title=item["sessionTitle"], turn_id=item["turnId"],
                error_code=item.get("errorCode") or "", created_at=item["createdAt"],
                read_at=item.get("readAt") or "",
            ) for item in result["notifications"]],
            unread_count=result["unreadCount"],
        )

    async def MarkNotificationRead(self, request, context):
        await self._authorize(context)
        return host_pb2.NotificationMutationResponse(
            ok=self._store.mark_notification_read(request.id)
        )

    async def MarkAllNotificationsRead(self, request, context):
        await self._authorize(context)
        self._store.mark_all_notifications_read()
        return host_pb2.NotificationMutationResponse(ok=True)

    async def ClearNotifications(self, request, context):
        await self._authorize(context)
        self._store.clear_notifications()
        return host_pb2.NotificationMutationResponse(ok=True)

    async def GetTurn(self, request, context):
        await self._authorize(context)
        try:
            row = self._store.get_turn(request.turn_id)
            if not row["result_json"]:
                return host_pb2.TurnResult(
                    turn_id=row["id"], session_id=row["session_id"],
                    task_id=row["task_id"] or "",
                    status=row["status"], runtime_generation=row["runtime_generation"],
                    error_code=row["error_code"] or "",
                )
            return _turn_result_message(json.loads(row["result_json"]))
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except (TypeError, json.JSONDecodeError) as error:
            await context.abort(grpc.StatusCode.INTERNAL, str(error))

    async def GrantCapability(self, request, context):
        await self._authorize(context)
        try:
            row = self._store.grant_capability(
                request.session_id,
                request.project_root,
                request.capability,
                request.capability_class,
                request.idempotency_key,
            )
            return host_pb2.CapabilityGrant(
                id=row["id"],
                session_id=row["session_id"],
                project_root=row["project_root"],
                capability=row["capability"],
                capability_class=row["capability_class"],
                revoked=bool(row["revoked"]),
                created_at_ms=row["created_at_ms"],
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, str(error))
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
                return
            await context.abort(grpc.StatusCode.INTERNAL, str(error))
        except (ValueError, OSError):
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "invalid capability scope")

    async def RevokeCapability(self, request, context):
        await self._authorize(context)
        try:
            row = self._store.revoke_capability(
                request.session_id, request.project_root, request.grant_id,
            )
            return host_pb2.CapabilityGrant(
                id=row["id"],
                session_id=row["session_id"],
                project_root=row["project_root"],
                capability=row["capability"],
                capability_class=row["capability_class"],
                revoked=bool(row["revoked"]),
                created_at_ms=row["created_at_ms"],
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, str(error))
        except (ValueError, OSError):
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "invalid capability scope")

    async def ExecuteTool(self, request, context):
        await self._authorize(context)
        if request.tool_name not in {"Read", "Glob", "Grep", "Write", "Edit", "Bash"}:
            await context.abort(grpc.StatusCode.UNIMPLEMENTED, "unsupported workspace tool")
        if request.tool_name in {"Glob", "Grep", "Bash"} and not request.turn_id:
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, "TURN_LEASE")
        expected_principal = "agent-runtime" if request.turn_id else "electron-main"
        if request.principal not in ("", expected_principal):
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, "invalid tool principal")
        cancellation = threading.Event()
        context.add_done_callback(lambda _: cancellation.set())
        try:
            args = json.loads(request.args_json)
            if not isinstance(args, dict):
                raise ValueError("tool arguments must be a JSON object")
            result = await asyncio.to_thread(
                self._store.execute_search if request.tool_name in {"Glob", "Grep"} else
                self._store.execute_shell if request.tool_name == "Bash" else
                self._store.execute_write if request.tool_name == "Write" else
                self._store.execute_edit if request.tool_name == "Edit" else self._store.execute_read,
                *( (request.session_id, request.tool_name, request.tool_call_id, args, request.idempotency_key)
                   if request.tool_name in {"Glob", "Grep"} else
                   (request.session_id, request.tool_call_id, args, request.idempotency_key) ),
                turn_id=request.turn_id,
                task_id=request.task_id,
                runtime_generation=request.runtime_generation,
                owner=request.owner,
                lease_token=request.lease_token,
                principal=expected_principal,
                cancelled=cancellation.is_set,
            )
            content = [host_pb2.ToolContent(kind=item["kind"], text=item.get("text", ""), json=item.get("json", "")) for item in result["content"]]
            metadata = {key: result[key] for key in (
                "tag", "header", "ops", "deleted", "path", "movedFrom", "matches", "files", "counts",
                "count", "truncated", "notice", "tags", "exitCode", "commandShellId", "stdout", "stderr",
                "backgroundTaskId", "command",
                "review",
            ) if key in result}
            if metadata:
                content.append(host_pb2.ToolContent(kind="json", json=json.dumps(metadata, sort_keys=True)))
            return host_pb2.ToolResult(
                status=result["status"],
                content=content,
                truncated=result["truncated"],
                event_revision=result.get("eventRevision", 0),
                result_hash=result["sha256"],
                artifact=_artifact_message(result["artifact"]) if "artifact" in result else None,
                error_code=result.get("errorCode", ""),
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            if str(error).startswith("TASK_") or str(error) in {
                "TURN_TASK", "TURN_INTERRUPTED", "TURN_TERMINAL", "RUNTIME_GENERATION",
                "TURN_OWNER", "TURN_LEASE", "TURN_CANCELLED", "LEASE_EXPIRED",
            }:
                await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, str(error))
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
                return
            await context.abort(grpc.StatusCode.INTERNAL, str(error))
        except InterruptedError:
            await context.abort(grpc.StatusCode.CANCELLED, "Workspace operation cancelled")
        except TimeoutError:
            await context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED, "Workspace search exceeded its time budget")
        except EditError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, f"{error.code}: {error}")
        except FileNotFoundError:
            await context.abort(grpc.StatusCode.NOT_FOUND, f"{request.tool_name} file not found")
        except OSError:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, f"{request.tool_name} path cannot be opened safely")
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        finally:
            # gRPC may cancel the awaiting task without updating context.cancelled().
            cancellation.set()

    async def ReadArtifact(self, request, context):
        await self._authorize(context)
        cancellation = threading.Event()
        context.add_done_callback(lambda _: cancellation.set())
        try:
            result = await asyncio.to_thread(
                self._store.read_artifact, request.session_id, request.artifact_id,
                request.offset, request.length, principal="electron-main",
                cancelled=cancellation.is_set,
            )
            return host_pb2.ArtifactChunk(
                artifact=_artifact_message(result["artifact"]), offset=result["offset"],
                data=result["data"], eof=result["eof"],
            )
        except (KeyError, FileNotFoundError):
            await context.abort(grpc.StatusCode.NOT_FOUND, "Artifact not found")
        except PermissionError:
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, "Artifact unavailable to this Session")
        except InterruptedError:
            await context.abort(grpc.StatusCode.CANCELLED, "Artifact retrieval cancelled")
        except (ValueError, OSError):
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "Invalid Artifact range or corrupted content")
        finally:
            cancellation.set()

    async def GetSnapshot(self, request, context):
        await self._authorize(context)
        try:
            snapshot = self._store.snapshot(
                request.session_id, request.last_seen_revision, request.snapshot_revision
            )
            return host_pb2.Snapshot(
                session=_session_message(snapshot["session"], snapshot["messages"], snapshot.get("compactions", ())),
                session_id=request.session_id,
                event_revision=snapshot["event_revision"],
                events=[_event_message(row) for row in snapshot["events"]],
                requires_full_refresh=snapshot["requires_full_refresh"],
                has_more=snapshot["has_more"],
                next_revision=snapshot["next_revision"],
                turns=[_turn_state_message(turn) for turn in snapshot["turns"]],
                tasks=[_task_message(task) for task in snapshot["tasks"]],
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except OverflowError as error:
            await context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED, str(error))

    async def SubscribeEvents(self, request, context) -> None:
        await self._authorize(context)
        try:
            rows = self._store.events_after(request.session_id, request.after_revision)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except OverflowError as error:
            await context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED, str(error))
        if (
            sum(self._subscriptions.values()) >= MAX_SUBSCRIPTIONS
            or self._subscriptions.get(request.session_id, 0) >= MAX_SESSION_SUBSCRIPTIONS
        ):
            await context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED, "subscription admission limit")
        self._subscriptions[request.session_id] = self._subscriptions.get(request.session_id, 0) + 1
        revision = request.after_revision
        try:
            await context.send_initial_metadata((("subscription-admitted", "1"),))
            while not context.done():
                for row in rows:
                    await asyncio.wait_for(
                        context.write(_event_message(row)), EVENT_WRITE_TIMEOUT_SECONDS
                    )
                    revision = row["revision"]
                await asyncio.sleep(0.05)
                rows = self._store.events_after(request.session_id, revision)
        except OverflowError as error:
            await context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED, str(error))
        except asyncio.TimeoutError:
            await context.abort(
                grpc.StatusCode.RESOURCE_EXHAUSTED,
                "subscription write timed out; recover with GetSnapshot pagination",
            )
        finally:
            remaining = self._subscriptions[request.session_id] - 1
            if remaining:
                self._subscriptions[request.session_id] = remaining
            else:
                del self._subscriptions[request.session_id]

    async def SubscribeNotifications(self, request, context):
        await self._authorize(context)
        queue: asyncio.Queue[tuple[str, str]] = asyncio.Queue(maxsize=64)
        self._notification_queues.add(queue)
        try:
            while not context.done():
                method, params_json = await queue.get()
                yield host_pb2.HostNotification(method=method, params_json=params_json)
        finally:
            self._notification_queues.discard(queue)

    async def ListProviders(self, request, context):
        await self._authorize(context)
        providers = self._store.list_providers(include_disabled=request.include_disabled)
        return host_pb2.Providers(providers=[_provider_message(p) for p in providers])

    async def GetProvider(self, request, context):
        await self._authorize(context)
        p = self._store.get_provider(request.id)
        if p is None:
            return host_pb2.ProviderResponse(found=False)
        return host_pb2.ProviderResponse(provider=_provider_message(p), found=True)

    async def CreateProvider(self, request, context):
        await self._authorize(context)
        try:
            p = self._store.create_provider(
                id=request.id,
                name=request.name,
                vendor_key=request.vendor_key,
                base_url=request.base_url,
                api_style=request.api_style,
                auth_kind=request.auth_kind,
                models_json=request.models_json,
                default_model_id=request.default_model_id,
                config_json=request.config_json,
                secret_value=request.secret_value,
                enabled=request.enabled if request.HasField("enabled") else True,
            )
            return host_pb2.ProviderResponse(provider=_provider_message(p), found=True)
        except ValueError as error:
            if "already exists" in str(error):
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def UpdateProvider(self, request, context):
        await self._authorize(context)
        try:
            p = self._store.update_provider(
                id=request.id,
                name=request.name if request.name else None,
                vendor_key=request.vendor_key if request.vendor_key else None,
                base_url=request.base_url if request.base_url else None,
                api_style=request.api_style if request.api_style else None,
                auth_kind=request.auth_kind if request.auth_kind else None,
                models_json=request.models_json if request.models_json else None,
                default_model_id=request.default_model_id if request.default_model_id else None,
                config_json=request.config_json if request.config_json else None,
                secret_value=request.secret_value if request.secret_value else None,
                enabled=request.enabled if request.HasField("enabled") else None,
            )
            return host_pb2.ProviderResponse(provider=_provider_message(p), found=True)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def DeleteProvider(self, request, context):
        await self._authorize(context)
        ok = self._store.delete_provider(request.id)
        return host_pb2.DeleteProviderResponse(ok=ok)

    async def SetProviderSecret(self, request, context):
        await self._authorize(context)
        try:
            p = self._store.set_provider_secret(request.id, request.secret_value)
            return host_pb2.ProviderResponse(provider=_provider_message(p), found=True)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))

    async def ResolveProviderSecret(self, request, context):
        await self._authorize(context)
        try:
            res = self._store.resolve_provider_secret(
                session_id=request.session_id,
                provider_id=request.provider_id,
                purpose=request.purpose,
                turn_id=request.turn_id,
                runtime_generation=request.runtime_generation,
                owner=request.owner,
                lease_token=request.lease_token,
                principal=request.principal or "electron-main",
            )
            return host_pb2.ResolveProviderSecretResponse(
                provider_id=res["provider_id"],
                secret_value=res["secret_value"],
                auth_kind=res["auth_kind"],
                base_url=res["base_url"],
                api_style=res["api_style"],
            )
        except PermissionError as error:
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, str(error))
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except ValueError as error:
            if "PROVIDER_SECRET_MISSING" in str(error):
                await context.abort(grpc.StatusCode.FAILED_PRECONDITION, "PROVIDER_SECRET_MISSING")
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def ReorderProviders(self, request, context):
        await self._authorize(context)
        try:
            return host_pb2.ReorderProvidersResponse(moved=self._store.reorder_providers(
                id=request.id, target_id=request.target_id, placement=request.placement,
            ))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def ListProviderModels(self, request, context):
        await self._authorize(context)
        models = self._store.list_provider_models(request.provider_id)
        return host_pb2.ProviderModelsResponse(
            models_json=json.dumps(models, separators=(",", ":")),
        )

    async def CacheProviderModels(self, request, context):
        await self._authorize(context)
        try:
            models = _strict_json_loads(request.models_json) if request.models_json else []
            if not isinstance(models, list):
                raise ValueError("models must be an array")
            cached, result = self._store.cache_provider_models(
                request.provider_id, models, request.complete,
            )
            return host_pb2.ProviderModelsResponse(
                models_json=json.dumps(result, separators=(",", ":")), cached=cached,
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except (TypeError, ValueError, json.JSONDecodeError) as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def SetSecret(self, request, context):
        await self._authorize(context)
        try:
            self._store.set_secret(request.secret_ref, request.value)
            return host_pb2.SecretResponse(ok=True, has=True)
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def DeleteSecret(self, request, context):
        await self._authorize(context)
        try:
            self._store.delete_secret(request.secret_ref)
            return host_pb2.SecretResponse(ok=True, has=False)
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def HasSecret(self, request, context):
        await self._authorize(context)
        try:
            return host_pb2.SecretResponse(has=self._store.has_secret(request.secret_ref))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def GetSecret(self, request, context):
        await self._authorize(context)
        try:
            value = self._store.get_secret(request.secret_ref)
            return host_pb2.SecretResponse(value=value or "", has=value is not None)
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def SetCredential(self, request, context):
        await self._authorize(context)
        try:
            cred = self._store.set_credential(
                id=request.credential_id,
                credential_type=request.credential_type or "user",
                purpose=request.purpose,
                secret_value=request.secret_value,
                description=request.description,
            )
            return host_pb2.CredentialResponse(credential=_credential_message(cred), found=True)
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def GetCredential(self, request, context):
        await self._authorize(context)
        cred = self._store.get_credential(request.credential_id)
        if not cred:
            return host_pb2.CredentialResponse(found=False)
        return host_pb2.CredentialResponse(credential=_credential_message(cred), found=True)

    async def DeleteCredential(self, request, context):
        await self._authorize(context)
        ok = self._store.delete_credential(request.credential_id)
        return host_pb2.DeleteCredentialResponse(ok=ok)

    async def ListCredentials(self, request, context):
        await self._authorize(context)
        creds = self._store.list_credentials(request.credential_type)
        return host_pb2.CredentialsResponse(credentials=[_credential_message(c) for c in creds])

    async def ResolveCredential(self, request, context):
        await self._authorize(context)
        try:
            res = self._store.resolve_credential(
                session_id=request.session_id,
                credential_id=request.credential_id,
                purpose=request.purpose,
                turn_id=request.turn_id,
                runtime_generation=request.runtime_generation,
                owner=request.owner,
                lease_token=request.lease_token,
                principal=request.principal or "electron-main",
            )
            return host_pb2.ResolveCredentialResponse(
                credential_id=res["credential_id"],
                credential_type=res["credential_type"],
                purpose=res["purpose"],
                secret_value=res["secret_value"],
            )
        except PermissionError as error:
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, str(error))
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except ValueError as error:
            if "CREDENTIAL_SECRET_MISSING" in str(error):
                await context.abort(grpc.StatusCode.FAILED_PRECONDITION, "CREDENTIAL_SECRET_MISSING")
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def ExecuteNetworkRequest(self, request, context):
        await self._authorize(context)
        cancellation = threading.Event()
        context.add_done_callback(lambda _: cancellation.set())
        try:
            result = await asyncio.to_thread(
                self._store.execute_network_request,
                request.session_id,
                request.url,
                method=request.method or "GET",
                headers=dict(request.headers),
                body=request.body,
                redirect_policy=request.redirect_policy or "follow",
                credential_id=request.credential_id,
                credential_purpose=request.credential_purpose,
                allowed_destinations=list(request.allowed_destinations),
                timeout_ms=request.timeout_ms or 15000,
                idempotency_key=request.idempotency_key,
                turn_id=request.turn_id,
                task_id="",
                runtime_generation=request.runtime_generation,
                owner=request.owner,
                lease_token=request.lease_token,
                principal=request.principal or "electron-main",
                cancelled=cancellation.is_set,
            )
            return host_pb2.NetworkResponse(
                status=result["status"],
                headers=result["headers"],
                body=result["body"],
                final_url=result["final_url"],
                redirect_count=result["redirect_count"],
                truncated=result["truncated"],
                result_hash=result["result_hash"],
                error_code=result.get("error_code", ""),
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, str(error))
        except TimeoutError:
            await context.abort(grpc.StatusCode.DEADLINE_EXCEEDED, "network request timed out")
        except InterruptedError:
            await context.abort(grpc.StatusCode.CANCELLED, "network request cancelled")
        except ValueError as error:
            msg = str(error)
            if "REDIRECT_DISALLOWED" in msg:
                await context.abort(grpc.StatusCode.INVALID_ARGUMENT, msg)
            elif "TOO_MANY_REDIRECTS" in msg:
                await context.abort(grpc.StatusCode.UNAVAILABLE, msg)
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, msg)
        except OSError as error:
            await context.abort(grpc.StatusCode.UNAVAILABLE, str(error))
        finally:
            cancellation.set()



    async def AdmitBrowserAction(self, request, context):
        await self._authorize(context)
        expected_principal = "agent-runtime" if request.turn_id else "electron-main"
        if request.principal not in ("", expected_principal):
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, "invalid tool principal")
        cancellation = threading.Event()
        context.add_done_callback(lambda _: cancellation.set())
        try:
            result = await asyncio.to_thread(
                self._store.admit_browser_action,
                request.session_id,
                request.action,
                url=request.url,
                path=request.path,
                turn_id=request.turn_id,
                task_id="",
                runtime_generation=request.runtime_generation,
                owner=request.owner,
                lease_token=request.lease_token,
                principal=expected_principal,
                idempotency_key=request.idempotency_key,
                tool_call_id=request.tool_call_id,
                target_details_json=request.target_details_json,
                cancelled=cancellation.is_set,
            )
            return host_pb2.BrowserActionAdmission(
                admitted=result["admitted"],
                session_id=result["sessionId"],
                action=result["action"],
                required_capability=result["requiredCapability"],
                target=result["target"],
                admission_id=result["admissionId"],
                event_revision=result["eventRevision"],
                error_code=result.get("errorCode", ""),
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            if str(error).startswith("TASK_") or str(error) in {
                "TURN_TASK", "TURN_INTERRUPTED", "TURN_TERMINAL", "RUNTIME_GENERATION",
                "TURN_OWNER", "TURN_LEASE", "TURN_CANCELLED", "LEASE_EXPIRED",
            }:
                await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except InterruptedError:
            await context.abort(grpc.StatusCode.CANCELLED, "Browser action cancelled")
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
            await context.abort(grpc.StatusCode.INTERNAL, str(error))
        finally:
            cancellation.set()

    async def RecordArtifact(self, request, context):
        await self._authorize(context)
        try:
            result = await asyncio.to_thread(
                self._store.record_artifact,
                request.session_id,
                request.tool_call_id,
                request.data,
                request.media_type or "image/png",
            )
            return _artifact_message(result)
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))

    async def ListMcpServers(self, request, context):
        await self._authorize(context)
        servers = self._store.list_mcp_servers(
            project_path=request.project_path,
            include_disabled=request.include_disabled,
        )
        return host_pb2.McpServers(servers=[_mcp_server_message(s) for s in servers])

    async def GetMcpServer(self, request, context):
        await self._authorize(context)
        server = self._store.get_mcp_server(request.id)
        if server is None:
            return host_pb2.McpServerResponse(found=False)
        return host_pb2.McpServerResponse(server=_mcp_server_message(server), found=True)

    async def SetMcpServer(self, request, context):
        await self._authorize(context)
        try:
            s_dict = {
                "id": request.server.id,
                "label": request.server.label,
                "transport": request.server.transport,
                "command": request.server.command,
                "args": list(request.server.args),
                "env": dict(request.server.env),
                "url": request.server.url,
                "headers": dict(request.server.headers),
                "timeout_seconds": request.server.timeout_seconds,
                "enabled": request.server.enabled,
                "scope_json": request.server.scope_json,
                "description": request.server.description,
                "level": request.server.level,
                "project_path": request.server.project_path,
            }
            updated = self._store.set_mcp_server(s_dict)
            return host_pb2.McpServerResponse(server=_mcp_server_message(updated), found=True)
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except PermissionError as error:
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, str(error))

    async def DeleteMcpServer(self, request, context):
        await self._authorize(context)
        ok = self._store.delete_mcp_server(request.id)
        return host_pb2.DeleteMcpServerResponse(ok=ok)

    async def AdmitMcpTool(self, request, context):
        await self._authorize(context)
        expected_principal = "agent-runtime" if request.turn_id else "electron-main"
        if request.principal not in ("", expected_principal):
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, "invalid tool principal")
        cancellation = threading.Event()
        context.add_done_callback(lambda _: cancellation.set())
        try:
            result = await asyncio.to_thread(
                self._store.admit_mcp_tool,
                request.session_id,
                request.server_id,
                request.tool_name,
                arguments_json=request.arguments_json,
                turn_id=request.turn_id,
                task_id="",
                runtime_generation=request.runtime_generation,
                owner=request.owner,
                lease_token=request.lease_token,
                principal=expected_principal,
                idempotency_key=request.idempotency_key,
                tool_call_id=request.tool_call_id,
                cancelled=cancellation.is_set,
            )
            return host_pb2.AdmitMcpToolResponse(
                admitted=result["admitted"],
                session_id=result["sessionId"],
                server_id=result["serverId"],
                tool_name=result["toolName"],
                required_capability=result["requiredCapability"],
                server_principal=result["serverPrincipal"],
                admission_id=result["admissionId"],
                event_revision=result["eventRevision"],
                error_code=result.get("errorCode", ""),
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            if str(error).startswith("TASK_") or str(error) in {
                "TURN_TASK", "TURN_INTERRUPTED", "TURN_TERMINAL", "RUNTIME_GENERATION",
                "TURN_OWNER", "TURN_LEASE", "TURN_CANCELLED", "LEASE_EXPIRED",
            }:
                await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except InterruptedError:
            await context.abort(grpc.StatusCode.CANCELLED, "MCP tool cancelled")
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
            await context.abort(grpc.StatusCode.INTERNAL, str(error))
        finally:
            cancellation.set()

    async def AdmitPluginTool(self, request, context):
        await self._authorize(context)
        expected_principal = "agent-runtime" if request.turn_id else "electron-main"
        if request.principal not in ("", expected_principal):
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, "invalid tool principal")
        cancellation = threading.Event()
        context.add_done_callback(lambda _: cancellation.set())
        try:
            result = await asyncio.to_thread(
                self._store.admit_plugin_tool,
                request.session_id,
                request.plugin_id,
                request.tool_name,
                arguments_json=request.arguments_json,
                turn_id=request.turn_id,
                task_id="",
                runtime_generation=request.runtime_generation,
                owner=request.owner,
                lease_token=request.lease_token,
                principal=expected_principal,
                idempotency_key=request.idempotency_key,
                tool_call_id=request.tool_call_id,
                cancelled=cancellation.is_set,
            )
            return host_pb2.AdmitPluginToolResponse(
                admitted=result["admitted"],
                session_id=result["sessionId"],
                plugin_id=result["pluginId"],
                tool_name=result["toolName"],
                required_capability=result["requiredCapability"],
                plugin_principal=result["pluginPrincipal"],
                admission_id=result["admissionId"],
                event_revision=result["eventRevision"],
                error_code=result.get("errorCode", ""),
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except PermissionError as error:
            if str(error).startswith("TASK_") or str(error) in {
                "TURN_TASK", "TURN_INTERRUPTED", "TURN_TERMINAL", "RUNTIME_GENERATION",
                "TURN_OWNER", "TURN_LEASE", "TURN_CANCELLED", "LEASE_EXPIRED",
            }:
                await context.abort(grpc.StatusCode.FAILED_PRECONDITION, str(error))
            await context.abort(grpc.StatusCode.PERMISSION_DENIED, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except InterruptedError:
            await context.abort(grpc.StatusCode.CANCELLED, "Plugin tool cancelled")
        except RuntimeError as error:
            if str(error) == "IDEMPOTENCY_CONFLICT":
                await context.abort(grpc.StatusCode.ALREADY_EXISTS, str(error))
            await context.abort(grpc.StatusCode.INTERNAL, str(error))
        finally:
            cancellation.set()

    async def AppendCompaction(self, request, context):
        await self._authorize(context)
        try:
            compaction = json.loads(request.compaction_json)
            record = await asyncio.to_thread(self._store.append_compaction, request.session_id, compaction)
            return host_pb2.CompactionResponse(
                compaction_json=json.dumps(record, sort_keys=True, separators=(",", ":"))
            )
        except KeyError as error:
            await context.abort(grpc.StatusCode.NOT_FOUND, str(error))
        except ValueError as error:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(error))
        except Exception as error:
            await context.abort(grpc.StatusCode.INTERNAL, str(error))

    async def EnterPlan(self, request, context):
        await self._authorize(context)
        try:
            res = await asyncio.to_thread(
                self._store.enter_plan_mode,
                request.session_id,
                request.turn_id,
                request.tool_call_id,
                request.kind or "plan",
            )
            return host_pb2.PlanStateResponse(ok=res["ok"], state=res["state"], kind=res["kind"])
        except ValueError as error:
            await _handle_plan_error(context, error)

    async def SubmitPlan(self, request, context):
        await self._authorize(context)
        try:
            res = await asyncio.to_thread(
                self._store.submit_plan,
                request.session_id,
                request.turn_id,
                request.tool_call_id,
                request.kind or "plan",
                request.title,
                request.markdown,
                request.question,
            )
            return host_pb2.PlanProposalResponse(status=res["status"], proposal=_proposal_message(res))
        except ValueError as error:
            await _handle_plan_error(context, error)

    async def GetPendingPlans(self, request, context):
        await self._authorize(context)
        try:
            session_id = request.session_id if request.session_id else None
            plans = await asyncio.to_thread(self._store.get_pending_plans, session_id)
            state = {"state": "", "kind": ""}
            if session_id:
                state = await asyncio.to_thread(self._store.plan_state_for_session, session_id)
            return host_pb2.PendingPlansResponse(
                plans=[_proposal_message(p) for p in plans],
                state=state["state"],
                kind=state["kind"],
            )
        except ValueError as error:
            await _handle_plan_error(context, error)

    async def ResolvePlan(self, request, context):
        await self._authorize(context)
        try:
            version = request.version if request.HasField("version") else None
            target_permission = request.target_permission_mode if request.HasField("target_permission_mode") else None
            res = await asyncio.to_thread(
                self._store.resolve_plan,
                request.proposal_id,
                request.session_id,
                request.turn_id,
                request.tool_call_id,
                request.action,
                version=version,
                target_permission_mode=target_permission,
            )
            execution = _execution_message(res["execution"]) if res.get("execution") else None
            return host_pb2.PlanResolutionResponse(
                ok=res["ok"],
                proposal=_proposal_message(res["proposal"]),
                state=res["state"],
                action=res.get("action", "") or "",
                target_permission_mode=res.get("target_permission_mode", "") or "",
                execution=execution,
            )
        except ValueError as error:
            await _handle_plan_error(context, error)

    async def ClaimPlanExecution(self, request, context):
        await self._authorize(context)
        try:
            res = await asyncio.to_thread(self._store.claim_plan_execution, request.execution_id)
            return host_pb2.PlanExecutionResponse(execution=_execution_message(res["execution"]))
        except ValueError as error:
            await _handle_plan_error(context, error)

    async def FinishPlanExecution(self, request, context):
        await self._authorize(context)
        try:
            error_code = request.error_code if request.HasField("error_code") else None
            res = await asyncio.to_thread(self._store.finish_plan_execution, request.execution_id, request.status, error_code)
            return host_pb2.PlanExecutionResponse(execution=_execution_message(res["execution"]))
        except ValueError as error:
            await _handle_plan_error(context, error)

    async def ListQueuedPlanExecutions(self, request, context):
        await self._authorize(context)
        try:
            session_id = request.session_id if request.session_id else None
            res = await asyncio.to_thread(self._store.list_queued_plan_executions, session_id)
            return host_pb2.QueuedPlanExecutionsResponse(executions=[_execution_message(e) for e in res])
        except ValueError as error:
            await _handle_plan_error(context, error)

    async def AbortPlan(self, request, context):
        await self._authorize(context)
        try:
            res = await asyncio.to_thread(self._store.abort_plan, request.session_id)
            return host_pb2.AbortPlanResponse(ok=res["ok"], changed=res["changed"], kind=res["kind"])
        except ValueError as error:
            await _handle_plan_error(context, error)


    async def ListScheduledTasks(self, request, context):
        await self._authorize(context)
        tasks = await asyncio.to_thread(self._store.list_scheduled_tasks)
        return host_pb2.ScheduledTasksResponse(tasks=[_scheduled_task_proto(t) for t in tasks])

    async def CreateScheduledTask(self, request, context):
        await self._authorize(context)
        params: dict[str, Any] = {
            "title": request.title,
            "prompt": request.prompt,
            "cadence": request.cadence,
        }
        if request.HasField("id") and request.id:
            params["id"] = request.id
        if request.HasField("schedule"):
            s = request.schedule
            sched: dict[str, Any] = {
                "hour": s.hour,
                "minute": s.minute,
                "weekday": s.weekday,
                "weekdays": list(s.weekdays) if len(s.weekdays) > 0 else None,
            }
            if s.HasField("interval_minutes"):
                sched["interval_minutes"] = s.interval_minutes
            params["schedule"] = sched
        if request.HasField("enabled"):
            params["enabled"] = request.enabled
        if request.HasField("workspace_path") and request.workspace_path:
            params["workspacePath"] = request.workspace_path
        if request.HasField("permission_mode") and request.permission_mode:
            params["permissionMode"] = request.permission_mode
        if request.HasField("provider_id") and request.provider_id:
            params["providerId"] = request.provider_id
        if request.HasField("model_id") and request.model_id:
            params["modelId"] = request.model_id
        if request.HasField("thinking_level") and request.thinking_level:
            params["thinkingLevel"] = request.thinking_level
        if request.HasField("session_mode") and request.session_mode:
            params["sessionMode"] = request.session_mode
        if request.HasField("mode") and request.mode:
            params["mode"] = request.mode
        now_ms = request.now_ms if request.HasField("now_ms") else None
        try:
            task = await asyncio.to_thread(self._store.create_scheduled_task, params, now_ms=now_ms)
            return host_pb2.ScheduledTaskResponse(task=_scheduled_task_proto(task))
        except ValueError as error:
            await _handle_scheduled_error(context, error)

    async def UpdateScheduledTask(self, request, context):
        await self._authorize(context)
        params: dict[str, Any] = {"id": request.id}
        if request.HasField("title"):
            params["title"] = request.title
        if request.HasField("prompt"):
            params["prompt"] = request.prompt
        if request.HasField("cadence"):
            params["cadence"] = request.cadence
        if request.clear_schedule:
            params["clear_schedule"] = True
        elif request.HasField("schedule"):
            s = request.schedule
            sched: dict[str, Any] = {
                "hour": s.hour,
                "minute": s.minute,
                "weekday": s.weekday,
                "weekdays": list(s.weekdays) if len(s.weekdays) > 0 else None,
            }
            if s.HasField("interval_minutes"):
                sched["interval_minutes"] = s.interval_minutes
            params["schedule"] = sched
        if request.HasField("enabled"):
            params["enabled"] = request.enabled
        if request.clear_workspace_path:
            params["clear_workspace_path"] = True
        elif request.HasField("workspace_path"):
            params["workspacePath"] = request.workspace_path
        if request.clear_permission_mode:
            params["clear_permission_mode"] = True
        elif request.HasField("permission_mode"):
            params["permissionMode"] = request.permission_mode
        if request.clear_provider_model:
            params["clear_provider_model"] = True
        else:
            if request.HasField("provider_id"):
                params["providerId"] = request.provider_id
            if request.HasField("model_id"):
                params["modelId"] = request.model_id
        if request.clear_thinking_level:
            params["clear_thinking_level"] = True
        elif request.HasField("thinking_level"):
            params["thinkingLevel"] = request.thinking_level
        if request.HasField("session_mode"):
            params["sessionMode"] = request.session_mode
        if request.HasField("mode"):
            params["mode"] = request.mode
        now_ms = request.now_ms if request.HasField("now_ms") else None
        try:
            task = await asyncio.to_thread(self._store.update_scheduled_task, params, now_ms=now_ms)
            if task is None:
                await context.abort(grpc.StatusCode.NOT_FOUND, "task not found")
            return host_pb2.ScheduledTaskResponse(task=_scheduled_task_proto(task))
        except ValueError as error:
            await _handle_scheduled_error(context, error)

    async def DeleteScheduledTask(self, request, context):
        await self._authorize(context)
        try:
            ok = await asyncio.to_thread(self._store.delete_scheduled_task, request.id)
            return host_pb2.DeleteScheduledTaskResponse(ok=ok)
        except ValueError as error:
            await _handle_scheduled_error(context, error)

    async def RunScheduledTask(self, request, context):
        await self._authorize(context)
        now_ms = request.now_ms if request.HasField("now_ms") else None
        try:
            res = await asyncio.to_thread(
                self._store.run_scheduled_task,
                request.id,
                automatic=request.automatic,
                now_ms=now_ms,
            )
            return host_pb2.RunScheduledTaskResponse(
                session_id=res["session_id"],
                prompt=res["prompt"],
                run_id=res["run_id"],
                task=_scheduled_task_proto(res["task"]),
            )
        except (KeyError, ValueError) as error:
            await _handle_scheduled_error(context, error)

    async def GetDueScheduledTasks(self, request, context):
        await self._authorize(context)
        now_ms = request.now_ms if request.HasField("now_ms") else None
        ids = await asyncio.to_thread(self._store.get_due_scheduled_tasks, now_ms=now_ms)
        return host_pb2.GetDueScheduledTasksResponse(ids=ids)

    async def FinishScheduledTaskRun(self, request, context):
        await self._authorize(context)
        error_code = request.error_code if request.HasField("error_code") and request.error_code else None
        ok = await asyncio.to_thread(
            self._store.finish_scheduled_task_run,
            request.run_id,
            status=request.status,
            error_code=error_code,
        )
        return host_pb2.FinishScheduledTaskRunResponse(ok=ok)

    async def ListScheduledTaskRuns(self, request, context):
        await self._authorize(context)
        task_id = request.task_id if request.HasField("task_id") and request.task_id else None
        limit = request.limit if request.HasField("limit") else 50
        runs = await asyncio.to_thread(
            self._store.list_scheduled_task_runs,
            task_id=task_id,
            limit=limit,
            latest_per_task=request.latest_per_task,
        )
        return host_pb2.ListScheduledTaskRunsResponse(runs=[_task_run_proto(r) for r in runs])

def _artifact_proto(a):
    if not a:
        return None
    return host_pb2.PlanArtifactProto(
        relative_path=a.get("relative_path", "") or a.get("relativePath", ""),
        sha256=a.get("sha256", ""),
        size_bytes=int(a.get("size_bytes", 0) or a.get("sizeBytes", 0)),
    )


def _proposal_message(p):
    return host_pb2.PlanProposalProto(
        id=p["id"],
        session_id=p["session_id"],
        turn_id=p["turn_id"],
        tool_call_id=p["tool_call_id"],
        kind=p.get("kind", "plan"),
        title=p["title"],
        markdown=p["markdown"],
        question=p["question"],
        status=p["status"],
        created_at=p["created_at"],
        updated_at=p["updated_at"],
        expires_at=p["expires_at"] or "",
        resolved_at=p["resolved_at"] or "",
        action=p["action"] or "",
        target_permission_mode=p["target_permission_mode"] or "",
        error_code=p["error_code"] or "",
        artifact=_artifact_proto(p.get("artifact")),
        version=p["version"],
        execution_id=p["execution_id"] or "",
        execution_state=p["execution_state"] or "",
        plan=p.get("plan", "") or p["markdown"],
    )


def _execution_message(e):
    return host_pb2.PlanExecutionProto(
        id=e["id"],
        proposal_id=e["proposal_id"],
        session_id=e["session_id"],
        kind=e.get("kind", "plan"),
        plan=e["plan"],
        title=e["title"],
        question=e["question"],
        artifact=_artifact_proto(e.get("artifact")),
        target_permission_mode=e["target_permission_mode"],
        state=e["state"],
    )


async def _handle_plan_error(context, error):
    err_str = str(error)
    if err_str in {"PLAN_INVALID_ARGUMENT", "PLAN_INVALID_ACTION", "PLAN_PERMISSION_MODE_INVALID", "PLAN_PERMISSION_MODE_REQUIRED", "PLAN_MARKDOWN_TOO_LARGE", "PLAN_ARTIFACT_PATH_UNSAFE", "PLAN_ARTIFACT_COLLISION_LIMIT"}:
        await context.abort(grpc.StatusCode.INVALID_ARGUMENT, err_str)
    elif err_str in {"PLAN_SESSION_NOT_FOUND", "PLAN_NOT_FOUND", "PLAN_EXECUTION_NOT_FOUND"}:
        await context.abort(grpc.StatusCode.NOT_FOUND, err_str)
    elif err_str in {"PLAN_APPROVAL_CONFLICT", "PLAN_EXECUTION_CONFLICT"}:
        await context.abort(grpc.StatusCode.ALREADY_EXISTS, err_str)
    elif err_str in {"PLAN_APPROVAL_TIMEOUT"}:
        await context.abort(grpc.StatusCode.DEADLINE_EXCEEDED, err_str)
    else:
        await context.abort(grpc.StatusCode.FAILED_PRECONDITION, err_str)





def _schedule_proto(s):
    if not s:
        return None
    interval = s.get("interval_minutes") if s.get("interval_minutes") is not None else s.get("intervalMinutes")
    kwargs = {
        "hour": int(s.get("hour", 0)),
        "minute": int(s.get("minute", 0)),
        "weekday": int(s.get("weekday", 0)),
        "weekdays": [int(d) for d in s.get("weekdays") or ()],
    }
    if interval is not None:
        kwargs["interval_minutes"] = int(interval)
    return host_pb2.ScheduleProto(**kwargs)


def _scheduled_task_proto(t):
    if not t:
        return None
    kwargs = {
        "id": t["id"],
        "title": t["title"],
        "prompt": t["prompt"],
        "cadence": t["cadence"],
        "mode": t.get("mode", "agent"),
        "enabled": bool(t["enabled"]),
        "created_at": t["created_at"],
        "updated_at": t["updated_at"],
        "session_mode": t.get("session_mode", "perRun"),
    }
    if t.get("last_run_at"):
        kwargs["last_run_at"] = t["last_run_at"]
    if t.get("schedule"):
        kwargs["schedule"] = _schedule_proto(t["schedule"])
    if t.get("next_run_at"):
        kwargs["next_run_at"] = t["next_run_at"]
    if t.get("workspace_path"):
        kwargs["workspace_path"] = t["workspace_path"]
    if t.get("permission_mode"):
        kwargs["permission_mode"] = t["permission_mode"]
    if t.get("provider_id"):
        kwargs["provider_id"] = t["provider_id"]
    if t.get("model_id"):
        kwargs["model_id"] = t["model_id"]
    if t.get("thinking_level"):
        kwargs["thinking_level"] = t["thinking_level"]
    return host_pb2.ScheduledTaskProto(**kwargs)


def _task_run_proto(r):
    if not r:
        return None
    kwargs = {
        "id": r["id"],
        "task_id": r["task_id"],
        "status": r["status"],
        "started_at": r["started_at"],
    }
    if r.get("session_id"):
        kwargs["session_id"] = r["session_id"]
    if r.get("error_code"):
        kwargs["error_code"] = r["error_code"]
    if r.get("ended_at"):
        kwargs["ended_at"] = r["ended_at"]
    return host_pb2.ScheduledTaskRunProto(**kwargs)


async def _handle_scheduled_error(context, error):
    err_str = str(error)
    if "SCHEDULE_NOT_FOUND" in err_str or "not found" in err_str.lower():
        await context.abort(grpc.StatusCode.NOT_FOUND, err_str)
    elif "SCHEDULE_ALREADY_RUNNING" in err_str or "already running" in err_str.lower():
        await context.abort(grpc.StatusCode.ALREADY_EXISTS, err_str)
    elif "SCHEDULE_NOT_DUE" in err_str or "no longer due" in err_str.lower():
        await context.abort(grpc.StatusCode.FAILED_PRECONDITION, err_str)
    elif "PLAN_REQUIRES_INTERACTIVE_SESSION" in err_str:
        await context.abort(grpc.StatusCode.FAILED_PRECONDITION, err_str)
    else:
        await context.abort(grpc.StatusCode.INVALID_ARGUMENT, err_str)


async def serve(socket_path: str, db_path: str, auth_token: str) -> None:
    if os.name == "nt":
        raise RuntimeError("The local Python Host supports macOS and Linux only")
    import fcntl

    socket = Path(socket_path)
    if not socket.is_absolute():
        raise ValueError("Host socket path must be absolute")
    _private_directory(socket.parent)
    lock_fd = os.open(f"{socket}.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    db_lock_fd = None
    store = None
    server = None
    socket_identity = None
    loop = asyncio.get_running_loop()
    handlers = []
    sync_scheduler = None
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        database = Path(db_path).resolve()
        _private_directory(database.parent)
        db_lock_fd = os.open(f"{database}.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        fcntl.flock(db_lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if socket.is_symlink() or (
            socket.exists() and not stat.S_ISSOCK(socket.lstat().st_mode)
        ):
            raise RuntimeError("refusing to replace a non-socket path")
        if socket.exists():
            import socket as socket_module

            with socket_module.socket(socket_module.AF_UNIX, socket_module.SOCK_STREAM) as probe:
                probe.settimeout(0.5)
                try:
                    probe.connect(str(socket))
                except ConnectionRefusedError:
                    socket.unlink()
                else:
                    raise RuntimeError("Python Host is already running at the socket")
        store = HostStore(database, protected_paths=(socket, Path(f"{socket}.lock")))
        # The Store bounds the Session-root snapshot, but the transport must
        # admit a realistic multi-project snapshot before that validation runs.
        server = grpc.aio.server(options=[("grpc.max_receive_message_length", 16 * 1024 * 1024)])
        servicer = HostControlServicer(
            store,
            auth_token,
            fail_commit_once=os.environ.get("PI_PYTHON_HOST_TEST_FAIL_COMMIT_ONCE") == "1",
        )
        store.config_sync.emit = servicer.notify
        host_pb2_grpc.add_HostControlServicer_to_server(servicer, server)
        server.add_insecure_port(f"unix://{socket}")
        await server.start()
        socket_identity = socket.stat().st_ino
        os.chmod(socket, 0o600)
        async def run_config_sync_scheduler():
            while True:
                try:
                    await asyncio.to_thread(store.config_sync.sync_if_enabled)
                except Exception as error:
                    print(f"config sync scheduler failed: {error}", file=sys.stderr)
                await asyncio.sleep(30)

        sync_scheduler = asyncio.create_task(run_config_sync_scheduler())
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, lambda: asyncio.create_task(server.stop(1)))
            handlers.append(sig)
        await server.wait_for_termination()
    finally:
        for sig in handlers:
            loop.remove_signal_handler(sig)
        try:
            if server is not None:
                await server.stop(0)
            if sync_scheduler is not None:
                sync_scheduler.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await sync_scheduler
        finally:
            try:
                if store is not None:
                    store.close()
                if socket_identity is not None and socket.exists() and socket.stat().st_ino == socket_identity:
                    socket.unlink()
            finally:
                if db_lock_fd is not None:
                    os.close(db_lock_fd)
                os.close(lock_fd)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", required=True)
    parser.add_argument("--db", required=True)
    args = parser.parse_args()
    # The launcher supplies this per-process secret on a private pipe, never argv.
    auth_token = sys.stdin.readline(130).strip()
    asyncio.run(serve(args.socket, args.db, auth_token))


if __name__ == "__main__":
    main()
