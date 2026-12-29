"""Recall routing, trust ranking, duplicate suppression, and offline fallback."""
import importlib
import json
import re
from pathlib import Path

import pytest

# The same table as the MCP tool's and the OpenClaw adapter's tests.
EXAMPLES = json.loads(
    (Path(__file__).resolve().parents[2] / "core" / "test" / "fixtures" / "memory-search-words.json")
    .read_text(encoding="utf-8")
)
RANKING = json.loads(
    (Path(__file__).resolve().parents[2] / "core" / "test" / "fixtures" / "memory-search-ranking.json")
    .read_text(encoding="utf-8")
)
QUESTION = "What do you know about harbourlantern?"
FACT = "The harbourlantern is kept where the north quay ends."


def tool(provider, name, args):
    return json.loads(provider.handle_tool_call(name, args))


@pytest.mark.parametrize("args,error", [
    ({}, "SPARQL query is required"),
    *[({"sparql": "ASK {}", key: "x"}, "not a supported parameter") for key in ("contextGraph_id", "contextGraphId", "context_graph")],
    *[({"sparql": "ASK {}", key: True}, "no longer supported") for key in ("include_shared_memory", "includeSharedMemory")],
    ({"sparql": "ASK {}", "view": "invalid"}, "must be one of"),
    ({"sparql": "ASK {}", "semantics": "joined"}, "must be merged or per-asset"),
    ({"sparql": "ASK {}", "view": "working-memory"}, "requires"),
    ({"sparql": "ASK {}", "agent_address": 42}, "must be a string"),
    ({"sparql": "ASK {}", "agent_address": " "}, "non-empty"),
])
def test_query_rejects_ambiguous_scope_without_io(provider_factory, args, error):
    provider = provider_factory()
    provider_factory.post.reset_mock()
    provider_factory.get.reset_mock()
    assert error in tool(provider, "dkg_query", args)["error"]
    provider_factory.post.assert_not_called()
    provider_factory.get.assert_not_called()


def test_working_memory_resolves_identity_checksums_it_and_retries_if_unavailable(provider_factory):
    provider = provider_factory()
    provider_factory.get.return_value = {}
    args = {"sparql": "ASK {}", "context_graph_id": "did:dkg:context-graph:team", "view": "working-memory"}
    provider_factory.post.reset_mock()
    assert "retry after identity" in tool(provider, "dkg_query", args)["error"]
    provider_factory.post.assert_not_called()
    provider_factory.get.return_value = {"agentAddress": "0x52908400098527886e0f7030069857d2e4169ee7"}
    tool(provider, "dkg_query", args)
    provider_factory.post.assert_called_once_with("/api/query", {"sparql": "ASK {}", "contextGraphId": "team", "view": "working-memory", "agentAddress": "0x52908400098527886E0F7030069857D2E4169EE7"})
    provider_factory.get.reset_mock()
    tool(provider, "dkg_query", args)
    provider_factory.get.assert_not_called()  # successful identity is cached


def test_query_forwards_legacy_scope_without_losing_zero_trust(provider_factory):
    provider = provider_factory()
    tool(provider, "dkg_query", {"sparql": "SELECT * {}", "sub_graph_name": "sub", "verified_graph": "urn:g", "graph_suffix": "suffix", "min_trust": 0})
    provider_factory.post.assert_called_with("/api/query", {"sparql": "SELECT * {}", "contextGraphId": "agent-context", "subGraphName": "sub", "verifiedGraph": "urn:g", "graphSuffix": "suffix", "minTrust": 0})


def test_query_forwards_semantics_with_a_view(provider_factory):
    provider = provider_factory()
    tool(provider, "dkg_query", {"sparql": "ASK {}", "context_graph_id": "team", "view": "verifiable-memory", "semantics": "merged"})
    provider_factory.post.assert_called_with("/api/query", {"sparql": "ASK {}", "contextGraphId": "team", "view": "verifiable-memory", "semantics": "merged"})


