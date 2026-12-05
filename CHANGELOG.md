# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-05

First public release.

### Added

- Masking of secrets in prompts, tool results and every session row the model reads: 16 key prefixes (Anthropic, OpenAI, Stripe, AWS, GitHub, GitLab, Slack, npm, SendGrid, Google, Hugging Face, Groq, xAI, JWT), PEM private keys, URL passwords, `Authorization` headers and secret-named `.env` lines; in prompts also keys described in words and standalone random tokens.
- `«secret:NAME»` tags that open in Bash commands (through a `0600` file, never on the command line) and in Write/Edit on secret files such as `.env`.
- Refusals: tags in MCP tool inputs, in non-secret files, in quoted heredocs and inside `bash -c` / `eval` / `ssh` scripts.
- `/vault NAME`, `/vault`, `/vault forget NAME`, `/vault clear`, `/mask`, `/mask off`, `/mask on`.
- Clipboard support for macOS (`pbpaste`), Linux (`wl-paste`, then `xclip`), Windows and WSL (PowerShell `Get-Clipboard`), with a clear message when no reader is installed.
- The Turkish tag of earlier private versions still opens.
- Test suite (67 tests) run by `claude plugin test`, and CI on Ubuntu and macOS.

[1.0.0]: https://github.com/halilberkayy/secretfog/releases/tag/v1.0.0
