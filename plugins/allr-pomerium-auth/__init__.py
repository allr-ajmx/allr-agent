"""PomeriumAssertionProvider — dashboard auth by Pomerium's signed identity assertion.

Verifies ``X-Pomerium-Jwt-Assertion`` (ES256, pinned PEM public key(s), ``aud``
and ``iss`` pinned to the dashboard's public host) and admits only the owner
email(s) configured for this container. Accepts either ``ALLR_DASHBOARD_POMERIUM_*``
or ``HERMES_DASHBOARD_POMERIUM_*`` environment variables.
"""
from __future__ import annotations

import base64
import logging
import os
import re
import urllib.parse
from typing import Any, Optional

from hermes_cli.dashboard_auth import (
    AccountNotAllowedError,
    DashboardAuthProvider,
    LoginStart,
    ProviderError,
    RefreshExpiredError,
    Session,
)

logger = logging.getLogger(__name__)

ASSERTION_HEADER = "x-pomerium-jwt-assertion"
SIGN_OUT_PATH = "/.pomerium/sign_out"
_ALLOWED_ALGS = ("ES256",)
_LEEWAY_SEC = 30
_PEM_RE = re.compile(r"-----BEGIN PUBLIC KEY-----.+?-----END PUBLIC KEY-----", re.S)

LAST_SKIP_REASON: str = ""


def _env_first(*names: str) -> str:
    for name in names:
        value = os.environ.get(name, "").strip()
        if value:
            return value
    return ""


def load_public_keys(value: str) -> list[Any]:
    """Parse one or more PEM public keys, raw or base64-encoded."""
    from cryptography.hazmat.primitives.serialization import load_pem_public_key

    value = (value or "").strip()
    if not value:
        raise ValueError("no public key configured")
    pem = value if value.startswith("-----BEGIN") else base64.b64decode(value).decode()
    blocks = _PEM_RE.findall(pem)
    if not blocks:
        raise ValueError("no PEM public key found")
    return [load_pem_public_key(block.encode()) for block in blocks]


def _host_of(url: str) -> str:
    return (urllib.parse.urlparse(url.strip()).hostname or "") if url else ""


class PomeriumAssertionProvider(DashboardAuthProvider):
    """Verifies ``X-Pomerium-Jwt-Assertion`` and admits only the configured owner email(s)."""

    name = "pomerium"
    display_name = "Allr SSO"

    supports_session = False
    supports_assertion = True
    assertion_header = ASSERTION_HEADER
    sign_out_url = SIGN_OUT_PATH

    def __init__(
        self,
        *,
        public_keys: list[Any],
        audience: str,
        allowed_emails: str,
    ) -> None:
        if not public_keys:
            raise ValueError("at least one public key is required")
        if not audience:
            raise ValueError("audience (the dashboard's public host) is required")
        emails = {e.strip().lower() for e in allowed_emails.split(",") if e.strip()}
        if not emails:
            raise ValueError(
                "allowed_emails is required: Pomerium admits any signed-in "
                "account, so without an owner this dashboard would be open"
            )
        self._keys = list(public_keys)
        self._audience = audience
        self._allowed_emails = emails

    def verify_assertion(self, *, assertion: str) -> Optional[Session]:
        import jwt

        claims = None
        for key in self._keys:
            try:
                claims = jwt.decode(
                    assertion,
                    key,
                    algorithms=list(_ALLOWED_ALGS),
                    audience=self._audience,
                    issuer=self._audience,
                    options={"require": ["exp", "iat", "aud", "iss", "sub"]},
                    leeway=_LEEWAY_SEC,
                )
                break
            except jwt.InvalidSignatureError:
                continue
            except jwt.InvalidTokenError:
                return None
        if claims is None:
            return None

        email = str(claims.get("email") or "").strip()
        if email.lower() not in self._allowed_emails:
            raise AccountNotAllowedError(
                f"account {email or '<no email>'!r} is not allowed on this dashboard"
            )
        return Session(
            user_id=str(claims["sub"]),
            email=email,
            display_name=str(claims.get("name") or email),
            org_id="",
            provider=self.name,
            expires_at=int(claims["exp"]),
            access_token="",
            refresh_token="",
        )

    def start_login(self, *, redirect_uri: str) -> LoginStart:
        raise ProviderError("Pomerium signs users in at the edge; there is no dashboard login")

    def complete_login(
        self, *, code: str, state: str, code_verifier: str, redirect_uri: str
    ) -> Session:
        raise ProviderError("Pomerium signs users in at the edge; there is no dashboard login")

    def verify_session(self, *, access_token: str) -> Optional[Session]:
        return None

    def refresh_session(self, *, refresh_token: str) -> Session:
        raise RefreshExpiredError("Pomerium sessions are refreshed by the proxy")

    def revoke_session(self, *, refresh_token: str) -> None:
        return None


def register(ctx) -> None:
    """Register only when a pinned public key and owner allowlist are configured."""
    global LAST_SKIP_REASON
    LAST_SKIP_REASON = ""

    raw_keys = _env_first(
        "ALLR_DASHBOARD_POMERIUM_PUBLIC_KEY",
        "HERMES_DASHBOARD_POMERIUM_PUBLIC_KEY",
    )
    if not raw_keys:
        LAST_SKIP_REASON = (
            "Pomerium dashboard auth is not configured "
            "(ALLR_DASHBOARD_POMERIUM_PUBLIC_KEY / HERMES_DASHBOARD_POMERIUM_PUBLIC_KEY is unset)."
        )
        logger.debug("dashboard-auth-pomerium: %s", LAST_SKIP_REASON)
        return

    audience = _env_first(
        "ALLR_DASHBOARD_POMERIUM_AUDIENCE",
        "HERMES_DASHBOARD_POMERIUM_AUDIENCE",
    ) or _host_of(
        _env_first("ALLR_DASHBOARD_PUBLIC_URL", "HERMES_DASHBOARD_PUBLIC_URL")
    )
    allowed_emails = _env_first(
        "ALLR_DASHBOARD_POMERIUM_ALLOWED_EMAILS",
        "HERMES_DASHBOARD_POMERIUM_ALLOWED_EMAILS",
    )
    try:
        provider = PomeriumAssertionProvider(
            public_keys=load_public_keys(raw_keys),
            audience=audience,
            allowed_emails=allowed_emails,
        )
    except (ValueError, TypeError) as exc:
        LAST_SKIP_REASON = f"PomeriumAssertionProvider construction failed: {exc}"
        logger.warning("dashboard-auth-pomerium: %s", LAST_SKIP_REASON)
        return

    ctx.register_dashboard_auth_provider(provider)
    logger.info(
        "dashboard-auth-pomerium: registered provider (audience=%s, keys=%d, allowed_emails=%d)",
        audience,
        len(provider._keys),
        len(provider._allowed_emails),
    )