def test_memory_search_queries_all_layers_and_ranks_before_limiting(provider_factory):
    provider = provider_factory({"context_graph": "team"})
    provider_factory.get.return_value = {"agentAddress": "0x" + "1" * 40}
    def query(path, payload):
        assert path == "/api/query"
        assert 'CONTAINS(LCASE(STR(?text)), "tea")' in payload["sparql"]
        assert payload["sparql"].endswith("LIMIT 200")
        if payload["view"] == "working-memory":
            assert payload["agentAddress"] == "0x" + "1" * 40
        else:
            assert "agentAddress" not in payload
        return {"bindings": [
            {"uri": {"value": "urn:same"}, "pred": {"id": "urn:p"}, "text": {"term": '"Tea"'}},
            {"s": "urn:same", "p": "urn:p", "o": "Tea leaves"},
            {"s": "urn:same", "p": "urn:p", "o": "Tea"},
            {"uri": "urn:empty", "text": ""},
        ]}
    provider_factory.post.reset_mock()
    provider_factory.post.side_effect = query
    result = tool(provider, "memory_search", {"query": "tea leaves", "limit": 4})
    assert provider_factory.post.call_count == 6
    assert result["scope"] == "team" and result["count"] == 4
    assert [hit["layer"] for hit in result["hits"]] == ["agent-context-vm", "project-vm", "agent-context-swm", "project-swm"]
    assert [hit["source"] for hit in result["hits"]] == ["sessions", "memory", "sessions", "memory"]
    assert all(hit["snippet"] == "Tea leaves" and hit["score"] == 1.0 and "_rank" not in hit for hit in result["hits"])
    assert all(hit["predicate"] == "urn:p" for hit in result["hits"])


def test_search_no_identity_names_working_memory_as_left_out_and_does_not_duplicate_default_graph(provider_factory):
    provider = provider_factory()
    provider_factory.get.return_value = {}
    provider_factory.post.reset_mock()
    provider_factory.post.return_value = {"bindings": []}
    left_out = {"not_searched": ["agent-context-wm"], "note": "Some memory layers could not be read, so hits may be missing."}
    assert tool(provider, "memory_search", {"query": "tea", "limit": 999}) == {"query": "tea", "count": 0, "scope": None, "hits": [], **left_out}
    assert provider_factory.post.call_count == 2
    assert {c.args[1]["view"] for c in provider_factory.post.call_args_list} == {"shared-working-memory", "verifiable-memory"}
    assert all(c.args[1]["sparql"].endswith("LIMIT 200") for c in provider_factory.post.call_args_list)


def test_search_distinguishes_failed_queries_from_successful_empty_results(provider_factory):
    provider = provider_factory({"context_graph": "team"})
    provider._cache = {"memory": [None, {"content": "tea"}, {"content": "other"}], "user": [{"content": "tea leaves"}]}
    # No answer at all, to the searches or to the status request.
    provider_factory.get.side_effect = lambda path: (
        {"success": False, "error": "connection refused"} if path == "/api/status"
        else {"agentAddress": "0x" + "1" * 40}
    )
    provider_factory.post.return_value = {"success": False, "error": "connection refused"}
    fallback = tool(provider, "memory_search", {"query": "tea leaves", "limit": "invalid"})
    assert fallback["offline"] is True and fallback["scope"] == "team"
    assert [hit["source"] for hit in fallback["hits"]] == ["user", "memory"]
    assert [hit["score"] for hit in fallback["hits"]] == [1.0, 0.5]
    assert "not_searched" not in fallback
    provider_factory.post.return_value = {"bindings": []}
    assert tool(provider, "memory_search", {"query": "tea"}) == {"query": "tea", "count": 0, "scope": "team", "hits": []}


NOT_READY = {"success": False, "error": "ask again", "code": "CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE"}


@pytest.mark.parametrize("text", ["Tea", None])
@pytest.mark.parametrize("identity,refusal,again", [
    ({"agentAddress": "0x" + "1" * 40}, NOT_READY, True),
    ({"agentAddress": "0x" + "1" * 40}, {"success": False, "error": "store is down"}, False),
    ({"success": False, "error": "starting"}, NOT_READY, False),
])
def test_search_names_the_layers_it_could_not_read(provider_factory, text, identity, refusal, again):
    provider = provider_factory({"context_graph": "team"})
    provider_factory.get.return_value = identity
    def query(path, payload):
        if payload["view"] == "shared-working-memory":
            return refusal
        if payload["contextGraphId"] == "team":
            return NOT_READY
        return {"bindings": [{"s": "urn:tea", "o": text}] if text and payload["view"] == "verifiable-memory" else []}
    provider_factory.post.side_effect = query
    result = tool(provider, "memory_search", {"query": "tea"})
    assert result["count"] == (1 if text else 0)
    drafts = [] if "agentAddress" in identity else ["agent-context-wm"]
    assert result["not_searched"] == [*drafts, "agent-context-swm", "project-wm", "project-swm", "project-vm"]
    assert "hits may be missing" in result["note"]
    assert ("search again in a moment" in result["note"]) is again


