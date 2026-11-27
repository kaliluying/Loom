"""Each store domain stays in the module that owns it."""

import inspect

from pi_host.admission import AdmissionMixin
from pi_host.background_tasks import BackgroundTaskMixin
from pi_host.events import EventMixin
from pi_host.capabilities import CapabilityMixin
from pi_host.collaboration import CollaborationMixin
from pi_host.mcp_servers import McpServerMixin
from pi_host.plans import PlanMixin
from pi_host.project_groups import ProjectGroupMixin
from pi_host.providers import ProviderMixin
from pi_host.rpc import DesktopRpcMixin
from pi_host.scheduled import ScheduledTaskMixin
from pi_host.sessions import SessionMixin
from pi_host.settings import SettingMixin
from pi_host.store import HostStore
from pi_host.task_leases import TaskLeaseMixin
from pi_host.tool_execution import ToolExecutionMixin
from pi_host.turn_messages import TurnMessageMixin
from pi_host.turn_queue import TurnQueueMixin
from pi_host.turns import TurnMixin
from pi_host.worktrees import WorktreeMixin

MIXINS = (
    AdmissionMixin,
    EventMixin,
    SettingMixin,
    BackgroundTaskMixin,
    TurnQueueMixin,
    CapabilityMixin,
    CollaborationMixin,
    McpServerMixin,
    PlanMixin,
    DesktopRpcMixin,
    ProviderMixin,
    ProjectGroupMixin,
    ScheduledTaskMixin,
    SessionMixin,
    TaskLeaseMixin,
    ToolExecutionMixin,
    TurnMessageMixin,
    TurnMixin,
    WorktreeMixin,
)


def owner_of(name: str) -> object:
    for cls in MIXINS:
        try:
            return inspect.getattr_static(cls, name)
        except AttributeError:
            continue
    raise AssertionError(f"{name} is not defined by any store domain mixin")


def test_store_domains_are_not_copied_back_into_the_store() -> None:
    entry_points = (
        "admit_browser_action",
        "admit_mcp_tool",
        "admit_plugin_tool",
        "resolve_credential",
        "resolve_provider_secret",
        "grant_capability",
        "has_capability",
        "submit_plan",
        "resolve_plan",
        "claim_plan_execution",
        "create_scheduled_task",
        "run_scheduled_task",
        "list_scheduled_task_runs",
        "execute_read",
        "execute_search",
        "execute_network_request",
        "set_mcp_server",
        "delete_mcp_server",
        "begin_task",
        "commit_task_result",
        "renew_turn_lease",
        "_skill_mutation",
        "_agent_mutation",
        "_collaboration_send",
        "_collaboration_spawn",
        "_create_worktree",
        "_remove_worktree",
        "_desktop_rpc",
        "create_session",
        "delete_session",
        "search_sessions",
        "begin_turn",
        "commit_turn_result",
        "append_message",
        "start_background_task",
        "queue_push",
        "_append_event",
        "record_workspace_snapshot",
        "get_setting",
        "create_provider",
        "cache_provider_models",
        "create_project_group",
        "project_group_context",
    )
    for name in entry_points:
        assert inspect.getattr_static(HostStore, name) is owner_of(name), (
            f"{name} is redefined on HostStore instead of a domain mixin"
        )
