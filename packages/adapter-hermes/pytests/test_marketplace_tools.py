"""Unit tests for the marketplace tools: their schemas, the requests they make of
the node's agent routes through ``DKGClient.marketplace_agent``, and the node's
answers and refusals passed through as the node says them."""

from __future__ import annotations

import json

import pytest

SERVICE = "0x" + "0a" * 32
QUOTE_ID = "ab" * 32
NAMES = ["dkg_marketplace_services", "dkg_marketplace_buy", "dkg_marketplace_call", "dkg_marketplace_budget"]


class _FakeClient:
    """Answers each marketplace request with the next answer given, and records it."""

    def __init__(self, *answers):
        self.calls = []
        self.answers = list(answers)

    def marketplace_agent(self, method, route, data=None):
        self.calls.append((method, route, data))
        return self.answers.pop(0) if self.answers else {}


@pytest.fixture
def provider(plugin_module):
    p = plugin_module.DKGMemoryProvider()
    p._offline = False
    p._client = _FakeClient()
    p._config = {}
    return p


def test_the_tools_are_offered_and_say_how_to_buy(provider):
    schemas = {s["name"]: s for s in provider.get_tool_schemas()}
    for name in NAMES:
        assert name in schemas
    buy = schemas["dkg_marketplace_buy"]
    assert buy["parameters"]["required"] == ["service", "value_trac"]
    assert buy["parameters"]["properties"]["epoch"]["type"] == "string"
    assert "the node returns a quote and pays nothing" in buy["description"]
    assert "not refunded" in buy["description"]
    assert "Never set user_asked_for_running_epoch" in buy["description"]
    assert "you never handle one" in schemas["dkg_marketplace_call"]["description"]


def test_services_and_budget_read_the_node(provider):
    provider._client = _FakeClient({"epoch": 7, "services": []}, {"epoch": 7, "subscriptions": []}, {"epoch": 7, "services": []})
    assert json.loads(provider.handle_tool_call("dkg_marketplace_services", {"match": " a b "})) == {"epoch": 7, "services": []}
    assert json.loads(provider.handle_tool_call("dkg_marketplace_budget", {})) == {"epoch": 7, "subscriptions": []}
    provider.handle_tool_call("dkg_marketplace_services", {})
    assert provider._client.calls == [("GET", "/services?match=a%20b", None), ("GET", "", None), ("GET", "/services", None)]


def test_buy_quotes_without_a_quote_id_and_pays_only_with_one(provider):
    provider._client = _FakeClient({"quoteId": QUOTE_ID, "notice": "Not refunded."}, {"repeated": False, "txHash": "0xfeed"})
    quoted = json.loads(provider.handle_tool_call("dkg_marketplace_buy", {"service": SERVICE, "value_trac": 5}))
    assert provider._client.calls[0] == (
        "POST", "/purchases/preview",
        {"service": SERVICE, "valueTrac": "5", "epoch": "next", "userAskedForRunningEpoch": False},
    )
    assert quoted["notice"] == "Not refunded."
    assert quoted["next_step"].startswith("Nothing is paid yet. Show the user the notice and ask for a yes")
    assert f'quote_id "{QUOTE_ID}"' in quoted["next_step"]

    bought = json.loads(provider.handle_tool_call("dkg_marketplace_buy", {
        "service": SERVICE, "value_trac": "5", "epoch": "current", "user_asked_for_running_epoch": True, "quote_id": QUOTE_ID,
    }))
    assert provider._client.calls[1] == (
        "POST", "/purchases",
        {"service": SERVICE, "valueTrac": "5", "epoch": "current", "userAskedForRunningEpoch": True, "quoteId": QUOTE_ID},
    )
    assert bought == {"repeated": False, "txHash": "0xfeed"}
    for args in ({"service": SERVICE}, {"service": SERVICE, "value_trac": True}, {"value_trac": "1"}):
        assert "service and value_trac are required" in provider.handle_tool_call("dkg_marketplace_buy", args)
    assert len(provider._client.calls) == 2


