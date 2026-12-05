# Contributing

Thanks for helping. Bug reports, new key formats and fixes are all welcome.

## Ground rules

- **Never commit a real secret**, and avoid key-shaped literals in source and tests. Build test values from pieces at run time (`'sk-' + 'ant-' + body(40)`), as the existing tests do, so secret scanners and push protection stay quiet.
- **Do not weaken a check.** A change that makes masking catch less, opens tags in more places, or turns a refusal into a pass needs a clear reason in the pull request and tests that pin the new behaviour.
- Fail closed: when something goes wrong while opening a tag, the tool call is refused.

## Setup

You need [Claude Code](https://claude.com/claude-code). No other dependencies.

```sh
git clone https://github.com/halilberkayy/secretfog
cd secretfog
claude plugin validate .
claude plugin test .
```

To try your changes in a live session:

```sh
claude --plugin-dir .
```

## Layout

| Path | What it holds |
| --- | --- |
| `hooks/register.ts` | The hooks: prompt and tool masking, opening tags, commands, cleanup |
| `hooks/mask.ts` | Detection rules |
| `hooks/vault.ts` | The vault, tag parsing, secret-file rules, shell quoting |
| `hooks/clipboard.ts` | Clipboard readers per platform |
| `tests/` | Tests run by `claude plugin test` |

## Adding a key format

1. Add a rule to `LIVE_KEYS` in `hooks/mask.ts` with the variable name people use for it.
2. Add a fake sample to `SAMPLES` in `tests/patterns.test.ts` (the suite fails if a rule has no sample).
3. Add it to the table in the README.

## Pull requests

- Keep each pull request to one change, with tests.
- Run `claude plugin test .` before pushing; CI runs the same on Ubuntu and macOS.
- Add a line to `CHANGELOG.md` under an `Unreleased` heading.