@pytest.mark.parametrize("status", [
    {"peerId": "peer"},
    {"success": False, "status": 401, "error": "Unauthorized"},
])
@pytest.mark.parametrize("refusal,again", [(NOT_READY, True), ({"success": False, "error": "store is down"}, False)])
def test_search_every_layer_refused_by_a_reachable_node_is_not_offline(provider_factory, status, refusal, again):
    provider = provider_factory({"context_graph": "team"})
    provider._cache = {"memory": [{"content": "tea"}]}
    provider_factory.get.side_effect = lambda path: status if path == "/api/status" else {"agentAddress": "0x" + "1" * 40}
    provider_factory.post.return_value = refusal
    result = tool(provider, "memory_search", {"query": "tea"})
    assert "offline" not in result
    assert result["not_searched"] == [f"{graph}-{layer}" for graph in ("agent-context", "project") for layer in ("wm", "swm", "vm")]
    assert "hits may be missing" in result["note"]
    assert ("search again in a moment" in result["note"]) is again
    assert result["scope"] == "team" and [hit["layer"] for hit in result["hits"]] == ["local-cache"]


@pytest.mark.parametrize("limit,sources,scores", [
    (0, ["user"], [1.0]),
    ("invalid", ["user", "memory"], [1.0, 0.5]),
])
def test_offline_search_ranks_cached_hits_before_applying_limit(provider_factory, limit, sources, scores):
    provider = provider_factory({"context_graph": "team"})
    provider._offline = True
    provider._cache = {"memory": [None, {"content": "tea"}, {"content": "other"}], "user": [{"content": "tea leaves"}]}
    provider_factory.get.reset_mock()
    provider_factory.post.reset_mock()
    result = tool(provider, "memory_search", {"query": "tea leaves", "limit": limit})
    assert result["offline"] is True
    assert result["count"] == len(sources)
    assert [hit["source"] for hit in result["hits"]] == sources
    assert [hit["score"] for hit in result["hits"]] == scores
    provider_factory.post.assert_not_called()


def test_offline_search_ignores_malformed_cache_entries(provider_factory):
    provider = provider_factory()
    provider._offline = True
    provider._cache = {"user": "bad cache", "memory": [None, {"content": "tea"}, {"content": "other"}]}
    result = tool(provider, "memory_search", {"query": "tea"})
    assert result["count"] == 1 and result["hits"][0]["source"] == "memory"


@pytest.mark.parametrize("offline", [False, True])
def test_search_with_no_usable_terms_returns_no_hits(provider_factory, offline):
    provider = provider_factory()
    provider._offline = offline
    provider._cache = {"memory": [{"content": "tea"}]}
    provider_factory.get.reset_mock()
    provider_factory.post.reset_mock()
    result = tool(provider, "memory_search", {"query": "a b"})
    assert result["count"] == 0 and result["hits"] == []
    if not offline:
        assert result == {"query": "a b", "count": 0, "scope": None, "hits": []}
    provider_factory.get.assert_not_called()
    provider_factory.post.assert_not_called()


@pytest.mark.parametrize("args,error", [
    ({"query": "a"}, "at least 2"),
    ({"query": "tea", "context_graph": "team"}, "not a supported parameter"),
])
def test_search_rejects_invalid_arguments_without_querying(provider_factory, args, error):
    provider = provider_factory()
    provider_factory.get.reset_mock()
    provider_factory.post.reset_mock()
    assert error in tool(provider, "memory_search", args)["error"]
    provider_factory.post.assert_not_called()


def test_search_without_a_client_falls_back_to_cached_hits(provider_factory):
    provider = provider_factory()
    provider._client = None
    provider._cache = {"memory": [{"content": "tea"}]}
    result = tool(provider, "memory_search", {"query": "tea"})
    assert result["offline"] is True and result["count"] == 1
    assert result["hits"][0]["source"] == "memory"


def test_context_graph_list_filters_caller_scope_but_preserves_legacy_rows(provider_factory):
    provider = provider_factory()
    rows = [None, {"id": "system", "isSystem": True}, {"id": "mine", "callerInvolved": True},
            {"id": "foreign", "callerInvolved": False}, {"id": "owner", "role": " OWNER "}, {"id": "legacy"}]
    provider_factory.get.return_value = {"contextGraphs": rows, "daemonMeta": 7}
    mine = tool(provider, "dkg_list_context_graphs", {})
    assert mine == {"contextGraphs": [rows[2], rows[4], rows[5]], "daemonMeta": 7, "count": 3, "scope": "mine"}
    assert tool(provider, "dkg_list_context_graphs", {"scope": "all"})["contextGraphs"] == rows
    assert "scope must be" in tool(provider, "dkg_list_context_graphs", {"scope": "invalid"})["error"]
    provider_factory.get.return_value = {"contextGraphs": "malformed"}
    assert tool(provider, "dkg_list_context_graphs", {})["contextGraphs"] == []
    provider_factory.get.return_value = []
    assert tool(provider, "dkg_list_context_graphs", {}) == {"contextGraphs": [], "scope": "mine", "count": 0}


