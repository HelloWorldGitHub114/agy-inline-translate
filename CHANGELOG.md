# Changelog

All notable changes to **agy-inline-translate** are documented in this file.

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
