"""Public adapter scope validation and project-only recall fan-out."""
import json
import pytest


def tool(provider, name, args):
    return json.loads(provider.handle_tool_call(name, args))


@pytest.mark.parametrize("view", ["working-memory", "shared-working-memory", "verifiable-memory"])
def test_view_subgraph_forwarding(provider_factory, view):
    provider = provider_factory()
    provider_factory.get.return_value = {"agentAddress": "0x" + "1" * 40}
    args = {"sparql": "ASK {}", "context_graph_id": "team", "view": view, "sub_graph_name": "code"}
    if view == "working-memory":
        args["assertion_name"] = "one"
    if view == "verifiable-memory":
        args["verified_graph"] = "urn:exact"
    assert "error" not in tool(provider, "dkg_query", args)
    payload = provider_factory.post.call_args.args[1]
    assert payload["subGraphName"] == "code" and payload["view"] == view
    if view == "working-memory":
        assert payload["assertionName"] == "one" and payload["agentAddress"] == "0x" + "1" * 40
    if view == "verifiable-memory":
        assert payload["verifiedGraph"] == "urn:exact"


@pytest.mark.parametrize("scope", ["", " ", "code/child", "_private", "assertion", "bad\\name", None])
def test_invalid_scope_never_queries(provider_factory, scope):
    provider = provider_factory({"context_graph": "team"})
    provider_factory.post.reset_mock()
    assert "error" in tool(provider, "dkg_query", {"sparql": "ASK {}", "sub_graph_name": scope})
    assert "error" in tool(provider, "memory_search", {"query": "tea leaves", "sub_graph_name": scope})
    provider_factory.post.assert_not_called()


# The daemon reads every graph for 'all', and the client sends no graph for an empty normalized id.
@pytest.mark.parametrize("context_graph_id", ["all", "did:dkg:context-graph:", " did:dkg:context-graph:  ", "did:dkg:context-graph:all"])
@pytest.mark.parametrize("view", [None, "shared-working-memory"])
def test_subgraph_query_refuses_unscoped_context_graph(provider_factory, context_graph_id, view):
    provider = provider_factory({"context_graph": "team"})
    provider_factory.post.reset_mock()
    args = {"sparql": "ASK {}", "context_graph_id": context_graph_id, "sub_graph_name": "code"}
    if view:
        args["view"] = view
    assert "error" in tool(provider, "dkg_query", args)
    provider_factory.post.assert_not_called()


# An empty configured graph falls back to agent-context, which is concrete.
@pytest.mark.parametrize("default_graph", ["  ", "all", "did:dkg:context-graph:"])
@pytest.mark.parametrize("context_graph_id", [None, "", "  "])
def test_subgraph_query_refuses_unscoped_default_graph(provider_factory, default_graph, context_graph_id):
    provider = provider_factory({"context_graph": default_graph})
    provider_factory.post.reset_mock()
    args = {"sparql": "ASK {}", "sub_graph_name": "code"}
    if context_graph_id is not None:
        args["context_graph_id"] = context_graph_id
    assert "concrete context graph" in tool(provider, "dkg_query", args)["error"]
    provider_factory.post.assert_not_called()


def test_subgraph_query_keeps_scope_for_full_uri(provider_factory):
    provider = provider_factory()
    provider_factory.post.reset_mock()
    assert "error" not in tool(provider, "dkg_query", {"sparql": "ASK {}", "context_graph_id": "did:dkg:context-graph:team", "sub_graph_name": "code"})
    payload = provider_factory.post.call_args.args[1]
    assert payload["contextGraphId"] == "team" and payload["subGraphName"] == "code"


def test_project_recall_keeps_agent_context_unscoped(provider_factory):
    provider = provider_factory({"context_graph": "team"})
    provider_factory.get.return_value = {"agentAddress": "0x" + "1" * 40}
    provider_factory.post.return_value = {"bindings": []}
    provider_factory.post.reset_mock()
    assert "error" not in tool(provider, "memory_search", {"query": "tea leaves", "sub_graph_name": "code"})
    assert provider_factory.post.call_count == 6
    for call in provider_factory.post.call_args_list:
        payload = call.args[1]
        assert payload.get("subGraphName") == ("code" if payload["contextGraphId"] == "team" else None)


@pytest.mark.parametrize("offline", [False, True])
def test_failed_scoped_search_cannot_use_unscoped_cache(provider_factory, offline):
    provider = provider_factory({"context_graph": "team"})
    provider._offline = offline
    provider._cache = {"memory": [{"content": "tea leaves outside this subgraph"}]}
    provider_factory.post.return_value = {"success": False}
    assert "error" in tool(provider, "memory_search", {"query": "tea leaves", "sub_graph_name": "code"})


def test_refused_scoped_search_gives_the_reason_of_the_node(provider_factory):
    provider = provider_factory({"context_graph": "team"})
    provider_factory.get.return_value = {"agentAddress": "0x" + "1" * 40}
    provider_factory.post.side_effect = lambda path, payload: {
        "success": False,
        "error": "no read access to this graph" if payload["contextGraphId"] == "team" else "the store is busy",
    }
    response = tool(provider, "memory_search", {"query": "tea leaves", "sub_graph_name": "code"})
    assert response["error"] == (
        "All memory query layers failed; project subgraph recall is unavailable. "
        "project-wm: no read access to this graph")


def test_assertion_selector_requires_working_memory(provider_factory):
    provider = provider_factory()
    provider_factory.post.reset_mock()
    assert "error" in tool(provider, "dkg_query", {"sparql": "ASK {}", "assertion_name": "one", "view": "verifiable-memory", "context_graph_id": "team"})
    provider_factory.post.assert_not_called()


@pytest.mark.parametrize("project", [None, "", "  ", "all", "did:dkg:context-graph:", "did:dkg:context-graph:all", "agent-context", "did:dkg:context-graph:agent-context"])
def test_scoped_recall_requires_distinct_project(provider_factory, project):
    provider = provider_factory({"context_graph": project} if project is not None else {})
    provider_factory.get.return_value = {"agentAddress": "0x" + "1" * 40}
    provider_factory.post.reset_mock()
    response = tool(provider, "memory_search", {"query": "tea leaves", "sub_graph_name": "code"})
    assert "project context graph" in response["error"]
    provider_factory.post.assert_not_called()


@pytest.mark.parametrize("context_graph_id", ["all", "did:dkg:context-graph:", "did:dkg:context-graph:agent-context"])
def test_scoped_recall_refuses_unscoped_explicit_project(provider_factory, context_graph_id):
    provider = provider_factory({"context_graph": "team"})
    provider_factory.get.return_value = {"agentAddress": "0x" + "1" * 40}
    provider_factory.post.reset_mock()
    response = tool(provider, "memory_search", {"query": "tea leaves", "sub_graph_name": "code", "context_graph_id": context_graph_id})
    assert "project context graph" in response["error"]
    provider_factory.post.assert_not_called()
