"""A local node's token is only used for that node."""
import json
import socket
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


@pytest.fixture
def bindable(client_module, monkeypatch):
    """The addresses that a socket can be bound to, in place of the real ones; None for all of them."""
    addresses = {"192.0.2.44", "2001:db8::44", "fe80::44", "::ffff:192.0.2.44"}
    state = types.SimpleNamespace(addresses=addresses, open=0)

    class Probe:
        def __init__(self, family, kind):
            assert kind == socket.SOCK_DGRAM
            self.family = family

        def __enter__(self):
            state.open += 1
            return self

        def __exit__(self, *_):
            state.open -= 1

        def bind(self, where):
            assert where[1] == 0 and self.family == (socket.AF_INET6 if ":" in where[0] else socket.AF_INET)
            if state.addresses is not None and where[0] not in state.addresses:
                raise OSError("Can't assign requested address")

    fake = types.SimpleNamespace(socket=Probe, AF_INET=socket.AF_INET, AF_INET6=socket.AF_INET6, SOCK_DGRAM=socket.SOCK_DGRAM)
    monkeypatch.setattr(client_module, "socket", fake, raising=False)
    yield state
    assert state.open == 0


OWN = ("http://192.0.2.44:9200", "https://192.0.2.44", "http://[2001:db8::44]:9200", "http://[2001:DB8:0::44]:9200")
FIXED = ("http://0.0.0.0:9200", "http://[::]:9200", "http://127.0.0.1:1", "http://[::1]:9200", "http://localhost:9200")


@pytest.mark.parametrize("config", [None, {"apiHost": "0.0.0.0"}, {"apiHost": "192.0.2.7", "apiPort": 9300}])
def test_home_token_goes_to_every_address_of_this_computer(client_module, node_home, bindable, config):
    if config:
        (node_home / "config.json").write_text(json.dumps(config))
    for url in OWN + FIXED:
        client = client_module.DKGClient(base_url=url)
        assert (client._token, client._token_hint) == ("home-token", ""), url
    for url in ("http://192.0.2.45:9200", "http://[2001:db8::45]:9200", "http://224.0.0.1:9200",
                "http://[fe80::44]:9200", "http://[fe80::44%25en0]:9200", "http://[::ffff:192.0.2.44]:9200",
                "http://192.0.2.44.example.com:9200", "http://192.0.2.44@example.com", "http://node.example:9200", "nothing"):
        assert client_module.DKGClient(base_url=url)._token is None, url


@pytest.mark.parametrize("url", [
    "http://192.0.2.44:9200\\@node.example", "http://node.example:9200\\@192.0.2.44", "http://localhost\\@node.example",
    "http://node.example\\@localhost", "HTTP://LOCALHOST:9200", "http://192.0.2.44:9200?@node.example", "http://node.example#@localhost",
    "http://192.0.2.44@node.example", "http://node.example@192.0.2.44",
])
def test_the_rule_means_the_host_that_the_request_goes_to(client_module, node_home, bindable, url):
    import requests
    from urllib3.util import parse_url

    try:
        host = parse_url(requests.Request("GET", f"{url}/api/status").prepare().url).host
    except requests.exceptions.InvalidURL:
        host = None
    token = client_module.DKGClient(base_url=url)._token
    assert (token == "home-token") == (host in ("192.0.2.44", "localhost")), host


def test_binding_says_nothing_where_every_address_can_be_bound(client_module, node_home, bindable):
    bindable.addresses = None
    for url in OWN:
        assert client_module.DKGClient(base_url=url)._token is None, url
    for url in FIXED:
        assert client_module.DKGClient(base_url=url)._token == "home-token", url


def test_configured_home_goes_with_the_address_next_to_it(provider_factory, node_home, monkeypatch):
    config = {"daemon_url": REMOTE, "dkg_home": str(node_home)}
    assert provider_factory(config)._client._token == "home-token"
    monkeypatch.setenv("DKG_DAEMON_URL", f"{REMOTE}/")
    assert provider_factory(config)._client._token == "home-token"
    monkeypatch.setenv("DKG_DAEMON_URL", "http://127.0.0.1:9300")
    assert provider_factory(config)._client._token == "home-token"
    monkeypatch.setenv("DKG_DAEMON_URL", "http://192.0.2.20:9200")
    assert provider_factory(config)._client._token is None


@pytest.mark.parametrize("config_file", ["config.json", "config.yaml"])
def test_changing_only_the_address_leaves_the_token_of_the_local_home_behind(provider_factory, node_home, config_file):
    import requests

    # dkg.json as setup writes it for a local node, then with another daemon_url.
    (node_home / config_file).write_text("{}")
    config = {"managedBy": "@origintrail-official/dkg-adapter-hermes", "daemon_url": "http://127.0.0.1:9200",
              "dkg_home": str(node_home)}
    assert provider_factory(config)._client._token == "home-token"
    client = provider_factory({**config, "daemon_url": REMOTE})._client
    assert client._token is None

    response = requests.Response()
    response.status_code, response.url, response._content = 401, REMOTE, b'{"error": "Unauthorized"}'
    refusal = client._failure(requests.HTTPError("401 Client Error", response=response), post=True)
    assert refusal["error"].startswith(f"Unauthorized (No token was sent to {REMOTE}.")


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
        assert "Set DKG_AUTH_TOKEN" in error and "set dkg_home to that folder, next to daemon_url" in error
    assert errors("http://127.0.0.1:9200") == ["Unauthorized"] * 3
