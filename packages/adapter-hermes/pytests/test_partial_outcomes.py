"""Operations the daemon completes only in part: the tools say what is done, what is
missing and what not to repeat. The answers are the daemon's
(tests/fixtures/partial-outcomes.json, which the MCP and OpenClaw adapters' tests use
too), sent over HTTP so that the client reads them as it reads a daemon.
"""

import importlib
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

OUTCOMES = json.loads(
    (Path(__file__).resolve().parents[3] / "tests" / "fixtures" / "partial-outcomes.json").read_text(encoding="utf-8"))

CREATE = "/api/knowledge-assets"
PUBLISH = "/api/knowledge-assets/notes/vm/publish"
REGISTER = "/api/context-graph/register"
SCOPE = {"context_graph_id": "team", "name": "notes"}
ONE_SHOT = {**SCOPE, "quads": [{"subject": "urn:s", "predicate": "urn:p", "object": "v"}], "also_share_swm": True}


@pytest.fixture
def daemon():
    """Answers each POST path with what the test put there; ``posts`` lists the requests."""

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            posts.append(self.path)
            status, body = answers.get(self.path, (500, {"error": f"unexpected request to {self.path}"}))
            payload = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args):
            pass

    answers, posts = {}, []
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    worker = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    worker.start()
    server.answers, server.posts = answers, posts
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        worker.join(timeout=2)


@pytest.fixture
def call(plugin_module, hermes_host, daemon, monkeypatch):
    provider = plugin_module.DKGMemoryProvider()
    provider._offline = False
    client = importlib.import_module(plugin_module.__name__ + ".client")
    provider._client = client.DKGClient(f"http://127.0.0.1:{daemon.server_port}")
    monkeypatch.setattr(provider, "_direct_publish_allowed", lambda: True)
    return lambda tool, args: json.loads(provider.handle_tool_call(tool, args))


@pytest.mark.parametrize("outcome", OUTCOMES["oneShotShare"], ids=lambda outcome: outcome["case"])
def test_one_shot_create_with_an_unfinished_share(call, daemon, outcome):
    answer = outcome["answer"]
    daemon.answers[CREATE] = (outcome["httpStatus"], answer)
    result = call("dkg_knowledge_asset_create", ONE_SHOT)
    if outcome["running"]:
        assert result == {
            "created": True, "name": "notes", "assertionUri": answer["assertionUri"], "status": "wm-sealed",
            "sealed": True, "publishReady": False, "shareRunning": True, "recoveryJobId": answer["recoveryJobId"],
            "recoveryStatusUrl": answer["recoveryStatusUrl"], "warning": outcome["reply"],
        }
    else:
        assert result["error"] == outcome["reply"]
    assert daemon.posts == [CREATE]


@pytest.mark.parametrize("key", ["oneShotShareCompleted", "oneShotShareInspectionRequired"])
def test_a_207_with_a_recovery_state_names_the_job_and_what_is_known(call, daemon, key):
    outcome = OUTCOMES[key]
    daemon.answers[CREATE] = (outcome["httpStatus"], outcome["answer"])
    assert call("dkg_knowledge_asset_create", ONE_SHOT)["error"] == outcome["reply"]


def test_a_create_that_did_nothing_is_still_a_failure(call, daemon):
    daemon.answers[CREATE] = (503, {"code": "STORE_BUSY", "error": "The store is busy", "retryable": True})
    result = call("dkg_knowledge_asset_create", ONE_SHOT)
    assert result["success"] is False and result["error"] == "The store is busy"


def test_a_failed_share_is_still_an_error(call, daemon):
    daemon.answers[CREATE] = (207, {"created": True, "status": "wm-sealed", "sealed": True, "publishReady": False,
                                    "errors": [{"phase": "swm-share", "error": "write rejected"}]})
    result = call("dkg_knowledge_asset_create", ONE_SHOT)
    assert "share FAILED: write rejected" in result["error"]


def test_publish_with_a_pending_catalog_entry_is_published(call, daemon):
    pending = OUTCOMES["publishCatalogPending"]
    daemon.answers[PUBLISH] = (pending["httpStatus"], pending["answer"])
    published = {key: value for key, value in pending["answer"].items() if key != "error"}
    assert len(published) == len(pending["answer"]) - 1
    assert call("dkg_knowledge_asset_publish", SCOPE) == {**published, "partial": True, "warning": pending["warning"]}


@pytest.mark.parametrize("graph", ["team", "already registered", "already exists"])
def test_a_name_that_is_taken_stops_the_publish(call, daemon, graph):
    # The code decides, whatever the text says.
    reason = (f'Context graph "{graph}" was not registered and nothing was sent: its name is on chain as 7, and its id '
              "or metadata names another curator. Create the graph under another id.")
    daemon.answers[REGISTER] = (403, {"error": reason, "code": "CONTEXT_GRAPH_NAME_TAKEN"})
    daemon.answers[PUBLISH] = (200, {"status": "confirmed"})
    result = call("dkg_knowledge_asset_publish", {**SCOPE, "register_if_needed": True})
    assert result["success"] is False and result["error"] == reason
    assert daemon.posts == [REGISTER]


def test_a_graph_that_is_registered_already_is_published_to(call, daemon):
    daemon.answers[REGISTER] = (409, {"error": 'Context graph "team" is already registered on-chain (7)'})
    daemon.answers[PUBLISH] = (200, {"status": "confirmed"})
    result = call("dkg_knowledge_asset_publish", {**SCOPE, "register_if_needed": True})
    assert result == {"status": "confirmed", "registration": {"alreadyRegistered": True}}
    assert daemon.posts == [REGISTER, PUBLISH]
