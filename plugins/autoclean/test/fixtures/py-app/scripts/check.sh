#!/bin/sh
# The fixture's check: its test suite.
set -eu
cd "$(dirname "$0")/.."
uv run pytest -q