def test_the_running_epoch_is_never_claimed_and_the_cap_refusal_passes_through(provider):
    provider._client = _FakeClient(
        {"quoteId": QUOTE_ID, "epoch": 7, "running": True, "refusal": {"code": "RunningEpochNotAsked", "detail": "epoch 7 is running now; buy the next epoch (8)"}},
        {"success": False, "status": 400, "code": "RunningEpochNotAsked", "error": "epoch 7 is running now; buy the next epoch (8)"},
        {"success": False, "status": 403, "code": "AgentSpendCapReached", "error": "agents may spend 15.0 TRAC on epoch 8; buy at most 5.0 TRAC"},
    )
    quoted = json.loads(provider.handle_tool_call("dkg_marketplace_buy", {"service": SERVICE, "value_trac": "5", "epoch": "current"}))
    assert provider._client.calls[0][2]["userAskedForRunningEpoch"] is False
    assert quoted["next_step"] == "The node would refuse this purchase now: RunningEpochNotAsked: epoch 7 is running now; buy the next epoch (8)"
    # Only a true boolean says the user asked; "yes" does not.
    running = {"service": SERVICE, "value_trac": "5", "epoch": "current", "quote_id": QUOTE_ID, "user_asked_for_running_epoch": "yes"}
    assert json.loads(provider.handle_tool_call("dkg_marketplace_buy", running)) == {
        "error": "RunningEpochNotAsked: epoch 7 is running now; buy the next epoch (8)",
    }
    assert provider._client.calls[1][2]["userAskedForRunningEpoch"] is False
    over = {"service": SERVICE, "value_trac": "10", "quote_id": QUOTE_ID}
    assert json.loads(provider.handle_tool_call("dkg_marketplace_buy", over)) == {
        "error": "AgentSpendCapReached: agents may spend 15.0 TRAC on epoch 8; buy at most 5.0 TRAC",
    }


def test_a_quote_the_node_would_refuse_says_so(provider):
    provider._client = _FakeClient({"quoteId": QUOTE_ID, "refusal": {"code": "AgentBuyingOff", "detail": "buying is off"}})
    quoted = json.loads(provider.handle_tool_call("dkg_marketplace_buy", {"service": SERVICE, "value_trac": "5"}))
    assert quoted["next_step"] == "The node would refuse this purchase now: AgentBuyingOff: buying is off"


def test_refusals_pass_through_as_the_node_says_them(provider):
    provider._client = _FakeClient(
        {"success": False, "status": 403, "code": "AgentBuyingOff", "error": "buying by agents is off on this node"},
        {"success": False, "status": 409, "code": "QuoteChanged", "error": "the quote changed", "quote": {"quoteId": "cd" * 32}},
        {"success": False, "status": 402, "error": {"code": "no_subscription", "message": "no subscription funds this service in this epoch"}},
        {"success": False, "status": 502, "error": {"code": "seller_refused", "message": "the seller refused the call: Busy"}},
        {"success": False, "error": "connection refused"},
        {"success": False, "status": 500},
    )
    order = {"service": SERVICE, "value_trac": "5", "quote_id": QUOTE_ID}
    assert json.loads(provider.handle_tool_call("dkg_marketplace_buy", order)) == {"error": "AgentBuyingOff: buying by agents is off on this node"}
    changed = json.loads(provider.handle_tool_call("dkg_marketplace_buy", order))["error"]
    assert changed.startswith("QuoteChanged: the quote changed\nThe quote as it stands now: ")
    assert "cd" * 32 in changed
    call = {"service": SERVICE, "prompt": "synthetic question"}
    assert json.loads(provider.handle_tool_call("dkg_marketplace_call", call))["error"].startswith(
        "no_subscription: no subscription funds this service in this epoch. No budget funds this service in the running epoch; buy it first")
    assert json.loads(provider.handle_tool_call("dkg_marketplace_call", call)) == {"error": "seller_refused: the seller refused the call: Busy"}
    assert json.loads(provider.handle_tool_call("dkg_marketplace_budget", {})) == {"error": "connection refused"}
    assert json.loads(provider.handle_tool_call("dkg_marketplace_budget", {})) == {"error": "the node answered 500"}


