import asyncio
import json
import os
import sqlite3
import socket as socket_module
import subprocess
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from tempfile import TemporaryDirectory

import grpc
import pytest

from agent_host.v1 import host_pb2 as pb
from agent_host.v1 import host_pb2_grpc
from pi_host.server import serve
from pi_host.store import HostStore

TOKEN = "1" * 64
AUTH = (("x-pi-host-token", TOKEN),)


@asynccontextmanager
async def running_host(root):
    socket = str(root / "host.sock")
    task = asyncio.create_task(serve(socket, str(root / "host.sqlite"), TOKEN))
    channel = grpc.aio.insecure_channel(f"unix://{socket}")
    try:
        await asyncio.wait_for(channel.channel_ready(), 3)
        yield host_pb2_grpc.HostControlStub(channel)
    finally:
        await channel.close()
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


def test_session_configuration_survives_reopen_and_list():
    async def exercise(root):
        metadata = {"providerId": "settings-provider", "modelId": "fixture-model", "thinkingLevel": "high", "fastMode": True}
        configuration = {**metadata, "mode": "plan", "permissionMode": "accept-edits"}
        async with running_host(root) as client:
            session = await client.CreateSession(pb.CreateSessionRequest(
                title="Configured plan", configuration_json=json.dumps(configuration),
            ), metadata=AUTH)
            assert session.mode == "plan" and session.permission_mode == "accept-edits"
            assert json.loads(session.configuration_json) == metadata

        async with running_host(root) as client:
            listed = (await client.ListSessions(pb.ListSessionsRequest(), metadata=AUTH)).sessions
            assert list(listed) == [session]
            detail = await client.GetSession(pb.GetSessionRequest(session_id=session.id), metadata=AUTH)
            assert detail.mode == "plan" and detail.permission_mode == "accept-edits"
            assert json.loads(detail.configuration_json) == metadata
            await client.ExecuteDesktopRpc(pb.DesktopRpcRequest(
                method="session.configure",
                params_json=json.dumps({"id": session.id, "mode": "goal", "permissionMode": "ask", "fastMode": False}),
            ), metadata=AUTH)
            detail = await client.GetSession(pb.GetSessionRequest(session_id=session.id), metadata=AUTH)
            assert detail.mode == "goal" and detail.permission_mode == "ask"
            assert json.loads(detail.configuration_json) == {**metadata, "fastMode": False}

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(exercise(Path(folder)))


