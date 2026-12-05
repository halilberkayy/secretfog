# secretfog

Keep API keys out of Claude's context: secrets become tags the model can use but never read.

secretfog is a mod for [Claude Code](https://claude.com/claude-code). When a key shows up in your prompt, in a file Claude reads or in a command's output, secretfog moves the value into a vault that lives only in memory for the session and puts a tag such as `«secret:ANTHROPIC_API_KEY»` where the value was. Claude works with the tag. Just before a command runs, secretfog swaps the tag for the real value, so `curl`, `vercel env add` or a `.env` file get the key while the model, the screen and the saved transcript only ever hold the tag.

## Before and after

You paste a key and ask Claude to use it.

**Without secretfog**, the key goes to the model and is written to the transcript on disk (`~/.claude/projects/.../*.jsonl`), in the prompt and again in every command that uses it:

```
❯ Here is my Anthropic key: sk-ant-api03-Xk2pQ9…(the full key)… Send a GET request to my API with it.

⏺ Bash(curl -H "x-api-key: sk-ant-api03-Xk2pQ9…(the full key)…" https://api.example.com/)
  ⎿  HTTP/1.1 200 OK
```

**With secretfog**, the same exchange looks like this, and this is all the transcript keeps:

```
❯ Here is my Anthropic key: «secret:ANTHROPIC_API_KEY» . Send a GET request to my API with it.

⏺ Bash(curl -H "x-api-key: «secret:ANTHROPIC_API_KEY»" https://api.example.com/)
  ⎿  HTTP/1.1 200 OK

⏺ The server answered 200 OK. The key came from the vault, so its value never shows up in the transcript.
```

The request still carried the real key: the command that actually ran was
`curl -H "x-api-key: $(cat '/tmp/claude-secretfog.Ab12Cd34/ANTHROPIC_API_KEY')" …`, reading the value from a file only your user can open.

## Install

At the prompt of a Claude Code session in a terminal:

```
/plugin install secretfog --marketplace halilberkayy/secretfog
```

Answer `y` to add the marketplace, then pick a scope (user scope keeps it on in every session). It is active right away; no restart.

From a shell:

```sh
claude plugin install secretfog --marketplace halilberkayy/secretfog
```

In the desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `halilberkayy/secretfog`, then **Add plugin**.

To try it without installing, clone the repository and start a session with it loaded:

```sh
git clone https://github.com/halilberkayy/secretfog
claude --plugin-dir ./secretfog
```

### Requirements

- Claude Code with mod (function hook) support.
- macOS or Linux, or Windows through WSL, for opening tags in shell commands (it uses `/bin/sh`, `mktemp` and `rm`). On native Windows, masking and `/vault` work, but a command that carries a tag is refused rather than run.
- For `/vault NAME`: a clipboard reader. macOS has `pbpaste`. On Linux install `wl-clipboard` (Wayland) or `xclip` (X11). Windows and WSL use PowerShell's `Get-Clipboard`.

## How to use it

Paste a key into your prompt the way you normally would, or let Claude read a `.env` file. Values that look like secrets become tags before Claude sees them, and Claude is told in its system prompt which tags the vault holds.

The better habit is to keep the key out of the prompt entirely: copy it, then run `/vault NAME`. The value goes from your clipboard straight into the vault and never passes through the prompt box.

What Claude can do with a tag:

| Where the tag is used | What happens |
| --- | --- |
| A Bash command | The value is written to a `0600` file in a private temp folder and the tag becomes `"$(cat '<file>')"`, quoted for its spot in the command. The value is never part of the command line. |
| Write or Edit on a secret file (`.env`, `.env.local`, `*.pem`, `*.key`, `credentials.json`, `secrets.yaml`, `id_rsa`, service-account JSON, ...) | The tag is replaced by the real value in the file on disk. |
| Write or Edit on any other file (source code, docs, `.env.example`) | Refused. Claude is told to read the value from the environment (`process.env.NAME`) instead. |
| Any MCP tool | Refused, always. The value would leave for another service. |

Whatever comes back from a tool (command output, file contents, error messages) is masked again, so a value that a command echoes, or `curl -v` prints, returns to the transcript as its tag.

## Commands

| Command | What it does |
| --- | --- |
| `/vault NAME` | Stores the clipboard's contents under `NAME` (uppercase letters, digits and `_`). Replaces an earlier value of that name. |
| `/vault` | Lists the names in the vault. Never shows values. |
| `/vault forget NAME` | Removes one name from the vault and deletes its value file. |
| `/vault clear` | Empties the vault and deletes every value file. |
| `/mask` | Shows whether masking is on and how many values were moved to the vault this session. |
| `/mask off` | Turns masking off for this session. Tags still open. |
| `/mask on` | Turns masking back on. |

## What it detects

**Keys recognised by their prefix**, anywhere in prompts and tool output:

| Tag name | Looks like |
| --- | --- |
| `ANTHROPIC_API_KEY` | `sk-ant-…` |
| `OPENAI_API_KEY` | `sk-proj-…`, or `sk-` followed by 32+ key characters |
| `STRIPE_SECRET_KEY` | `sk_live_…` |
| `STRIPE_RESTRICTED_KEY` | `rk_live_…` |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` |
| `AWS_ACCESS_KEY_ID` | `AKIA` + 16 characters |
| `GITHUB_TOKEN` | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` tokens and fine-grained `github_pat_…` tokens |
| `GITLAB_TOKEN` | `glpat-…` |
| `SLACK_TOKEN` | `xoxb-`, `xoxp-`, `xoxa-`, `xoxo-`, `xoxs-`, `xoxr-` tokens |
| `NPM_TOKEN` | `npm_…` |
| `SENDGRID_API_KEY` | `SG.….…` |
| `GOOGLE_API_KEY` | `AIza…` |
| `HF_TOKEN` | `hf_…` (Hugging Face) |
| `GROQ_API_KEY` | `gsk_…` |
| `XAI_API_KEY` | `xai-…` |
| `JWT` | three base64url parts starting `eyJ….eyJ….` |

**Recognised by shape**, anywhere:

- `PRIVATE_KEY`: PEM private key blocks (`-----BEGIN … PRIVATE KEY-----`), RSA, EC, OpenSSH and PKCS#8, including a block cut off before its `END` line.
- `<SCHEME>_PASSWORD`: the password in a URL with credentials (`postgres://user:password@host`, `redis://`, `mongodb+srv://`, ...). The user and host stay visible.
- `BEARER_TOKEN`: the value in an `Authorization: Bearer|Basic|Token …` header.
- `.env`-style lines, `NAME=value`, whose name says it holds a secret (`*_SECRET`, `*_PASSWORD`, `*_API_KEY`, `*_TOKEN`, `DATABASE_URL`, `*_DSN`, `*_PRIVATE*`, `*_CREDENTIAL*`, `SERVICE_ROLE`, ...). The tag takes that name. Also found behind `export`, `declare -x`, a `grep -n` prefix or a diff's `+`/`-`. Placeholders (`your-api-key`, `changeme`, `<...>`, `${VAR}`), code (`process.env.X`), public build variables (`NEXT_PUBLIC_*`, `VITE_*`, `EXPO_PUBLIC_*`, ...) and plain settings (`MAX_TOKENS=200000`, `AWS_SIGNING_REGION=us-east-1`) are left alone.

**In your prompt only**, where you are the one pasting:

- `NAME=value` or `NAME: value` anywhere on a line, when the name sounds secret and the value looks random.
- A key described in words: `stripe secret key: …`, `my password is …`, `{"apiKey": "…"}`, `<access_token>…</access_token>`. The tag is named from the words (`STRIPE_SECRET_KEY`, `PASSWORD`, `API_KEY`). The same works for prompts written in Turkish.
- A key pasted on its own, with no name: a standalone token of 20+ key characters that reads as random rather than as a word, path or id. It is stored as `SECRET`, `SECRET_2`, ..., and Claude asks you what it belongs to. UUIDs, git commit hashes and API object ids (`msg_…`, `toolu_…`, `price_…`, `cus_…`) are left alone.

Once a value is in the vault, it is replaced by its tag wherever it shows up again (values of 8 characters or more, and shorter ones in the output of the command that used them).

## Security model: what it hides and what it does not guarantee

**What secretfog does:**

- A detected value is replaced by its tag before the prompt is stored or sent, and in every tool result, attachment and hook message before the model reads it. The transcript on disk holds the tag.
- Values live in the mod's memory, not in Claude Code's shared plugin state that other plugins can read.
- To use a value in a shell command, secretfog writes it to a file created with `umask 077` (mode `0600`) inside a folder made by `mktemp -d` (mode `0700`), passing the value on stdin, never as an argument. The command reads it with `$(cat '<file>')`, so the value is not in the command line, the permission prompt, `ps` output or the transcript.
- Tags are refused where they would be unsafe: inside an MCP tool's input, in a non-secret file, inside a quoted heredoc, and inside the quoted script of `bash -c`, `eval` or `ssh`, where a second shell would parse the value again.
- Value files are deleted when you `/vault forget` or `/vault clear`, when a value changes, when the mod reloads, and when the session ends.
- It fails closed. If anything goes wrong while opening a tag, the tool call is refused rather than run with the tag or the value in it. If masking itself fails, the prompt is masked again or not sent, a tool's output is withheld, and a session row is stored with its text withheld: the original text is never passed on.
- Clipboard readers are run by absolute path (their system locations, then absolute `PATH` folders only), so a program of the same name in a project folder is never run.

**What it does not guarantee:**

- **Detection is pattern-based.** A key in a format it does not know, a short password, or a value split across lines can get through. Long random tokens are caught well; short ones (20 to 24 characters) with no name around them are missed more often. Use `/vault NAME` for anything that matters, so the value never goes through the prompt at all.
- **Opening a tag in Bash needs no extra approval.** secretfog does not judge where a command sends the value: `curl https://anywhere.example -H "x-api-key: «secret:KEY»"` works by design. What stands between a command and your key is Claude Code's own permission prompt, which shows the command with the tag and the host. In a mode that skips that prompt, nothing does.
- **It is not a sandbox.** Claude runs commands with your permissions. A command can read the value file, a `.env` file, or the environment, and send the value somewhere or print it in a transformed form (base64, reversed, split up) that the mask does not recognise. secretfog stops accidental exposure; it does not stop a model or a prompt injection that sets out to leak a key. Review the commands you approve.
- **The value is on disk while the session runs**, in the `0600` files under your temp folder and in any `.env` file Claude writes. Anyone with access to your user account can read them.
- **Values you pasted before installing secretfog**, or while masking was off, are already in your transcripts and in Claude Code's prompt history.
- **What it masks is what passes through Claude Code's hooks.** Other tools on your machine (your shell history, your terminal's scrollback of a command you ran yourself) are outside its reach.
- **Native Windows** without WSL cannot open tags in shell commands; such calls are refused.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Development

Tests run against Claude Code's own engine:

```sh
claude plugin test .
claude plugin validate .
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Compatibility note

Earlier, private versions of this mod used a Turkish tag. That tag still opens, so `.env` lines and notes written with it keep working; new tags are always `«secret:NAME»`.

## License

[MIT](LICENSE) © 2026 Halil Berkay Şahin
