"""Invoke the actual Click commands and verify effects on client/cache boundaries."""
import importlib
from unittest.mock import Mock
from types import SimpleNamespace

import click
import pytest
from click.testing import CliRunner


@pytest.fixture
def cli_fixture(plugin_module, monkeypatch):
    module = importlib.import_module(f"{plugin_module.__name__}.cli")
    client_module = importlib.import_module(f"{plugin_module.__name__}.client")
    client = Mock()
    client.health_check.return_value = True
    client.status.return_value = {"peerId": "peer-test"}
    client.list_context_graphs.return_value = [{"id": "cg:test", "name": "Test"}]
    client.query.return_value = {"bindings": [{"value": "actual"}]}
    client.store_turn.return_value = {"success": True}
    client.write_assertion.return_value = {"success": True}
    monkeypatch.setattr(client_module, "DKGClient", Mock(return_value=client))
    monkeypatch.setattr(plugin_module, "_load_config", lambda: {"agent_name": "agent", "context_graph": "cg:test", "daemon_url": "http://127.0.0.1:1"})
    cli = click.Group()
    module.register_cli(cli)
    return SimpleNamespace(runner=CliRunner(), cli=cli, client=client)


def test_status_and_query_are_scoped_to_configured_graph(cli_fixture):
    h = cli_fixture
    status = h.runner.invoke(h.cli, ["dkg", "status"])
    assert status.exit_code == 0
    assert "CONNECTED" in status.output and "peer-test" in status.output
    query = h.runner.invoke(h.cli, ["dkg", "query", "SELECT ?s WHERE { ?s ?p ?o }"])
    assert query.exit_code == 0 and "actual" in query.output
    h.client.query.assert_called_once_with("SELECT ?s WHERE { ?s ?p ?o }", "cg:test")


@pytest.mark.parametrize("command", ["query"])
def test_unreachable_daemon_fails_without_writes(cli_fixture, command):
    h = cli_fixture
    h.client.health_check.return_value = False
    result = h.runner.invoke(h.cli, ["dkg", command] + (["ASK {}"] if command == "query" else []))
    assert result.exit_code == 1 and "not reachable" in result.output
    h.client.query.assert_not_called()
    h.client.store_turn.assert_not_called()
    h.client.write_assertion.assert_not_called()



def test_offline_status_omits_cache(cli_fixture):
    h = cli_fixture
    h.client.health_check.return_value = False
    result = h.runner.invoke(h.cli, ["dkg", "status"])
    assert result.exit_code == 0 and "OFFLINE" in result.output
    assert "Cached" not in result.output and "Queued" not in result.output
    assert "sync" not in h.cli.commands["dkg"].commands


def test_status_tolerates_object_context_graph_response(cli_fixture):
    h = cli_fixture
    h.client.list_context_graphs.return_value = {"contextGraphs": []}
    result = h.runner.invoke(h.cli, ["dkg", "status"])
    assert result.exit_code == 0 and "CONNECTED" in result.output
    h.client.close.assert_called_once()