def test_skill_rpc_is_project_scoped_and_custom_agents_remain_global(monkeypatch):
    async def run(root):
        project_a = root / "project-a"
        project_b = root / "project-b"
        project_c = root / "project-c"
        outside = root / "outside"
        project_a.mkdir()
        project_b.mkdir()
        project_c.mkdir()
        project_d = root / "project-d"
        project_d.mkdir()
        (outside / "skills").mkdir(parents=True)
        (outside / "skills" / "outside-guide.md").write_text("---\nname: Outside Guide\n---\n\nOutside project.\n")
        (outside / "outside-skill-dir").mkdir()
        (project_d / ".agents" / "skills").mkdir(parents=True)
        (project_d / ".agents" / "skills" / "linked.md").symlink_to(outside / "skills" / "outside-guide.md")
        (project_d / ".agents" / "skills" / "escape-dir").symlink_to(outside / "outside-skill-dir", target_is_directory=True)
        (project_c / ".agents").symlink_to(outside, target_is_directory=True)
        monkeypatch.setenv("LOOM_AGENTS_DIR", str(root / "agents"))

        async with running_host(root) as client:
            async def desktop(method, params):
                response = await client.ExecuteDesktopRpc(pb.DesktopRpcRequest(
                    method=method, params_json=json.dumps(params),
                ), metadata=AUTH)
                return json.loads(response.result_json)

            skill_a = (await desktop("skills.create", {
                "skill": {"name": "Only A", "level": "project",
                           "projectPath": str(project_a), "body": "A only"},
            }))['skill']
            skill_b = (await desktop("skills.create", {
                "skill": {"name": "Only B", "level": "project",
                           "projectPath": str(project_b), "body": "B only"},
            }))['skill']

            listed_a = await desktop("skills.list", {"level": "project", "projectPath": str(project_a)})
            assert [item["id"] for item in listed_a["skills"]] == [skill_a["id"]]
            listed_b = await desktop("skills.list", {"level": "project", "projectPath": str(project_b)})
            assert [item["id"] for item in listed_b["skills"]] == [skill_b["id"]]
            assert (await desktop("skills.read", {
                "id": skill_a["id"], "level": "project", "projectPath": str(project_b),
            }))["skill"] is None
            for method, params in (
                ("skills.list", {"level": "project", "projectPath": str(project_c)}),
                ("skills.read", {"id": "outside-guide", "level": "project", "projectPath": str(project_c)}),
                ("skills.create", {"skill": {"name": "Escaped", "level": "project", "projectPath": str(project_c), "body": "Should not write"}}),
            ):
                with pytest.raises(grpc.aio.AioRpcError) as escaped:
                    await desktop(method, params)
                assert escaped.value.code() == grpc.StatusCode.INVALID_ARGUMENT
            assert not (outside / "skills" / "escaped.md").exists()
            assert (await desktop("skills.list", {"level": "project", "projectPath": str(project_d)}))["skills"] == []
            assert (await desktop("skills.read", {"id": "outside-guide", "level": "project", "projectPath": str(project_d)}))["skill"] is None
            assert (await desktop("skills.update", {"id": "outside-guide", "skill": {"level": "project", "projectPath": str(project_d), "body": "Must not write"}}))["skill"] is None
            with pytest.raises(grpc.aio.AioRpcError) as directory_escape:
                await desktop("skills.create", {"skill": {"name": "Escape Dir", "shape": "dir", "level": "project", "projectPath": str(project_d), "body": "Must not write outside"}})
            assert directory_escape.value.code() == grpc.StatusCode.INVALID_ARGUMENT
            assert not (outside / "outside-skill-dir" / "SKILL.md").exists()
            assert "Outside project." in (outside / "skills" / "outside-guide.md").read_text()

            custom_agent = (await desktop("agents.create", {
                "subagent": {"name": "Shared Reviewer", "description": "Review changes"},
            }))['subagent']
            agents = await desktop("agents.list", {"projectPath": str(project_a)})
            assert [item["id"] for item in agents["subagents"]] == [custom_agent["id"]]
            assert Path(custom_agent["path"]).is_relative_to(root / "agents")
            external_agent = outside / "outside-agent.md"
            external_agent.write_text("---\nname: Outside Agent\ndescription: Outside\n---\n\nPrivate body.\n")
            (root / "agents" / "subagents").mkdir(parents=True, exist_ok=True)
            (root / "agents" / "subagents" / "external.md").symlink_to(external_agent)
            assert [item["id"] for item in (await desktop("agents.list", {}))["subagents"]] == [custom_agent["id"]]
            assert (await desktop("agents.read", {"id": "outside-agent"}))["subagent"] is None

            for params in ([], None, "not-json-object"):
                request = pb.DesktopRpcRequest(method="skills.list", params_json=json.dumps(params))
                with pytest.raises(grpc.aio.AioRpcError) as invalid:
                    await client.ExecuteDesktopRpc(request, metadata=AUTH)
                assert invalid.value.code() == grpc.StatusCode.INVALID_ARGUMENT

    with TemporaryDirectory(prefix="ph-skill-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_command_retries_recover_session_and_read_approval_over_grpc():
    async def run(root):
        alias = root / "alias"
        alias.symlink_to(root, target_is_directory=True)
        create = pb.CreateSessionRequest(
            project_root=str(root), idempotency_key="create", title=""
        )
        async with running_host(root) as client:
            session = await client.CreateSession(create, metadata=AUTH)
            assert list((await client.ListSessions(pb.ListSessionsRequest(), metadata=AUTH)).sessions) == [session]
            with pytest.raises(grpc.aio.AioRpcError) as failure:
                await client.ListSessions(pb.ListSessionsRequest())
            assert failure.value.code() == grpc.StatusCode.UNAUTHENTICATED
            retries = await asyncio.gather(*[
                client.CreateSession(pb.CreateSessionRequest(
                    project_root=str(alias), title="Untitled session", idempotency_key="create"
                ), metadata=AUTH) for _ in range(4)
            ])
            assert retries == [session] * 4
            grant_request = pb.GrantCapabilityRequest(
                session_id=session.id, project_root=str(root),
                capability="read", capability_class="workspace.read", idempotency_key="grant",
            )
            grants = await asyncio.gather(*[
                client.GrantCapability(grant_request, metadata=AUTH) for _ in range(4)
            ])
            assert grants == [grants[0]] * 4
            for method, request in [
                (client.CreateSession, pb.CreateSessionRequest(
                    project_root=str(root), title="different", idempotency_key="create"
                )),
                (client.GrantCapability, pb.GrantCapabilityRequest(
                    session_id=session.id, project_root=str(root),
                    capability="read", capability_class="workspace.read", idempotency_key="create"
                )),
            ]:
                with pytest.raises(grpc.aio.AioRpcError) as failure:
                    await method(request, metadata=AUTH)
                assert failure.value.code() == grpc.StatusCode.ALREADY_EXISTS
                assert failure.value.details() == "IDEMPOTENCY_CONFLICT"
            for method, request in [
                (client.CreateSession, pb.CreateSessionRequest(
                    project_root=str(root), title="x" * 257, idempotency_key="invalid"
                )),
                (client.CreateSession, pb.CreateSessionRequest(
                    project_root=str(root), idempotency_key="x" * 257
                )),
                (client.GrantCapability, pb.GrantCapabilityRequest(
                    session_id=session.id, project_root=str(root), capability="read",
                    capability_class="workspace.read", idempotency_key="x" * 257,
                )),
            ]:
                with pytest.raises(grpc.aio.AioRpcError) as failure:
                    await method(request, metadata=AUTH)
                assert failure.value.code() == grpc.StatusCode.INVALID_ARGUMENT
            with pytest.raises(grpc.aio.AioRpcError) as failure:
                await client.CreateSession(create)
            assert failure.value.code() == grpc.StatusCode.UNAUTHENTICATED
            snapshot = await client.GetSnapshot(
                pb.GetSnapshotRequest(session_id=session.id), metadata=AUTH
            )
            assert [event.type for event in snapshot.events] == [
                "session.created", "capability.granted"
            ]
        async with running_host(root) as client:
            assert list((await client.ListSessions(pb.ListSessionsRequest(), metadata=AUTH)).sessions) == [session]
            assert await client.CreateSession(create, metadata=AUTH) == session
            assert await client.GrantCapability(grant_request, metadata=AUTH) == grants[0]
            assert await client.GetSnapshot(
                pb.GetSnapshotRequest(session_id=session.id), metadata=AUTH
            ) == snapshot

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_isolated_session_round_trip_exposes_worktree_summary_over_grpc():
    async def run(root):
        project = root / "project"
        project.mkdir()
        for args in (("init", "-q", "-b", "main"), ("config", "user.email", "test@example.invalid"), ("config", "user.name", "Python Host Tests")):
            subprocess.run(["git", *args], cwd=project, check=True)
        (project / "README.md").write_text("base\n", encoding="utf-8")
        subprocess.run(["git", "add", "README.md"], cwd=project, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "base"], cwd=project, check=True)
        async with running_host(root) as client:
            session = await client.CreateSession(pb.CreateSessionRequest(
                project_root=str(project), title="isolated", isolated=True,
            ), metadata=AUTH)
            summary = json.loads(session.worktree_json)
            assert summary["branch"].startswith("loom/")
            assert summary["status"] == "active"
            assert json.loads((await client.GetSession(
                pb.GetSessionRequest(session_id=session.id), metadata=AUTH
            )).worktree_json) == summary

    with TemporaryDirectory(prefix="ph-worktree-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_settings_round_trip_is_authenticated_and_requires_an_object():
    async def run(root):
        async with running_host(root) as client:
            initial = await client.GetSettings(pb.GetSettingsRequest(), metadata=AUTH)
            assert json.loads(initial.settings_json) == {}

            written = await client.SetSettings(
                pb.SetSettingsRequest(settings_json='{"theme":"light","feature":true}'),
                metadata=AUTH,
            )
            assert json.loads(written.settings_json) == {"theme": "light", "feature": True}

            await asyncio.gather(
                client.SetSettings(
                    pb.SetSettingsRequest(settings_json='{"language":"en"}'), metadata=AUTH
                ),
                client.SetSettings(
                    pb.SetSettingsRequest(settings_json='{"fontScale":1.1}'), metadata=AUTH
                ),
            )
            assert json.loads(
                (await client.GetSettings(pb.GetSettingsRequest(), metadata=AUTH)).settings_json
            ) == {"theme": "light", "feature": True, "language": "en", "fontScale": 1.1}

            with pytest.raises(grpc.aio.AioRpcError) as unauthenticated:
                await client.GetSettings(pb.GetSettingsRequest())
            assert unauthenticated.value.code() == grpc.StatusCode.UNAUTHENTICATED

            for settings_json in ("not-json", "[]", "null"):
                with pytest.raises(grpc.aio.AioRpcError) as invalid:
                    await client.SetSettings(
                        pb.SetSettingsRequest(settings_json=settings_json), metadata=AUTH
                    )
                assert invalid.value.code() == grpc.StatusCode.INVALID_ARGUMENT

    with TemporaryDirectory(prefix="ph-settings-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_retired_config_sync_leaves_existing_data_and_local_settings_available():
    async def run(root):
        state_id = "legacy-state"
        old_config = {"stateId": state_id, "enabled": True, "automaticSync": True}
        secret_ref = f"secret:config-sync:s3:{state_id}:connection"
        sqlite_file = root / "host.sqlite"
        store = HostStore(sqlite_file)
        try:
            store.set_setting("app", {"theme": "light"})
            store.set_setting("configSyncS3", old_config, "config")
            store.set_secret(secret_ref, "legacy-test-credential")
        finally:
            store.close()

        sync_dir = root / "config-sync" / "s3" / state_id
        sync_dir.mkdir(parents=True)
        (sync_dir / "base.bin").write_bytes(b"legacy-base")
        (sync_dir / "pending.bin").write_bytes(b"legacy-pending")

        async with running_host(root) as client:
            handshake = await client.Handshake(
                pb.HandshakeRequest(protocol_version=1, principal="electron-main"), metadata=AUTH
            )
            assert "config-sync" not in handshake.capabilities
            async with grpc.aio.insecure_channel(f"unix://{root / 'host.sock'}") as channel:
                sync_now = channel.unary_unary("/agent_host.v1.HostControl/ConfigSyncSyncNow")
                with pytest.raises(grpc.aio.AioRpcError) as unavailable:
                    await sync_now(b"", metadata=AUTH, timeout=3)
                assert unavailable.value.code() == grpc.StatusCode.UNIMPLEMENTED

            initial = await client.GetSettings(pb.GetSettingsRequest(), metadata=AUTH)
            assert json.loads(initial.settings_json) == {"theme": "light"}
            written = await client.SetSettings(
                pb.SetSettingsRequest(settings_json='{"language":"en"}'), metadata=AUTH
            )
            assert json.loads(written.settings_json) == {"theme": "light", "language": "en"}

        store = HostStore(sqlite_file)
        try:
            assert store.get_setting("app") == {"theme": "light", "language": "en"}
            assert store.get_setting("configSyncS3", "config") == old_config
            assert store.get_secret(secret_ref) == "legacy-test-credential"
        finally:
            store.close()
        assert (sync_dir / "base.bin").read_bytes() == b"legacy-base"
        assert (sync_dir / "pending.bin").read_bytes() == b"legacy-pending"

    with TemporaryDirectory(prefix="ph-settings-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_state_rpcs_round_trip_and_merge_atomically():
    async def run(root):
        async with running_host(root) as client:
            missing = await client.GetState(
                pb.GetStateRequest(namespace="session_meta", key="session-1"),
                metadata=AUTH,
            )
            assert not missing.found
            await client.UpdateState(
                pb.UpdateStateRequest(
                    namespace="session_meta", key="session-1",
                    value_json='{"mode":"agent","fastMode":false}',
                ), metadata=AUTH,
            )
            await asyncio.gather(*[
                client.UpdateState(pb.UpdateStateRequest(
                    namespace="session_meta", key="session-1",
                    value_json=json.dumps({"providerId": provider}), merge_object=True,
                ), metadata=AUTH)
                for provider in ("one", "two", "three")
            ])
            state = await client.GetState(
                pb.GetStateRequest(namespace="session_meta", key="session-1"),
                metadata=AUTH,
            )
            value = json.loads(state.value_json)
            assert value["mode"] == "agent"
            assert value["providerId"] in {"one", "two", "three"}
            deleted = await client.DeleteState(
                pb.DeleteStateRequest(namespace="session_meta", key="session-1"),
                metadata=AUTH,
            )
            assert deleted.deleted
            assert not (await client.GetState(
                pb.GetStateRequest(namespace="session_meta", key="session-1"),
                metadata=AUTH,
            )).found

            for value in (None, False, 0, "", []):
                await client.UpdateState(
                    pb.UpdateStateRequest(
                        namespace="state", key="value", value_json=json.dumps(value)
                    ), metadata=AUTH,
                )
                state = await client.GetState(
                    pb.GetStateRequest(namespace="state", key="value"), metadata=AUTH
                )
                assert state.found
                assert json.loads(state.value_json) == value

            with pytest.raises(grpc.aio.AioRpcError) as invalid:
                await client.UpdateState(
                    pb.UpdateStateRequest(
                        namespace="state", key="bad", value_json="NaN"
                    ), metadata=AUTH,
                )
            assert invalid.value.code() == grpc.StatusCode.INVALID_ARGUMENT
            with pytest.raises(grpc.aio.AioRpcError) as invalid_settings:
                await client.SetSettings(
                    pb.SetSettingsRequest(settings_json='{"score":NaN}'), metadata=AUTH
                )
            assert invalid_settings.value.code() == grpc.StatusCode.INVALID_ARGUMENT

            for method, request in (
                (client.SetSettings, pb.SetSettingsRequest(settings_json="{}")),
                (client.GetState, pb.GetStateRequest(namespace="state", key="value")),
                (client.UpdateState, pb.UpdateStateRequest(namespace="state", key="value", value_json="null")),
                (client.DeleteState, pb.DeleteStateRequest(namespace="state", key="value")),
            ):
                with pytest.raises(grpc.aio.AioRpcError) as unauthenticated:
                    await method(request)
                assert unauthenticated.value.code() == grpc.StatusCode.UNAUTHENTICATED

    with TemporaryDirectory(prefix="ph-state-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_desktop_rpc_migrates_core_session_calls_and_rejects_unknown_calls():
    async def run(root):
        async with running_host(root) as client:
            session = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root), title="Untitled session"),
                metadata=AUTH,
            )
            result = await client.ExecuteDesktopRpc(
                pb.DesktopRpcRequest(
                    method="session.deriveTitle",
                    params_json=json.dumps({"id": session.id, "title": "Migrated"}),
                ),
                metadata=AUTH,
            )
            assert json.loads(result.result_json) == {"updated": True}
            assert (await client.GetSession(pb.GetSessionRequest(session_id=session.id), metadata=AUTH)).title == "Migrated"

            for placeholder in ("新建任务", "new task", "New task", "neue aufgabe", "nouvelle tâche"):
                localized = await client.CreateSession(
                    pb.CreateSessionRequest(project_root=str(root), title=placeholder),
                    metadata=AUTH,
                )
                derived = await client.ExecuteDesktopRpc(
                    pb.DesktopRpcRequest(
                        method="session.deriveTitle",
                        params_json=json.dumps({"id": localized.id, "title": "Fix login bug"}),
                    ),
                    metadata=AUTH,
                )
                assert json.loads(derived.result_json) == {"updated": True}, placeholder
                assert (
                    await client.GetSession(pb.GetSessionRequest(session_id=localized.id), metadata=AUTH)
                ).title == "Fix login bug"

            custom = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root), title="Custom Title"),
                metadata=AUTH,
            )
            skipped = await client.ExecuteDesktopRpc(
                pb.DesktopRpcRequest(
                    method="session.deriveTitle",
                    params_json=json.dumps({"id": custom.id, "title": "Should not overwrite"}),
                ),
                metadata=AUTH,
            )
            assert json.loads(skipped.result_json) == {"updated": False}
            assert (
                await client.GetSession(pb.GetSessionRequest(session_id=custom.id), metadata=AUTH)
            ).title == "Custom Title"

            todo = await client.ExecuteDesktopRpc(
                pb.DesktopRpcRequest(method="todos.get", params_json=json.dumps({"sessionId": session.id})),
                metadata=AUTH,
            )
            assert json.loads(todo.result_json)["revision"] == 0

            with pytest.raises(grpc.aio.AioRpcError) as unsupported:
                await client.ExecuteDesktopRpc(
                    pb.DesktopRpcRequest(method="not.real", params_json="{}"), metadata=AUTH
                )
            assert unsupported.value.code() == grpc.StatusCode.UNIMPLEMENTED

    with TemporaryDirectory(prefix="ph-desktop-rpc-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_desktop_rpc_compat_turn_lifecycle_is_durable_and_idempotent():
    async def run(root):
        async with running_host(root) as client:
            session = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root), title="compat turn"), metadata=AUTH
            )
            begun = await client.ExecuteDesktopRpc(
                pb.DesktopRpcRequest(
                    method="session.beginTurn",
                    params_json=json.dumps({"sessionId": session.id}),
                ),
                metadata=AUTH,
            )
            turn_id = json.loads(begun.result_json)["turnId"]
            ended = await client.ExecuteDesktopRpc(
                pb.DesktopRpcRequest(
                    method="session.endTurn",
                    params_json=json.dumps({
                        "turnId": turn_id,
                        "status": "completed",
                        "usage": {"operationId": "compat-rpc", "totalTokens": 4},
                        "createNotification": True,
                    }),
                ),
                metadata=AUTH,
            )
            end_result = json.loads(ended.result_json)
            assert end_result["ok"] is True
            assert end_result["notification"]["kind"] == "task.completed"
            assert json.loads((await client.GetTurn(pb.GetTurnRequest(turn_id=turn_id), metadata=AUTH)).usage_json)["totalTokens"] == 4

            replay = await client.ExecuteDesktopRpc(
                pb.DesktopRpcRequest(
                    method="session.endTurn",
                    params_json=json.dumps({"turnId": turn_id, "status": "completed"}),
                ),
                metadata=AUTH,
            )
            assert json.loads(replay.result_json) == {"ok": False}
            notifications = await client.ListNotifications(
                pb.ListNotificationsRequest(limit=10), metadata=AUTH
            )
            assert notifications.unread_count == 1
            assert len(notifications.notifications) == 1

    with TemporaryDirectory(prefix="ph-compat-turn-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_message_usage_and_inflight_rpcs_are_idempotent_and_recoverable():
    async def run(root):
        async with running_host(root) as client:
            session = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root), title="messages"), metadata=AUTH
            )
            turn = await client.BeginTurn(
                pb.BeginTurnRequest(session_id=session.id, runtime_generation=1, owner="electron-main"),
                metadata=AUTH,
            )
            user = {"id": "user-1", "role": "user", "content": "hello", "status": "complete"}
            assistant = {"id": "assistant-1", "role": "assistant", "content": "partial", "status": "streaming"}
            final = {**assistant, "content": "done", "status": "complete"}
            first = await client.AppendMessage(
                pb.AppendMessageRequest(session_id=session.id, turn_id=turn.turn_id, message_json=json.dumps(user)),
                metadata=AUTH,
            )
            duplicate = await client.AppendMessage(
                pb.AppendMessageRequest(session_id=session.id, turn_id=turn.turn_id, message_json=json.dumps(user)),
                metadata=AUTH,
            )
            assert first.ok and not first.duplicate
            assert duplicate.ok and duplicate.duplicate
            await client.SaveInflightMessage(
                pb.SaveInflightMessageRequest(session_id=session.id, turn_id=turn.turn_id, message_json=json.dumps(assistant)),
                metadata=AUTH,
            )
            usage = {"operationId": "request-1", "inputTokens": 2, "outputTokens": 3, "totalTokens": 5}
            assert (await client.RecordUsage(pb.RecordUsageRequest(
                session_id=session.id, turn_id=turn.turn_id, usage_json=json.dumps(usage)
            ), metadata=AUTH)).ok
            assert (await client.RecordUsage(pb.RecordUsageRequest(
                session_id=session.id, turn_id=turn.turn_id, usage_json=json.dumps(usage)
            ), metadata=AUTH)).ok
            result = await client.CommitTurnResult(pb.CommitTurnResultRequest(
                turn_id=turn.turn_id,
                session_id=session.id,
                runtime_generation=1,
                owner="electron-main",
                lease_token=turn.lease_token,
                status="completed",
                messages_json=[json.dumps(user), json.dumps(final)],
            ), metadata=AUTH)
            assert [json.loads(item)["content"] for item in result.messages_json] == ["hello", "done"]
            assert json.loads(result.usage_json)["operations"][0]["operationId"] == "request-1"
            assert len((await client.GetSession(pb.GetSessionRequest(session_id=session.id), metadata=AUTH)).messages_json) == 2

            with pytest.raises(grpc.aio.AioRpcError) as unauthenticated:
                await client.AppendMessage(pb.AppendMessageRequest(message_json=json.dumps(user)))
            assert unauthenticated.value.code() == grpc.StatusCode.UNAUTHENTICATED

    with TemporaryDirectory(prefix="ph-messages-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_provider_rpcs_and_secret_resolution():
    async def run(root):
        async with running_host(root) as client:
            hs = await client.Handshake(
                pb.HandshakeRequest(protocol_version=1, client_name="test", principal="electron-main"),
                metadata=AUTH,
            )
            assert "providers" in hs.capabilities
            assert "credentials.provider" in hs.capabilities
            assert "project.groups" in hs.capabilities
            assert "project.groups.import" not in hs.capabilities

            created = await client.CreateProvider(
                pb.CreateProviderRequest(
                    id="p-rpc-1",
                    name="RPC Provider",
                    vendor_key="custom",
                    base_url="https://rpc.example.com",
                    api_style="openai-chat",
                    auth_kind="api_key_and_base_url",
                    secret_value="rpc-secret-val",
                    enabled=True,
                ),
                metadata=AUTH,
            )
            assert created.found
            assert created.provider.id == "p-rpc-1"
            assert created.provider.has_secret

            got = await client.GetProvider(pb.GetProviderRequest(id="p-rpc-1"), metadata=AUTH)
            assert got.found
            assert got.provider.name == "RPC Provider"
            assert got.provider.has_secret

            listed = await client.ListProviders(pb.ListProvidersRequest(include_disabled=True), metadata=AUTH)
            assert any(p.id == "p-rpc-1" for p in listed.providers)

            session = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root), title="Provider Session"),
                metadata=AUTH,
            )
            turn = await client.BeginTurn(
                pb.BeginTurnRequest(session_id=session.id, runtime_generation=1, owner="electron-main"),
                metadata=AUTH,
            )

            resolved = await client.ResolveProviderSecret(
                pb.ResolveProviderSecretRequest(
                    session_id=session.id,
                    provider_id="p-rpc-1",
                    purpose="model.completion",
                    turn_id=turn.turn_id,
                    runtime_generation=1,
                    owner="electron-main",
                    lease_token=turn.lease_token,
                    principal="electron-main",
                ),
                metadata=AUTH,
            )
            assert resolved.secret_value == "rpc-secret-val"
            assert resolved.provider_id == "p-rpc-1"

            # Untrusted principal denied
            with pytest.raises(grpc.aio.AioRpcError) as failure:
                await client.ResolveProviderSecret(
                    pb.ResolveProviderSecretRequest(
                        session_id=session.id,
                        provider_id="p-rpc-1",
                        principal="third-party-plugin",
                    ),
                    metadata=AUTH,
                )
            assert failure.value.code() == grpc.StatusCode.PERMISSION_DENIED

            del_resp = await client.DeleteProvider(pb.DeleteProviderRequest(id="p-rpc-1"), metadata=AUTH)
            assert del_resp.ok
            after_del = await client.GetProvider(pb.GetProviderRequest(id="p-rpc-1"), metadata=AUTH)
            assert not after_del.found

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_project_group_rpc_roundtrip_and_context_survives_host_restart():
    async def run(root):
        primary = root / "primary"
        member = root / "member"
        primary.mkdir()
        member.mkdir()
        async with running_host(root) as client:
            created = await client.CreateProjectGroup(
                pb.CreateProjectGroupRequest(
                    name="Python project", folders=[str(primary), str(member)]
                ),
                metadata=AUTH,
            )
            group_id = created.group.id
            assert [root.path for root in created.group.roots] == [str(primary.resolve()), str(member.resolve())]
            updated = await client.UpdateProjectGroup(
                pb.UpdateProjectGroupRequest(
                    group_id=group_id,
                    name="Python project edited",
                    folders=[str(primary), str(member)],
                    primary=str(member),
                ),
                metadata=AUTH,
            )
            assert updated.group.id == group_id
            assert updated.group.primary_path == str(member.resolve())
            memory = await client.SetProjectGroupMemory(
                pb.SetProjectGroupMemoryRequest(
                    group_id=group_id,
                    entries_json='[{"id":"one","title":"One","content":"Keep"}]',
                ),
                metadata=AUTH,
            )
            assert '"id": "one"' in memory.memory_json
            await client.SetProjectGroupInstructions(
                pb.SetProjectGroupInstructionsRequest(
                    group_id=group_id, content="Use both roots"
                ),
                metadata=AUTH,
            )
            context = await client.GetProjectGroupContext(
                pb.ProjectGroupContextRequest(path=str(primary)), metadata=AUTH
            )
            assert context.found
            assert context.context.group_id == group_id
            listed = await client.ListProjectGroups(pb.ListProjectGroupsRequest(), metadata=AUTH)
            assert listed.groups[0].id == group_id

        async with running_host(root) as client:
            listed = await client.ListProjectGroups(pb.ListProjectGroupsRequest(), metadata=AUTH)
            assert listed.groups[0].id == group_id
            assert await client.GetProjectGroupInstructions(
                pb.ProjectGroupRequest(group_id=group_id), metadata=AUTH
            ) == pb.ProjectInstructionsResponse(content="Use both roots")

    with TemporaryDirectory(prefix="ph-project-groups-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_project_group_session_root_rpc_replaces_snapshot():
    async def run(root):
        primary = root / "primary"
        member = root / "member"
        primary.mkdir()
        member.mkdir()
        async with running_host(root) as client:
            created = await client.CreateProjectGroup(
                pb.CreateProjectGroupRequest(
                    name="Workspace", folders=[str(primary), str(member)]
                ),
                metadata=AUTH,
            )
            group_id = created.group.id

            replaced = await client.ReplaceProjectGroupSessionRoots(
                pb.ReplaceProjectGroupSessionRootsRequest(session_roots=[str(member)]),
                metadata=AUTH,
            )
            assert replaced.replaced
            with pytest.raises(grpc.aio.AioRpcError) as failure:
                await client.UpdateProjectGroup(
                    pb.UpdateProjectGroupRequest(
                        group_id=group_id, name="Workspace", folders=[str(primary)]
                    ),
                    metadata=AUTH,
                )
            assert failure.value.code() == grpc.StatusCode.FAILED_PRECONDITION

            replaced = await client.ReplaceProjectGroupSessionRoots(
                pb.ReplaceProjectGroupSessionRootsRequest(),
                metadata=AUTH,
            )
            assert replaced.replaced
            updated = await client.UpdateProjectGroup(
                pb.UpdateProjectGroupRequest(
                    group_id=group_id, name="Workspace", folders=[str(primary)]
                ),
                metadata=AUTH,
            )
            assert updated.group.detached_paths == [str(member.resolve())]

    with TemporaryDirectory(prefix="ph-project-group-roots-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_turn_result_is_admitted_and_committed_idempotently_over_grpc():
    async def run(root):
        async with running_host(root) as client:
            session = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root)), metadata=AUTH
            )
            admission = await client.BeginTurn(
                pb.BeginTurnRequest(
                    session_id=session.id, runtime_generation=3, owner="electron-main"
                ),
                metadata=AUTH,
            )
            request = pb.CommitTurnResultRequest(
                turn_id=admission.turn_id,
                session_id=session.id,
                runtime_generation=3,
                owner="electron-main",
                lease_token=admission.lease_token,
                status="completed",
                messages_json=[
                    '{"id":"u1","role":"user","content":"hi","status":"complete"}',
                    '{"id":"a1","role":"assistant","content":"hello","status":"complete"}',
                ],
                usage_json='{"totalTokens":2}',
                notification_json='{"unread":true}',
            )
            first = await client.CommitTurnResult(request, metadata=AUTH)
            assert first.status == "completed"
            assert await client.CommitTurnResult(request, metadata=AUTH) == first
            assert await client.GetTurn(
                pb.GetTurnRequest(turn_id=admission.turn_id), metadata=AUTH
            ) == first
            session_after = await client.GetSession(
                pb.GetSessionRequest(session_id=session.id), metadata=AUTH
            )
            assert [json.loads(item)["id"] for item in session_after.messages_json] == ["u1", "a1"]
            snapshot = await client.GetSnapshot(
                pb.GetSnapshotRequest(session_id=session.id), metadata=AUTH
            )
            assert snapshot.session.messages_json == session_after.messages_json
            listed = await client.ListSessions(pb.ListSessionsRequest(), metadata=AUTH)
            assert listed.sessions[0].message_count == 2
            assert not listed.sessions[0].messages_json
            with pytest.raises(grpc.aio.AioRpcError) as failure:
                await client.CommitTurnResult(
                    pb.CommitTurnResultRequest(
                        turn_id=admission.turn_id,
                        session_id=session.id,
                        runtime_generation=3,
                        owner="electron-main",
                        lease_token=admission.lease_token,
                        status="completed",
                        messages_json=[
                            request.messages_json[0],
                            '{"id":"a2","role":"assistant","content":"changed"}',
                        ],
                        usage_json=request.usage_json,
                        notification_json=request.notification_json,
                    ),
                    metadata=AUTH,
                )
            assert failure.value.code() == grpc.StatusCode.ALREADY_EXISTS

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_runtime_tool_principal_is_bound_to_the_admitted_turn():
    async def run(root):
        (root / "readme").write_text("hello", encoding="utf-8")
        async with running_host(root) as client:
            session = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root)), metadata=AUTH
            )
            await client.GrantCapability(
                pb.GrantCapabilityRequest(
                    session_id=session.id,
                    project_root=str(root),
                    capability="read",
                    capability_class="workspace.read",
                ),
                metadata=AUTH,
            )
            with pytest.raises(grpc.aio.AioRpcError) as missing_lease:
                await client.ExecuteTool(pb.ExecuteToolRequest(
                    session_id=session.id, tool_call_id="no-lease-search", tool_name="Glob",
                    args_json='{"pattern":"**/*"}', idempotency_key="no-lease-search",
                    principal="electron-main",
                ), metadata=AUTH)
            assert missing_lease.value.code() == grpc.StatusCode.FAILED_PRECONDITION
            admission = await client.BeginTurn(
                pb.BeginTurnRequest(
                    session_id=session.id, runtime_generation=1, owner="electron-main"
                ),
                metadata=AUTH,
            )
            request = pb.ExecuteToolRequest(
                session_id=session.id,
                turn_id=admission.turn_id,
                tool_call_id="runtime-read",
                tool_name="Read",
                args_json='{"path":"readme"}',
                idempotency_key="runtime-read",
                runtime_generation=admission.runtime_generation,
                owner=admission.owner,
                lease_token=admission.lease_token,
                principal="electron-main",
            )
            with pytest.raises(grpc.aio.AioRpcError) as failure:
                await client.ExecuteTool(request, metadata=AUTH)
            assert failure.value.code() == grpc.StatusCode.PERMISSION_DENIED
            result = await client.ExecuteTool(
                pb.ExecuteToolRequest(
                    session_id=request.session_id,
                    turn_id=request.turn_id,
                    tool_call_id=request.tool_call_id,
                    tool_name=request.tool_name,
                    args_json=request.args_json,
                    idempotency_key=request.idempotency_key,
                    runtime_generation=request.runtime_generation,
                    owner=request.owner,
                    lease_token=request.lease_token,
                    principal="agent-runtime",
                ),
                metadata=AUTH,
            )
            assert result.content[0].text == "hello"
            glob_result = await client.ExecuteTool(pb.ExecuteToolRequest(
                session_id=session.id, turn_id=admission.turn_id, tool_call_id="runtime-glob",
                tool_name="Glob", args_json='{"pattern":"read*"}', idempotency_key="runtime-glob",
                runtime_generation=admission.runtime_generation, owner=admission.owner,
                lease_token=admission.lease_token, principal="agent-runtime",
            ), metadata=AUTH)
            assert glob_result.content[0].json
            assert json.loads(glob_result.content[0].json)["matches"] == ["readme"]
            grep_result = await client.ExecuteTool(pb.ExecuteToolRequest(
                session_id=session.id, turn_id=admission.turn_id, tool_call_id="runtime-grep",
                tool_name="Grep", args_json='{"pattern":"ell"}', idempotency_key="runtime-grep",
                runtime_generation=admission.runtime_generation, owner=admission.owner,
                lease_token=admission.lease_token, principal="agent-runtime",
            ), metadata=AUTH)
            assert json.loads(grep_result.content[0].json)["matches"] == [
                {"path": "readme", "line": 1, "text": "hello"}
            ]
            from pi_host.workspace_hashline import tag_of_bytes
            assert json.loads(grep_result.content[0].json)["tags"] == {"readme": tag_of_bytes(b"hello")}
            await client.GrantCapability(
                pb.GrantCapabilityRequest(
                    session_id=session.id,
                    project_root=str(root),
                    capability="shell",
                    capability_class="workspace.shell",
                ),
                metadata=AUTH,
            )
            bash_result = await client.ExecuteTool(pb.ExecuteToolRequest(
                session_id=session.id, turn_id=admission.turn_id, tool_call_id="runtime-bash",
                tool_name="Bash", args_json='{"command":"echo service-shell"}', idempotency_key="runtime-bash",
                runtime_generation=admission.runtime_generation, owner=admission.owner,
                lease_token=admission.lease_token, principal="agent-runtime",
            ), metadata=AUTH)
            assert bash_result.status == "succeeded"
            bash_metadata = json.loads(bash_result.content[-1].json)
            assert bash_metadata["exitCode"] == 0
            assert "service-shell" in bash_metadata["stdout"]
            snapshot = await client.GetSnapshot(
                pb.GetSnapshotRequest(session_id=session.id), metadata=AUTH
            )
            audit = [
                json.loads(event.payload_json)
                for event in snapshot.events
                if event.type == "audit.read"
            ]
            assert audit[-1]["principal"] == "agent-runtime"

    with TemporaryDirectory(prefix="ph-runtime-principal-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_turn_lease_renewal_reconnect_and_restart_fencing_over_grpc():
    async def run(root):
        (root / "read.txt").write_text("lease", encoding="utf-8")
        async with running_host(root) as client:
            session = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root)), metadata=AUTH
            )
            await client.GrantCapability(
                pb.GrantCapabilityRequest(
                    session_id=session.id,
                    project_root=str(root),
                    capability="read",
                    capability_class="workspace.read",
                ),
                metadata=AUTH,
            )
            admission = await client.BeginTurn(
                pb.BeginTurnRequest(
                    session_id=session.id,
                    task_id="task-1",
                    runtime_generation=4,
                    owner="electron-main",
                ),
                metadata=AUTH,
            )
            renewed = await client.RenewTurnLease(
                pb.RenewTurnLeaseRequest(
                    turn_id=admission.turn_id,
                    session_id=session.id,
                    task_id="task-1",
                    runtime_generation=4,
                    owner="electron-main",
                    lease_token=admission.lease_token,
                ),
                metadata=AUTH,
            )
            assert renewed.lease_token != admission.lease_token
            with pytest.raises(grpc.aio.AioRpcError) as failure:
                await client.RenewTurnLease(
                    pb.RenewTurnLeaseRequest(
                        turn_id=admission.turn_id,
                        session_id=session.id,
                        task_id="task-1",
                        runtime_generation=4,
                        owner="electron-main",
                        lease_token=admission.lease_token,
                    ),
                    metadata=AUTH,
                )
            assert failure.value.code() == grpc.StatusCode.FAILED_PRECONDITION
            assert failure.value.details() == "TURN_LEASE"
            with pytest.raises(grpc.aio.AioRpcError) as failure:
                await client.ExecuteTool(
                    pb.ExecuteToolRequest(
                        session_id=session.id,
                        turn_id=admission.turn_id,
                        task_id="task-1",
                        tool_call_id="late-tool",
                        tool_name="Read",
                        args_json='{"path":"read.txt"}',
                        idempotency_key="late-tool",
                        runtime_generation=4,
                        owner="electron-main",
                        lease_token=admission.lease_token,
                    ),
                    metadata=AUTH,
                )
            assert failure.value.code() == grpc.StatusCode.FAILED_PRECONDITION
            reconnected = await client.ReconnectTurn(
                pb.ReconnectTurnRequest(
                    turn_id=admission.turn_id,
                    session_id=session.id,
                    task_id="task-1",
                    runtime_generation=4,
                    owner="electron-main",
                    lease_token=renewed.lease_token,
                ),
                metadata=AUTH,
            )
            assert reconnected.lease_token not in {admission.lease_token, renewed.lease_token}
            snapshot = await client.GetSnapshot(
                pb.GetSnapshotRequest(session_id=session.id), metadata=AUTH
            )
            assert [(turn.turn_id, turn.task_id, turn.status) for turn in snapshot.turns] == [
                (admission.turn_id, "task-1", "running")
            ]

        async with running_host(root) as client:
            recovered = await client.GetTurn(
                pb.GetTurnRequest(turn_id=admission.turn_id), metadata=AUTH
            )
            assert recovered.status == "interrupted"
            assert recovered.task_id == "task-1"
            assert recovered.error_code == "host_restart"
            snapshot = await client.GetSnapshot(
                pb.GetSnapshotRequest(session_id=session.id), metadata=AUTH
            )
            assert snapshot.turns[0].status == "interrupted"
            assert any(event.type == "turn.interrupted" and event.terminal for event in snapshot.events)
            with pytest.raises(grpc.aio.AioRpcError) as failure:
                await client.CommitTurnResult(
                    pb.CommitTurnResultRequest(
                        turn_id=admission.turn_id,
                        session_id=session.id,
                        task_id="task-1",
                        runtime_generation=4,
                        owner="electron-main",
                        lease_token=reconnected.lease_token,
                        status="completed",
                        messages_json=[
                            '{"id":"u1","role":"user","content":"late","status":"complete"}',
                            '{"id":"a1","role":"assistant","content":"late","status":"complete"}',
                        ],
                    ),
                    metadata=AUTH,
                )
            assert failure.value.code() == grpc.StatusCode.FAILED_PRECONDITION

    with TemporaryDirectory(prefix="ph-lease-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_queue_dispatch_and_cancellation_are_explicit_and_idempotent_over_grpc():
    async def run(root):
        async with running_host(root) as client:
            session = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root)), metadata=AUTH
            )
            first = await client.EnqueueTurn(
                pb.EnqueueTurnRequest(
                    session_id=session.id,
                    runtime_generation=9,
                    owner="electron-main",
                    task_id="first",
                    idempotency_key="enqueue-first",
                ),
                metadata=AUTH,
            )
            second = await client.EnqueueTurn(
                pb.EnqueueTurnRequest(
                    session_id=session.id,
                    runtime_generation=9,
                    owner="electron-main",
                    task_id="second",
                    idempotency_key="enqueue-second",
                ),
                metadata=AUTH,
            )
            assert (first.status, first.queue_position) == ("queued", 1)
            assert (second.status, second.queue_position) == ("queued", 2)
            with pytest.raises(grpc.aio.AioRpcError) as out_of_order:
                await client.StartNextTurn(
                    pb.StartNextTurnRequest(
                        session_id=session.id, runtime_generation=9, owner="electron-main",
                        turn_id=second.turn_id,
                    ),
                    metadata=AUTH,
                )
            assert out_of_order.value.code() == grpc.StatusCode.ABORTED
            assert out_of_order.value.details() == "TURN_NOT_NEXT"
            canceled = await client.CancelTurn(
                pb.CancelTurnRequest(
                    turn_id=second.turn_id,
                    session_id=session.id,
                    runtime_generation=9,
                    owner="electron-main",
                    idempotency_key="cancel-second",
                ),
                metadata=AUTH,
            )
            assert (canceled.status, canceled.cancellation_requested) == ("cancelled", False)
            assert await client.CancelTurn(
                pb.CancelTurnRequest(
                    turn_id=second.turn_id,
                    session_id=session.id,
                    runtime_generation=9,
                    owner="electron-main",
                    idempotency_key="cancel-second",
                ),
                metadata=AUTH,
            ) == canceled

            active = await client.StartNextTurn(
                pb.StartNextTurnRequest(
                    session_id=session.id, runtime_generation=9, owner="electron-main",
                    idempotency_key="start-first",
                ),
                metadata=AUTH,
            )
            assert (active.turn_id, active.status) == (first.turn_id, "running")
            assert await client.StartNextTurn(
                pb.StartNextTurnRequest(
                    session_id=session.id, runtime_generation=9, owner="electron-main",
                    idempotency_key="start-first",
                ),
                metadata=AUTH,
            ) == active
            done = await client.CommitTurnResult(
                pb.CommitTurnResultRequest(
                    turn_id=active.turn_id,
                    session_id=session.id,
                    task_id=active.task_id,
                    runtime_generation=9,
                    owner="electron-main",
                    lease_token=active.lease_token,
                    status="completed",
                    messages_json=[
                        '{"id":"u1","role":"user","content":"one"}',
                        '{"id":"a1","role":"assistant","content":"done"}',
                    ],
                ),
                metadata=AUTH,
            )
            assert done.status == "completed"

            third = await client.EnqueueTurn(
                pb.EnqueueTurnRequest(
                    session_id=session.id, runtime_generation=9, owner="electron-main",
                    task_id="third",
                ),
                metadata=AUTH,
            )
            running = await client.StartNextTurn(
                pb.StartNextTurnRequest(
                    session_id=session.id, runtime_generation=9, owner="electron-main",
                    turn_id=third.turn_id,
                ),
                metadata=AUTH,
            )
            requested = await client.CancelTurn(
                pb.CancelTurnRequest(
                    turn_id=running.turn_id, session_id=session.id,
                    runtime_generation=9, owner="electron-main",
                    lease_token=running.lease_token, idempotency_key="cancel-third",
                ),
                metadata=AUTH,
            )
            assert (requested.status, requested.cancellation_requested) == (
                "cancellation_requested", True
            )
            for status in ("completed", "error"):
                with pytest.raises(grpc.aio.AioRpcError) as late_compat_completion:
                    await client.ExecuteDesktopRpc(
                        pb.DesktopRpcRequest(
                            method="session.endTurn",
                            params_json=json.dumps(
                                {"turnId": running.turn_id, "status": status}
                            ),
                        ),
                        metadata=AUTH,
                    )
                assert late_compat_completion.value.code() == grpc.StatusCode.FAILED_PRECONDITION
                assert late_compat_completion.value.details() == "TURN_CANCELLED"
            with pytest.raises(grpc.aio.AioRpcError) as failure:
                await client.CommitTurnResult(
                    pb.CommitTurnResultRequest(
                        turn_id=running.turn_id, session_id=session.id,
                        task_id=running.task_id, runtime_generation=9,
                        owner="electron-main", lease_token=running.lease_token,
                        status="completed",
                        messages_json=[
                            '{"id":"u2","role":"user","content":"late"}',
                            '{"id":"a2","role":"assistant","content":"late"}',
                        ],
                    ),
                    metadata=AUTH,
                )
            assert failure.value.code() == grpc.StatusCode.FAILED_PRECONDITION
            assert failure.value.details() == "TURN_CANCELLED"
            canceled_result = await client.CommitTurnResult(
                pb.CommitTurnResultRequest(
                    turn_id=running.turn_id, session_id=session.id,
                    task_id=running.task_id, runtime_generation=9,
                    owner="electron-main", lease_token=running.lease_token,
                    status="cancelled",
                    messages_json=[
                        '{"id":"u2","role":"user","content":"stop"}',
                        '{"id":"a2","role":"assistant","content":"stopped"}',
                    ],
                    error_code="USER_CANCELLED",
                ),
                metadata=AUTH,
            )
            assert canceled_result.status == "cancelled"

        async with running_host(root) as client:
            snapshot = await client.GetSnapshot(
                pb.GetSnapshotRequest(session_id=session.id), metadata=AUTH
            )
            assert {turn.turn_id: turn.status for turn in snapshot.turns} == {
                second.turn_id: "cancelled",
                first.turn_id: "completed",
                third.turn_id: "cancelled",
            }
            assert [event.type for event in snapshot.events][-3:] == [
                "turn.started", "turn.cancel_requested", "turn.cancelled"
            ]

    with TemporaryDirectory(prefix="ph-queue-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_all_rpcs_require_the_bootstrap_token():
    async def run(root):
        async with running_host(root) as client:
            calls = [
                (client.Health, pb.HealthRequest()),
                (client.Handshake, pb.HandshakeRequest(principal="electron-main", protocol_version=1)),
                (client.CreateSession, pb.CreateSessionRequest(project_root=str(root))),
                (client.GetSession, pb.GetSessionRequest()),
                (client.GrantCapability, pb.GrantCapabilityRequest()),
                (client.RevokeCapability, pb.RevokeCapabilityRequest()),
                (client.BeginTurn, pb.BeginTurnRequest()),
                (client.RenewTurnLease, pb.RenewTurnLeaseRequest()),
                (client.ReconnectTurn, pb.ReconnectTurnRequest()),
                (client.EnqueueTurn, pb.EnqueueTurnRequest()),
                (client.StartNextTurn, pb.StartNextTurnRequest()),
                (client.CancelTurn, pb.CancelTurnRequest()),
                (client.CommitTurnResult, pb.CommitTurnResultRequest()),
                (client.GetTurn, pb.GetTurnRequest()),
                (client.ExecuteTool, pb.ExecuteToolRequest(tool_name="Read", args_json="{}")),
                (client.GetSnapshot, pb.GetSnapshotRequest()),
                (client.ListProjectGroups, pb.ListProjectGroupsRequest()),
                (client.CreateProjectGroup, pb.CreateProjectGroupRequest()),
                (client.UpdateProjectGroup, pb.UpdateProjectGroupRequest()),
                (client.RenameProjectGroup, pb.RenameProjectGroupRequest()),
                (client.GetProjectGroupMemory, pb.ProjectGroupRequest()),
                (client.SetProjectGroupMemory, pb.SetProjectGroupMemoryRequest()),
                (client.GetProjectGroupInstructions, pb.ProjectGroupRequest()),
                (client.SetProjectGroupInstructions, pb.SetProjectGroupInstructionsRequest()),
                (client.GetProjectGroupContext, pb.ProjectGroupContextRequest()),
            ]
            for method, request in calls:
                for metadata in [(), (("x-pi-host-token", "wrong"),), AUTH + AUTH]:
                    with pytest.raises(grpc.aio.AioRpcError) as failure:
                        await method(request, metadata=metadata, timeout=1)
                    assert failure.value.code() == grpc.StatusCode.UNAUTHENTICATED
                    assert TOKEN not in failure.value.details()
            with pytest.raises(grpc.aio.AioRpcError) as failure:
                await client.SubscribeEvents(pb.SubscribeEventsRequest(), timeout=1).read()
            assert failure.value.code() == grpc.StatusCode.UNAUTHENTICATED
            with pytest.raises(grpc.aio.AioRpcError) as failure:
                await client.Handshake(
                    pb.HandshakeRequest(principal="electron-main", protocol_version=2),
                    metadata=AUTH,
                )
            assert failure.value.code() == grpc.StatusCode.FAILED_PRECONDITION

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_revoke_is_authenticated_scoped_and_idempotent():
    async def run(root):
        async with running_host(root) as client:
            session = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root)), metadata=AUTH
            )
            other = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root)), metadata=AUTH
            )
            grant = await client.GrantCapability(
                pb.GrantCapabilityRequest(
                    session_id=session.id, project_root=str(root),
                    capability="read", capability_class="workspace.read",
                ), metadata=AUTH,
            )
            for session_id, project_root, grant_id in [
                (other.id, str(root), grant.id),
                (session.id, str(root.parent), grant.id),
                (session.id, str(root), "unknown"),
            ]:
                with pytest.raises(grpc.aio.AioRpcError) as failure:
                    await client.RevokeCapability(
                        pb.RevokeCapabilityRequest(
                            session_id=session_id, project_root=project_root, grant_id=grant_id,
                        ), metadata=AUTH,
                    )
                assert failure.value.code() == grpc.StatusCode.PERMISSION_DENIED
            request = pb.RevokeCapabilityRequest(
                session_id=session.id, project_root=str(root), grant_id=grant.id,
            )
            revoked = await client.RevokeCapability(request, metadata=AUTH)
            assert revoked.revoked
            assert await client.RevokeCapability(request, metadata=AUTH) == revoked

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_socket_ownership_collision_and_cleanup():
    async def run(root):
        socket = root / "host.sock"
        async with running_host(root) as client:
            assert socket.stat().st_mode & 0o777 == 0o600
            with pytest.raises(BlockingIOError):
                await serve(str(socket), str(root / "other.sqlite"), TOKEN)
            with pytest.raises(BlockingIOError):
                await serve(str(root / "other.sock"), str(root / "host.sqlite"), TOKEN)
            response = await client.Health(pb.HealthRequest(), metadata=AUTH, timeout=1)
            assert response.status == "SERVING"
            assert not (root / "other.sqlite").exists()
        assert not socket.exists()
        async with running_host(root) as client:
            assert (await client.Health(pb.HealthRequest(), metadata=AUTH)).status == "SERVING"

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_stale_socket_can_be_reclaimed():
    async def run(root):
        with socket_module.socket(socket_module.AF_UNIX, socket_module.SOCK_STREAM) as stale:
            stale.bind(str(root / "host.sock"))
        async with running_host(root) as client:
            assert (await client.Health(pb.HealthRequest(), metadata=AUTH)).status == "SERVING"

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


