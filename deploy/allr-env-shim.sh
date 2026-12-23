#!/bin/sh
# /opt/allr/allr-env-shim.sh — maps ALLR_* deployment environment variables from
# Allr.OS onto Hermes' native HERMES_* names without forking Hermes source code.
# Explicit HERMES_* values always win over ALLR_* aliases.
set -e

_alias_env() {
    allr_name="$1"
    hermes_name="$2"
    eval "allr_val=\${${allr_name}:-}"
    eval "hermes_val=\${${hermes_name}:-}"
    if [ -n "$allr_val" ] && [ -z "$hermes_val" ]; then
        export "${hermes_name}=${allr_val}"
    fi
}

# Core container & home settings
_alias_env ALLR_UID HERMES_UID
_alias_env ALLR_GID HERMES_GID
_alias_env ALLR_HOME HERMES_HOME
_alias_env ALLR_ORIG_CWD HERMES_ORIG_CWD

# Web dashboard & OIDC auth settings
_alias_env ALLR_DASHBOARD HERMES_DASHBOARD
_alias_env ALLR_DASHBOARD_PUBLIC_URL HERMES_DASHBOARD_PUBLIC_URL
_alias_env ALLR_DASHBOARD_LOGIN HERMES_DASHBOARD_LOGIN
_alias_env ALLR_DASHBOARD_BRAND_CSS HERMES_DASHBOARD_BRAND_CSS
_alias_env ALLR_DASHBOARD_OIDC_ISSUER HERMES_DASHBOARD_OIDC_ISSUER
_alias_env ALLR_DASHBOARD_OIDC_CLIENT_ID HERMES_DASHBOARD_OIDC_CLIENT_ID
_alias_env ALLR_DASHBOARD_OIDC_CLIENT_SECRET HERMES_DASHBOARD_OIDC_CLIENT_SECRET
_alias_env ALLR_DASHBOARD_OIDC_SCOPES HERMES_DASHBOARD_OIDC_SCOPES
_alias_env ALLR_DASHBOARD_OIDC_ALLOWED_EMAILS HERMES_DASHBOARD_OIDC_ALLOWED_EMAILS
_alias_env ALLR_DASHBOARD_BASIC_AUTH_USERNAME HERMES_DASHBOARD_BASIC_AUTH_USERNAME
_alias_env ALLR_DASHBOARD_BASIC_AUTH_PASSWORD HERMES_DASHBOARD_BASIC_AUTH_PASSWORD
_alias_env ALLR_DASHBOARD_BASIC_AUTH_PASSWORD_HASH HERMES_DASHBOARD_BASIC_AUTH_PASSWORD_HASH

# Pomerium edge assertion settings (also read directly by plugins/allr-pomerium-auth)
_alias_env ALLR_DASHBOARD_POMERIUM_PUBLIC_KEY HERMES_DASHBOARD_POMERIUM_PUBLIC_KEY
_alias_env ALLR_DASHBOARD_POMERIUM_ALLOWED_EMAILS HERMES_DASHBOARD_POMERIUM_ALLOWED_EMAILS
_alias_env ALLR_DASHBOARD_POMERIUM_AUDIENCE HERMES_DASHBOARD_POMERIUM_AUDIENCE

# Observability (Langfuse)
_alias_env ALLR_LANGFUSE_BASE_URL LANGFUSE_BASE_URL
_alias_env ALLR_LANGFUSE_PUBLIC_KEY LANGFUSE_PUBLIC_KEY
_alias_env ALLR_LANGFUSE_SECRET_KEY LANGFUSE_SECRET_KEY
_alias_env ALLR_LANGFUSE_ENV LANGFUSE_TRACING_ENVIRONMENT

# Allow test harnesses to inspect mapped env without invoking /init.
if [ -n "${ALLR_ENV_SHIM_EXEC:-}" ]; then
    exec "$ALLR_ENV_SHIM_EXEC" "$@"
fi

exec /opt/hermes/docker/entrypoint-dispatch.sh "$@"
