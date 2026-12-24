"""A local node's token is only used for that node."""
import json
import types

import pytest

REMOTE = "http://192.0.2.10:9200"


@pytest.fixture
def node_home(tmp_path, hermes_host):
    home = tmp_path / "node"  # hermes_host points DKG_HOME here
    home.mkdir()
    (home / "auth.token").write_text("home-token\n")
    return home


def test_home_token_goes_to_this_computer_or_the_address_its_config_names(client_module, node_home, monkeypatch):
    def token(url):
        return client_module.DKGClient(base_url=url)._token

    for local in ("http://127.0.0.1:9333", "http://localhost:9200", "http://[::1]:9200"):
        assert token(local) == "home-token"
    assert token(REMOTE) is None
    (node_home / "config.json").write_text(json.dumps({"apiHost": "192.0.2.10", "apiPort": 9300}))
    assert token("http://192.0.2.10:9300") == "home-token"
    assert token(REMOTE) is None
    assert token("https://192.0.2.10:9300") is None
    monkeypatch.setenv("DKG_AUTH_TOKEN", "chosen-token")
    assert token(REMOTE) == "chosen-token"


def test_configured_home_goes_with_the_address_next_to_it(provider_factory, node_home, monkeypatch):
    config = {"daemon_url": REMOTE, "dkg_home": str(node_home)}
    assert provider_factory(config)._client._token == "home-token"
    monkeypatch.setenv("DKG_DAEMON_URL", f"{REMOTE}/")
    assert provider_factory(config)._client._token == "home-token"
    monkeypatch.setenv("DKG_DAEMON_URL", "http://127.0.0.1:9300")
    assert provider_factory(config)._client._token == "home-token"
    monkeypatch.setenv("DKG_DAEMON_URL", "http://192.0.2.20:9200")
    assert provider_factory(config)._client._token is None


def test_refusal_without_a_token_says_what_to_set(client_module, node_home):
    import requests

    def refused(url, **_):
        response = requests.Response()
        response.status_code, response.url = 401, url
        response._content = b'{"error": "Unauthorized"}'
        return response

    def errors(url):
        client = client_module.DKGClient(base_url=url)
        client._session = types.SimpleNamespace(get=refused, post=refused, close=lambda: None)
        results = (client.query("ASK {}"), client.list_context_graphs(), client.marketplace_agent("GET", "/services"))
        return [result["error"] for result in results]

    for error in errors(REMOTE):
        assert error.startswith("Unauthorized (No token was sent to http://192.0.2.10:9200.")
        assert "Set DKG_AUTH_TOKEN" in error and "dkg_home next to daemon_url" in error
    assert errors("http://127.0.0.1:9200") == ["Unauthorized"] * 3
