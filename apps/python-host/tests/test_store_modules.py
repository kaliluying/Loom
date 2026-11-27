"""The store's admission gates stay in the module that owns them."""

import inspect

from pi_host.admission import AdmissionMixin
from pi_host.store import HostStore


def test_admission_gates_are_not_copied_back_into_the_store() -> None:
    gates = (
        "admit_browser_action",
        "admit_mcp_tool",
        "admit_plugin_tool",
        "resolve_credential",
        "resolve_provider_secret",
        "grant_capability",
        "has_capability",
    )
    for name in gates:
        owner = inspect.getattr_static(HostStore, name)
        assert owner is inspect.getattr_static(AdmissionMixin, name), (
            f"{name} is defined on {owner.__qualname__}, not on AdmissionMixin"
        )
