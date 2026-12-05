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
| `hooks/hosts.ts` | Which hosts a shell command reaches, where it writes, and host list matching |
| `hooks/guard.ts` | Refuses commands that could reach the value folder |
| `tests/` | Tests run by `claude plugin test` |

## Adding a key format

1. Add a rule to `LIVE_KEYS` in `hooks/mask.ts` with the variable name people use for it and the hosts its service takes it at (`hosts: []` if it is never sent anywhere).
2. Add a fake sample to `SAMPLES` in `tests/patterns.test.ts` (the suite fails if a rule has no sample).
3. Add it to both tables in the README (what it detects, and where a key may be sent).

## Pull requests

- Keep each pull request to one change, with tests.
- Run `claude plugin test .` before pushing; CI runs the same on Ubuntu and macOS.
- Add a line to `CHANGELOG.md` under an `Unreleased` heading.

## Changing the host reader or the folder guard

`hooks/hosts.ts` and `hooks/guard.ts` must fail closed: when either cannot tell whether a command is safe (where it connects, or whether it can reach the value folder), the command is refused. A new tool goes in only with its options read the way the tool reads them, and with tests (`tests/hosts.test.ts`, `tests/leaks.test.ts`, `tests/guard.test.ts`) for both a command it allows and one it must refuse.
