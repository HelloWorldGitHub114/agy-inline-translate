# AGY Inline Live Translate (`agy-inline-translate`)

[简体中文](README.md)

Inline real-time translator for **Google Antigravity Desktop** — translates AI thinking blocks, step plans, live focus status, dynamic tool summaries, new English conversation titles, and Swarm boards right in place with **zero context token overhead** and **zero `app.asar` patching**.

---

## Highlights

- **Zero Context Token Overhead**: Pure Sidecar + CDP architecture (`skills 0`, `rules 0`, `hooks 0`, `sidecars 1`) — never injects prompts or consumes context window tokens.
- **In-Place & Non-Destructive**: Translates directly inside the native conversation view and Swarm iframe without opening an extra reader pane. Except for new conversation titles (written via the official `ConversationService` API), all other translations touch the display layer only and cleanly restore original text when toggled off or stopped. Double-click any translated block to toggle original/translated text.
- **Background Pre-Translation While Collapsed**: Incrementally reads the active session's `transcript.jsonl` to warm the shared local LRU cache while thinking blocks are collapsed, so expanding a block shows translated paragraphs immediately with 1:1 native typography parity.
- **Dual Engine Types & Per-Module Routing**:
  - **Translators**: Keyless Bing (default, ready out of the box), Keyless Google, DeepL / DeepLX, LibreTranslate.
  - **LLMs**: OpenAI-compatible (DeepSeek, SiliconFlow, DashScope, Zhipu GLM, Moonshot, OpenRouter, OpenAI, Groq, local Ollama + remote model fetcher), Google Gemini API, Anthropic Claude API.
  - All 5 modules (`title`, `stepPlan`, `focus`, `thought`, `swarm`) default to the primary engine and can each be overridden independently.
- **Built-In Protections**: Technical placeholder protection for inline code, URLs, file paths, filenames, `@mention`, `#seq`, and CLI flags; hard DOM exclusions for code blocks, command outputs, user messages, final assistant replies, and static UI templates; origin-scoped API key isolation (`provider|origin`); zero external npm dependencies.

## Installation

### Option 1: AGY Market (Recommended)
Install directly from **AGY Market** (or via **Add URL** using this repository URL).

### Option 2: From Source or Release Archive

```bash
git clone https://github.com/HelloWorldGitHub114/agy-inline-translate.git
cd agy-inline-translate
npm run deploy:local
```

Or extract `agy-inline-translate.tar.gz` from [Releases](https://github.com/HelloWorldGitHub114/agy-inline-translate/releases) into `~/.gemini/config/plugins/agy-inline-translate` (use a materialized directory on Windows rather than a symlink/junction).

### Local CDP Requirement
In-place injection connects to Antigravity Desktop's local CDP port without modifying `app.asar`:
- Pair with **[AGY CDP Keeper](https://github.com/HelloWorldGitHub114/agy-cdp-keeper)** to keep CDP enabled automatically (recommended); or
- Launch Antigravity Desktop with `--remote-debugging-port=9222`.

Restart Antigravity once and open **AGY 原地实时翻译** in the right Auxiliary Pane.

## Development

```bash
npm test              # Run offline unit tests
npm run deploy:local  # Cleanly sync to local Antigravity plugins directory
npm run pack:release  # Build dist/agy-inline-translate.tar.gz
agy plugin validate --strict .
```

## License

[MIT License](LICENSE)
