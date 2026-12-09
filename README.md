# AGY 原地实时翻译 · 思考与过程 (`agy-inline-translate`)

[English](README.en.md)

在 **Google Antigravity 桌面端** 直接原地实时翻译 AI 的思考过程、步骤计划、实时执行状态、新建对话标题与 Swarm 蜂群看板——**0 Token 上下文占用**、不修改客户端安装包、不改动代码与命令输出。

---

## 为什么做这个插件？

平时用中文和 Antigravity 协作时，即使最终回复是中文，界面里 AI 实时产生的**思考过程、步骤计划、执行焦点、动态工具摘要、新建对话标题和蜂群消息**依然常以英文显示。

静态汉化插件主要处理软件菜单与固定按钮，而 **AGY 原地实时翻译** 专注于 **AI 运行期间动态产生的英文内容**，两者天然互补：

- **原地显示，不占额外屏幕**：无需另开对照阅读窗，直接在原本的思考区、步骤区和蜂群面板中实时显示中文；**双击任意译文即可原地切换回英文原文**。
- **思考过程折叠也能提前翻译**：自动增量监听当前活跃对话的思考段落并提前译入共享缓存，点开思考块瞬间看到中文；译文字体字号与原生思考段落 1:1 同步。
- **不改原始对话记录**：除“自动翻译新对话标题”会经官方接口持久化更新标题外，其余四项均只改前端显示层；关闭开关或停用插件即原地恢复英文，并由本地磁盘缓存避免重复翻译。
- **0 Token 上下文占用**：不包含任何常驻规则或技能注入，完全不占用对话上下文窗口。

## 五大翻译范围（均可独立开关）

1. **自动翻译新对话标题**：仅翻译开启后新建的英文标题，不改动历史标题；若用户后续手动改名则自动锁定（检测到已安装 `agy-smart-title` 时默认关闭，避免冲突）。
2. **步骤计划实时翻译**：原地翻译对话中的英文步骤计划列表项。
3. **实时焦点 / 执行状态翻译**：实时翻译 Agent 正在执行任务时的英文动态状态文案。
4. **思考过程与动态工具摘要翻译**：原地翻译思考正文（支持折叠态后台预翻译）以及 AI 动态生成的工具组/单步摘要标题；自动跳过固定 UI 模板词条、代码块、命令输出与文件标签。
5. **蜂群看板实时翻译**：直接注入桌面端 Swarm 看板，原地翻译标题、目标、概览、成员状态与协作板消息（原始 JSON 视图永不翻译）。

## 双类型接口 + 全五模块自由分流

在右侧辅助栏打开 **AGY 原地实时翻译** 面板，即可为「主引擎」以及五个模块分别配置翻译源（各模块默认跟随主引擎）：

- **传统翻译接口（免 Key 开箱即用 / 低延迟）**：
  - **Bing 翻译（默认免 Key）**：国内直连稳定，装上即可生效。
  - **Google 翻译（免 Key）**：自动适配系统代理（Clash / v2rayN 等）与系统证书。
  - **DeepL / DeepLX** 与 **LibreTranslate**：支持官方 API 或自建端点。
- **大模型接口（长段思考更通顺、术语更地道）**：
  - **OpenAI 兼容接口**：内置 DeepSeek、SiliconFlow、百炼 DashScope、智谱 GLM、Moonshot、OpenRouter、OpenAI、Groq、本机 Ollama 快捷预设，支持一键拉取模型列表。
  - **Google Gemini API** / **Anthropic Claude API**。

> 典型用法：主引擎用免 Key Bing 保持毫秒级响应，单独把「思考」通道分流给 DeepSeek / Gemini Flash / 本机 Ollama 获得更自然的中文技术表达。

---

## 安装与启用

### 方式一：通过 AGY Market 安装（推荐）
在 **AGY Market** 侧边栏搜索 `AGY 原地实时翻译` 或通过「链接添加」粘贴本仓库地址一键安装。

### 方式二：从源码部署到本地插件目录

```bash
git clone https://github.com/HelloWorldGitHub114/agy-inline-translate.git
cd agy-inline-translate
npm run deploy:local
```

或从 [Releases](https://github.com/HelloWorldGitHub114/agy-inline-translate/releases) 下载 `agy-inline-translate.tar.gz`，解压实体目录到 `~/.gemini/config/plugins/agy-inline-translate`（Windows 下请使用实体目录，不要使用符号链接或 Junction）。

### 开启本机 CDP 端口
原地注入依赖桌面端暴露本地 CDP 调试端口（完全不修改 `app.asar`），二选一即可：
- 搭配安装 **[AGY CDP Keeper](https://github.com/HelloWorldGitHub114/agy-cdp-keeper)** 自动保持开启（推荐）；
- 或启动 Antigravity 桌面端时附加 `--remote-debugging-port=9222`。

安装后**重启一次 Antigravity**，在右侧辅助栏打开 **AGY 原地实时翻译** 即可使用与查看翻译日志。

---

## 架构与安全设计

- **纯零依赖 Node.js 20+ ESM**：无任何第三方 npm 依赖，体积小巧、启动迅速。
- **CDP 私有绑定通道 (`Runtime.addBinding`)**：页面与 Sidecar 间通过 CDP 私有绑定直接通信，不受 CSP、Mixed Content 或 `plugin://` 跨源限制，也无需对外暴露免鉴权翻译接口；Sidecar 管理界面强制校验宿主 `ANTIGRAVITY_SIDECAR_UI_TOKEN` 与回环 `Host`。
- **凭据按域名严格隔离**：所有 API Key 均绑定至 `provider|scheme://host[:port]` 槽位保存，切换 Base URL 绝不跨站复用旧密钥；前端只显示脱敏掩码，诊断日志永不记录密钥。
- **技术符号与代码硬保护**：翻译前自动用占位符保护行内 `` `code` ``、URL、Windows/POSIX 路径、常见带后缀文件名、`@mention`、`#seq` 与 CLI 参数；DOM 侧硬跳过 `pre / code / kbd`、用户消息、AI 最终回复正文、文件标签与命令输出。
- **代理与证书自动适配**：内置代理感知网络层，自动读取环境变量与 Windows 系统代理注册表，跳过回环地址（本机 Ollama 直连），并在支持的 Node.js 运行时自动合并操作系统根证书。

## 开发与校验

```bash
npm test              # 运行离线单元测试
npm run deploy:local  # 干净同步实体目录到本机 Antigravity 插件目录
npm run pack:release  # 生成 dist/agy-inline-translate.tar.gz 发布压缩包
agy plugin validate --strict .
```

## 开源协议

[MIT License](LICENSE)
