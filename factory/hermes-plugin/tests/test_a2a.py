"""A trusted A2A peer as a principal: listed in A2A_TRUSTED_PEERS and linked as a2a:<peer>."""
import json

from conftest import PEER, UNLINKED_PEER

CREATE = {"project_id": "factory-demo", "title": "Add sum", "prompt": "Add sum(a, b) with a test"}
TOOLS = (("project_list", {}), ("job_create", CREATE), ("job_get", {"job_id": "JOB-1"}), ("job_list", {}),
         ("job_report", {"job_id": "JOB-1"}), ("capacity", {}),
         ("feedback_start", {"project_id": "factory-demo", "platform": "ios"}),
         ("feedback_status", {"session_id": "00000000-0000-4000-8000-000000000001"}))


def call(ctx, name, args=None):
    return json.loads(ctx.tools[name]["handler"](args or {}, task_id="t1"))


def refused_everywhere(ctx, factory) -> bool:
    return all(call(ctx, name, args)["error"]["code"] == "not_linked" for name, args in TOOLS) and not factory.requests


def test_a_linked_trusted_peer_creates_a_job_as_its_principal(ctx, factory, hermes):
    hermes.a2a_turn(PEER, message_id="msg-1", context_id="ctx-9")
    result = call(ctx, "job_create", {**CREATE, "principal": "mallory"})
    body = factory.requests[-1]["body"]
    assert result["job"]["id"] == "JOB-1"
    assert body["idempotency_key"] == "a2a:ctx-9:msg-1"
    assert body["source"] == {"channel": "a2a", "source_message_id": "ctx-9:msg-1", "principal": "owner"}
    assert ctx.state.get("origins") is None  # no Telegram chat to answer in


def test_the_principal_is_the_one_the_link_names(ctx, factory, hermes):
    ctx.settings["identity_links"] = {f"a2a:{PEER}": "muse"}
    hermes.a2a_turn(PEER, message_id="msg-1", context_id="ctx-9")
    assert call(ctx, "job_create", CREATE)["job"]["id"] == "JOB-1"
    assert factory.requests[-1]["body"]["source"]["principal"] == "muse"


def test_a_link_to_a_principal_the_factory_does_not_know_creates_nothing(ctx, factory, hermes):
    ctx.settings["identity_links"] = {f"a2a:{PEER}": "nobody"}
    hermes.a2a_turn(PEER, message_id="msg-1", context_id="ctx-9")
    assert call(ctx, "job_create", CREATE)["error"]["message"] == "The principal is not registered."
    assert factory.job_rows() == 0


def test_the_same_message_in_one_context_is_one_job_and_in_two_is_two(ctx, factory, hermes):
    hermes.a2a_turn(PEER, message_id="msg-1", context_id="ctx-9")
    first, again = call(ctx, "job_create", CREATE), call(ctx, "job_create", CREATE)
    hermes.a2a_turn(PEER, message_id="msg-1", context_id="ctx-10")
    other = call(ctx, "job_create", CREATE)
    assert first["job"]["id"] == again["job"]["id"] != other["job"]["id"] and factory.job_rows() == 2


def test_a_message_without_a_context_keeps_its_own_id(ctx, factory, hermes):
    hermes.a2a_turn(PEER, message_id="msg-1", context_id="")
    call(ctx, "job_create", CREATE)
    assert factory.requests[-1]["body"]["idempotency_key"] == "a2a:msg-1"


def test_a_linked_peer_that_is_not_trusted_is_refused(ctx, factory, hermes):
    hermes.gates["A2A_TRUSTED_PEERS"] = UNLINKED_PEER
    hermes.gates["A2A_ALLOWED_USERS"] = PEER  # not the list A2A is gated by
    hermes.a2a_turn(PEER, message_id="msg-1", context_id="ctx-9")
    assert refused_everywhere(ctx, factory)


def test_a_trusted_peer_that_is_not_linked_is_refused(ctx, factory, hermes):
    hermes.a2a_turn(UNLINKED_PEER, message_id="msg-1", context_id="ctx-9")
    assert refused_everywhere(ctx, factory)


def test_a_wildcard_trusts_no_peer(ctx, factory, hermes):
    hermes.gates["A2A_TRUSTED_PEERS"] = "*"
    hermes.a2a_turn(PEER, message_id="msg-1", context_id="ctx-9")
    assert refused_everywhere(ctx, factory)


def test_a_delegated_child_of_a_peer_turn_is_refused(ctx, factory, hermes):
    hermes.a2a_turn(PEER, message_id="msg-1", context_id="ctx-9")
    hermes.delegated = True
    assert refused_everywhere(ctx, factory)


def test_a_peer_never_learns_which_accounts_the_factory_runs_on(ctx, factory, hermes):
    hermes.a2a_turn(PEER, message_id="msg-1", context_id="ctx-9")
    seen = json.dumps([json.loads(ctx.tools[name]["handler"](args, task_id="t1"))
                       for name, args in (("project_list", {}), ("capacity", {}), ("job_create", CREATE))])
    assert '"profile' not in seen and "allowed_profiles" not in seen
    hermes.cli_turn()
    assert '"profile' in ctx.tools["project_list"]["handler"]({}, task_id="t1"), "the owner still sees them"
