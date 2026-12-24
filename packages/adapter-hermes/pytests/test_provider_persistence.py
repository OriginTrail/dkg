"""Provider lifecycle contracts across real files and the daemon wire boundary."""
import json
import threading
from unittest.mock import Mock

import pytest


def call(provider, name, **args):
    return json.loads(provider.handle_tool_call(name, args))


def test_registration_and_configuration_round_trip(plugin_module, hermes_host):
    ctx = Mock()
    plugin_module.register(ctx)
    provider = ctx.register_memory_provider.call_args.args[0]
    assert provider.name == "dkg"
    assert provider.is_available()
    assert {field["key"] for field in provider.get_config_schema()} == {"daemon_url", "context_graph", "agent_name"}
    values = {"daemon_url": "http://node.invalid", "agent_name": "alice"}
    provider.save_config(values, str(hermes_host))
    assert values == {"daemon_url": "http://node.invalid", "agent_name": "alice"}
    saved = json.loads((hermes_host / "dkg.json").read_text())
    assert saved == {**values, "managedBy": "@origintrail-official/dkg-adapter-hermes"}
    assert plugin_module._load_config()["agent_name"] == "alice"
    provider.save_config({"managedBy": "operator"}, str(hermes_host))
    assert json.loads((hermes_host / "dkg.json").read_text())["managedBy"] == "operator"
    provider.shutdown()  # never initialized


@pytest.mark.parametrize("result,expected", [
    ({"assertionUri": "urn:memory"}, "memory"),
    ({"alreadyExists": True}, "memory"),
    ({"success": False, "error": "unavailable"}, ""),
    ({}, ""),
])
def test_initialization_retains_only_a_confirmed_assertion(provider_factory, result, expected):
    provider_factory.post.return_value = result
    provider = provider_factory()
    assert provider._assertion_id == expected
    assert provider._agent_name == "hermes"
    assert provider._offline is False
    assert provider._session_id.startswith("hermes:dkg:profile-profile:home-")
    assert provider_factory.post.call_args_list[0].args == (
        "/api/knowledge-assets", {"contextGraphId": "agent-context", "name": "memory"})
    assert "empty" in provider.system_prompt_block()


@pytest.mark.parametrize("creation,retry", [
    ({"success": True}, True),
    ({"success": False, "error": "already exists"}, True),
    ({"success": False, "error": "permission denied"}, False),
    (None, False),
])
def test_missing_default_graph_is_created_privately_before_retry(provider_factory, creation, retry):
    missing = {"success": False, "code": "CONTEXT_GRAPH_NOT_FOUND"}
    provider_factory.post.side_effect = [missing, creation, {"assertionUri": "urn:new"}] if retry else [missing, creation]
    provider = provider_factory()
    assert provider_factory.post.call_args_list[1].args == (
        "/api/context-graph/create", {"id": "agent-context", "name": "Agent Context",
        "description": "Chat-turn working memory for local agent integrations.", "accessPolicy": 1})
    assert provider_factory.post.call_count == (3 if retry else 2)
    assert provider._assertion_id == ("memory" if retry else "")


def test_custom_graph_is_not_automatically_created(provider_factory):
    provider_factory.post.return_value = {"success": False, "error": "unknown contextGraphId"}
    provider = provider_factory({"context_graph": "team", "memory_assertion": "notes", "agent_name": "alice"}, agent_identity="ignored")
    assert provider_factory.post.call_count == 1
    assert provider._agent_name == "alice"
    assert provider._context_graph == "team"
    assert provider._assertion_id == ""


def test_offline_memory_never_reads_or_replays_legacy_data(provider_factory):
    path = provider_factory.home / "dkg_cache_alice.json"
    old = '{"memory":[{"content":"stale"}],"queued_writes":[{"type":"memory"}]}'
    path.write_text(old)
    provider = provider_factory({"agent_name": "alice"})
    assert not hasattr(provider, "_cache")
    provider_factory.post.reset_mock()
    provider._offline = True
    for action in ["add", "replace", "remove"]:
        assert "offline" in call(provider, "dkg_memory", action=action, content="fact")["error"]
    assert provider._recall_facts() == []
    provider.sync_turn("user", "assistant")
    provider.on_session_end([])
    provider_factory.post.assert_not_called()
    assert path.read_text() == old


