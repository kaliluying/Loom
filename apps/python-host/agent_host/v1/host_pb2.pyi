from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class HealthRequest(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class DesktopRpcRequest(_message.Message):
    __slots__ = ("method", "params_json")
    METHOD_FIELD_NUMBER: _ClassVar[int]
    PARAMS_JSON_FIELD_NUMBER: _ClassVar[int]
    method: str
    params_json: str
    def __init__(self, method: _Optional[str] = ..., params_json: _Optional[str] = ...) -> None: ...

class DesktopRpcResponse(_message.Message):
    __slots__ = ("result_json",)
    RESULT_JSON_FIELD_NUMBER: _ClassVar[int]
    result_json: str
    def __init__(self, result_json: _Optional[str] = ...) -> None: ...

class HealthResponse(_message.Message):
    __slots__ = ("status", "host_version", "protocol_version")
    STATUS_FIELD_NUMBER: _ClassVar[int]
    HOST_VERSION_FIELD_NUMBER: _ClassVar[int]
    PROTOCOL_VERSION_FIELD_NUMBER: _ClassVar[int]
    status: str
    host_version: str
    protocol_version: int
    def __init__(self, status: _Optional[str] = ..., host_version: _Optional[str] = ..., protocol_version: _Optional[int] = ...) -> None: ...

class HandshakeRequest(_message.Message):
    __slots__ = ("protocol_version", "client_name", "client_version", "principal")
    PROTOCOL_VERSION_FIELD_NUMBER: _ClassVar[int]
    CLIENT_NAME_FIELD_NUMBER: _ClassVar[int]
    CLIENT_VERSION_FIELD_NUMBER: _ClassVar[int]
    PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    protocol_version: int
    client_name: str
    client_version: str
    principal: str
    def __init__(self, protocol_version: _Optional[int] = ..., client_name: _Optional[str] = ..., client_version: _Optional[str] = ..., principal: _Optional[str] = ...) -> None: ...

class HandshakeResponse(_message.Message):
    __slots__ = ("protocol_version", "host_version", "server_principal", "capabilities")
    PROTOCOL_VERSION_FIELD_NUMBER: _ClassVar[int]
    HOST_VERSION_FIELD_NUMBER: _ClassVar[int]
    SERVER_PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    CAPABILITIES_FIELD_NUMBER: _ClassVar[int]
    protocol_version: int
    host_version: str
    server_principal: str
    capabilities: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, protocol_version: _Optional[int] = ..., host_version: _Optional[str] = ..., server_principal: _Optional[str] = ..., capabilities: _Optional[_Iterable[str]] = ...) -> None: ...

class CreateSessionRequest(_message.Message):
    __slots__ = ("project_root", "title", "idempotency_key", "isolated", "configuration_json")
    PROJECT_ROOT_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    ISOLATED_FIELD_NUMBER: _ClassVar[int]
    CONFIGURATION_JSON_FIELD_NUMBER: _ClassVar[int]
    project_root: str
    title: str
    idempotency_key: str
    isolated: bool
    configuration_json: str
    def __init__(self, project_root: _Optional[str] = ..., title: _Optional[str] = ..., idempotency_key: _Optional[str] = ..., isolated: _Optional[bool] = ..., configuration_json: _Optional[str] = ...) -> None: ...

class GetSessionRequest(_message.Message):
    __slots__ = ("session_id", "window", "metadata_only", "runtime_history_turn_id", "runtime_history_user_message_id")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    WINDOW_FIELD_NUMBER: _ClassVar[int]
    METADATA_ONLY_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_HISTORY_TURN_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_HISTORY_USER_MESSAGE_ID_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    window: SessionReadWindow
    metadata_only: bool
    runtime_history_turn_id: str
    runtime_history_user_message_id: str
    def __init__(self, session_id: _Optional[str] = ..., window: _Optional[_Union[SessionReadWindow, _Mapping]] = ..., metadata_only: _Optional[bool] = ..., runtime_history_turn_id: _Optional[str] = ..., runtime_history_user_message_id: _Optional[str] = ...) -> None: ...

class SessionReadWindow(_message.Message):
    __slots__ = ("message_before", "message_around", "message_limit", "content_limit")
    MESSAGE_BEFORE_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_AROUND_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_LIMIT_FIELD_NUMBER: _ClassVar[int]
    CONTENT_LIMIT_FIELD_NUMBER: _ClassVar[int]
    message_before: int
    message_around: str
    message_limit: int
    content_limit: int
    def __init__(self, message_before: _Optional[int] = ..., message_around: _Optional[str] = ..., message_limit: _Optional[int] = ..., content_limit: _Optional[int] = ...) -> None: ...

class ListSessionsRequest(_message.Message):
    __slots__ = ("include_archived", "include_deleted", "project_root")
    INCLUDE_ARCHIVED_FIELD_NUMBER: _ClassVar[int]
    INCLUDE_DELETED_FIELD_NUMBER: _ClassVar[int]
    PROJECT_ROOT_FIELD_NUMBER: _ClassVar[int]
    include_archived: bool
    include_deleted: bool
    project_root: str
    def __init__(self, include_archived: _Optional[bool] = ..., include_deleted: _Optional[bool] = ..., project_root: _Optional[str] = ...) -> None: ...

class Sessions(_message.Message):
    __slots__ = ("sessions",)
    SESSIONS_FIELD_NUMBER: _ClassVar[int]
    sessions: _containers.RepeatedCompositeFieldContainer[Session]
    def __init__(self, sessions: _Optional[_Iterable[_Union[Session, _Mapping]]] = ...) -> None: ...

