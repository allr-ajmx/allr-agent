"""Tests for plugins/allr-prompt — direct renderers and real Hermes PluginManager discovery."""
from __future__ import annotations

import importlib.util
import shutil
from pathlib import Path

import pytest

from hermes_cli import plugins as plugins_mod
from hermes_sdk.surface import PromptSession

REPO_ROOT = Path(__file__).resolve().parents[1]
PLUGIN_DIR = REPO_ROOT / "plugins" / "allr-prompt"


def _load_plugin_module():
    spec = importlib.util.spec_from_file_location("_test_allr_prompt", PLUGIN_DIR / "__init__.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_helix_guidance_requires_both_url_and_token(monkeypatch):
    mod = _load_plugin_module()
    monkeypatch.delenv("HELIX_URL", raising=False)
    monkeypatch.delenv("HELIX_TOKEN", raising=False)
    assert mod.render_helix_guidance(PromptSession()) == ""

    monkeypatch.setenv("HELIX_URL", "http://helix:9111")
    assert mod.render_helix_guidance(PromptSession()) == ""

    monkeypatch.setenv("HELIX_TOKEN", "secret-token")
    text = mod.render_helix_guidance(PromptSession())
    assert "private Helix instance" in text
    assert "`helix` skill" in text


def test_universal_surface_guidance_matches_universal_platform_or_allr_client():
    mod = _load_plugin_module()
    assert mod.render_universal_surface_guidance(PromptSession(platform="tui")) == ""
    assert "MEDIA:/absolute/path/to/file" in mod.render_universal_surface_guidance(
        PromptSession(platform="universal")
    )
    assert "MEDIA:/absolute/path/to/file" in mod.render_universal_surface_guidance(
        PromptSession(platform="web", client="allr-desktop")
    )


@pytest.mark.parametrize("isolation", ["in_process", "host"])
def test_plugin_discovers_and_renders_via_hermes_manager(tmp_path, monkeypatch, isolation):
    home = tmp_path / ".hermes"
    target = home / "plugins" / "allr-prompt"
    target.parent.mkdir(parents=True)
    shutil.copytree(PLUGIN_DIR, target)
    (home / "config.yaml").write_text(
        f"plugins:\n  enabled:\n    - allr-prompt\n  isolation: {isolation}\n",
        encoding="utf-8",
    )
    empty_bundled = tmp_path / "bundled"
    empty_bundled.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setenv("HELIX_URL", "http://helix:9111")
    monkeypatch.setenv("HELIX_TOKEN", "tok-123")
    monkeypatch.setattr(plugins_mod, "get_bundled_plugins_dir", lambda: empty_bundled)

    manager = plugins_mod.get_plugin_manager()
    try:
        plugins_mod.discover_plugins(force=True)
        assert not manager.failed_loads(), f"failed loads: {manager.failed_loads()}"
        sections = manager.render_system_prompt_sections(
            {"session_id": "s1", "platform": "universal", "client": "allr-desktop"}
        )
        rendered = "\n".join(s.content for s in sections)
        assert "private Helix instance" in rendered
        assert "MEDIA:/absolute/path/to/file" in rendered
    finally:
        manager.unload()
        if host := manager._running_plugin_host():
            host.shutdown()
