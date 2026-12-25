# Changelog

All notable changes to **agy-inline-translate** are documented in this file.

## [1.0.3] - 2026-12-25

### Fixed
- **Fixed false "CDP Offline" status when opening the plugin's own side pane**: `classifyCdpTarget()` now inspects parsed URL `protocol`, `hostname`, and `pathname` instead of substring-matching the full URL. Previously, opening the side pane appended `?tab=sidecar__agy-inline-translate...` to the main Antigravity window URL, causing the periodic CDP scanner to exclude the main window and close its session after a few seconds (and similarly prevented `?tab=sidecar__swarm...` from misclassifying the main window as a Swarm board).

## [1.0.2] - 2026-12-13

### Fixed
- **Eliminated repeated per-second translations on live timer labels**:
  - Excluded static host status labels with optional live timers (such as `Compacting`, `Compacting · 31s`, `Compacting · 1m 10s`, `Waiting for 4m timer, 59s remaining`, `Loading`, `Retrying`) so they remain untouched for static UI localization with zero repeated API calls or flickering translations.
  - Added volatile time-suffix splitting (`splitVolatileTimeSuffix`) and in-flight request coalescing for dynamic inline statuses (e.g., `Using browser · ... (8s)` -> `(9s)` -> `(10s)`), translating the core text once and seamlessly preserving live ticking counters from local cache.
  - Skipped digit-prefixed filenames (e.g., `390x844-full.png`) and dotted MCP server badges (e.g., `· magpie-memory`) in code/identifier detection.

## [1.0.1] - 2026-12-09

### Added
- **Auto-localized Aux Pane UI (zh-CN / en)**: Automatically adapts all panel labels, channel tabs, status indicators, toasts, and empty states to the user's locale (`navigator.language`, overridable via `?lang=en|zh`), and matches in-page double-click tooltip language to the selected target language.

## [1.0.0] - 2026-12-09

### Added
- **In-place real-time translation for Antigravity Desktop**: Translates AI thinking blocks, dynamic tool/step summaries, step plans, live focus status, new English conversation titles, and Swarm boards right inside the native UI.
- **Zero context token overhead**: Pure Sidecar + CDP `Runtime.addBinding` architecture (`skills 0`, `rules 0`, `hooks 0`, `sidecars 1`) with no prompt injection and zero `app.asar` patching.
- **Background thinking pre-translation**: Incrementally reads active conversation `transcript.jsonl` entries to warm the shared disk cache while thinking blocks are collapsed, making expanded views appear translated immediately.
- **Dual engine types & per-module routing**: Supports keyless Bing and Google translators out of the box, DeepL/DeepLX, LibreTranslate, plus OpenAI-compatible LLMs (DeepSeek, SiliconFlow, DashScope, Zhipu GLM, Moonshot, OpenRouter, OpenAI, Groq, Ollama), Google Gemini API, and Anthropic Claude API. All 5 modules default to the primary engine and can be overridden independently.
- **Typography parity & original toggle**: Matches native thinking block font size, line height, weight, and color dynamically; double-click any translated block to toggle original/translated text; toggling off or stopping restores the original DOM text cleanly.
- **Security & reliability**: Origin-scoped API key storage (`provider|origin`), zero-dependency proxy-aware HTTP/HTTPS client with automatic Windows system proxy & system CA trust, persistent LRU disk cache, technical token protection (inline code, URLs, file paths, filenames, `@mention`, `#seq`, CLI flags), and a built-in Aux Pane configuration & diagnostics log panel.