def test_call_sends_the_conversation_and_returns_the_answer(provider):
    provider._client = _FakeClient({
        "choices": [{"message": {"role": "assistant", "content": "A synthetic answer."}}],
        "usage": {"total_tokens": 42},
        "marketplace": {"units": 42, "budgetLeftTrac": "4.9"},
    }, {"choices": [{"message": {"role": "assistant", "content": None, "tool_calls": [{"id": "t1"}]}}]})
    answer = json.loads(provider.handle_tool_call("dkg_marketplace_call", {
        "service": "urn:test:model:sample", "system": "be brief",
        "messages": [{"role": "user", "content": "first"}, {"role": 1}], "prompt": "second", "max_tokens": 32,
    }))
    assert provider._client.calls[0] == ("POST", "/chat", {
        "model": "urn:test:model:sample", "max_tokens": 32,
        "messages": [{"role": "system", "content": "be brief"}, {"role": "user", "content": "first"}, {"role": "user", "content": "second"}],
    })
    assert answer == {"answer": "A synthetic answer.", "usage": {"total_tokens": 42}, "marketplace": {"units": 42, "budgetLeftTrac": "4.9"}}
    with_tools = json.loads(provider.handle_tool_call("dkg_marketplace_call", {"service": SERVICE, "prompt": "q", "max_tokens": True}))
    assert with_tools["tool_calls"] == [{"id": "t1"}]
    assert "max_tokens" not in provider._client.calls[1][2]
    assert "a prompt, or messages with a user message" in provider.handle_tool_call("dkg_marketplace_call", {"service": SERVICE, "system": "x"})
    assert "service is required" in provider.handle_tool_call("dkg_marketplace_call", {})
    assert len(provider._client.calls) == 2


def test_the_tools_say_when_the_node_is_offline(provider):
    provider._offline = True
    for name in NAMES:
        assert "offline" in provider.handle_tool_call(name, {"service": SERVICE, "value_trac": "1", "prompt": "q"})
    assert provider._client.calls == []


class _Response:
    def __init__(self, status, body):
        self.status_code = status
        self.ok = 200 <= status < 300
        self._body = body
        self.text = body if isinstance(body, str) else json.dumps(body)

    def json(self):
        if isinstance(self._body, str):
            raise ValueError("not JSON")
        return self._body


class _Session:
    def __init__(self, *responses):
        self.requests = []
        self.responses = list(responses)

    def _answer(self):
        answer = self.responses.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer

    def get(self, url, timeout=None):
        self.requests.append(("GET", url, None, timeout))
        return self._answer()

    def post(self, url, data=None, timeout=None):
        self.requests.append(("POST", url, data, timeout))
        return self._answer()


def test_the_client_returns_the_answer_or_the_refusal_with_its_status(client_module, hermes_host):
    client = client_module.DKGClient(base_url="http://127.0.0.1:9200", timeout=7, long_mutation_timeout=99)
    client._token = "test-secret"
    client._session = _Session(
        _Response(200, {"epoch": 7}),
        _Response(403, {"error": "buying by agents is off on this node", "code": "AgentBuyingOff"}),
        _Response(500, "not json"),
        _Response(200, ["a list"]),
        RuntimeError("cannot reach it with test-secret"),
    )
    assert client.marketplace_agent("GET", "/services") == {"epoch": 7}
    assert client.marketplace_agent("POST", "/purchases", {"quoteId": QUOTE_ID}) == {
        "error": "buying by agents is off on this node", "code": "AgentBuyingOff", "success": False, "status": 403,
    }
    assert client.marketplace_agent("GET", "") == {"error": "not json", "success": False, "status": 500}
    assert client.marketplace_agent("GET", "") == {"result": ["a list"]}
    unreachable = client.marketplace_agent("POST", "/chat", {})
    assert unreachable["success"] is False
    assert "test-secret" not in unreachable["error"]
    requests = client._session.requests
    assert requests[0] == ("GET", "http://127.0.0.1:9200/api/marketplace/agent/services", None, 7)
    assert requests[1] == ("POST", "http://127.0.0.1:9200/api/marketplace/agent/purchases", json.dumps({"quoteId": QUOTE_ID}), (7, 99))