def test_live_edit_and_recall_round_trip(provider_factory):
    provider = provider_factory()
    rows = []
    provider_factory.get.return_value = {"quads": rows, "agentAddress": "operator"}
    def append(path, payload):
        if path == "/api/query":
            assert payload["view"] == "working-memory"
            assert payload["contextGraphId"] == "agent-context"
            assert payload["assertionName"] == "memory"
            assert payload["agentAddress"] == "operator"
            assert "FILTER NOT EXISTS" in payload["sparql"]
            retired = {(q["subject"], q["object"]) for q in rows if q["predicate"] == "urn:hermes:removed"}
            return {"bindings": [{"s": q["subject"], "o": q["object"]} for q in rows
                                 if q["predicate"] == "urn:hermes:content"
                                 and (q["subject"], q["object"]) not in retired]}
        rows.extend(payload["quads"])
        return {"written": len(payload["quads"])}
    provider_factory.post.side_effect = append
    for action, content in [("add", "tea"), ("replace", "coffee"), ("remove", "coffee"), ("add", "tea")]:
        assert call(provider, "dkg_memory", action=action, content=content, old_text="tea" if action == "replace" else "")["success"]
        assert provider._recall_facts() == ([] if action == "remove" else [{"target": "memory", "content": content}])
    rows.clear()
    assert provider._recall_facts() == []
    special = 'C:\\new\\test\t"tea"'
    assert call(provider, "dkg_memory", content=special)["success"]
    assert provider._recall_facts() == [{"target": "memory", "content": special}]
    assert call(provider, "dkg_memory", action="remove", content=special)["success"]
    assert provider._recall_facts() == []


def test_disconnect_between_read_and_write(provider_factory):
    provider = provider_factory()
    provider_factory.get.return_value = {"quads": []}
    provider_factory.post.return_value = {"success": False, "error": "connection refused"}
    provider_factory.health.return_value = False
    assert "offline" in call(provider, "dkg_memory", content="fact")["error"]


@pytest.mark.parametrize("response", [{"success": False, "error": "disk full"}, {"ok": False}, RuntimeError("broken connection")])
def test_failed_memory_write_is_reported(provider_factory, response):
    provider = provider_factory()
    provider_factory.get.return_value = {"quads": []}
    provider_factory.post.side_effect = response if isinstance(response, Exception) else None
    provider_factory.post.return_value = response
    result = call(provider, "dkg_memory", content='quote " and newline\n')
    assert "error" in result
    assert not hasattr(provider, "_cache")


def test_online_memory_and_validation(provider_factory):
    provider = provider_factory()
    provider_factory.post.reset_mock()
    assert "required" in call(provider, "dkg_memory")["error"]
    assert provider_factory.post.call_count == 0
    provider_factory.get.return_value = {"quads": []}
    result = call(provider, "dkg_memory", content="saved")
    assert result["store"] == "dkg" and result["queued"] is False
    assert "Unknown DKG tool" in call(provider, "typo")["error"]


def test_recall_decodes_scoped_sparql_bindings_without_fallback(provider_factory):
    provider = provider_factory()
    provider_factory.get.return_value = {"agentAddress": "operator"}
    provider_factory.post.return_value = {"result": {"bindings": [
        {"s": "urn:1", "o": '"[user]\\nLikes tea"'},
        {"s": "urn:2", "o": {"term": '"[memory]\\nRemember \\\"tea\\\""'}},
        {"s": "urn:3", "o": "legacy fact"},
        {}, "invalid",
    ]}}
    assert provider._recall_facts() == [
        {"target": "user", "content": "Likes tea"},
        {"target": "memory", "content": 'Remember "tea"'},
        {"target": "memory", "content": "legacy fact"},
    ]
    provider.on_session_end([])
    for response in [{"bindings": []}, RuntimeError("offline")]:
        provider_factory.post.side_effect = response if isinstance(response, Exception) else None
        provider_factory.post.return_value = response
        assert "legacy fact" not in provider.system_prompt_block()
    provider._assertion_id = ""
    assert "legacy fact" not in provider.system_prompt_block()


def test_prefetch_reads_scoped_working_memory_bindings(provider_factory):
    provider = provider_factory()
    provider_factory.get.return_value = {"results": {"bindings": [{"s": {"value": "urn:example#Alice"}, "p": {"value": "https://example/name"}, "o": {"value": "Alice"}}, {}]}}
    assert "Alice — name — Alice" in provider.prefetch('a"\\\nb')
    assert provider_factory.get.call_args.args == (
        "/api/knowledge-assets/memory/wm/quads?contextGraphId=agent-context",)


def test_prefetch_without_assertion_scopes_search_and_escapes_input(provider_factory):
    provider = provider_factory()
    bindings = {"results": {"bindings": [{"s": {"value": "urn:example#Alice"}, "p": {"value": "https://example/name"}, "o": {"value": "Alice"}}, {}]}}
    provider._assertion_id = ""
    provider_factory.post.return_value = bindings
    assert "Alice — name — Alice" in provider.prefetch('a"\\\nb')
    payload = provider_factory.post.call_args.args[1]
    assert payload["contextGraphId"] == "agent-context"
    assert 'a\\"\\\\ b' in payload["sparql"]