@pytest.mark.parametrize("kind", ["file", "symlink", "public_directory"])
def test_startup_preserves_existing_files_and_rejects_public_directory(kind):
    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        root = Path(folder)
        socket = root / "host.sock"
        original = root / "original"
        original.write_text("keep")
        if kind == "file":
            socket.write_text("keep")
        elif kind == "symlink":
            socket.symlink_to(original)
        else:
            os.chmod(root, 0o755)
        with pytest.raises((RuntimeError, PermissionError)):
            asyncio.run(serve(str(socket), str(root / "host.sqlite"), TOKEN))
        assert original.read_text() == "keep"
        if kind == "file":
            assert socket.read_text() == "keep"
        elif kind == "symlink":
            assert socket.is_symlink()
        assert not (root / "host.sqlite").exists()


def test_incompatible_database_is_preserved(tmp_path):
    import sqlite3

    db = tmp_path / "existing.sqlite"
    with sqlite3.connect(db) as connection:
        connection.execute("CREATE TABLE unrelated (value TEXT)")
        connection.execute("INSERT INTO unrelated VALUES ('keep')")
        connection.execute("PRAGMA user_version = 42")
    with pytest.raises(ValueError, match="supported Python Host schema"):
        HostStore(db)
    with sqlite3.connect(db) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 42
        assert connection.execute("SELECT value FROM unrelated").fetchone()[0] == "keep"


