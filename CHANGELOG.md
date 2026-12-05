# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [1.0.1] - 2026-12-05

### Security

- Fail closed when a hook fails part way (for example the session's state cannot be written, or masking a very large output runs past the hook's time). Before, the engine's recovery path could pass the original prompt, tool result or session row on unmasked. Now the prompt is masked again or not sent, a tool's output is masked again or withheld, and a row is masked again or stored with its text withheld. The counter and the toast are best effort and can no longer cause the failure.
- Clipboard readers are run by absolute path: their usual system locations, then absolute `PATH` folders only. A relative `PATH` entry (`.`, an empty entry, `node_modules/.bin`) is never used, so a program of the same name in a project cannot stand in for `wl-paste`, `xclip` or `powershell.exe`. On Windows, PowerShell is taken from `%SystemRoot%` first.

### Changed

- The README states that opening a tag in Bash needs no approval of its own and relies on Claude Code's permission prompt.
- 77 tests (was 67), including tests that call each hook's error handler directly.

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

[1.0.1]: https://github.com/halilberkayy/secretfog/releases/tag/v1.0.1
[1.0.0]: https://github.com/halilberkayy/secretfog/releases/tag/v1.0.0