@pytest.mark.parametrize("query", ["tea", "", "nonexistent"])
def test_prefetch_filters_content_quads_and_limits_results(provider_factory, query):
    provider = provider_factory()
    provider._assertion_id = ""
    provider_factory.post.return_value = {"quads": [{"subject": "urn:ignore", "predicate": "urn:other", "object": "tea"},
        {"subject": "urn:miss", "predicate": "urn:hermes:content", "object": "coffee"}] + [
        {"subject": f"urn:fact:{i}", "predicate": "urn:hermes:content", "object": f"tea {i}"} for i in range(15)]}
    prefetched = provider.prefetch(query)
    assert "assertionName" not in provider_factory.post.call_args.args[1]
    if query == "tea":
        assert "tea 9" in prefetched and "tea 10" not in prefetched and "coffee" not in prefetched
    elif query == "":
        assert "coffee" in prefetched
    else:
        assert prefetched == ""


def test_prefetch_returns_empty_on_query_transport_failure(provider_factory):
    provider = provider_factory()
    provider._assertion_id = ""
    provider_factory.post.side_effect = RuntimeError("unavailable")
    assert provider.prefetch("tea") == ""


@pytest.mark.parametrize("unavailable", ["offline", "missing-client"])
def test_prefetch_without_connectivity_avoids_transport(provider_factory, unavailable):
    provider = provider_factory()
    if unavailable == "offline":
        provider._offline = True
    else:
        provider._client = None
    provider_factory.get.reset_mock()
    provider_factory.post.reset_mock()
    assert provider.prefetch("tea") == ""
    provider_factory.get.assert_not_called()
    provider_factory.post.assert_not_called()


@pytest.mark.parametrize("outcome", [{"success": True}, {"success": False}, RuntimeError("offline")])
def test_background_turn_sync_preserves_identity_without_replay(provider_factory, monkeypatch, outcome):
    provider = provider_factory({"agent_name": "alice"})
    # Keep real threads; join at their boundary to make queue assertions deterministic.
    real_thread = threading.Thread
    threads = []
    def tracked_thread(*args, **kwargs):
        thread = real_thread(*args, **kwargs)
        threads.append(thread)
        return thread
    monkeypatch.setattr(threading, "Thread", tracked_thread)
    provider_factory.post.side_effect = outcome if isinstance(outcome, Exception) else None
    provider_factory.post.return_value = outcome
    provider.sync_turn("u" * 2100, "a" * 2100)
    for thread in threads:
        thread.join(timeout=3)
        assert not thread.is_alive()
    payload = provider_factory.post.call_args.args[1]
    assert payload["userMessage"] == "u" * 2000 and payload["assistantReply"] == "a" * 2000
    assert payload["sessionId"] == provider._session_id
    assert payload["agentName"] == "alice"
    assert payload["idempotencyKey"] == "hermes:" + payload["turnId"]
    assert not hasattr(provider, "_cache")


def test_turn_identity_distinguishes_repeated_text_across_restarts(provider_factory):
    ids = set()
    for _ in range(2):
        provider = provider_factory()
        for seq in (1, 2):
            assert provider._next_turn_sequence("s") == seq
            ids.add(provider._build_turn_id("s", seq, "same", "text"))
    assert len(ids) == 4


def test_first_activation_imports_delimited_files_and_preserves_existing_memory(provider_factory):
    memories = provider_factory.home / "memories"
    memories.mkdir()
    (memories / "MEMORY.md").write_text(" first \n§\n \n§\n second ")
    (memories / "USER.md").write_text("profile")
    provider_factory.get.return_value = {"quads": []}
    provider = provider_factory(hermes_home=str(provider_factory.home))
    writes = [c.args[1]["quads"][0] for c in provider_factory.post.call_args_list if "quads" in c.args[1]]
    assert len(writes) == 3
    assert all(value in row["object"] for row, value in zip(writes, ["first", "second", "profile"]))
    provider_factory.post.reset_mock()
    provider_factory.get.return_value = {"quads": writes}
    provider._backlog_import_if_needed(str(provider_factory.home))
    provider_factory.get.return_value = {"error": "offline"}
    provider._backlog_import_if_needed(str(provider_factory.home))
    provider_factory.post.assert_not_called()


def test_backlog_ignores_empty_and_unreadable_files(provider_factory, caplog):
    memories = provider_factory.home / "memories"
    memories.mkdir()
    (memories / "MEMORY.md").write_text("   ")
    provider_factory.get.return_value = {"quads": []}
    (memories / "USER.md").write_bytes(b"\xff")
    provider = provider_factory(hermes_home=str(provider_factory.home))
    assert not hasattr(provider, "_cache")
    assert "Backlog import failed for USER.md" in caplog.text
    provider.on_session_end([])
    assert not (provider_factory.home / "dkg_cache_hermes.json").exists()
