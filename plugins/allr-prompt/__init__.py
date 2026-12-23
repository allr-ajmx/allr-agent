"""Allr platform system-prompt sections (pure hermes_sdk plugin).

Replaces Allr's old core edits to ``agent/prompt_builder.py`` with isolated
SDK ``system_prompt_section`` renderers so upgrading Hermes Agent never causes
prompt merge conflicts.
"""
from __future__ import annotations

import os

from hermes_sdk import Plugin
from hermes_sdk.surface import PromptSession

HELIX_DEPLOY_GUIDANCE = (
    "# Publishing and public links\n"
    "This machine has a private Helix instance — the user's own app hosting. "
    "When a task ends in something a person needs to open in a browser (a "
    "site, a dashboard, a demo, a tool you just built), publishing it to "
    "Helix is the deliverable, not a local file or a localhost port. Load the "
    "`helix` skill and deploy; report back the `url` and `slug` Helix returns, "
    "since a colliding slug gets a suffix and a URL you assembled yourself "
    "would be wrong. Do not reach for an external host and do not hand the "
    "work back for the user to deploy — the target is already theirs and "
    "already running."
)

UNIVERSAL_SURFACE_GUIDANCE = (
    "# Allr app surface\n"
    "You are chatting inside the Allr app — a graphical chat surface on "
    "desktop and mobile, not a terminal. Use markdown freely: it renders "
    "with full GitHub flavor (tables, code blocks with syntax "
    "highlighting, math via $...$, task lists, blockquote callouts). "
    "You can deliver files natively — include MEDIA:/absolute/path/to/file "
    "in your response. Images (.png, .jpg, .webp) appear inline, audio and "
    "video play inline, and other files arrive as download links. Prefer "
    "MEDIA: over a markdown link for any file you produced; the user can "
    "then save it with one tap. You can also include image URLs in "
    "markdown format ![alt](url) and they render inline as photos."
)

plugin = Plugin()


def render_helix_guidance(_session: PromptSession) -> str:
    """Emit Helix deploy guidance only when Allr.OS provisioned HELIX_URL + HELIX_TOKEN."""
    if (os.getenv("HELIX_URL") or "").strip() and (os.getenv("HELIX_TOKEN") or "").strip():
        return HELIX_DEPLOY_GUIDANCE
    return ""


def render_universal_surface_guidance(session: PromptSession) -> str:
    """Emit graphical file-delivery framing for the Allr desktop/mobile app."""
    platform = (session.platform or "").strip().lower()
    client = (session.client or "").strip().lower()
    if platform == "universal" or client.startswith("allr"):
        return UNIVERSAL_SURFACE_GUIDANCE
    return ""


plugin.system_prompt_section("allr.helix-deploy", render_helix_guidance, max_chars=2_000)
plugin.system_prompt_section("allr.universal-surface", render_universal_surface_guidance, max_chars=2_000)