@pytest.mark.parametrize("addrs,chosen", [
    ([], None),
    (["/ip4/127.0.0.1/tcp/1", "/ip4/10.0.0.2/tcp/2", "/dns4/node.example/tcp/3", "/ip4/8.8.8.8/tcp/4"], "/ip4/8.8.8.8/tcp/4"),
    (["/ip4/8.8.8.8/tcp/4", "/p2p/relay/p2p-circuit/p2p/local"], "/p2p/relay/p2p-circuit/p2p/local"),
    (["/ip4/172.16.0.1/tcp/1", "/ip4/172.32.0.1/tcp/2"], "/ip4/172.32.0.1/tcp/2"),
    (["/ip4/192.168.1.1/tcp/1", "/ip4/169.254.1.1/tcp/2", "/dns4/node.example/tcp/3"], "/dns4/node.example/tcp/3"),
])
def test_invites_prefer_relay_then_public_addresses(provider_factory, addrs, chosen):
    provider = provider_factory()
    provider_factory.get.return_value = {"multiaddrs": [None, *addrs]}
    provider_factory.post.return_value = {"success": True}
    result = tool(provider, "dkg_context_graph_invite", {"context_graph_id": "team", "peer_id": "peer"})
    assert result == {"success": True, "peerId": "peer", "curatorMultiaddr": chosen, "inviteCode": "team" + ("\n" + chosen if chosen else "")}
    provider_factory.post.assert_called_with("/api/context-graph/invite", {"contextGraphId": "team", "peerId": "peer"})


def test_invite_hands_on_what_the_node_says_about_its_list(provider_factory, plugin_module):
    provider = provider_factory()
    provider_factory.get.return_value = None
    answer = {"invited": "peer", "contextGraphId": "team", "nodeListed": False, "hint": "Send its user the invite code."}
    provider_factory.post.return_value = answer
    assert tool(provider, "dkg_context_graph_invite", {"context_graph_id": "team", "peer_id": "peer"}) == {
        **answer, "peerId": "peer", "curatorMultiaddr": None, "inviteCode": "team"}
    assert "nodeListed false" in plugin_module.DKG_CONTEXT_GRAPH_INVITE_SCHEMA["description"]


@pytest.mark.parametrize("status", [None, RuntimeError("offline")])
def test_invite_survives_unavailable_node_status(provider_factory, status):
    provider = provider_factory()
    provider_factory.get.side_effect = status if isinstance(status, Exception) else None
    provider_factory.get.return_value = status
    provider_factory.post.return_value = "invited"
    assert tool(provider, "dkg_context_graph_invite", {"context_graph_id": "team", "peer_id": "peer"}) == {
        "result": "invited", "peerId": "peer", "curatorMultiaddr": None, "inviteCode": "team"}


def test_query_binding_envelopes_and_non_object_responses(plugin_module):
    binding = {"text": {"value": "tea"}}
    assert plugin_module._extract_query_bindings({"result": {"bindings": [binding, None]}}) == [binding]
    assert plugin_module._extract_query_bindings(None) == []


def test_find_agents_omits_explicit_null_filters(provider_factory):
    provider = provider_factory()
    provider_factory.get.reset_mock()
    provider.handle_tool_call("dkg_find_agents", {"framework": None})
    provider_factory.get.assert_called_once_with("/api/agents")


@pytest.mark.parametrize("question,words", EXAMPLES)
def test_memory_words_follow_the_shared_table(provider_factory, plugin_module, question, words):
    rule = importlib.import_module(plugin_module.__name__ + ".memory_words")
    assert rule.memory_search_words(question) == words
    provider = provider_factory()
    provider_factory.post.reset_mock()
    provider_factory.post.return_value = {"bindings": []}
    tool(provider, "memory_search", {"query": question})
    if not words:
        provider_factory.post.assert_not_called()
        return
    sparql = provider_factory.post.call_args.args[1]["sparql"]
    for word in words:
        literal = word.replace("\\", "\\\\").replace('"', '\\"')
        assert f'CONTAINS(LCASE(STR(?text)), "{literal}")' in sparql
    assert sparql.count("CONTAINS(") == len(words)


