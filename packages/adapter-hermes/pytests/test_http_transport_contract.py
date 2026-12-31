"""Exercise requests itself against a loopback HTTP server, without a DKG daemon."""

import json
import socket
import threading
from collections import deque
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest
import requests


@pytest.fixture
def daemon():
    responses = deque()
    received = []

    class Handler(BaseHTTPRequestHandler):
        def respond(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            received.append(SimpleNamespace(method=self.command, path=self.path,
                                            headers=self.headers, body=body))
            status, content_type, payload, extra = responses.popleft() if responses else (
                500, "text/plain", b"Unexpected extra request", {})
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            for name, value in extra.items():
                self.send_header(name, value)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        do_GET = respond
        do_POST = respond

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    worker = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    worker.start()

    def reply(body, status=200, content_type="application/json", headers=None):
        payload = json.dumps(body).encode() if content_type == "application/json" else body.encode()
        responses.append((status, content_type, payload, headers or {}))

    try:
        yield SimpleNamespace(url=f"http://127.0.0.1:{server.server_port}", requests=received, reply=reply)
    finally:
        server.shutdown()
        server.server_close()
        worker.join(timeout=2)
        assert not worker.is_alive(), "test HTTP server failed to stop"


@pytest.fixture
def client(client_module, daemon, tmp_path, monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("no_proxy", "127.0.0.1")
    monkeypatch.delenv("DKG_API_TOKEN", raising=False)
    monkeypatch.delenv("DKG_AUTH_TOKEN", raising=False)
    home = tmp_path / "home"
    home.mkdir()
    (home / "auth.token").write_text("# generated fixture\n\n fixture-token \nignored-second-line\n")
    value = client_module.DKGClient(base_url=daemon.url + "/", dkg_home=str(home),
                                    import_roots=[str(tmp_path)], timeout=2)
    # Loopback tests must not inherit a developer's HTTP proxy settings.
    value._get_session().trust_env = False
    try:
        yield value
    finally:
        value.close()


def test_authenticated_json_query_preserves_scope_and_explicit_zero_trust(client, daemon):
    daemon.reply({"bindings": [{"label": "café"}]})
    result = client.query('SELECT ?label WHERE { ?s ?p "café" }', " did:dkg:context-graph:team ",
                          view="working-memory", assertion_name="notes", agent_address="peer-1",
                          sub_graph_name="research", verified_graph="urn:verified", min_trust=0)
    assert result == {"bindings": [{"label": "café"}]}
    assert len(daemon.requests) == 1
    request = daemon.requests[0]
    assert (request.method, request.path) == ("POST", "/api/query")
    assert request.headers["Authorization"] == "Bearer fixture-token"
    assert request.headers["Content-Type"] == "application/json"
    assert json.loads(request.body) == {
        "sparql": 'SELECT ?label WHERE { ?s ?p "café" }', "contextGraphId": "team",
        "view": "working-memory", "assertionName": "notes", "agentAddress": "peer-1",
        "subGraphName": "research", "verifiedGraph": "urn:verified", "minTrust": 0,
    }


def test_query_semantics_reaches_the_wire(client, daemon):
    daemon.reply({"result": {"type": "bindings", "bindings": []}, "semantics": "merged"})
    result = client.query("SELECT ?s WHERE { ?s ?p ?o }", "team", view="verifiable-memory", semantics="merged")
    assert result["semantics"] == "merged"
    assert json.loads(daemon.requests[0].body) == {
        "sparql": "SELECT ?s WHERE { ?s ?p ?o }", "contextGraphId": "team",
        "view": "verifiable-memory", "semantics": "merged",
    }


def test_encoded_asset_name_and_publish_options_reach_the_wire(client, daemon):
    daemon.reply({"status": "confirmed", "kaId": "7"})
    result = client.publish_finalized_assertion("notes/one ?#é", "team", sub_graph_name="docs",
                                               options={"publishEpochs": 2, "clearSharedMemoryAfter": False})
    assert result == {"status": "confirmed", "kaId": "7"}
    request, = daemon.requests
    assert request.path == "/api/knowledge-assets/notes%2Fone%20%3F%23%C3%A9/vm/publish"
    assert json.loads(request.body) == {"contextGraphId": "team", "subGraphName": "docs",
                                        "options": {"publishEpochs": 2, "clearSharedMemoryAfter": False}}


@pytest.mark.parametrize("body,content_type,expected", [
    ({"error": "Denied Bearer fixture-token", "code": "DENIED", "retryable": False}, "application/json",
     {"success": False, "error": "Denied Bearer [REDACTED]", "code": "DENIED", "retryable": False}),
    ({"message": "draft already sealed", "code": "SEALED"}, "application/json",
     {"success": False, "message": "draft already sealed", "error": "draft already sealed", "code": "SEALED"}),
    ("proxy rejected fixture-token and Bearer another-secret", "text/plain",
     {"success": False, "error": "proxy rejected [REDACTED] and Bearer [REDACTED]"}),
    (["invalid envelope"], "application/json", {"success": False, "error": '["invalid envelope"]'}),
])
def test_http_rejections_preserve_diagnostics_without_throwing(client, daemon, body, content_type, expected):
    daemon.reply(body, status=409, content_type=content_type)
    assert client.publish_finalized_assertion("notes", "team") == expected
    assert len(daemon.requests) == 1  # A definite rejection is never automatically retried.


@pytest.mark.parametrize("method", ["status", "query"])
def test_invalid_json_success_response_is_a_failure_result(client, daemon, method):
    daemon.reply("not JSON", content_type="text/plain")
    result = client.status() if method == "status" else client.query("ASK {}")
    assert result["success"] is False
    assert result["error"]
    assert "outcomeUnknown" not in result
    assert len(daemon.requests) == 1


@pytest.mark.parametrize("body,expected", [({"peerId": "peer-1"}, True), ({"ok": True}, True), ({}, False)])
def test_health_uses_the_actual_status_response(client, daemon, body, expected):
    daemon.reply(body)
    assert client.health_check() is expected
    assert [(r.method, r.path) for r in daemon.requests] == [("GET", "/api/status")]


def test_get_http_rejection_is_not_returned_as_a_success_body(client, daemon):
    daemon.reply({"peerId": "should-not-be-used"}, status=503)
    result = client.status()
    assert result["success"] is False
    assert "503" in result["error"]
    assert "peerId" not in result


@pytest.fixture(params=["read", "read with a query", "file import", "write"])
def refused_request(request, client, tmp_path):
    """One request of each kind that decodes the node's refusal, and the fields its HTTP status adds.

    A write has none: its body can carry a ``status`` of its own.
    """
    source = tmp_path / "notes.md"
    source.write_text("# Notes", encoding="utf-8")
    send = {
        "read": lambda: client.list_join_requests("team"),
        "read with a query": lambda: client.assertion_history("notes", "team", agent_address="0xabc"),
        "file import": lambda: client.import_assertion_file("notes", "team", str(source)),
        "write": lambda: client.write_assertion("notes", "team", []),
    }[request.param]
    return send, (lambda number: {} if request.param == "write" else {"status": number})


def test_every_request_reports_the_nodes_own_refusal(refused_request, daemon):
    send, http = refused_request
    daemon.reply({"error": "Only the curator can do this; sent Bearer fixture-token", "code": "NOT_CURATOR",
                  "message": "Refused", "hint": "Ask the curator, not fixture-token"}, status=403)
    assert send() == {
        **http(403), "success": False, "error": "Only the curator can do this; sent Bearer [REDACTED]", "code": "NOT_CURATOR",
        "message": "Refused", "hint": "Ask the curator, not [REDACTED]"}
    assert len(daemon.requests) == 1


@pytest.mark.parametrize("body,header,hint", [
    ({"error": "Too many requests"}, "60", {"retryAfterSeconds": 60}),
    ({"error": "Starting", "retryable": True}, "3", {"retryable": True, "retryAfterSeconds": 3}),
    ({"error": "Starting", "retryAfterSeconds": 9}, "3", {"retryAfterSeconds": 9}),
    ({"error": "Starting"}, "Wed, 21 Oct 2026 07:28:00 GMT", {}),
])
def test_every_request_passes_on_the_nodes_retry_hint(refused_request, daemon, body, header, hint):
    send, http = refused_request
    daemon.reply(body, status=503, headers={"Retry-After": header})
    assert send() == {**http(503), "success": False, "error": body["error"], **hint}


@pytest.mark.parametrize("body,content_type,code", [
    ({}, "application/json", {}), ("", "text/plain", {}),
    ({"code": "CONTEXT_GRAPH_NOT_FOUND"}, "application/json", {"code": "CONTEXT_GRAPH_NOT_FOUND"}),
])
def test_a_refusal_without_a_reason_names_the_http_status_and_no_url(refused_request, daemon, body, content_type, code):
    send, http = refused_request
    daemon.reply(body, status=404, content_type=content_type)
    assert send() == {**http(404), "success": False, "error": "404 Client Error: Not Found", **code}


@pytest.mark.parametrize("refused_request", ["read", "file import"], indirect=True)
def test_a_proxys_page_does_not_become_the_error(refused_request, daemon):
    send, _http = refused_request
    daemon.reply("<html>" + "<p>Bad gateway</p>" * 500 + "</html>", status=502, content_type="text/html")
    assert send() == {"success": False, "status": 502, "error": "502 Server Error: Bad Gateway"}


def test_a_refused_read_never_passes_for_data(client, daemon):
    refusal = {"error": "Still starting", "peerId": "should-not-be-used", "agentAddress": "0xabc", "multiaddrs": None}
    daemon.reply(refusal, status=503)
    assert client.status() == {"success": False, "status": 503, "error": "Still starting"}
    daemon.reply(refusal, status=503)
    daemon.reply(refusal, status=503)
    assert client._resolve_agent_address() is None


def test_a_file_the_node_could_not_extract_reports_the_extraction_error(client, daemon, tmp_path):
    source = tmp_path / "notes.md"
    source.write_text("# Notes", encoding="utf-8")
    extraction = {"status": "failed", "tripleCount": 0, "pipelineUsed": "text/markdown",
                  "error": "A literal is larger than the limit", "code": "LITERAL_TOO_LARGE", "limitBytes": 10}
    daemon.reply({"assertionUri": "urn:notes", "fileHash": "abc", "extraction": extraction}, status=400)
    assert client.import_assertion_file("notes", "team", str(source)) == {
        "success": False, "status": 400, "error": "A literal is larger than the limit", "code": "LITERAL_TOO_LARGE",
        "assertionUri": "urn:notes", "fileHash": "abc", "extraction": extraction}


@pytest.fixture
def dead_url():
    with socket.socket() as closed:
        closed.bind(("127.0.0.1", 0))
        return f"http://127.0.0.1:{closed.getsockname()[1]}"


def test_a_request_that_never_reached_the_node_leaves_its_query_out(client, dead_url):
    client.base_url = dead_url
    result = client.assertion_history("notes", "private-team", agent_address="0xabc")
    assert result["success"] is False and "status" not in result
    assert "/api/knowledge-assets/notes" in result["error"]
    assert "private-team" not in result["error"] and "0xabc" not in result["error"]


def test_a_redirect_leaves_the_query_out(client, daemon, dead_url):
    page = '<a href="/api/knowledge-assets/notes?contextGraphId=private-team">Found</a>'
    daemon.reply(page, status=302, content_type="text/html", headers={"Location": f"{dead_url}/login?next=private-team"})
    dead_end = client.assertion_history("notes", "private-team")
    assert "/login" in dead_end["error"] and "private-team" not in dead_end["error"]
    client._get_session().max_redirects = 1
    for _ in range(2):
        daemon.reply(page, status=302, content_type="text/html", headers={"Location": "/api/x?next=private-team"})
    assert client.assertion_history("notes", "private-team") == {
        "success": False, "status": 302, "error": "Exceeded 1 redirects."}


@pytest.mark.parametrize("extension,mime", [("md", "text/markdown"), ("ttl", "text/turtle"),
                                            ("jsonld", "application/ld+json"), ("unknownext", "application/octet-stream")])
def test_file_upload_sends_real_multipart_with_exact_bytes_and_scope(client, daemon, tmp_path, extension, mime):
    source = tmp_path / f"notes.{extension}"
    content = b"\x00\x01\xff UTF-8: caf\xc3\xa9\r\n"
    source.write_bytes(content)
    daemon.reply({"extraction": {"status": "completed", "tripleCount": 4}})
    assert client.import_assertion_file("a/b", "did:dkg:context-graph:team", str(source),
                                        ontology_ref="urn:ontology", sub_graph_name="docs") == {
        "extraction": {"status": "completed", "tripleCount": 4}}
    request, = daemon.requests
    assert request.path == "/api/knowledge-assets/a%2Fb/wm/import-file"
    assert request.headers["Authorization"] == "Bearer fixture-token"
    assert request.headers["Content-Type"].startswith("multipart/form-data; boundary=")
    message = BytesParser(policy=policy.default).parsebytes(
        f"Content-Type: {request.headers['Content-Type']}\r\nMIME-Version: 1.0\r\n\r\n".encode() + request.body)
    parts = {part.get_param("name", header="content-disposition"): part for part in message.iter_parts()}
    assert set(parts) == {"contextGraphId", "ontologyRef", "subGraphName", "file"}
    assert {name: parts[name].get_payload(decode=True).decode() for name in parts if name != "file"} == {
        "contextGraphId": "team", "ontologyRef": "urn:ontology", "subGraphName": "docs"}
    assert parts["file"].get_filename() == source.name
    assert parts["file"].get_content_type() == mime
    assert parts["file"].get_payload(decode=True) == content


def test_close_releases_session_and_allows_authenticated_reuse(client, daemon, monkeypatch):
    session = client._get_session()
    calls = []
    original_close = session.close

    def close():
        calls.append("closed")
        original_close()

    monkeypatch.setattr(session, "close", close)
    client.close()
    client.close()
    assert calls == ["closed"]
    assert client._session is None
    daemon.reply({"peerId": "peer-2"})
    replacement = client._get_session()
    replacement.trust_env = False
    assert replacement is not session
    assert client.status() == {"peerId": "peer-2"}
    assert daemon.requests[0].headers["Authorization"] == "Bearer fixture-token"


def test_transport_failure_redacts_the_configured_token(client, monkeypatch):
    def fail(*_args, **_kwargs):
        raise requests.exceptions.ConnectionError("could not connect using fixture-token")

    monkeypatch.setattr(client._get_session(), "get", fail)
    assert client.status() == {"success": False, "error": "could not connect using [REDACTED]"}


def test_health_malformed_body_returns_false(client, daemon):
    daemon.reply("bad JSON", content_type="text/plain")
    assert client.health_check() is False


@pytest.mark.parametrize("body,content_type", [({}, "application/json"), ("", "text/plain")])
def test_empty_http_error_body_remains_a_definite_failure(client, daemon, body, content_type):
    daemon.reply(body, status=503, content_type=content_type)
    result = client.query("ASK {}")
    assert result["success"] is False
    assert "outcomeUnknown" not in result
    if content_type == "text/plain":
        assert "503" in result["error"]