class GetSettingsRequest(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class SetSettingsRequest(_message.Message):
    __slots__ = ("settings_json",)
    SETTINGS_JSON_FIELD_NUMBER: _ClassVar[int]
    settings_json: str
    def __init__(self, settings_json: _Optional[str] = ...) -> None: ...

class SettingsResponse(_message.Message):
    __slots__ = ("settings_json",)
    SETTINGS_JSON_FIELD_NUMBER: _ClassVar[int]
    settings_json: str
    def __init__(self, settings_json: _Optional[str] = ...) -> None: ...

class GetStateRequest(_message.Message):
    __slots__ = ("namespace", "key")
    NAMESPACE_FIELD_NUMBER: _ClassVar[int]
    KEY_FIELD_NUMBER: _ClassVar[int]
    namespace: str
    key: str
    def __init__(self, namespace: _Optional[str] = ..., key: _Optional[str] = ...) -> None: ...

class UpdateStateRequest(_message.Message):
    __slots__ = ("namespace", "key", "value_json", "merge_object")
    NAMESPACE_FIELD_NUMBER: _ClassVar[int]
    KEY_FIELD_NUMBER: _ClassVar[int]
    VALUE_JSON_FIELD_NUMBER: _ClassVar[int]
    MERGE_OBJECT_FIELD_NUMBER: _ClassVar[int]
    namespace: str
    key: str
    value_json: str
    merge_object: bool
    def __init__(self, namespace: _Optional[str] = ..., key: _Optional[str] = ..., value_json: _Optional[str] = ..., merge_object: _Optional[bool] = ...) -> None: ...

class DeleteStateRequest(_message.Message):
    __slots__ = ("namespace", "key")
    NAMESPACE_FIELD_NUMBER: _ClassVar[int]
    KEY_FIELD_NUMBER: _ClassVar[int]
    namespace: str
    key: str
    def __init__(self, namespace: _Optional[str] = ..., key: _Optional[str] = ...) -> None: ...

class StateResponse(_message.Message):
    __slots__ = ("found", "value_json")
    FOUND_FIELD_NUMBER: _ClassVar[int]
    VALUE_JSON_FIELD_NUMBER: _ClassVar[int]
    found: bool
    value_json: str
    def __init__(self, found: _Optional[bool] = ..., value_json: _Optional[str] = ...) -> None: ...

class DeleteStateResponse(_message.Message):
    __slots__ = ("deleted",)
    DELETED_FIELD_NUMBER: _ClassVar[int]
    deleted: bool
    def __init__(self, deleted: _Optional[bool] = ...) -> None: ...

class AppendMessageRequest(_message.Message):
    __slots__ = ("session_id", "turn_id", "message_json")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_JSON_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    turn_id: str
    message_json: str
    def __init__(self, session_id: _Optional[str] = ..., turn_id: _Optional[str] = ..., message_json: _Optional[str] = ...) -> None: ...

class AppendMessageResponse(_message.Message):
    __slots__ = ("ok", "duplicate")
    OK_FIELD_NUMBER: _ClassVar[int]
    DUPLICATE_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    duplicate: bool
    def __init__(self, ok: _Optional[bool] = ..., duplicate: _Optional[bool] = ...) -> None: ...

class RecordUsageRequest(_message.Message):
    __slots__ = ("session_id", "turn_id", "usage_json")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    USAGE_JSON_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    turn_id: str
    usage_json: str
    def __init__(self, session_id: _Optional[str] = ..., turn_id: _Optional[str] = ..., usage_json: _Optional[str] = ...) -> None: ...

class RecordUsageResponse(_message.Message):
    __slots__ = ("ok",)
    OK_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    def __init__(self, ok: _Optional[bool] = ...) -> None: ...

class SaveInflightMessageRequest(_message.Message):
    __slots__ = ("session_id", "turn_id", "message_json")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_JSON_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    turn_id: str
    message_json: str
    def __init__(self, session_id: _Optional[str] = ..., turn_id: _Optional[str] = ..., message_json: _Optional[str] = ...) -> None: ...

class SaveInflightMessageResponse(_message.Message):
    __slots__ = ("ok", "saved")
    OK_FIELD_NUMBER: _ClassVar[int]
    SAVED_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    saved: bool
    def __init__(self, ok: _Optional[bool] = ..., saved: _Optional[bool] = ...) -> None: ...

class RecoverInflightMessagesRequest(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class RecoverInflightMessagesResponse(_message.Message):
    __slots__ = ("ok", "count")
    OK_FIELD_NUMBER: _ClassVar[int]
    COUNT_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    count: int
    def __init__(self, ok: _Optional[bool] = ..., count: _Optional[int] = ...) -> None: ...

class QueuePushRequest(_message.Message):
    __slots__ = ("id", "session_id", "principal", "idempotency_key", "input_hash", "content", "attachments_json", "session_message_id", "user_message_id", "voice_origin_json", "permission_mode")
    ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    INPUT_HASH_FIELD_NUMBER: _ClassVar[int]
    CONTENT_FIELD_NUMBER: _ClassVar[int]
    ATTACHMENTS_JSON_FIELD_NUMBER: _ClassVar[int]
    SESSION_MESSAGE_ID_FIELD_NUMBER: _ClassVar[int]
    USER_MESSAGE_ID_FIELD_NUMBER: _ClassVar[int]
    VOICE_ORIGIN_JSON_FIELD_NUMBER: _ClassVar[int]
    PERMISSION_MODE_FIELD_NUMBER: _ClassVar[int]
    id: str
    session_id: str
    principal: str
    idempotency_key: str
    input_hash: str
    content: str
    attachments_json: str
    session_message_id: str
    user_message_id: str
    voice_origin_json: str
    permission_mode: str
    def __init__(self, id: _Optional[str] = ..., session_id: _Optional[str] = ..., principal: _Optional[str] = ..., idempotency_key: _Optional[str] = ..., input_hash: _Optional[str] = ..., content: _Optional[str] = ..., attachments_json: _Optional[str] = ..., session_message_id: _Optional[str] = ..., user_message_id: _Optional[str] = ..., voice_origin_json: _Optional[str] = ..., permission_mode: _Optional[str] = ...) -> None: ...

class QueueEntry(_message.Message):
    __slots__ = ("id", "session_id", "principal", "idempotency_key", "input_hash", "content", "attachments_json", "session_message_id", "user_message_id", "voice_origin_json", "permission_mode", "position", "priority", "created_at")
    ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    INPUT_HASH_FIELD_NUMBER: _ClassVar[int]
    CONTENT_FIELD_NUMBER: _ClassVar[int]
    ATTACHMENTS_JSON_FIELD_NUMBER: _ClassVar[int]
    SESSION_MESSAGE_ID_FIELD_NUMBER: _ClassVar[int]
    USER_MESSAGE_ID_FIELD_NUMBER: _ClassVar[int]
    VOICE_ORIGIN_JSON_FIELD_NUMBER: _ClassVar[int]
    PERMISSION_MODE_FIELD_NUMBER: _ClassVar[int]
    POSITION_FIELD_NUMBER: _ClassVar[int]
    PRIORITY_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_FIELD_NUMBER: _ClassVar[int]
    id: str
    session_id: str
    principal: str
    idempotency_key: str
    input_hash: str
    content: str
    attachments_json: str
    session_message_id: str
    user_message_id: str
    voice_origin_json: str
    permission_mode: str
    position: int
    priority: int
    created_at: str
    def __init__(self, id: _Optional[str] = ..., session_id: _Optional[str] = ..., principal: _Optional[str] = ..., idempotency_key: _Optional[str] = ..., input_hash: _Optional[str] = ..., content: _Optional[str] = ..., attachments_json: _Optional[str] = ..., session_message_id: _Optional[str] = ..., user_message_id: _Optional[str] = ..., voice_origin_json: _Optional[str] = ..., permission_mode: _Optional[str] = ..., position: _Optional[int] = ..., priority: _Optional[int] = ..., created_at: _Optional[str] = ...) -> None: ...

class QueueListRequest(_message.Message):
    __slots__ = ("session_id",)
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    def __init__(self, session_id: _Optional[str] = ...) -> None: ...

class QueueEntries(_message.Message):
    __slots__ = ("entries",)
    ENTRIES_FIELD_NUMBER: _ClassVar[int]
    entries: _containers.RepeatedCompositeFieldContainer[QueueEntry]
    def __init__(self, entries: _Optional[_Iterable[_Union[QueueEntry, _Mapping]]] = ...) -> None: ...

class QueueRemoveRequest(_message.Message):
    __slots__ = ("id",)
    ID_FIELD_NUMBER: _ClassVar[int]
    id: str
    def __init__(self, id: _Optional[str] = ...) -> None: ...

class QueueRemoveResponse(_message.Message):
    __slots__ = ("removed",)
    REMOVED_FIELD_NUMBER: _ClassVar[int]
    removed: bool
    def __init__(self, removed: _Optional[bool] = ...) -> None: ...

class QueueEntryRequest(_message.Message):
    __slots__ = ("id",)
    ID_FIELD_NUMBER: _ClassVar[int]
    id: str
    def __init__(self, id: _Optional[str] = ...) -> None: ...

class QueueReorderRequest(_message.Message):
    __slots__ = ("id", "direction")
    ID_FIELD_NUMBER: _ClassVar[int]
    DIRECTION_FIELD_NUMBER: _ClassVar[int]
    id: str
    direction: str
    def __init__(self, id: _Optional[str] = ..., direction: _Optional[str] = ...) -> None: ...

class QueueReorderResponse(_message.Message):
    __slots__ = ("moved",)
    MOVED_FIELD_NUMBER: _ClassVar[int]
    moved: bool
    def __init__(self, moved: _Optional[bool] = ...) -> None: ...

class ListNotificationsRequest(_message.Message):
    __slots__ = ("unread_only", "limit")
    UNREAD_ONLY_FIELD_NUMBER: _ClassVar[int]
    LIMIT_FIELD_NUMBER: _ClassVar[int]
    unread_only: bool
    limit: int
    def __init__(self, unread_only: _Optional[bool] = ..., limit: _Optional[int] = ...) -> None: ...

class NotificationRecord(_message.Message):
    __slots__ = ("id", "kind", "session_id", "session_title", "turn_id", "error_code", "created_at", "read_at")
    ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_TITLE_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_FIELD_NUMBER: _ClassVar[int]
    READ_AT_FIELD_NUMBER: _ClassVar[int]
    id: str
    kind: str
    session_id: str
    session_title: str
    turn_id: str
    error_code: str
    created_at: str
    read_at: str
    def __init__(self, id: _Optional[str] = ..., kind: _Optional[str] = ..., session_id: _Optional[str] = ..., session_title: _Optional[str] = ..., turn_id: _Optional[str] = ..., error_code: _Optional[str] = ..., created_at: _Optional[str] = ..., read_at: _Optional[str] = ...) -> None: ...

class NotificationsResponse(_message.Message):
    __slots__ = ("notifications", "unread_count")
    NOTIFICATIONS_FIELD_NUMBER: _ClassVar[int]
    UNREAD_COUNT_FIELD_NUMBER: _ClassVar[int]
    notifications: _containers.RepeatedCompositeFieldContainer[NotificationRecord]
    unread_count: int
    def __init__(self, notifications: _Optional[_Iterable[_Union[NotificationRecord, _Mapping]]] = ..., unread_count: _Optional[int] = ...) -> None: ...

class MarkNotificationReadRequest(_message.Message):
    __slots__ = ("id",)
    ID_FIELD_NUMBER: _ClassVar[int]
    id: str
    def __init__(self, id: _Optional[str] = ...) -> None: ...

class MarkAllNotificationsReadRequest(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class ClearNotificationsRequest(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class NotificationMutationResponse(_message.Message):
    __slots__ = ("ok",)
    OK_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    def __init__(self, ok: _Optional[bool] = ...) -> None: ...

class Session(_message.Message):
    __slots__ = ("id", "project_root", "title", "status", "created_at_ms", "updated_at_ms", "messages_json", "message_count", "deleted_at_ms", "compactions_json", "mode", "permission_mode", "scheduled_run", "worktree_json", "message_start", "message_end", "has_more_before", "has_more_after", "navigation_parent_json", "active_turn_id", "active_turn_status", "configuration_json")
    ID_FIELD_NUMBER: _ClassVar[int]
    PROJECT_ROOT_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_MS_FIELD_NUMBER: _ClassVar[int]
    UPDATED_AT_MS_FIELD_NUMBER: _ClassVar[int]
    MESSAGES_JSON_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_COUNT_FIELD_NUMBER: _ClassVar[int]
    DELETED_AT_MS_FIELD_NUMBER: _ClassVar[int]
    COMPACTIONS_JSON_FIELD_NUMBER: _ClassVar[int]
    MODE_FIELD_NUMBER: _ClassVar[int]
    PERMISSION_MODE_FIELD_NUMBER: _ClassVar[int]
    SCHEDULED_RUN_FIELD_NUMBER: _ClassVar[int]
    WORKTREE_JSON_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_START_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_END_FIELD_NUMBER: _ClassVar[int]
    HAS_MORE_BEFORE_FIELD_NUMBER: _ClassVar[int]
    HAS_MORE_AFTER_FIELD_NUMBER: _ClassVar[int]
    NAVIGATION_PARENT_JSON_FIELD_NUMBER: _ClassVar[int]
    ACTIVE_TURN_ID_FIELD_NUMBER: _ClassVar[int]
    ACTIVE_TURN_STATUS_FIELD_NUMBER: _ClassVar[int]
    CONFIGURATION_JSON_FIELD_NUMBER: _ClassVar[int]
    id: str
    project_root: str
    title: str
    status: str
    created_at_ms: int
    updated_at_ms: int
    messages_json: _containers.RepeatedScalarFieldContainer[str]
    message_count: int
    deleted_at_ms: int
    compactions_json: _containers.RepeatedScalarFieldContainer[str]
    mode: str
    permission_mode: str
    scheduled_run: bool
    worktree_json: str
    message_start: int
    message_end: int
    has_more_before: bool
    has_more_after: bool
    navigation_parent_json: str
    active_turn_id: str
    active_turn_status: str
    configuration_json: str
    def __init__(self, id: _Optional[str] = ..., project_root: _Optional[str] = ..., title: _Optional[str] = ..., status: _Optional[str] = ..., created_at_ms: _Optional[int] = ..., updated_at_ms: _Optional[int] = ..., messages_json: _Optional[_Iterable[str]] = ..., message_count: _Optional[int] = ..., deleted_at_ms: _Optional[int] = ..., compactions_json: _Optional[_Iterable[str]] = ..., mode: _Optional[str] = ..., permission_mode: _Optional[str] = ..., scheduled_run: _Optional[bool] = ..., worktree_json: _Optional[str] = ..., message_start: _Optional[int] = ..., message_end: _Optional[int] = ..., has_more_before: _Optional[bool] = ..., has_more_after: _Optional[bool] = ..., navigation_parent_json: _Optional[str] = ..., active_turn_id: _Optional[str] = ..., active_turn_status: _Optional[str] = ..., configuration_json: _Optional[str] = ...) -> None: ...

class RenameSessionRequest(_message.Message):
    __slots__ = ("session_id", "title", "idempotency_key")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    title: str
    idempotency_key: str
    def __init__(self, session_id: _Optional[str] = ..., title: _Optional[str] = ..., idempotency_key: _Optional[str] = ...) -> None: ...

class ArchiveSessionRequest(_message.Message):
    __slots__ = ("session_id", "idempotency_key")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    idempotency_key: str
    def __init__(self, session_id: _Optional[str] = ..., idempotency_key: _Optional[str] = ...) -> None: ...

class RestoreSessionRequest(_message.Message):
    __slots__ = ("session_id", "idempotency_key")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    idempotency_key: str
    def __init__(self, session_id: _Optional[str] = ..., idempotency_key: _Optional[str] = ...) -> None: ...

class DeleteSessionRequest(_message.Message):
    __slots__ = ("session_id", "mode", "idempotency_key")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    MODE_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    mode: str
    idempotency_key: str
    def __init__(self, session_id: _Optional[str] = ..., mode: _Optional[str] = ..., idempotency_key: _Optional[str] = ...) -> None: ...

class DeleteSessionResponse(_message.Message):
    __slots__ = ("ok", "session_id", "mode")
    OK_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    MODE_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    session_id: str
    mode: str
    def __init__(self, ok: _Optional[bool] = ..., session_id: _Optional[str] = ..., mode: _Optional[str] = ...) -> None: ...

class MoveSessionProjectRequest(_message.Message):
    __slots__ = ("session_id", "project_root", "idempotency_key")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    PROJECT_ROOT_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    project_root: str
    idempotency_key: str
    def __init__(self, session_id: _Optional[str] = ..., project_root: _Optional[str] = ..., idempotency_key: _Optional[str] = ...) -> None: ...

class AppendCompactionRequest(_message.Message):
    __slots__ = ("session_id", "compaction_json", "idempotency_key")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    COMPACTION_JSON_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    compaction_json: str
    idempotency_key: str
    def __init__(self, session_id: _Optional[str] = ..., compaction_json: _Optional[str] = ..., idempotency_key: _Optional[str] = ...) -> None: ...

class CompactionResponse(_message.Message):
    __slots__ = ("compaction_json",)
    COMPACTION_JSON_FIELD_NUMBER: _ClassVar[int]
    compaction_json: str
    def __init__(self, compaction_json: _Optional[str] = ...) -> None: ...

class SearchSessionsRequest(_message.Message):
    __slots__ = ("query", "offset", "limit", "include_archived")
    QUERY_FIELD_NUMBER: _ClassVar[int]
    OFFSET_FIELD_NUMBER: _ClassVar[int]
    LIMIT_FIELD_NUMBER: _ClassVar[int]
    INCLUDE_ARCHIVED_FIELD_NUMBER: _ClassVar[int]
    query: str
    offset: int
    limit: int
    include_archived: bool
    def __init__(self, query: _Optional[str] = ..., offset: _Optional[int] = ..., limit: _Optional[int] = ..., include_archived: _Optional[bool] = ...) -> None: ...

class SessionMessageMatch(_message.Message):
    __slots__ = ("message_id", "role", "created_at", "snippet")
    MESSAGE_ID_FIELD_NUMBER: _ClassVar[int]
    ROLE_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_FIELD_NUMBER: _ClassVar[int]
    SNIPPET_FIELD_NUMBER: _ClassVar[int]
    message_id: str
    role: str
    created_at: str
    snippet: str
    def __init__(self, message_id: _Optional[str] = ..., role: _Optional[str] = ..., created_at: _Optional[str] = ..., snippet: _Optional[str] = ...) -> None: ...

class SessionMatch(_message.Message):
    __slots__ = ("session", "project_name", "metadata_match", "message_count", "matches")
    SESSION_FIELD_NUMBER: _ClassVar[int]
    PROJECT_NAME_FIELD_NUMBER: _ClassVar[int]
    METADATA_MATCH_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_COUNT_FIELD_NUMBER: _ClassVar[int]
    MATCHES_FIELD_NUMBER: _ClassVar[int]
    session: Session
    project_name: str
    metadata_match: bool
    message_count: int
    matches: _containers.RepeatedCompositeFieldContainer[SessionMessageMatch]
    def __init__(self, session: _Optional[_Union[Session, _Mapping]] = ..., project_name: _Optional[str] = ..., metadata_match: _Optional[bool] = ..., message_count: _Optional[int] = ..., matches: _Optional[_Iterable[_Union[SessionMessageMatch, _Mapping]]] = ...) -> None: ...

class SearchSessionsResponse(_message.Message):
    __slots__ = ("hits", "next_offset", "has_more")
    HITS_FIELD_NUMBER: _ClassVar[int]
    NEXT_OFFSET_FIELD_NUMBER: _ClassVar[int]
    HAS_MORE_FIELD_NUMBER: _ClassVar[int]
    hits: _containers.RepeatedCompositeFieldContainer[SessionMatch]
    next_offset: int
    has_more: bool
    def __init__(self, hits: _Optional[_Iterable[_Union[SessionMatch, _Mapping]]] = ..., next_offset: _Optional[int] = ..., has_more: _Optional[bool] = ...) -> None: ...

class BeginTurnRequest(_message.Message):
    __slots__ = ("session_id", "runtime_generation", "owner", "task_id", "idempotency_key", "user_message_json", "session_message_id")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    USER_MESSAGE_JSON_FIELD_NUMBER: _ClassVar[int]
    SESSION_MESSAGE_ID_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    runtime_generation: int
    owner: str
    task_id: str
    idempotency_key: str
    user_message_json: str
    session_message_id: str
    def __init__(self, session_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., task_id: _Optional[str] = ..., idempotency_key: _Optional[str] = ..., user_message_json: _Optional[str] = ..., session_message_id: _Optional[str] = ...) -> None: ...

class EnqueueTurnRequest(_message.Message):
    __slots__ = ("session_id", "runtime_generation", "owner", "task_id", "idempotency_key")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    runtime_generation: int
    owner: str
    task_id: str
    idempotency_key: str
    def __init__(self, session_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., task_id: _Optional[str] = ..., idempotency_key: _Optional[str] = ...) -> None: ...

class StartNextTurnRequest(_message.Message):
    __slots__ = ("session_id", "runtime_generation", "owner", "turn_id", "idempotency_key")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    runtime_generation: int
    owner: str
    turn_id: str
    idempotency_key: str
    def __init__(self, session_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., turn_id: _Optional[str] = ..., idempotency_key: _Optional[str] = ...) -> None: ...

class TurnAdmission(_message.Message):
    __slots__ = ("turn_id", "session_id", "runtime_generation", "owner", "lease_token", "lease_expires_at_ms", "task_id", "found", "status", "queue_position")
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    LEASE_EXPIRES_AT_MS_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    FOUND_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    QUEUE_POSITION_FIELD_NUMBER: _ClassVar[int]
    turn_id: str
    session_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    lease_expires_at_ms: int
    task_id: str
    found: bool
    status: str
    queue_position: int
    def __init__(self, turn_id: _Optional[str] = ..., session_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ..., lease_expires_at_ms: _Optional[int] = ..., task_id: _Optional[str] = ..., found: _Optional[bool] = ..., status: _Optional[str] = ..., queue_position: _Optional[int] = ...) -> None: ...

class CancelTurnRequest(_message.Message):
    __slots__ = ("turn_id", "session_id", "runtime_generation", "owner", "lease_token", "idempotency_key")
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    turn_id: str
    session_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    idempotency_key: str
    def __init__(self, turn_id: _Optional[str] = ..., session_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ..., idempotency_key: _Optional[str] = ...) -> None: ...

class TurnCancellation(_message.Message):
    __slots__ = ("turn_id", "session_id", "task_id", "status", "cancellation_requested", "runtime_generation", "event_revision", "result_hash")
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    CANCELLATION_REQUESTED_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    EVENT_REVISION_FIELD_NUMBER: _ClassVar[int]
    RESULT_HASH_FIELD_NUMBER: _ClassVar[int]
    turn_id: str
    session_id: str
    task_id: str
    status: str
    cancellation_requested: bool
    runtime_generation: int
    event_revision: int
    result_hash: str
    def __init__(self, turn_id: _Optional[str] = ..., session_id: _Optional[str] = ..., task_id: _Optional[str] = ..., status: _Optional[str] = ..., cancellation_requested: _Optional[bool] = ..., runtime_generation: _Optional[int] = ..., event_revision: _Optional[int] = ..., result_hash: _Optional[str] = ...) -> None: ...

class RenewTurnLeaseRequest(_message.Message):
    __slots__ = ("turn_id", "session_id", "task_id", "runtime_generation", "owner", "lease_token")
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    turn_id: str
    session_id: str
    task_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    def __init__(self, turn_id: _Optional[str] = ..., session_id: _Optional[str] = ..., task_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ...) -> None: ...

class ReconnectTurnRequest(_message.Message):
    __slots__ = ("turn_id", "session_id", "task_id", "runtime_generation", "owner", "lease_token")
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    turn_id: str
    session_id: str
    task_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    def __init__(self, turn_id: _Optional[str] = ..., session_id: _Optional[str] = ..., task_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ...) -> None: ...

class CommitTurnResultRequest(_message.Message):
    __slots__ = ("turn_id", "session_id", "runtime_generation", "owner", "lease_token", "status", "messages_json", "usage_json", "notification_json", "error_code", "task_id")
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    MESSAGES_JSON_FIELD_NUMBER: _ClassVar[int]
    USAGE_JSON_FIELD_NUMBER: _ClassVar[int]
    NOTIFICATION_JSON_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    turn_id: str
    session_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    status: str
    messages_json: _containers.RepeatedScalarFieldContainer[str]
    usage_json: str
    notification_json: str
    error_code: str
    task_id: str
    def __init__(self, turn_id: _Optional[str] = ..., session_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ..., status: _Optional[str] = ..., messages_json: _Optional[_Iterable[str]] = ..., usage_json: _Optional[str] = ..., notification_json: _Optional[str] = ..., error_code: _Optional[str] = ..., task_id: _Optional[str] = ...) -> None: ...

class GetTurnRequest(_message.Message):
    __slots__ = ("turn_id",)
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    turn_id: str
    def __init__(self, turn_id: _Optional[str] = ...) -> None: ...

class TurnResult(_message.Message):
    __slots__ = ("turn_id", "session_id", "status", "runtime_generation", "messages_json", "usage_json", "notification_json", "error_code", "result_hash", "event_revision", "task_id")
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    MESSAGES_JSON_FIELD_NUMBER: _ClassVar[int]
    USAGE_JSON_FIELD_NUMBER: _ClassVar[int]
    NOTIFICATION_JSON_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    RESULT_HASH_FIELD_NUMBER: _ClassVar[int]
    EVENT_REVISION_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    turn_id: str
    session_id: str
    status: str
    runtime_generation: int
    messages_json: _containers.RepeatedScalarFieldContainer[str]
    usage_json: str
    notification_json: str
    error_code: str
    result_hash: str
    event_revision: int
    task_id: str
    def __init__(self, turn_id: _Optional[str] = ..., session_id: _Optional[str] = ..., status: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., messages_json: _Optional[_Iterable[str]] = ..., usage_json: _Optional[str] = ..., notification_json: _Optional[str] = ..., error_code: _Optional[str] = ..., result_hash: _Optional[str] = ..., event_revision: _Optional[int] = ..., task_id: _Optional[str] = ...) -> None: ...

class GrantCapabilityRequest(_message.Message):
    __slots__ = ("session_id", "project_root", "capability", "capability_class", "idempotency_key")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    PROJECT_ROOT_FIELD_NUMBER: _ClassVar[int]
    CAPABILITY_FIELD_NUMBER: _ClassVar[int]
    CAPABILITY_CLASS_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    project_root: str
    capability: str
    capability_class: str
    idempotency_key: str
    def __init__(self, session_id: _Optional[str] = ..., project_root: _Optional[str] = ..., capability: _Optional[str] = ..., capability_class: _Optional[str] = ..., idempotency_key: _Optional[str] = ...) -> None: ...

class RevokeCapabilityRequest(_message.Message):
    __slots__ = ("session_id", "project_root", "grant_id")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    PROJECT_ROOT_FIELD_NUMBER: _ClassVar[int]
    GRANT_ID_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    project_root: str
    grant_id: str
    def __init__(self, session_id: _Optional[str] = ..., project_root: _Optional[str] = ..., grant_id: _Optional[str] = ...) -> None: ...

class CapabilityGrant(_message.Message):
    __slots__ = ("id", "session_id", "project_root", "capability", "capability_class", "revoked", "created_at_ms")
    ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    PROJECT_ROOT_FIELD_NUMBER: _ClassVar[int]
    CAPABILITY_FIELD_NUMBER: _ClassVar[int]
    CAPABILITY_CLASS_FIELD_NUMBER: _ClassVar[int]
    REVOKED_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_MS_FIELD_NUMBER: _ClassVar[int]
    id: str
    session_id: str
    project_root: str
    capability: str
    capability_class: str
    revoked: bool
    created_at_ms: int
    def __init__(self, id: _Optional[str] = ..., session_id: _Optional[str] = ..., project_root: _Optional[str] = ..., capability: _Optional[str] = ..., capability_class: _Optional[str] = ..., revoked: _Optional[bool] = ..., created_at_ms: _Optional[int] = ...) -> None: ...

class ExecuteToolRequest(_message.Message):
    __slots__ = ("session_id", "turn_id", "task_id", "tool_call_id", "tool_name", "args_json", "idempotency_key", "runtime_generation", "owner", "lease_token", "principal")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    TOOL_CALL_ID_FIELD_NUMBER: _ClassVar[int]
    TOOL_NAME_FIELD_NUMBER: _ClassVar[int]
    ARGS_JSON_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    turn_id: str
    task_id: str
    tool_call_id: str
    tool_name: str
    args_json: str
    idempotency_key: str
    runtime_generation: int
    owner: str
    lease_token: str
    principal: str
    def __init__(self, session_id: _Optional[str] = ..., turn_id: _Optional[str] = ..., task_id: _Optional[str] = ..., tool_call_id: _Optional[str] = ..., tool_name: _Optional[str] = ..., args_json: _Optional[str] = ..., idempotency_key: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ..., principal: _Optional[str] = ...) -> None: ...

class ToolContent(_message.Message):
    __slots__ = ("kind", "text", "json")
    KIND_FIELD_NUMBER: _ClassVar[int]
    TEXT_FIELD_NUMBER: _ClassVar[int]
    JSON_FIELD_NUMBER: _ClassVar[int]
    kind: str
    text: str
    json: str
    def __init__(self, kind: _Optional[str] = ..., text: _Optional[str] = ..., json: _Optional[str] = ...) -> None: ...

class ToolResult(_message.Message):
    __slots__ = ("status", "content", "truncated", "event_revision", "result_hash", "artifact", "error_code")
    STATUS_FIELD_NUMBER: _ClassVar[int]
    CONTENT_FIELD_NUMBER: _ClassVar[int]
    TRUNCATED_FIELD_NUMBER: _ClassVar[int]
    EVENT_REVISION_FIELD_NUMBER: _ClassVar[int]
    RESULT_HASH_FIELD_NUMBER: _ClassVar[int]
    ARTIFACT_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    status: str
    content: _containers.RepeatedCompositeFieldContainer[ToolContent]
    truncated: bool
    event_revision: int
    result_hash: str
    artifact: Artifact
    error_code: str
    def __init__(self, status: _Optional[str] = ..., content: _Optional[_Iterable[_Union[ToolContent, _Mapping]]] = ..., truncated: _Optional[bool] = ..., event_revision: _Optional[int] = ..., result_hash: _Optional[str] = ..., artifact: _Optional[_Union[Artifact, _Mapping]] = ..., error_code: _Optional[str] = ...) -> None: ...

class Artifact(_message.Message):
    __slots__ = ("id", "session_id", "size", "sha256", "media_type")
    ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    SIZE_FIELD_NUMBER: _ClassVar[int]
    SHA256_FIELD_NUMBER: _ClassVar[int]
    MEDIA_TYPE_FIELD_NUMBER: _ClassVar[int]
    id: str
    session_id: str
    size: int
    sha256: str
    media_type: str
    def __init__(self, id: _Optional[str] = ..., session_id: _Optional[str] = ..., size: _Optional[int] = ..., sha256: _Optional[str] = ..., media_type: _Optional[str] = ...) -> None: ...

class ReadArtifactRequest(_message.Message):
    __slots__ = ("session_id", "artifact_id", "offset", "length")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    ARTIFACT_ID_FIELD_NUMBER: _ClassVar[int]
    OFFSET_FIELD_NUMBER: _ClassVar[int]
    LENGTH_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    artifact_id: str
    offset: int
    length: int
    def __init__(self, session_id: _Optional[str] = ..., artifact_id: _Optional[str] = ..., offset: _Optional[int] = ..., length: _Optional[int] = ...) -> None: ...

class ArtifactChunk(_message.Message):
    __slots__ = ("artifact", "offset", "data", "eof")
    ARTIFACT_FIELD_NUMBER: _ClassVar[int]
    OFFSET_FIELD_NUMBER: _ClassVar[int]
    DATA_FIELD_NUMBER: _ClassVar[int]
    EOF_FIELD_NUMBER: _ClassVar[int]
    artifact: Artifact
    offset: int
    data: bytes
    eof: bool
    def __init__(self, artifact: _Optional[_Union[Artifact, _Mapping]] = ..., offset: _Optional[int] = ..., data: _Optional[bytes] = ..., eof: _Optional[bool] = ...) -> None: ...

class GetSnapshotRequest(_message.Message):
    __slots__ = ("session_id", "last_seen_revision", "snapshot_revision")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    LAST_SEEN_REVISION_FIELD_NUMBER: _ClassVar[int]
    SNAPSHOT_REVISION_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    last_seen_revision: int
    snapshot_revision: int
    def __init__(self, session_id: _Optional[str] = ..., last_seen_revision: _Optional[int] = ..., snapshot_revision: _Optional[int] = ...) -> None: ...

class Snapshot(_message.Message):
    __slots__ = ("session_id", "event_revision", "session", "events", "requires_full_refresh", "has_more", "next_revision", "turns", "tasks")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    EVENT_REVISION_FIELD_NUMBER: _ClassVar[int]
    SESSION_FIELD_NUMBER: _ClassVar[int]
    EVENTS_FIELD_NUMBER: _ClassVar[int]
    REQUIRES_FULL_REFRESH_FIELD_NUMBER: _ClassVar[int]
    HAS_MORE_FIELD_NUMBER: _ClassVar[int]
    NEXT_REVISION_FIELD_NUMBER: _ClassVar[int]
    TURNS_FIELD_NUMBER: _ClassVar[int]
    TASKS_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    event_revision: int
    session: Session
    events: _containers.RepeatedCompositeFieldContainer[HostEvent]
    requires_full_refresh: bool
    has_more: bool
    next_revision: int
    turns: _containers.RepeatedCompositeFieldContainer[TurnState]
    tasks: _containers.RepeatedCompositeFieldContainer[ExecutionTask]
    def __init__(self, session_id: _Optional[str] = ..., event_revision: _Optional[int] = ..., session: _Optional[_Union[Session, _Mapping]] = ..., events: _Optional[_Iterable[_Union[HostEvent, _Mapping]]] = ..., requires_full_refresh: _Optional[bool] = ..., has_more: _Optional[bool] = ..., next_revision: _Optional[int] = ..., turns: _Optional[_Iterable[_Union[TurnState, _Mapping]]] = ..., tasks: _Optional[_Iterable[_Union[ExecutionTask, _Mapping]]] = ...) -> None: ...

class TurnState(_message.Message):
    __slots__ = ("turn_id", "session_id", "task_id", "status", "runtime_generation", "owner", "lease_expires_at_ms", "error_code", "result_hash", "queue_position")
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_EXPIRES_AT_MS_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    RESULT_HASH_FIELD_NUMBER: _ClassVar[int]
    QUEUE_POSITION_FIELD_NUMBER: _ClassVar[int]
    turn_id: str
    session_id: str
    task_id: str
    status: str
    runtime_generation: int
    owner: str
    lease_expires_at_ms: int
    error_code: str
    result_hash: str
    queue_position: int
    def __init__(self, turn_id: _Optional[str] = ..., session_id: _Optional[str] = ..., task_id: _Optional[str] = ..., status: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_expires_at_ms: _Optional[int] = ..., error_code: _Optional[str] = ..., result_hash: _Optional[str] = ..., queue_position: _Optional[int] = ...) -> None: ...

class SubscribeEventsRequest(_message.Message):
    __slots__ = ("session_id", "after_revision")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    AFTER_REVISION_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    after_revision: int
    def __init__(self, session_id: _Optional[str] = ..., after_revision: _Optional[int] = ...) -> None: ...

class HostEvent(_message.Message):
    __slots__ = ("event_id", "revision", "type", "session_id", "payload_json", "terminal")
    EVENT_ID_FIELD_NUMBER: _ClassVar[int]
    REVISION_FIELD_NUMBER: _ClassVar[int]
    TYPE_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    PAYLOAD_JSON_FIELD_NUMBER: _ClassVar[int]
    TERMINAL_FIELD_NUMBER: _ClassVar[int]
    event_id: str
    revision: int
    type: str
    session_id: str
    payload_json: str
    terminal: bool
    def __init__(self, event_id: _Optional[str] = ..., revision: _Optional[int] = ..., type: _Optional[str] = ..., session_id: _Optional[str] = ..., payload_json: _Optional[str] = ..., terminal: _Optional[bool] = ...) -> None: ...

class HostNotification(_message.Message):
    __slots__ = ("method", "params_json")
    METHOD_FIELD_NUMBER: _ClassVar[int]
    PARAMS_JSON_FIELD_NUMBER: _ClassVar[int]
    method: str
    params_json: str
    def __init__(self, method: _Optional[str] = ..., params_json: _Optional[str] = ...) -> None: ...

class ListProjectGroupsRequest(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class ProjectGroupRoot(_message.Message):
    __slots__ = ("path", "name", "position")
    PATH_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    POSITION_FIELD_NUMBER: _ClassVar[int]
    path: str
    name: str
    position: int
    def __init__(self, path: _Optional[str] = ..., name: _Optional[str] = ..., position: _Optional[int] = ...) -> None: ...

class ProjectGroup(_message.Message):
    __slots__ = ("id", "name", "primary_path", "roots", "created_at_ms", "updated_at_ms", "pinned", "last_opened_at_ms", "legacy", "detached_paths")
    ID_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    PRIMARY_PATH_FIELD_NUMBER: _ClassVar[int]
    ROOTS_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_MS_FIELD_NUMBER: _ClassVar[int]
    UPDATED_AT_MS_FIELD_NUMBER: _ClassVar[int]
    PINNED_FIELD_NUMBER: _ClassVar[int]
    LAST_OPENED_AT_MS_FIELD_NUMBER: _ClassVar[int]
    LEGACY_FIELD_NUMBER: _ClassVar[int]
    DETACHED_PATHS_FIELD_NUMBER: _ClassVar[int]
    id: str
    name: str
    primary_path: str
    roots: _containers.RepeatedCompositeFieldContainer[ProjectGroupRoot]
    created_at_ms: int
    updated_at_ms: int
    pinned: bool
    last_opened_at_ms: int
    legacy: bool
    detached_paths: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, id: _Optional[str] = ..., name: _Optional[str] = ..., primary_path: _Optional[str] = ..., roots: _Optional[_Iterable[_Union[ProjectGroupRoot, _Mapping]]] = ..., created_at_ms: _Optional[int] = ..., updated_at_ms: _Optional[int] = ..., pinned: _Optional[bool] = ..., last_opened_at_ms: _Optional[int] = ..., legacy: _Optional[bool] = ..., detached_paths: _Optional[_Iterable[str]] = ...) -> None: ...

class ProjectGroups(_message.Message):
    __slots__ = ("groups",)
    GROUPS_FIELD_NUMBER: _ClassVar[int]
    groups: _containers.RepeatedCompositeFieldContainer[ProjectGroup]
    def __init__(self, groups: _Optional[_Iterable[_Union[ProjectGroup, _Mapping]]] = ...) -> None: ...

class CreateProjectGroupRequest(_message.Message):
    __slots__ = ("name", "folders")
    NAME_FIELD_NUMBER: _ClassVar[int]
    FOLDERS_FIELD_NUMBER: _ClassVar[int]
    name: str
    folders: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, name: _Optional[str] = ..., folders: _Optional[_Iterable[str]] = ...) -> None: ...

class UpdateProjectGroupRequest(_message.Message):
    __slots__ = ("group_id", "name", "folders", "primary")
    GROUP_ID_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    FOLDERS_FIELD_NUMBER: _ClassVar[int]
    PRIMARY_FIELD_NUMBER: _ClassVar[int]
    group_id: str
    name: str
    folders: _containers.RepeatedScalarFieldContainer[str]
    primary: str
    def __init__(self, group_id: _Optional[str] = ..., name: _Optional[str] = ..., folders: _Optional[_Iterable[str]] = ..., primary: _Optional[str] = ...) -> None: ...

class RenameProjectGroupRequest(_message.Message):
    __slots__ = ("group_id", "name")
    GROUP_ID_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    group_id: str
    name: str
    def __init__(self, group_id: _Optional[str] = ..., name: _Optional[str] = ...) -> None: ...

class ProjectGroupResponse(_message.Message):
    __slots__ = ("group",)
    GROUP_FIELD_NUMBER: _ClassVar[int]
    group: ProjectGroup
    def __init__(self, group: _Optional[_Union[ProjectGroup, _Mapping]] = ...) -> None: ...

class ProjectGroupRequest(_message.Message):
    __slots__ = ("group_id",)
    GROUP_ID_FIELD_NUMBER: _ClassVar[int]
    group_id: str
    def __init__(self, group_id: _Optional[str] = ...) -> None: ...

class ProjectMemoryResponse(_message.Message):
    __slots__ = ("memory_json",)
    MEMORY_JSON_FIELD_NUMBER: _ClassVar[int]
    memory_json: str
    def __init__(self, memory_json: _Optional[str] = ...) -> None: ...

class SetProjectGroupMemoryRequest(_message.Message):
    __slots__ = ("group_id", "entries_json")
    GROUP_ID_FIELD_NUMBER: _ClassVar[int]
    ENTRIES_JSON_FIELD_NUMBER: _ClassVar[int]
    group_id: str
    entries_json: str
    def __init__(self, group_id: _Optional[str] = ..., entries_json: _Optional[str] = ...) -> None: ...

class ProjectInstructionsResponse(_message.Message):
    __slots__ = ("content",)
    CONTENT_FIELD_NUMBER: _ClassVar[int]
    content: str
    def __init__(self, content: _Optional[str] = ...) -> None: ...

class SetProjectGroupInstructionsRequest(_message.Message):
    __slots__ = ("group_id", "content")
    GROUP_ID_FIELD_NUMBER: _ClassVar[int]
    CONTENT_FIELD_NUMBER: _ClassVar[int]
    group_id: str
    content: str
    def __init__(self, group_id: _Optional[str] = ..., content: _Optional[str] = ...) -> None: ...

class ProjectGroupContextRequest(_message.Message):
    __slots__ = ("path",)
    PATH_FIELD_NUMBER: _ClassVar[int]
    path: str
    def __init__(self, path: _Optional[str] = ...) -> None: ...

class ProjectGroupContext(_message.Message):
    __slots__ = ("group_id", "roots", "instructions", "memory_json")
    GROUP_ID_FIELD_NUMBER: _ClassVar[int]
    ROOTS_FIELD_NUMBER: _ClassVar[int]
    INSTRUCTIONS_FIELD_NUMBER: _ClassVar[int]
    MEMORY_JSON_FIELD_NUMBER: _ClassVar[int]
    group_id: str
    roots: _containers.RepeatedCompositeFieldContainer[ProjectGroupRoot]
    instructions: str
    memory_json: str
    def __init__(self, group_id: _Optional[str] = ..., roots: _Optional[_Iterable[_Union[ProjectGroupRoot, _Mapping]]] = ..., instructions: _Optional[str] = ..., memory_json: _Optional[str] = ...) -> None: ...

class ProjectGroupContextResponse(_message.Message):
    __slots__ = ("context", "found")
    CONTEXT_FIELD_NUMBER: _ClassVar[int]
    FOUND_FIELD_NUMBER: _ClassVar[int]
    context: ProjectGroupContext
    found: bool
    def __init__(self, context: _Optional[_Union[ProjectGroupContext, _Mapping]] = ..., found: _Optional[bool] = ...) -> None: ...

class ReplaceProjectGroupSessionRootsRequest(_message.Message):
    __slots__ = ("session_roots",)
    SESSION_ROOTS_FIELD_NUMBER: _ClassVar[int]
    session_roots: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, session_roots: _Optional[_Iterable[str]] = ...) -> None: ...

class ReplaceProjectGroupSessionRootsResponse(_message.Message):
    __slots__ = ("replaced",)
    REPLACED_FIELD_NUMBER: _ClassVar[int]
    replaced: bool
    def __init__(self, replaced: _Optional[bool] = ...) -> None: ...

class BeginTaskRequest(_message.Message):
    __slots__ = ("session_id", "turn_id", "task_id", "parent_tool_call_id", "runtime_generation", "owner", "lease_token")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    PARENT_TOOL_CALL_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    turn_id: str
    task_id: str
    parent_tool_call_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    def __init__(self, session_id: _Optional[str] = ..., turn_id: _Optional[str] = ..., task_id: _Optional[str] = ..., parent_tool_call_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ...) -> None: ...

class TaskLeaseRequest(_message.Message):
    __slots__ = ("session_id", "turn_id", "task_id", "runtime_generation", "owner", "lease_token")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    turn_id: str
    task_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    def __init__(self, session_id: _Optional[str] = ..., turn_id: _Optional[str] = ..., task_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ...) -> None: ...

class CommitTaskResultRequest(_message.Message):
    __slots__ = ("lease", "status", "report", "error_code")
    LEASE_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    REPORT_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    lease: TaskLeaseRequest
    status: str
    report: str
    error_code: str
    def __init__(self, lease: _Optional[_Union[TaskLeaseRequest, _Mapping]] = ..., status: _Optional[str] = ..., report: _Optional[str] = ..., error_code: _Optional[str] = ...) -> None: ...

class GetTaskRequest(_message.Message):
    __slots__ = ("session_id", "task_id")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    task_id: str
    def __init__(self, session_id: _Optional[str] = ..., task_id: _Optional[str] = ...) -> None: ...

class ExecutionTask(_message.Message):
    __slots__ = ("session_id", "turn_id", "task_id", "parent_tool_call_id", "runtime_generation", "owner", "lease_token", "lease_expires_at_ms", "status", "report", "error_code")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    PARENT_TOOL_CALL_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    LEASE_EXPIRES_AT_MS_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    REPORT_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    turn_id: str
    task_id: str
    parent_tool_call_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    lease_expires_at_ms: int
    status: str
    report: str
    error_code: str
    def __init__(self, session_id: _Optional[str] = ..., turn_id: _Optional[str] = ..., task_id: _Optional[str] = ..., parent_tool_call_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ..., lease_expires_at_ms: _Optional[int] = ..., status: _Optional[str] = ..., report: _Optional[str] = ..., error_code: _Optional[str] = ...) -> None: ...

class ProviderRecord(_message.Message):
    __slots__ = ("id", "name", "vendor_key", "base_url", "api_style", "auth_kind", "secret_ref", "has_secret", "models_json", "default_model_id", "config_json", "enabled", "created_at_ms", "updated_at_ms", "owner_plugin_id", "has_oauth")
    ID_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    VENDOR_KEY_FIELD_NUMBER: _ClassVar[int]
    BASE_URL_FIELD_NUMBER: _ClassVar[int]
    API_STYLE_FIELD_NUMBER: _ClassVar[int]
    AUTH_KIND_FIELD_NUMBER: _ClassVar[int]
    SECRET_REF_FIELD_NUMBER: _ClassVar[int]
    HAS_SECRET_FIELD_NUMBER: _ClassVar[int]
    MODELS_JSON_FIELD_NUMBER: _ClassVar[int]
    DEFAULT_MODEL_ID_FIELD_NUMBER: _ClassVar[int]
    CONFIG_JSON_FIELD_NUMBER: _ClassVar[int]
    ENABLED_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_MS_FIELD_NUMBER: _ClassVar[int]
    UPDATED_AT_MS_FIELD_NUMBER: _ClassVar[int]
    OWNER_PLUGIN_ID_FIELD_NUMBER: _ClassVar[int]
    HAS_OAUTH_FIELD_NUMBER: _ClassVar[int]
    id: str
    name: str
    vendor_key: str
    base_url: str
    api_style: str
    auth_kind: str
    secret_ref: str
    has_secret: bool
    models_json: str
    default_model_id: str
    config_json: str
    enabled: bool
    created_at_ms: int
    updated_at_ms: int
    owner_plugin_id: str
    has_oauth: bool
    def __init__(self, id: _Optional[str] = ..., name: _Optional[str] = ..., vendor_key: _Optional[str] = ..., base_url: _Optional[str] = ..., api_style: _Optional[str] = ..., auth_kind: _Optional[str] = ..., secret_ref: _Optional[str] = ..., has_secret: _Optional[bool] = ..., models_json: _Optional[str] = ..., default_model_id: _Optional[str] = ..., config_json: _Optional[str] = ..., enabled: _Optional[bool] = ..., created_at_ms: _Optional[int] = ..., updated_at_ms: _Optional[int] = ..., owner_plugin_id: _Optional[str] = ..., has_oauth: _Optional[bool] = ...) -> None: ...

class ListProvidersRequest(_message.Message):
    __slots__ = ("include_disabled",)
    INCLUDE_DISABLED_FIELD_NUMBER: _ClassVar[int]
    include_disabled: bool
    def __init__(self, include_disabled: _Optional[bool] = ...) -> None: ...

class Providers(_message.Message):
    __slots__ = ("providers",)
    PROVIDERS_FIELD_NUMBER: _ClassVar[int]
    providers: _containers.RepeatedCompositeFieldContainer[ProviderRecord]
    def __init__(self, providers: _Optional[_Iterable[_Union[ProviderRecord, _Mapping]]] = ...) -> None: ...

class GetProviderRequest(_message.Message):
    __slots__ = ("id",)
    ID_FIELD_NUMBER: _ClassVar[int]
    id: str
    def __init__(self, id: _Optional[str] = ...) -> None: ...

class CreateProviderRequest(_message.Message):
    __slots__ = ("id", "name", "vendor_key", "base_url", "api_style", "auth_kind", "models_json", "default_model_id", "config_json", "secret_value", "enabled")
    ID_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    VENDOR_KEY_FIELD_NUMBER: _ClassVar[int]
    BASE_URL_FIELD_NUMBER: _ClassVar[int]
    API_STYLE_FIELD_NUMBER: _ClassVar[int]
    AUTH_KIND_FIELD_NUMBER: _ClassVar[int]
    MODELS_JSON_FIELD_NUMBER: _ClassVar[int]
    DEFAULT_MODEL_ID_FIELD_NUMBER: _ClassVar[int]
    CONFIG_JSON_FIELD_NUMBER: _ClassVar[int]
    SECRET_VALUE_FIELD_NUMBER: _ClassVar[int]
    ENABLED_FIELD_NUMBER: _ClassVar[int]
    id: str
    name: str
    vendor_key: str
    base_url: str
    api_style: str
    auth_kind: str
    models_json: str
    default_model_id: str
    config_json: str
    secret_value: str
    enabled: bool
    def __init__(self, id: _Optional[str] = ..., name: _Optional[str] = ..., vendor_key: _Optional[str] = ..., base_url: _Optional[str] = ..., api_style: _Optional[str] = ..., auth_kind: _Optional[str] = ..., models_json: _Optional[str] = ..., default_model_id: _Optional[str] = ..., config_json: _Optional[str] = ..., secret_value: _Optional[str] = ..., enabled: _Optional[bool] = ...) -> None: ...

class UpdateProviderRequest(_message.Message):
    __slots__ = ("id", "name", "vendor_key", "base_url", "api_style", "auth_kind", "models_json", "default_model_id", "config_json", "secret_value", "enabled")
    ID_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    VENDOR_KEY_FIELD_NUMBER: _ClassVar[int]
    BASE_URL_FIELD_NUMBER: _ClassVar[int]
    API_STYLE_FIELD_NUMBER: _ClassVar[int]
    AUTH_KIND_FIELD_NUMBER: _ClassVar[int]
    MODELS_JSON_FIELD_NUMBER: _ClassVar[int]
    DEFAULT_MODEL_ID_FIELD_NUMBER: _ClassVar[int]
    CONFIG_JSON_FIELD_NUMBER: _ClassVar[int]
    SECRET_VALUE_FIELD_NUMBER: _ClassVar[int]
    ENABLED_FIELD_NUMBER: _ClassVar[int]
    id: str
    name: str
    vendor_key: str
    base_url: str
    api_style: str
    auth_kind: str
    models_json: str
    default_model_id: str
    config_json: str
    secret_value: str
    enabled: bool
    def __init__(self, id: _Optional[str] = ..., name: _Optional[str] = ..., vendor_key: _Optional[str] = ..., base_url: _Optional[str] = ..., api_style: _Optional[str] = ..., auth_kind: _Optional[str] = ..., models_json: _Optional[str] = ..., default_model_id: _Optional[str] = ..., config_json: _Optional[str] = ..., secret_value: _Optional[str] = ..., enabled: _Optional[bool] = ...) -> None: ...

class DeleteProviderRequest(_message.Message):
    __slots__ = ("id",)
    ID_FIELD_NUMBER: _ClassVar[int]
    id: str
    def __init__(self, id: _Optional[str] = ...) -> None: ...

class DeleteProviderResponse(_message.Message):
    __slots__ = ("ok",)
    OK_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    def __init__(self, ok: _Optional[bool] = ...) -> None: ...

class SetProviderSecretRequest(_message.Message):
    __slots__ = ("id", "secret_value")
    ID_FIELD_NUMBER: _ClassVar[int]
    SECRET_VALUE_FIELD_NUMBER: _ClassVar[int]
    id: str
    secret_value: str
    def __init__(self, id: _Optional[str] = ..., secret_value: _Optional[str] = ...) -> None: ...

class ProviderResponse(_message.Message):
    __slots__ = ("provider", "found")
    PROVIDER_FIELD_NUMBER: _ClassVar[int]
    FOUND_FIELD_NUMBER: _ClassVar[int]
    provider: ProviderRecord
    found: bool
    def __init__(self, provider: _Optional[_Union[ProviderRecord, _Mapping]] = ..., found: _Optional[bool] = ...) -> None: ...

class ResolveProviderSecretRequest(_message.Message):
    __slots__ = ("session_id", "provider_id", "purpose", "turn_id", "runtime_generation", "owner", "lease_token", "principal")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_ID_FIELD_NUMBER: _ClassVar[int]
    PURPOSE_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    provider_id: str
    purpose: str
    turn_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    principal: str
    def __init__(self, session_id: _Optional[str] = ..., provider_id: _Optional[str] = ..., purpose: _Optional[str] = ..., turn_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ..., principal: _Optional[str] = ...) -> None: ...

class ResolveProviderSecretResponse(_message.Message):
    __slots__ = ("provider_id", "secret_value", "auth_kind", "base_url", "api_style")
    PROVIDER_ID_FIELD_NUMBER: _ClassVar[int]
    SECRET_VALUE_FIELD_NUMBER: _ClassVar[int]
    AUTH_KIND_FIELD_NUMBER: _ClassVar[int]
    BASE_URL_FIELD_NUMBER: _ClassVar[int]
    API_STYLE_FIELD_NUMBER: _ClassVar[int]
    provider_id: str
    secret_value: str
    auth_kind: str
    base_url: str
    api_style: str
    def __init__(self, provider_id: _Optional[str] = ..., secret_value: _Optional[str] = ..., auth_kind: _Optional[str] = ..., base_url: _Optional[str] = ..., api_style: _Optional[str] = ...) -> None: ...

class ReorderProvidersRequest(_message.Message):
    __slots__ = ("id", "target_id", "placement")
    ID_FIELD_NUMBER: _ClassVar[int]
    TARGET_ID_FIELD_NUMBER: _ClassVar[int]
    PLACEMENT_FIELD_NUMBER: _ClassVar[int]
    id: str
    target_id: str
    placement: str
    def __init__(self, id: _Optional[str] = ..., target_id: _Optional[str] = ..., placement: _Optional[str] = ...) -> None: ...

class ReorderProvidersResponse(_message.Message):
    __slots__ = ("moved",)
    MOVED_FIELD_NUMBER: _ClassVar[int]
    moved: bool
    def __init__(self, moved: _Optional[bool] = ...) -> None: ...

class PluginProviderDeclaration(_message.Message):
    __slots__ = ("id", "name", "vendor_key", "base_url", "api_style", "auth_kind", "models_json", "default_model_id", "config_json")
    ID_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    VENDOR_KEY_FIELD_NUMBER: _ClassVar[int]
    BASE_URL_FIELD_NUMBER: _ClassVar[int]
    API_STYLE_FIELD_NUMBER: _ClassVar[int]
    AUTH_KIND_FIELD_NUMBER: _ClassVar[int]
    MODELS_JSON_FIELD_NUMBER: _ClassVar[int]
    DEFAULT_MODEL_ID_FIELD_NUMBER: _ClassVar[int]
    CONFIG_JSON_FIELD_NUMBER: _ClassVar[int]
    id: str
    name: str
    vendor_key: str
    base_url: str
    api_style: str
    auth_kind: str
    models_json: str
    default_model_id: str
    config_json: str
    def __init__(self, id: _Optional[str] = ..., name: _Optional[str] = ..., vendor_key: _Optional[str] = ..., base_url: _Optional[str] = ..., api_style: _Optional[str] = ..., auth_kind: _Optional[str] = ..., models_json: _Optional[str] = ..., default_model_id: _Optional[str] = ..., config_json: _Optional[str] = ...) -> None: ...

class SyncPluginProvidersRequest(_message.Message):
    __slots__ = ("plugin_id", "providers", "enabled", "delete_all")
    PLUGIN_ID_FIELD_NUMBER: _ClassVar[int]
    PROVIDERS_FIELD_NUMBER: _ClassVar[int]
    ENABLED_FIELD_NUMBER: _ClassVar[int]
    DELETE_ALL_FIELD_NUMBER: _ClassVar[int]
    plugin_id: str
    providers: _containers.RepeatedCompositeFieldContainer[PluginProviderDeclaration]
    enabled: bool
    delete_all: bool
    def __init__(self, plugin_id: _Optional[str] = ..., providers: _Optional[_Iterable[_Union[PluginProviderDeclaration, _Mapping]]] = ..., enabled: _Optional[bool] = ..., delete_all: _Optional[bool] = ...) -> None: ...

class SyncPluginProvidersResponse(_message.Message):
    __slots__ = ("providers",)
    PROVIDERS_FIELD_NUMBER: _ClassVar[int]
    providers: _containers.RepeatedCompositeFieldContainer[ProviderRecord]
    def __init__(self, providers: _Optional[_Iterable[_Union[ProviderRecord, _Mapping]]] = ...) -> None: ...

class ListProviderModelsRequest(_message.Message):
    __slots__ = ("provider_id",)
    PROVIDER_ID_FIELD_NUMBER: _ClassVar[int]
    provider_id: str
    def __init__(self, provider_id: _Optional[str] = ...) -> None: ...

class CacheProviderModelsRequest(_message.Message):
    __slots__ = ("provider_id", "models_json", "complete", "expected_base_url", "expected_api_style")
    PROVIDER_ID_FIELD_NUMBER: _ClassVar[int]
    MODELS_JSON_FIELD_NUMBER: _ClassVar[int]
    COMPLETE_FIELD_NUMBER: _ClassVar[int]
    EXPECTED_BASE_URL_FIELD_NUMBER: _ClassVar[int]
    EXPECTED_API_STYLE_FIELD_NUMBER: _ClassVar[int]
    provider_id: str
    models_json: str
    complete: bool
    expected_base_url: str
    expected_api_style: str
    def __init__(self, provider_id: _Optional[str] = ..., models_json: _Optional[str] = ..., complete: _Optional[bool] = ..., expected_base_url: _Optional[str] = ..., expected_api_style: _Optional[str] = ...) -> None: ...

class ProviderModelsResponse(_message.Message):
    __slots__ = ("models_json", "cached")
    MODELS_JSON_FIELD_NUMBER: _ClassVar[int]
    CACHED_FIELD_NUMBER: _ClassVar[int]
    models_json: str
    cached: int
    def __init__(self, models_json: _Optional[str] = ..., cached: _Optional[int] = ...) -> None: ...

class SetSecretRequest(_message.Message):
    __slots__ = ("secret_ref", "value")
    SECRET_REF_FIELD_NUMBER: _ClassVar[int]
    VALUE_FIELD_NUMBER: _ClassVar[int]
    secret_ref: str
    value: str
    def __init__(self, secret_ref: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...

class DeleteSecretRequest(_message.Message):
    __slots__ = ("secret_ref",)
    SECRET_REF_FIELD_NUMBER: _ClassVar[int]
    secret_ref: str
    def __init__(self, secret_ref: _Optional[str] = ...) -> None: ...

class HasSecretRequest(_message.Message):
    __slots__ = ("secret_ref",)
    SECRET_REF_FIELD_NUMBER: _ClassVar[int]
    secret_ref: str
    def __init__(self, secret_ref: _Optional[str] = ...) -> None: ...

class GetSecretRequest(_message.Message):
    __slots__ = ("secret_ref",)
    SECRET_REF_FIELD_NUMBER: _ClassVar[int]
    secret_ref: str
    def __init__(self, secret_ref: _Optional[str] = ...) -> None: ...

class SecretResponse(_message.Message):
    __slots__ = ("ok", "has", "value")
    OK_FIELD_NUMBER: _ClassVar[int]
    HAS_FIELD_NUMBER: _ClassVar[int]
    VALUE_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    has: bool
    value: str
    def __init__(self, ok: _Optional[bool] = ..., has: _Optional[bool] = ..., value: _Optional[str] = ...) -> None: ...

class SetCredentialRequest(_message.Message):
    __slots__ = ("credential_id", "credential_type", "purpose", "secret_value", "description")
    CREDENTIAL_ID_FIELD_NUMBER: _ClassVar[int]
    CREDENTIAL_TYPE_FIELD_NUMBER: _ClassVar[int]
    PURPOSE_FIELD_NUMBER: _ClassVar[int]
    SECRET_VALUE_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    credential_id: str
    credential_type: str
    purpose: str
    secret_value: str
    description: str
    def __init__(self, credential_id: _Optional[str] = ..., credential_type: _Optional[str] = ..., purpose: _Optional[str] = ..., secret_value: _Optional[str] = ..., description: _Optional[str] = ...) -> None: ...

class GetCredentialRequest(_message.Message):
    __slots__ = ("credential_id",)
    CREDENTIAL_ID_FIELD_NUMBER: _ClassVar[int]
    credential_id: str
    def __init__(self, credential_id: _Optional[str] = ...) -> None: ...

class DeleteCredentialRequest(_message.Message):
    __slots__ = ("credential_id",)
    CREDENTIAL_ID_FIELD_NUMBER: _ClassVar[int]
    credential_id: str
    def __init__(self, credential_id: _Optional[str] = ...) -> None: ...

class DeleteCredentialResponse(_message.Message):
    __slots__ = ("ok",)
    OK_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    def __init__(self, ok: _Optional[bool] = ...) -> None: ...

class ListCredentialsRequest(_message.Message):
    __slots__ = ("credential_type",)
    CREDENTIAL_TYPE_FIELD_NUMBER: _ClassVar[int]
    credential_type: str
    def __init__(self, credential_type: _Optional[str] = ...) -> None: ...

class CredentialRecord(_message.Message):
    __slots__ = ("credential_id", "credential_type", "purpose", "secret_ref", "has_secret", "description", "created_at_ms", "updated_at_ms")
    CREDENTIAL_ID_FIELD_NUMBER: _ClassVar[int]
    CREDENTIAL_TYPE_FIELD_NUMBER: _ClassVar[int]
    PURPOSE_FIELD_NUMBER: _ClassVar[int]
    SECRET_REF_FIELD_NUMBER: _ClassVar[int]
    HAS_SECRET_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_MS_FIELD_NUMBER: _ClassVar[int]
    UPDATED_AT_MS_FIELD_NUMBER: _ClassVar[int]
    credential_id: str
    credential_type: str
    purpose: str
    secret_ref: str
    has_secret: bool
    description: str
    created_at_ms: int
    updated_at_ms: int
    def __init__(self, credential_id: _Optional[str] = ..., credential_type: _Optional[str] = ..., purpose: _Optional[str] = ..., secret_ref: _Optional[str] = ..., has_secret: _Optional[bool] = ..., description: _Optional[str] = ..., created_at_ms: _Optional[int] = ..., updated_at_ms: _Optional[int] = ...) -> None: ...

class CredentialsResponse(_message.Message):
    __slots__ = ("credentials",)
    CREDENTIALS_FIELD_NUMBER: _ClassVar[int]
    credentials: _containers.RepeatedCompositeFieldContainer[CredentialRecord]
    def __init__(self, credentials: _Optional[_Iterable[_Union[CredentialRecord, _Mapping]]] = ...) -> None: ...

class CredentialResponse(_message.Message):
    __slots__ = ("credential", "found")
    CREDENTIAL_FIELD_NUMBER: _ClassVar[int]
    FOUND_FIELD_NUMBER: _ClassVar[int]
    credential: CredentialRecord
    found: bool
    def __init__(self, credential: _Optional[_Union[CredentialRecord, _Mapping]] = ..., found: _Optional[bool] = ...) -> None: ...

class ResolveCredentialRequest(_message.Message):
    __slots__ = ("session_id", "credential_id", "purpose", "turn_id", "runtime_generation", "owner", "lease_token", "principal")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    CREDENTIAL_ID_FIELD_NUMBER: _ClassVar[int]
    PURPOSE_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    credential_id: str
    purpose: str
    turn_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    principal: str
    def __init__(self, session_id: _Optional[str] = ..., credential_id: _Optional[str] = ..., purpose: _Optional[str] = ..., turn_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ..., principal: _Optional[str] = ...) -> None: ...

class ResolveCredentialResponse(_message.Message):
    __slots__ = ("credential_id", "credential_type", "purpose", "secret_value")
    CREDENTIAL_ID_FIELD_NUMBER: _ClassVar[int]
    CREDENTIAL_TYPE_FIELD_NUMBER: _ClassVar[int]
    PURPOSE_FIELD_NUMBER: _ClassVar[int]
    SECRET_VALUE_FIELD_NUMBER: _ClassVar[int]
    credential_id: str
    credential_type: str
    purpose: str
    secret_value: str
    def __init__(self, credential_id: _Optional[str] = ..., credential_type: _Optional[str] = ..., purpose: _Optional[str] = ..., secret_value: _Optional[str] = ...) -> None: ...

class NetworkRequest(_message.Message):
    __slots__ = ("session_id", "turn_id", "runtime_generation", "owner", "lease_token", "principal", "url", "method", "headers", "body", "redirect_policy", "credential_id", "credential_purpose", "allowed_destinations", "timeout_ms", "idempotency_key")
    class HeadersEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: str
        def __init__(self, key: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    URL_FIELD_NUMBER: _ClassVar[int]
    METHOD_FIELD_NUMBER: _ClassVar[int]
    HEADERS_FIELD_NUMBER: _ClassVar[int]
    BODY_FIELD_NUMBER: _ClassVar[int]
    REDIRECT_POLICY_FIELD_NUMBER: _ClassVar[int]
    CREDENTIAL_ID_FIELD_NUMBER: _ClassVar[int]
    CREDENTIAL_PURPOSE_FIELD_NUMBER: _ClassVar[int]
    ALLOWED_DESTINATIONS_FIELD_NUMBER: _ClassVar[int]
    TIMEOUT_MS_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    turn_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    principal: str
    url: str
    method: str
    headers: _containers.ScalarMap[str, str]
    body: str
    redirect_policy: str
    credential_id: str
    credential_purpose: str
    allowed_destinations: _containers.RepeatedScalarFieldContainer[str]
    timeout_ms: int
    idempotency_key: str
    def __init__(self, session_id: _Optional[str] = ..., turn_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ..., principal: _Optional[str] = ..., url: _Optional[str] = ..., method: _Optional[str] = ..., headers: _Optional[_Mapping[str, str]] = ..., body: _Optional[str] = ..., redirect_policy: _Optional[str] = ..., credential_id: _Optional[str] = ..., credential_purpose: _Optional[str] = ..., allowed_destinations: _Optional[_Iterable[str]] = ..., timeout_ms: _Optional[int] = ..., idempotency_key: _Optional[str] = ...) -> None: ...

class NetworkResponse(_message.Message):
    __slots__ = ("status", "headers", "body", "final_url", "redirect_count", "truncated", "result_hash", "error_code")
    class HeadersEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: str
        def __init__(self, key: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...
    STATUS_FIELD_NUMBER: _ClassVar[int]
    HEADERS_FIELD_NUMBER: _ClassVar[int]
    BODY_FIELD_NUMBER: _ClassVar[int]
    FINAL_URL_FIELD_NUMBER: _ClassVar[int]
    REDIRECT_COUNT_FIELD_NUMBER: _ClassVar[int]
    TRUNCATED_FIELD_NUMBER: _ClassVar[int]
    RESULT_HASH_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    status: int
    headers: _containers.ScalarMap[str, str]
    body: str
    final_url: str
    redirect_count: int
    truncated: bool
    result_hash: str
    error_code: str
    def __init__(self, status: _Optional[int] = ..., headers: _Optional[_Mapping[str, str]] = ..., body: _Optional[str] = ..., final_url: _Optional[str] = ..., redirect_count: _Optional[int] = ..., truncated: _Optional[bool] = ..., result_hash: _Optional[str] = ..., error_code: _Optional[str] = ...) -> None: ...

class BrowserActionRequest(_message.Message):
    __slots__ = ("session_id", "action", "url", "path", "turn_id", "runtime_generation", "owner", "lease_token", "principal", "idempotency_key", "tool_call_id", "target_details_json")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    ACTION_FIELD_NUMBER: _ClassVar[int]
    URL_FIELD_NUMBER: _ClassVar[int]
    PATH_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    TOOL_CALL_ID_FIELD_NUMBER: _ClassVar[int]
    TARGET_DETAILS_JSON_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    action: str
    url: str
    path: str
    turn_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    principal: str
    idempotency_key: str
    tool_call_id: str
    target_details_json: str
    def __init__(self, session_id: _Optional[str] = ..., action: _Optional[str] = ..., url: _Optional[str] = ..., path: _Optional[str] = ..., turn_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ..., principal: _Optional[str] = ..., idempotency_key: _Optional[str] = ..., tool_call_id: _Optional[str] = ..., target_details_json: _Optional[str] = ...) -> None: ...

class BrowserActionAdmission(_message.Message):
    __slots__ = ("admitted", "session_id", "action", "required_capability", "target", "admission_id", "event_revision", "error_code")
    ADMITTED_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    ACTION_FIELD_NUMBER: _ClassVar[int]
    REQUIRED_CAPABILITY_FIELD_NUMBER: _ClassVar[int]
    TARGET_FIELD_NUMBER: _ClassVar[int]
    ADMISSION_ID_FIELD_NUMBER: _ClassVar[int]
    EVENT_REVISION_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    admitted: bool
    session_id: str
    action: str
    required_capability: str
    target: str
    admission_id: str
    event_revision: int
    error_code: str
    def __init__(self, admitted: _Optional[bool] = ..., session_id: _Optional[str] = ..., action: _Optional[str] = ..., required_capability: _Optional[str] = ..., target: _Optional[str] = ..., admission_id: _Optional[str] = ..., event_revision: _Optional[int] = ..., error_code: _Optional[str] = ...) -> None: ...

class RecordArtifactRequest(_message.Message):
    __slots__ = ("session_id", "tool_call_id", "data", "media_type")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TOOL_CALL_ID_FIELD_NUMBER: _ClassVar[int]
    DATA_FIELD_NUMBER: _ClassVar[int]
    MEDIA_TYPE_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    tool_call_id: str
    data: bytes
    media_type: str
    def __init__(self, session_id: _Optional[str] = ..., tool_call_id: _Optional[str] = ..., data: _Optional[bytes] = ..., media_type: _Optional[str] = ...) -> None: ...

class McpServerRecord(_message.Message):
    __slots__ = ("id", "label", "transport", "command", "args", "env", "url", "headers", "timeout_seconds", "enabled", "scope_json", "description", "level", "project_path", "created_at_ms", "updated_at_ms")
    class EnvEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: str
        def __init__(self, key: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...
    class HeadersEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: str
        def __init__(self, key: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...
    ID_FIELD_NUMBER: _ClassVar[int]
    LABEL_FIELD_NUMBER: _ClassVar[int]
    TRANSPORT_FIELD_NUMBER: _ClassVar[int]
    COMMAND_FIELD_NUMBER: _ClassVar[int]
    ARGS_FIELD_NUMBER: _ClassVar[int]
    ENV_FIELD_NUMBER: _ClassVar[int]
    URL_FIELD_NUMBER: _ClassVar[int]
    HEADERS_FIELD_NUMBER: _ClassVar[int]
    TIMEOUT_SECONDS_FIELD_NUMBER: _ClassVar[int]
    ENABLED_FIELD_NUMBER: _ClassVar[int]
    SCOPE_JSON_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    LEVEL_FIELD_NUMBER: _ClassVar[int]
    PROJECT_PATH_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_MS_FIELD_NUMBER: _ClassVar[int]
    UPDATED_AT_MS_FIELD_NUMBER: _ClassVar[int]
    id: str
    label: str
    transport: str
    command: str
    args: _containers.RepeatedScalarFieldContainer[str]
    env: _containers.ScalarMap[str, str]
    url: str
    headers: _containers.ScalarMap[str, str]
    timeout_seconds: int
    enabled: bool
    scope_json: str
    description: str
    level: str
    project_path: str
    created_at_ms: int
    updated_at_ms: int
    def __init__(self, id: _Optional[str] = ..., label: _Optional[str] = ..., transport: _Optional[str] = ..., command: _Optional[str] = ..., args: _Optional[_Iterable[str]] = ..., env: _Optional[_Mapping[str, str]] = ..., url: _Optional[str] = ..., headers: _Optional[_Mapping[str, str]] = ..., timeout_seconds: _Optional[int] = ..., enabled: _Optional[bool] = ..., scope_json: _Optional[str] = ..., description: _Optional[str] = ..., level: _Optional[str] = ..., project_path: _Optional[str] = ..., created_at_ms: _Optional[int] = ..., updated_at_ms: _Optional[int] = ...) -> None: ...

class ListMcpServersRequest(_message.Message):
    __slots__ = ("project_path", "include_disabled")
    PROJECT_PATH_FIELD_NUMBER: _ClassVar[int]
    INCLUDE_DISABLED_FIELD_NUMBER: _ClassVar[int]
    project_path: str
    include_disabled: bool
    def __init__(self, project_path: _Optional[str] = ..., include_disabled: _Optional[bool] = ...) -> None: ...

class McpServers(_message.Message):
    __slots__ = ("servers",)
    SERVERS_FIELD_NUMBER: _ClassVar[int]
    servers: _containers.RepeatedCompositeFieldContainer[McpServerRecord]
    def __init__(self, servers: _Optional[_Iterable[_Union[McpServerRecord, _Mapping]]] = ...) -> None: ...

class GetMcpServerRequest(_message.Message):
    __slots__ = ("id",)
    ID_FIELD_NUMBER: _ClassVar[int]
    id: str
    def __init__(self, id: _Optional[str] = ...) -> None: ...

class McpServerResponse(_message.Message):
    __slots__ = ("server", "found")
    SERVER_FIELD_NUMBER: _ClassVar[int]
    FOUND_FIELD_NUMBER: _ClassVar[int]
    server: McpServerRecord
    found: bool
    def __init__(self, server: _Optional[_Union[McpServerRecord, _Mapping]] = ..., found: _Optional[bool] = ...) -> None: ...

class SetMcpServerRequest(_message.Message):
    __slots__ = ("server",)
    SERVER_FIELD_NUMBER: _ClassVar[int]
    server: McpServerRecord
    def __init__(self, server: _Optional[_Union[McpServerRecord, _Mapping]] = ...) -> None: ...

class DeleteMcpServerRequest(_message.Message):
    __slots__ = ("id",)
    ID_FIELD_NUMBER: _ClassVar[int]
    id: str
    def __init__(self, id: _Optional[str] = ...) -> None: ...

class DeleteMcpServerResponse(_message.Message):
    __slots__ = ("ok",)
    OK_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    def __init__(self, ok: _Optional[bool] = ...) -> None: ...

class AdmitMcpToolRequest(_message.Message):
    __slots__ = ("session_id", "server_id", "tool_name", "arguments_json", "turn_id", "runtime_generation", "owner", "lease_token", "principal", "idempotency_key", "tool_call_id")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    SERVER_ID_FIELD_NUMBER: _ClassVar[int]
    TOOL_NAME_FIELD_NUMBER: _ClassVar[int]
    ARGUMENTS_JSON_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    TOOL_CALL_ID_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    server_id: str
    tool_name: str
    arguments_json: str
    turn_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    principal: str
    idempotency_key: str
    tool_call_id: str
    def __init__(self, session_id: _Optional[str] = ..., server_id: _Optional[str] = ..., tool_name: _Optional[str] = ..., arguments_json: _Optional[str] = ..., turn_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ..., principal: _Optional[str] = ..., idempotency_key: _Optional[str] = ..., tool_call_id: _Optional[str] = ...) -> None: ...

class AdmitMcpToolResponse(_message.Message):
    __slots__ = ("admitted", "session_id", "server_id", "tool_name", "required_capability", "server_principal", "admission_id", "event_revision", "error_code")
    ADMITTED_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    SERVER_ID_FIELD_NUMBER: _ClassVar[int]
    TOOL_NAME_FIELD_NUMBER: _ClassVar[int]
    REQUIRED_CAPABILITY_FIELD_NUMBER: _ClassVar[int]
    SERVER_PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    ADMISSION_ID_FIELD_NUMBER: _ClassVar[int]
    EVENT_REVISION_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    admitted: bool
    session_id: str
    server_id: str
    tool_name: str
    required_capability: str
    server_principal: str
    admission_id: str
    event_revision: int
    error_code: str
    def __init__(self, admitted: _Optional[bool] = ..., session_id: _Optional[str] = ..., server_id: _Optional[str] = ..., tool_name: _Optional[str] = ..., required_capability: _Optional[str] = ..., server_principal: _Optional[str] = ..., admission_id: _Optional[str] = ..., event_revision: _Optional[int] = ..., error_code: _Optional[str] = ...) -> None: ...

class AdmitPluginToolRequest(_message.Message):
    __slots__ = ("session_id", "plugin_id", "tool_name", "arguments_json", "turn_id", "runtime_generation", "owner", "lease_token", "principal", "idempotency_key", "tool_call_id")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    PLUGIN_ID_FIELD_NUMBER: _ClassVar[int]
    TOOL_NAME_FIELD_NUMBER: _ClassVar[int]
    ARGUMENTS_JSON_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    RUNTIME_GENERATION_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    LEASE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    TOOL_CALL_ID_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    plugin_id: str
    tool_name: str
    arguments_json: str
    turn_id: str
    runtime_generation: int
    owner: str
    lease_token: str
    principal: str
    idempotency_key: str
    tool_call_id: str
    def __init__(self, session_id: _Optional[str] = ..., plugin_id: _Optional[str] = ..., tool_name: _Optional[str] = ..., arguments_json: _Optional[str] = ..., turn_id: _Optional[str] = ..., runtime_generation: _Optional[int] = ..., owner: _Optional[str] = ..., lease_token: _Optional[str] = ..., principal: _Optional[str] = ..., idempotency_key: _Optional[str] = ..., tool_call_id: _Optional[str] = ...) -> None: ...

class AdmitPluginToolResponse(_message.Message):
    __slots__ = ("admitted", "session_id", "plugin_id", "tool_name", "required_capability", "plugin_principal", "admission_id", "event_revision", "error_code")
    ADMITTED_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    PLUGIN_ID_FIELD_NUMBER: _ClassVar[int]
    TOOL_NAME_FIELD_NUMBER: _ClassVar[int]
    REQUIRED_CAPABILITY_FIELD_NUMBER: _ClassVar[int]
    PLUGIN_PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    ADMISSION_ID_FIELD_NUMBER: _ClassVar[int]
    EVENT_REVISION_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    admitted: bool
    session_id: str
    plugin_id: str
    tool_name: str
    required_capability: str
    plugin_principal: str
    admission_id: str
    event_revision: int
    error_code: str
    def __init__(self, admitted: _Optional[bool] = ..., session_id: _Optional[str] = ..., plugin_id: _Optional[str] = ..., tool_name: _Optional[str] = ..., required_capability: _Optional[str] = ..., plugin_principal: _Optional[str] = ..., admission_id: _Optional[str] = ..., event_revision: _Optional[int] = ..., error_code: _Optional[str] = ...) -> None: ...

class EnterPlanRequest(_message.Message):
    __slots__ = ("session_id", "turn_id", "tool_call_id", "kind")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    TOOL_CALL_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    turn_id: str
    tool_call_id: str
    kind: str
    def __init__(self, session_id: _Optional[str] = ..., turn_id: _Optional[str] = ..., tool_call_id: _Optional[str] = ..., kind: _Optional[str] = ...) -> None: ...

class PlanStateResponse(_message.Message):
    __slots__ = ("ok", "state", "kind")
    OK_FIELD_NUMBER: _ClassVar[int]
    STATE_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    state: str
    kind: str
    def __init__(self, ok: _Optional[bool] = ..., state: _Optional[str] = ..., kind: _Optional[str] = ...) -> None: ...

class SubmitPlanRequest(_message.Message):
    __slots__ = ("session_id", "turn_id", "tool_call_id", "kind", "title", "markdown", "question")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    TOOL_CALL_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    MARKDOWN_FIELD_NUMBER: _ClassVar[int]
    QUESTION_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    turn_id: str
    tool_call_id: str
    kind: str
    title: str
    markdown: str
    question: str
    def __init__(self, session_id: _Optional[str] = ..., turn_id: _Optional[str] = ..., tool_call_id: _Optional[str] = ..., kind: _Optional[str] = ..., title: _Optional[str] = ..., markdown: _Optional[str] = ..., question: _Optional[str] = ...) -> None: ...

class PlanArtifactProto(_message.Message):
    __slots__ = ("relative_path", "sha256", "size_bytes")
    RELATIVE_PATH_FIELD_NUMBER: _ClassVar[int]
    SHA256_FIELD_NUMBER: _ClassVar[int]
    SIZE_BYTES_FIELD_NUMBER: _ClassVar[int]
    relative_path: str
    sha256: str
    size_bytes: int
    def __init__(self, relative_path: _Optional[str] = ..., sha256: _Optional[str] = ..., size_bytes: _Optional[int] = ...) -> None: ...

class PlanProposalProto(_message.Message):
    __slots__ = ("id", "session_id", "turn_id", "tool_call_id", "kind", "title", "markdown", "question", "status", "created_at", "updated_at", "expires_at", "resolved_at", "action", "target_permission_mode", "error_code", "artifact", "version", "execution_id", "execution_state", "plan")
    ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    TOOL_CALL_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    MARKDOWN_FIELD_NUMBER: _ClassVar[int]
    QUESTION_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_FIELD_NUMBER: _ClassVar[int]
    UPDATED_AT_FIELD_NUMBER: _ClassVar[int]
    EXPIRES_AT_FIELD_NUMBER: _ClassVar[int]
    RESOLVED_AT_FIELD_NUMBER: _ClassVar[int]
    ACTION_FIELD_NUMBER: _ClassVar[int]
    TARGET_PERMISSION_MODE_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    ARTIFACT_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    EXECUTION_ID_FIELD_NUMBER: _ClassVar[int]
    EXECUTION_STATE_FIELD_NUMBER: _ClassVar[int]
    PLAN_FIELD_NUMBER: _ClassVar[int]
    id: str
    session_id: str
    turn_id: str
    tool_call_id: str
    kind: str
    title: str
    markdown: str
    question: str
    status: str
    created_at: str
    updated_at: str
    expires_at: str
    resolved_at: str
    action: str
    target_permission_mode: str
    error_code: str
    artifact: PlanArtifactProto
    version: int
    execution_id: str
    execution_state: str
    plan: str
    def __init__(self, id: _Optional[str] = ..., session_id: _Optional[str] = ..., turn_id: _Optional[str] = ..., tool_call_id: _Optional[str] = ..., kind: _Optional[str] = ..., title: _Optional[str] = ..., markdown: _Optional[str] = ..., question: _Optional[str] = ..., status: _Optional[str] = ..., created_at: _Optional[str] = ..., updated_at: _Optional[str] = ..., expires_at: _Optional[str] = ..., resolved_at: _Optional[str] = ..., action: _Optional[str] = ..., target_permission_mode: _Optional[str] = ..., error_code: _Optional[str] = ..., artifact: _Optional[_Union[PlanArtifactProto, _Mapping]] = ..., version: _Optional[int] = ..., execution_id: _Optional[str] = ..., execution_state: _Optional[str] = ..., plan: _Optional[str] = ...) -> None: ...

class PlanProposalResponse(_message.Message):
    __slots__ = ("status", "proposal")
    STATUS_FIELD_NUMBER: _ClassVar[int]
    PROPOSAL_FIELD_NUMBER: _ClassVar[int]
    status: str
    proposal: PlanProposalProto
    def __init__(self, status: _Optional[str] = ..., proposal: _Optional[_Union[PlanProposalProto, _Mapping]] = ...) -> None: ...

class GetPendingPlansRequest(_message.Message):
    __slots__ = ("session_id",)
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    def __init__(self, session_id: _Optional[str] = ...) -> None: ...

class PendingPlansResponse(_message.Message):
    __slots__ = ("plans", "state", "kind")
    PLANS_FIELD_NUMBER: _ClassVar[int]
    STATE_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    plans: _containers.RepeatedCompositeFieldContainer[PlanProposalProto]
    state: str
    kind: str
    def __init__(self, plans: _Optional[_Iterable[_Union[PlanProposalProto, _Mapping]]] = ..., state: _Optional[str] = ..., kind: _Optional[str] = ...) -> None: ...

class ResolvePlanRequest(_message.Message):
    __slots__ = ("proposal_id", "session_id", "turn_id", "tool_call_id", "action", "version", "target_permission_mode")
    PROPOSAL_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TURN_ID_FIELD_NUMBER: _ClassVar[int]
    TOOL_CALL_ID_FIELD_NUMBER: _ClassVar[int]
    ACTION_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    TARGET_PERMISSION_MODE_FIELD_NUMBER: _ClassVar[int]
    proposal_id: str
    session_id: str
    turn_id: str
    tool_call_id: str
    action: str
    version: int
    target_permission_mode: str
    def __init__(self, proposal_id: _Optional[str] = ..., session_id: _Optional[str] = ..., turn_id: _Optional[str] = ..., tool_call_id: _Optional[str] = ..., action: _Optional[str] = ..., version: _Optional[int] = ..., target_permission_mode: _Optional[str] = ...) -> None: ...

class PlanExecutionProto(_message.Message):
    __slots__ = ("id", "proposal_id", "session_id", "kind", "plan", "title", "question", "artifact", "target_permission_mode", "state")
    ID_FIELD_NUMBER: _ClassVar[int]
    PROPOSAL_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    PLAN_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    QUESTION_FIELD_NUMBER: _ClassVar[int]
    ARTIFACT_FIELD_NUMBER: _ClassVar[int]
    TARGET_PERMISSION_MODE_FIELD_NUMBER: _ClassVar[int]
    STATE_FIELD_NUMBER: _ClassVar[int]
    id: str
    proposal_id: str
    session_id: str
    kind: str
    plan: str
    title: str
    question: str
    artifact: PlanArtifactProto
    target_permission_mode: str
    state: str
    def __init__(self, id: _Optional[str] = ..., proposal_id: _Optional[str] = ..., session_id: _Optional[str] = ..., kind: _Optional[str] = ..., plan: _Optional[str] = ..., title: _Optional[str] = ..., question: _Optional[str] = ..., artifact: _Optional[_Union[PlanArtifactProto, _Mapping]] = ..., target_permission_mode: _Optional[str] = ..., state: _Optional[str] = ...) -> None: ...

class PlanResolutionResponse(_message.Message):
    __slots__ = ("ok", "proposal", "state", "action", "target_permission_mode", "execution")
    OK_FIELD_NUMBER: _ClassVar[int]
    PROPOSAL_FIELD_NUMBER: _ClassVar[int]
    STATE_FIELD_NUMBER: _ClassVar[int]
    ACTION_FIELD_NUMBER: _ClassVar[int]
    TARGET_PERMISSION_MODE_FIELD_NUMBER: _ClassVar[int]
    EXECUTION_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    proposal: PlanProposalProto
    state: str
    action: str
    target_permission_mode: str
    execution: PlanExecutionProto
    def __init__(self, ok: _Optional[bool] = ..., proposal: _Optional[_Union[PlanProposalProto, _Mapping]] = ..., state: _Optional[str] = ..., action: _Optional[str] = ..., target_permission_mode: _Optional[str] = ..., execution: _Optional[_Union[PlanExecutionProto, _Mapping]] = ...) -> None: ...

class ClaimPlanExecutionRequest(_message.Message):
    __slots__ = ("execution_id",)
    EXECUTION_ID_FIELD_NUMBER: _ClassVar[int]
    execution_id: str
    def __init__(self, execution_id: _Optional[str] = ...) -> None: ...

class PlanExecutionResponse(_message.Message):
    __slots__ = ("execution",)
    EXECUTION_FIELD_NUMBER: _ClassVar[int]
    execution: PlanExecutionProto
    def __init__(self, execution: _Optional[_Union[PlanExecutionProto, _Mapping]] = ...) -> None: ...

class FinishPlanExecutionRequest(_message.Message):
    __slots__ = ("execution_id", "status", "error_code")
    EXECUTION_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    execution_id: str
    status: str
    error_code: str
    def __init__(self, execution_id: _Optional[str] = ..., status: _Optional[str] = ..., error_code: _Optional[str] = ...) -> None: ...

class ListQueuedPlanExecutionsRequest(_message.Message):
    __slots__ = ("session_id",)
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    def __init__(self, session_id: _Optional[str] = ...) -> None: ...

class QueuedPlanExecutionsResponse(_message.Message):
    __slots__ = ("executions",)
    EXECUTIONS_FIELD_NUMBER: _ClassVar[int]
    executions: _containers.RepeatedCompositeFieldContainer[PlanExecutionProto]
    def __init__(self, executions: _Optional[_Iterable[_Union[PlanExecutionProto, _Mapping]]] = ...) -> None: ...

class AbortPlanRequest(_message.Message):
    __slots__ = ("session_id",)
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    def __init__(self, session_id: _Optional[str] = ...) -> None: ...

class AbortPlanResponse(_message.Message):
    __slots__ = ("ok", "changed", "kind")
    OK_FIELD_NUMBER: _ClassVar[int]
    CHANGED_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    changed: bool
    kind: str
    def __init__(self, ok: _Optional[bool] = ..., changed: _Optional[bool] = ..., kind: _Optional[str] = ...) -> None: ...

class ScheduleProto(_message.Message):
    __slots__ = ("hour", "minute", "weekday", "weekdays", "interval_minutes")
    HOUR_FIELD_NUMBER: _ClassVar[int]
    MINUTE_FIELD_NUMBER: _ClassVar[int]
    WEEKDAY_FIELD_NUMBER: _ClassVar[int]
    WEEKDAYS_FIELD_NUMBER: _ClassVar[int]
    INTERVAL_MINUTES_FIELD_NUMBER: _ClassVar[int]
    hour: int
    minute: int
    weekday: int
    weekdays: _containers.RepeatedScalarFieldContainer[int]
    interval_minutes: int
    def __init__(self, hour: _Optional[int] = ..., minute: _Optional[int] = ..., weekday: _Optional[int] = ..., weekdays: _Optional[_Iterable[int]] = ..., interval_minutes: _Optional[int] = ...) -> None: ...

class ScheduledTaskProto(_message.Message):
    __slots__ = ("id", "title", "prompt", "cadence", "mode", "enabled", "created_at", "updated_at", "last_run_at", "schedule", "next_run_at", "workspace_path", "permission_mode", "provider_id", "model_id", "thinking_level", "session_mode")
    ID_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    PROMPT_FIELD_NUMBER: _ClassVar[int]
    CADENCE_FIELD_NUMBER: _ClassVar[int]
    MODE_FIELD_NUMBER: _ClassVar[int]
    ENABLED_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_FIELD_NUMBER: _ClassVar[int]
    UPDATED_AT_FIELD_NUMBER: _ClassVar[int]
    LAST_RUN_AT_FIELD_NUMBER: _ClassVar[int]
    SCHEDULE_FIELD_NUMBER: _ClassVar[int]
    NEXT_RUN_AT_FIELD_NUMBER: _ClassVar[int]
    WORKSPACE_PATH_FIELD_NUMBER: _ClassVar[int]
    PERMISSION_MODE_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_ID_FIELD_NUMBER: _ClassVar[int]
    MODEL_ID_FIELD_NUMBER: _ClassVar[int]
    THINKING_LEVEL_FIELD_NUMBER: _ClassVar[int]
    SESSION_MODE_FIELD_NUMBER: _ClassVar[int]
    id: str
    title: str
    prompt: str
    cadence: str
    mode: str
    enabled: bool
    created_at: str
    updated_at: str
    last_run_at: str
    schedule: ScheduleProto
    next_run_at: str
    workspace_path: str
    permission_mode: str
    provider_id: str
    model_id: str
    thinking_level: str
    session_mode: str
    def __init__(self, id: _Optional[str] = ..., title: _Optional[str] = ..., prompt: _Optional[str] = ..., cadence: _Optional[str] = ..., mode: _Optional[str] = ..., enabled: _Optional[bool] = ..., created_at: _Optional[str] = ..., updated_at: _Optional[str] = ..., last_run_at: _Optional[str] = ..., schedule: _Optional[_Union[ScheduleProto, _Mapping]] = ..., next_run_at: _Optional[str] = ..., workspace_path: _Optional[str] = ..., permission_mode: _Optional[str] = ..., provider_id: _Optional[str] = ..., model_id: _Optional[str] = ..., thinking_level: _Optional[str] = ..., session_mode: _Optional[str] = ...) -> None: ...

class ScheduledTaskRunProto(_message.Message):
    __slots__ = ("id", "task_id", "session_id", "status", "error_code", "started_at", "ended_at")
    ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    STARTED_AT_FIELD_NUMBER: _ClassVar[int]
    ENDED_AT_FIELD_NUMBER: _ClassVar[int]
    id: str
    task_id: str
    session_id: str
    status: str
    error_code: str
    started_at: str
    ended_at: str
    def __init__(self, id: _Optional[str] = ..., task_id: _Optional[str] = ..., session_id: _Optional[str] = ..., status: _Optional[str] = ..., error_code: _Optional[str] = ..., started_at: _Optional[str] = ..., ended_at: _Optional[str] = ...) -> None: ...

class ListScheduledTasksRequest(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class ScheduledTasksResponse(_message.Message):
    __slots__ = ("tasks",)
    TASKS_FIELD_NUMBER: _ClassVar[int]
    tasks: _containers.RepeatedCompositeFieldContainer[ScheduledTaskProto]
    def __init__(self, tasks: _Optional[_Iterable[_Union[ScheduledTaskProto, _Mapping]]] = ...) -> None: ...

class CreateScheduledTaskRequest(_message.Message):
    __slots__ = ("id", "title", "prompt", "cadence", "schedule", "enabled", "workspace_path", "permission_mode", "provider_id", "model_id", "thinking_level", "session_mode", "mode", "now_ms")
    ID_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    PROMPT_FIELD_NUMBER: _ClassVar[int]
    CADENCE_FIELD_NUMBER: _ClassVar[int]
    SCHEDULE_FIELD_NUMBER: _ClassVar[int]
    ENABLED_FIELD_NUMBER: _ClassVar[int]
    WORKSPACE_PATH_FIELD_NUMBER: _ClassVar[int]
    PERMISSION_MODE_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_ID_FIELD_NUMBER: _ClassVar[int]
    MODEL_ID_FIELD_NUMBER: _ClassVar[int]
    THINKING_LEVEL_FIELD_NUMBER: _ClassVar[int]
    SESSION_MODE_FIELD_NUMBER: _ClassVar[int]
    MODE_FIELD_NUMBER: _ClassVar[int]
    NOW_MS_FIELD_NUMBER: _ClassVar[int]
    id: str
    title: str
    prompt: str
    cadence: str
    schedule: ScheduleProto
    enabled: bool
    workspace_path: str
    permission_mode: str
    provider_id: str
    model_id: str
    thinking_level: str
    session_mode: str
    mode: str
    now_ms: int
    def __init__(self, id: _Optional[str] = ..., title: _Optional[str] = ..., prompt: _Optional[str] = ..., cadence: _Optional[str] = ..., schedule: _Optional[_Union[ScheduleProto, _Mapping]] = ..., enabled: _Optional[bool] = ..., workspace_path: _Optional[str] = ..., permission_mode: _Optional[str] = ..., provider_id: _Optional[str] = ..., model_id: _Optional[str] = ..., thinking_level: _Optional[str] = ..., session_mode: _Optional[str] = ..., mode: _Optional[str] = ..., now_ms: _Optional[int] = ...) -> None: ...

class ScheduledTaskResponse(_message.Message):
    __slots__ = ("task",)
    TASK_FIELD_NUMBER: _ClassVar[int]
    task: ScheduledTaskProto
    def __init__(self, task: _Optional[_Union[ScheduledTaskProto, _Mapping]] = ...) -> None: ...

class UpdateScheduledTaskRequest(_message.Message):
    __slots__ = ("id", "title", "prompt", "cadence", "schedule", "clear_schedule", "enabled", "workspace_path", "clear_workspace_path", "permission_mode", "clear_permission_mode", "provider_id", "model_id", "clear_provider_model", "thinking_level", "clear_thinking_level", "session_mode", "mode", "now_ms")
    ID_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    PROMPT_FIELD_NUMBER: _ClassVar[int]
    CADENCE_FIELD_NUMBER: _ClassVar[int]
    SCHEDULE_FIELD_NUMBER: _ClassVar[int]
    CLEAR_SCHEDULE_FIELD_NUMBER: _ClassVar[int]
    ENABLED_FIELD_NUMBER: _ClassVar[int]
    WORKSPACE_PATH_FIELD_NUMBER: _ClassVar[int]
    CLEAR_WORKSPACE_PATH_FIELD_NUMBER: _ClassVar[int]
    PERMISSION_MODE_FIELD_NUMBER: _ClassVar[int]
    CLEAR_PERMISSION_MODE_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_ID_FIELD_NUMBER: _ClassVar[int]
    MODEL_ID_FIELD_NUMBER: _ClassVar[int]
    CLEAR_PROVIDER_MODEL_FIELD_NUMBER: _ClassVar[int]
    THINKING_LEVEL_FIELD_NUMBER: _ClassVar[int]
    CLEAR_THINKING_LEVEL_FIELD_NUMBER: _ClassVar[int]
    SESSION_MODE_FIELD_NUMBER: _ClassVar[int]
    MODE_FIELD_NUMBER: _ClassVar[int]
    NOW_MS_FIELD_NUMBER: _ClassVar[int]
    id: str
    title: str
    prompt: str
    cadence: str
    schedule: ScheduleProto
    clear_schedule: bool
    enabled: bool
    workspace_path: str
    clear_workspace_path: bool
    permission_mode: str
    clear_permission_mode: bool
    provider_id: str
    model_id: str
    clear_provider_model: bool
    thinking_level: str
    clear_thinking_level: bool
    session_mode: str
    mode: str
    now_ms: int
    def __init__(self, id: _Optional[str] = ..., title: _Optional[str] = ..., prompt: _Optional[str] = ..., cadence: _Optional[str] = ..., schedule: _Optional[_Union[ScheduleProto, _Mapping]] = ..., clear_schedule: _Optional[bool] = ..., enabled: _Optional[bool] = ..., workspace_path: _Optional[str] = ..., clear_workspace_path: _Optional[bool] = ..., permission_mode: _Optional[str] = ..., clear_permission_mode: _Optional[bool] = ..., provider_id: _Optional[str] = ..., model_id: _Optional[str] = ..., clear_provider_model: _Optional[bool] = ..., thinking_level: _Optional[str] = ..., clear_thinking_level: _Optional[bool] = ..., session_mode: _Optional[str] = ..., mode: _Optional[str] = ..., now_ms: _Optional[int] = ...) -> None: ...

class DeleteScheduledTaskRequest(_message.Message):
    __slots__ = ("id",)
    ID_FIELD_NUMBER: _ClassVar[int]
    id: str
    def __init__(self, id: _Optional[str] = ...) -> None: ...

class DeleteScheduledTaskResponse(_message.Message):
    __slots__ = ("ok",)
    OK_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    def __init__(self, ok: _Optional[bool] = ...) -> None: ...

class RunScheduledTaskRequest(_message.Message):
    __slots__ = ("id", "automatic", "now_ms")
    ID_FIELD_NUMBER: _ClassVar[int]
    AUTOMATIC_FIELD_NUMBER: _ClassVar[int]
    NOW_MS_FIELD_NUMBER: _ClassVar[int]
    id: str
    automatic: bool
    now_ms: int
    def __init__(self, id: _Optional[str] = ..., automatic: _Optional[bool] = ..., now_ms: _Optional[int] = ...) -> None: ...

class RunScheduledTaskResponse(_message.Message):
    __slots__ = ("session_id", "prompt", "run_id", "task")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    PROMPT_FIELD_NUMBER: _ClassVar[int]
    RUN_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    prompt: str
    run_id: str
    task: ScheduledTaskProto
    def __init__(self, session_id: _Optional[str] = ..., prompt: _Optional[str] = ..., run_id: _Optional[str] = ..., task: _Optional[_Union[ScheduledTaskProto, _Mapping]] = ...) -> None: ...

class GetDueScheduledTasksRequest(_message.Message):
    __slots__ = ("now_ms",)
    NOW_MS_FIELD_NUMBER: _ClassVar[int]
    now_ms: int
    def __init__(self, now_ms: _Optional[int] = ...) -> None: ...

class GetDueScheduledTasksResponse(_message.Message):
    __slots__ = ("ids",)
    IDS_FIELD_NUMBER: _ClassVar[int]
    ids: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, ids: _Optional[_Iterable[str]] = ...) -> None: ...

class FinishScheduledTaskRunRequest(_message.Message):
    __slots__ = ("run_id", "status", "error_code")
    RUN_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    run_id: str
    status: str
    error_code: str
    def __init__(self, run_id: _Optional[str] = ..., status: _Optional[str] = ..., error_code: _Optional[str] = ...) -> None: ...

class FinishScheduledTaskRunResponse(_message.Message):
    __slots__ = ("ok",)
    OK_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    def __init__(self, ok: _Optional[bool] = ...) -> None: ...

class ListScheduledTaskRunsRequest(_message.Message):
    __slots__ = ("task_id", "limit", "latest_per_task")
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    LIMIT_FIELD_NUMBER: _ClassVar[int]
    LATEST_PER_TASK_FIELD_NUMBER: _ClassVar[int]
    task_id: str
    limit: int
    latest_per_task: bool
    def __init__(self, task_id: _Optional[str] = ..., limit: _Optional[int] = ..., latest_per_task: _Optional[bool] = ...) -> None: ...

class ListScheduledTaskRunsResponse(_message.Message):
    __slots__ = ("runs",)
    RUNS_FIELD_NUMBER: _ClassVar[int]
    runs: _containers.RepeatedCompositeFieldContainer[ScheduledTaskRunProto]
    def __init__(self, runs: _Optional[_Iterable[_Union[ScheduledTaskRunProto, _Mapping]]] = ...) -> None: ...