def test_search_ranks_a_fact_first_although_thirty_weaker_rows_come_before_it(provider_factory):
    provider = provider_factory()
    rows = [{"uri": f"urn:other:{i}", "text": f"Where the paint order {i} went is not recorded."} for i in range(30)]
    rows.append({"uri": "urn:fact", "text": "The harbourlantern is kept where the north quay ends."})
    provider_factory.post.side_effect = lambda path, payload: {
        "bindings": rows[: int(re.search(r"LIMIT (\d+)", payload["sparql"]).group(1))]
    }
    hits = tool(provider, "memory_search", {"query": "Where is the harbourlantern?", "limit": 5})["hits"]
    assert len(hits) == 5
    assert "north quay" in hits[0]["snippet"] and hits[0]["score"] == 1.0


def test_offline_search_takes_punctuation_off_the_words(provider_factory):
    provider = provider_factory()
    provider._offline = True
    provider._cache = {"memory": [{"content": "harbourlantern is kept at the north quay"}]}
    result = tool(provider, "memory_search", {"query": "Where is (harbourlantern)?"})
    assert result["count"] == 1


def rules(plugin_module):
    return importlib.import_module(plugin_module.__name__ + ".memory_words")


@pytest.mark.parametrize("case", RANKING["order"], ids=lambda case: case["name"])
def test_memory_order_follows_the_shared_table(plugin_module, case):
    rows = [(text, trust) for text, trust, *copies in case["rows"] for _ in range(copies[0] if copies else 1)]
    rank = rules(plugin_module).memory_row_ranker(case["words"], [text for text, _ in rows])
    ordered = sorted(rows, key=lambda row: rank(*row), reverse=True)
    assert list(dict.fromkeys(text for text, _ in ordered)) == case["order"]


@pytest.mark.parametrize("case", RANKING["unseen"], ids=lambda case: case["name"])
def test_memory_second_round_words_follow_the_shared_table(plugin_module, case):
    layers = [[text for text, copies in layer for _ in range(copies)] for layer in case["layers"]]
    assert rules(plugin_module).unseen_memory_words(case["words"], layers) == case["ask"]


def earlier(count):
    return [text for i in range(count) for text in (f"What do you know about topic{i}?", f"Nothing is stored on topic{i} yet.")]


def search_drafts(provider_factory, texts, fails=lambda sparql: False):
    """Drafts answer like a store: the rows with any of the words, up to the limit, in the order given."""
    provider = provider_factory()
    provider_factory.get.return_value = {"agentAddress": "0x" + "1" * 40}

    def query(path, payload):
        sparql = payload["sparql"]
        if fails(sparql):
            return {"success": False, "error": "no answer"}
        words = re.findall(r'CONTAINS\(LCASE\(STR\(\?text\)\), "([^"]*)"\)', sparql)
        rows = [text for text in texts if any(word in text.lower() for word in words)] if payload["view"] == "working-memory" else []
        limit = int(re.search(r"LIMIT (\d+)", sparql).group(1))
        return {"bindings": [{"uri": f"urn:{text}", "text": text} for text in rows[:limit]]}

    provider_factory.post.reset_mock()
    provider_factory.post.side_effect = query
    return tool(provider, "memory_search", {"query": QUESTION, "limit": 10})["hits"]


def test_search_puts_a_fact_before_thirty_earlier_questions(provider_factory):
    hits = search_drafts(provider_factory, [*earlier(30), FACT])
    assert hits[0]["snippet"] == FACT and hits[0]["score"] == 0.1667
    assert provider_factory.post.call_count == 3


def test_search_finds_a_fact_by_its_name_among_20000_everyday_rows(provider_factory):
    hits = search_drafts(provider_factory, [*earlier(10_000), FACT])
    assert hits[0]["snippet"] == FACT
    assert provider_factory.post.call_count == 4
    again = provider_factory.post.call_args.args[1]["sparql"]
    assert again.endswith("LIMIT 50") and again.count("CONTAINS(") == 1


def test_search_asks_nothing_twice_when_no_layer_was_full(provider_factory):
    search_drafts(provider_factory, earlier(30))
    assert provider_factory.post.call_count == 3


def test_search_keeps_the_first_rows_when_the_second_round_fails(provider_factory):
    hits = search_drafts(provider_factory, [*earlier(250), FACT], lambda sparql: sparql.endswith("LIMIT 50"))
    assert len(hits) == 10
    assert provider_factory.post.call_count == 4


def test_offline_search_puts_the_rare_word_first(provider_factory):
    provider = provider_factory()
    provider._offline = True
    questions = [{"content": f"What do you know about topic{i}?"} for i in range(30)]
    provider._cache = {"memory": [*questions, {"content": FACT}]}
    assert tool(provider, "memory_search", {"query": QUESTION, "limit": 5})["hits"][0]["snippet"] == FACT
