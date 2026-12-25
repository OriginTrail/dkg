#!/bin/bash
# The Python tests of the Hermes adapter, as the CI job runs them.
set -eu
python3 -m pip install -q --user --break-system-packages -r packages/adapter-hermes/pytests/requirements.txt
cd packages/adapter-hermes
DKG_REQUIRE_PYTEST=1 node pytests/run-pytest.mjs
