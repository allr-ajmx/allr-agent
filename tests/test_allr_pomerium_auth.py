"""Tests for plugins/allr-pomerium-auth against mjx-hermes-agent's assertion auth gate."""
from __future__ import annotations

import base64
import importlib.util
import time
from pathlib import Path
from types import SimpleNamespace

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from hermes_cli.dashboard_auth import (
    AccountNotAllowedError,
    assert_protocol_compliance,
    clear_providers,
    register_provider,
)
from hermes_cli.dashboard_auth.middleware import gated_auth_middleware
from hermes_cli.dashboard_auth.routes import router as auth_router

REPO_ROOT = Path(__file__).resolve().parents[1]
PLUGIN_PATH = REPO_ROOT / "plugins" / "allr-pomerium-auth" / "__init__.py"


def _load_pomerium():
    spec = importlib.util.spec_from_file_location("_test_allr_pomerium", PLUGIN_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _keypair():
    private = ec.generate_private_key(ec.SECP256R1())
    public_pem = private.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    return private, public_pem


def _sign(private, *, host: str = "alice.allr.test", email: str = "alice@example.com", **overrides) -> str:
    now = int(time.time())
    claims = {
        "iss": host,
        "aud": host,
        "sub": "user-1",
        "iat": now,
        "exp": now + 300,
        "email": email,
        "name": "Alice",
    }
    claims.update(overrides)
    return jwt.encode(claims, private, algorithm="ES256")


@pytest.fixture(autouse=True)
def _reset_registry():
    clear_providers()
    yield
    clear_providers()


def test_pomerium_provider_verifies_rotates_and_enforces_owner():
    mod = _load_pomerium()
    assert_protocol_compliance(mod.PomeriumAssertionProvider)

    priv1, pem1 = _keypair()
    priv2, pem2 = _keypair()
    combined_b64 = base64.b64encode(pem1 + b"\n" + pem2).decode()
    keys = mod.load_public_keys(combined_b64)
    assert len(keys) == 2

    provider = mod.PomeriumAssertionProvider(
        public_keys=keys,
        audience="alice.allr.test",
        allowed_emails="alice@example.com",
    )

    # Both rotated keys succeed for the owner.
    s1 = provider.verify_assertion(assertion=_sign(priv1))
    s2 = provider.verify_assertion(assertion=_sign(priv2))
    assert s1 is not None and s1.email == "alice@example.com"
    assert s2 is not None and s2.email == "alice@example.com"

    # Wrong audience returns None (401).
    assert provider.verify_assertion(assertion=_sign(priv1, aud="bob.allr.test")) is None

    # Disallowed email raises AccountNotAllowedError (403).
    with pytest.raises(AccountNotAllowedError):
        provider.verify_assertion(assertion=_sign(priv1, email="bob@example.com"))


def test_pomerium_end_to_end_through_hermes_gate(monkeypatch):
    mod = _load_pomerium()
    priv, pem = _keypair()
    monkeypatch.setenv("ALLR_DASHBOARD_POMERIUM_PUBLIC_KEY", base64.b64encode(pem).decode())
    monkeypatch.setenv("ALLR_DASHBOARD_POMERIUM_ALLOWED_EMAILS", "alice@example.com")
    monkeypatch.setenv("ALLR_DASHBOARD_PUBLIC_URL", "https://alice.allr.test")

    ctx = SimpleNamespace(register_dashboard_auth_provider=register_provider)
    mod.register(ctx)

    app = FastAPI()
    app.state.auth_required = True
    app.middleware("http")(gated_auth_middleware)
    app.include_router(auth_router)

    @app.get("/api/whoami")
    async def whoami(request: Request):
        return {"email": request.state.session.email}

    client = TestClient(app, follow_redirects=False)

    ok = client.get("/api/whoami", headers={mod.ASSERTION_HEADER: _sign(priv)})
    assert ok.status_code == 200
    assert ok.json() == {"email": "alice@example.com"}

    denied = client.get("/api/whoami", headers={mod.ASSERTION_HEADER: _sign(priv, email="eve@example.com")})
    assert denied.status_code == 403
    assert denied.json()["error"] == "account_not_allowed"

    bad = client.get("/api/whoami", headers={mod.ASSERTION_HEADER: "not-a-jwt"})
    assert bad.status_code == 401


def test_pomerium_register_accepts_hermes_prefixed_env(monkeypatch):
    mod = _load_pomerium()
    _, pem = _keypair()
    for var in (
        "ALLR_DASHBOARD_POMERIUM_PUBLIC_KEY",
        "ALLR_DASHBOARD_POMERIUM_ALLOWED_EMAILS",
        "ALLR_DASHBOARD_POMERIUM_AUDIENCE",
        "ALLR_DASHBOARD_PUBLIC_URL",
    ):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("HERMES_DASHBOARD_POMERIUM_PUBLIC_KEY", pem.decode())
    monkeypatch.setenv("HERMES_DASHBOARD_POMERIUM_ALLOWED_EMAILS", "owner@example.com")
    monkeypatch.setenv("HERMES_DASHBOARD_PUBLIC_URL", "https://owner.allr.test")

    registered = []
    ctx = SimpleNamespace(register_dashboard_auth_provider=registered.append)
    mod.register(ctx)
    assert len(registered) == 1
    assert registered[0].name == "pomerium"