def test_startup_rejects_public_database_directory():
    async def run(root):
        runtime = root / "runtime"
        runtime.mkdir(mode=0o700)
        shared = root / "shared"
        shared.mkdir(mode=0o755)
        shared.chmod(0o755)
        with pytest.raises(PermissionError, match="owner-only"):
            await asyncio.wait_for(
                serve(str(runtime / "host.sock"), str(shared / "host.sqlite"), TOKEN), 1
            )
        assert not (shared / "host.sqlite").exists()

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))


def test_snapshot_and_stream_recovery_are_bounded():
    async def run(root):
        store = HostStore(root / "host.sqlite")
        session = store.create_session(str(root), "events")
        for _ in range(257):
            store.grant_capability(session["id"], str(root), "read", "workspace.read")
        store.close()
        async with running_host(root) as client:
            first = await client.GetSnapshot(
                pb.GetSnapshotRequest(session_id=session["id"]), metadata=AUTH
            )
            assert first.has_more
            assert first.next_revision == 256
            assert first.event_revision == 258
            second = await client.GetSnapshot(
                pb.GetSnapshotRequest(
                    session_id=session["id"],
                    last_seen_revision=first.next_revision,
                    snapshot_revision=first.event_revision,
                ),
                metadata=AUTH,
            )
            assert not second.has_more
            assert second.next_revision == 258
            assert [event.revision for event in second.events] == [257, 258]
            stream = client.SubscribeEvents(
                pb.SubscribeEventsRequest(session_id=session["id"]), metadata=AUTH, timeout=2
            )
            revisions = [(await stream.read()).revision for _ in range(258)]
            assert revisions == list(range(1, 259))
            stream.cancel()
            snapshot = await client.GetSnapshot(
                pb.GetSnapshotRequest(session_id=session["id"], last_seen_revision=256),
                metadata=AUTH,
            )
            assert [event.revision for event in snapshot.events] == [257, 258]
            assert snapshot.event_revision == 258
            assert not snapshot.requires_full_refresh
            with pytest.raises(grpc.aio.AioRpcError) as failure:
                await client.GetSnapshot(
                    pb.GetSnapshotRequest(session_id=session["id"], last_seen_revision=-1),
                    metadata=AUTH,
                )
            assert failure.value.code() == grpc.StatusCode.INVALID_ARGUMENT
            for cursor, target in [(0, -1), (259, 258), (0, 259)]:
                with pytest.raises(grpc.aio.AioRpcError) as failure:
                    await client.GetSnapshot(
                        pb.GetSnapshotRequest(
                            session_id=session["id"], last_seen_revision=cursor,
                            snapshot_revision=target,
                        ),
                        metadata=AUTH,
                    )
                assert failure.value.code() == grpc.StatusCode.INVALID_ARGUMENT

    with TemporaryDirectory(prefix="ph-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))

def test_aborted_parent_turn_cancels_active_child_tasks():
    async def run(root):
        async with running_host(root) as client:
            session = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root)), metadata=AUTH
            )
            turn = await client.BeginTurn(
                pb.BeginTurnRequest(
                    session_id=session.id, runtime_generation=1, owner="electron-main"
                ),
                metadata=AUTH,
            )
            task = await client.BeginTask(
                pb.BeginTaskRequest(
                    session_id=session.id, turn_id=turn.turn_id, task_id="child",
                    parent_tool_call_id="tool-call", runtime_generation=1,
                    owner="electron-main", lease_token=turn.lease_token,
                ),
                metadata=AUTH,
            )
            await client.CancelTurn(
                pb.CancelTurnRequest(
                    turn_id=turn.turn_id, session_id=session.id, runtime_generation=1,
                    owner="electron-main", lease_token=turn.lease_token,
                ),
                metadata=AUTH,
            )
            with pytest.raises(grpc.aio.AioRpcError) as late_completion:
                await client.ExecuteDesktopRpc(
                    pb.DesktopRpcRequest(
                        method="session.endTurn",
                        params_json=json.dumps({"turnId": turn.turn_id, "status": "completed"}),
                    ),
                    metadata=AUTH,
                )
            assert late_completion.value.code() == grpc.StatusCode.FAILED_PRECONDITION
            assert late_completion.value.details() == "TURN_CANCELLED"
            await client.ExecuteDesktopRpc(
                pb.DesktopRpcRequest(
                    method="session.endTurn",
                    params_json=json.dumps({"turnId": turn.turn_id, "status": "aborted"}),
                ),
                metadata=AUTH,
            )
            task_after = await client.GetTask(
                pb.GetTaskRequest(session_id=session.id, task_id=task.task_id), metadata=AUTH
            )
            assert task_after.status == "cancelled"
            snapshot = await client.GetSnapshot(
                pb.GetSnapshotRequest(session_id=session.id), metadata=AUTH
            )
            assert [event.type for event in snapshot.events if event.type.startswith("task.")] == [
                "task.started", "task.cancellation_requested", "task.cancelled"
            ]

    with TemporaryDirectory(prefix="ph-parent-cancel-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))

def test_queue_rpc_preserves_voice_origin_over_grpc():
    async def run(root):
        voice_origin = {"callId": "call-1", "operationId": "operation-1"}
        async with running_host(root) as client:
            session = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root)), metadata=AUTH
            )
            pushed = await client.QueuePush(
                pb.QueuePushRequest(
                    session_id=session.id, content="queued voice input",
                    voice_origin_json=json.dumps(voice_origin),
                ),
                metadata=AUTH,
            )
            assert pushed.priority == 0
            prioritized = await client.QueuePrioritize(
                pb.QueueEntryRequest(id=pushed.id), metadata=AUTH
            )
            listed = await client.QueueList(
                pb.QueueListRequest(session_id=session.id), metadata=AUTH
            )
            assert json.loads(pushed.voice_origin_json) == voice_origin
            assert prioritized.priority == 1
            assert listed.entries[0].priority == 1
            assert json.loads(listed.entries[0].voice_origin_json) == voice_origin

    with TemporaryDirectory(prefix="ph-qv-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))

def test_session_history_rewrite_preserves_order_and_compaction_prefixes():
    async def run(root):
        async def desktop(client, method, params):
            response = await client.ExecuteDesktopRpc(
                pb.DesktopRpcRequest(method=method, params_json=json.dumps(params)), metadata=AUTH
            )
            return json.loads(response.result_json)

        def message(message_id, role, content):
            return {"id": message_id, "role": role, "content": content}

        session_id = ""
        turn_ids = []
        original = [
            message("u1", "user", "first question"), message("a1", "assistant", "first answer"),
            message("u2", "user", "second question"), message("a2", "assistant", "second answer"),
            message("u3", "user", "third question"), message("a3", "assistant", "third answer"),
        ]
        async with running_host(root) as client:
            session = await client.CreateSession(
                pb.CreateSessionRequest(project_root=str(root)), metadata=AUTH
            )
            session_id = session.id
            for index in range(3):
                turn = await client.BeginTurn(
                    pb.BeginTurnRequest(
                        session_id=session_id, runtime_generation=1, owner="electron-main",
                        idempotency_key=f"history-turn-{index}",
                    ), metadata=AUTH,
                )
                turn_ids.append(turn.turn_id)
                await client.CommitTurnResult(
                    pb.CommitTurnResultRequest(
                        turn_id=turn.turn_id, session_id=session_id, task_id=turn.task_id,
                        runtime_generation=1, owner="electron-main", lease_token=turn.lease_token,
                        status="completed",
                        messages_json=[json.dumps(item) for item in original[index * 2:index * 2 + 2]],
                    ), metadata=AUTH,
                )

            with sqlite3.connect(root / "host.sqlite") as connection:
                connection.execute(
                    "UPDATE turns SET created_at_ms = 1000 WHERE session_id = ?",
                    (session_id,),
                )
                for turn_id, offset in zip(turn_ids, (10, 0, 5), strict=True):
                    connection.execute(
                        "UPDATE turn_messages SET sequence = sequence + ? WHERE turn_id = ?",
                        (offset, turn_id),
                    )
            session_state = await client.GetSession(
                pb.GetSessionRequest(session_id=session_id), metadata=AUTH
            )
            assert [json.loads(raw) for raw in session_state.messages_json] == original

            async def add_compaction(compaction_id, anchor):
                await client.AppendCompaction(
                    pb.AppendCompactionRequest(
                        session_id=session_id,
                        compaction_json=json.dumps({
                            "id": compaction_id, "summary": compaction_id,
                            "throughMessageId": anchor, "tokensBefore": 10,
                        }),
                    ), metadata=AUTH,
                )

            await add_compaction("old-middle", "a2")
            await add_compaction("old-tail", "a3")
            replacement = [*original[:3], message("a2-new", "assistant", "revised second answer"), *original[4:]]
            await desktop(client, "session.replaceMessages", {"sessionId": session_id, "messages": replacement})
            session_state = await client.GetSession(pb.GetSessionRequest(session_id=session_id), metadata=AUTH)
            assert [json.loads(raw) for raw in session_state.messages_json] == replacement
            with sqlite3.connect(root / "host.sqlite") as connection:
                owners = dict(connection.execute(
                    "SELECT message_id, turn_id FROM turn_messages "
                    "JOIN turns ON turns.id = turn_messages.turn_id "
                    "WHERE turns.session_id = ?",
                    (session_id,),
                ))
            assert owners == {
                "u1": turn_ids[0], "a1": turn_ids[0],
                "u2": turn_ids[1], "a2-new": turn_ids[1],
                "u3": turn_ids[2], "a3": turn_ids[2],
            }
            assert not session_state.compactions_json

            await add_compaction("middle", "a2-new")
            await add_compaction("tail", "a3")
            tail_edit = [*replacement[:-1], message("a3", "assistant", "edited tail")]
            await desktop(client, "session.replaceMessages", {"sessionId": session_id, "messages": tail_edit})
            session_state = await client.GetSession(pb.GetSessionRequest(session_id=session_id), metadata=AUTH)
            assert [json.loads(raw) for raw in session_state.messages_json] == tail_edit
            assert [json.loads(raw)["summary"] for raw in session_state.compactions_json] == ["middle"]

            revision = [message("u1", "user", "revised first question"), *tail_edit[1:]]
            await desktop(client, "session.saveRevision", {
                "sessionId": session_id, "rootUserId": "u1", "messages": revision,
            })
            await desktop(client, "session.activateRevision", {
                "sessionId": session_id, "rootUserId": "u1", "revisionIndex": 1,
            })
            session_state = await client.GetSession(pb.GetSessionRequest(session_id=session_id), metadata=AUTH)
            assert [json.loads(raw) for raw in session_state.messages_json] == revision
            assert not session_state.compactions_json

        async with running_host(root) as client:
            session_state = await client.GetSession(pb.GetSessionRequest(session_id=session_id), metadata=AUTH)
            assert [json.loads(raw) for raw in session_state.messages_json] == revision
            assert not session_state.compactions_json

    with TemporaryDirectory(prefix="ph-hist-", dir="/tmp") as folder:
        asyncio.run(run(Path(folder)))
