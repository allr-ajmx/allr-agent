#!/bin/bash
# Print a fresh one-use sign-in link for the Hermes web portal (valid 60 s, works once).
export HERMES_HOME="$HOME/AllrLocal/hermes-home"
cd "$HOME/Projects/mjx-hermes-agent" && .venv/bin/python -m hermes_cli.main webapp --no-open --skip-build 2>&1 | grep -Eo 'http://[^ ]+/webapp/launch#[^ ]+'
