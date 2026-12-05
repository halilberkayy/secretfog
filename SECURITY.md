# Security policy

secretfog exists to keep secrets out of a model's context, so a way around it is a security bug.

## What counts

- A value secretfog detects that still reaches the model or the transcript.
- A tag opened where it should be refused (an MCP tool input, a non-secret file, a script another shell parses again).
- A value that lands on a command line, in a world-readable file, or survives the cleanup at session end.
- Anything that makes a tool call run with a tag or a value after an error, rather than being refused.

A secret format secretfog does not detect at all is a missing feature, not a vulnerability: open an issue with a fake example.

The limits listed under "What it does not guarantee" in the README are known and by design (for example, a command that deliberately reads a value file and prints it encoded).

## Reporting

Please report privately through [GitHub's private vulnerability reporting](https://github.com/halilberkayy/secretfog/security/advisories/new). Do not open a public issue.

Include the Claude Code version, the secretfog version, your OS, and the smallest prompt, command or file (with **fake** values) that shows the problem. Never send a real key.

You can expect a first answer within 7 days. Fixes are released as a patch version and credited in the changelog unless you ask otherwise.

## Supported versions

Only the latest release gets security fixes.
