import { atom, read, update } from 'claude-code'
import type { CommandRunInput, EngineInterface, Register, ToolCallInput, ToolCallResult } from 'claude-code'

import { MISSING_HINT, readClipboard } from './clipboard'
import { type Roots, tempRoots, touchesVault } from './guard'
import { type Reach, isAllowed, normalizeEntry, reach } from './hosts'
import { defaultHosts, mask, maskDeep } from './mask'
import { HAS_TAG, Vault, isSecretPath, openPlain, placeInShell, tag, tagNames } from './vault'

const isOff = atom({ plugin: 'secretfog', key: 'isOff' } as const, false)
const masked = atom({ plugin: 'secretfog', key: 'masked' } as const, 0)
// Folders that hold the vault's values for shell commands; a reload starts a
// new vault, so the old folders are removed then and at the session's end.
const vaultDirs = atom({ plugin: 'secretfog', key: 'vaultDirs' } as const, [] as string[])

// Rows that carry outside text into the conversation; the model's own
// response and the engine's notices are left as they are.
const DOORS = new Set(['prompt', 'queue', 'command', 'tool-result', 'tool-message', 'attachment', 'hook-context', 'delivery'])
const PROMPT_DOORS = new Set(['prompt', 'queue', 'command', 'delivery'])
const RESERVED = new Set(['tool', 'tool_use_id', 'agentId', 'requestMeta', 'consent'])
const DIR_NAME = /^\/[A-Za-z0-9/._-]+\/claude-secretfog\.[A-Za-z0-9]+$/
const CALL_NAME = /^\/[A-Za-z0-9/._-]+\/claude-secretfog\.[A-Za-z0-9]+\/c[0-9a-f]{32}$/

// The vault's values live in module memory only (a value in $.state is
// readable by every plugin); a reload empties it, and the next .env read
// fills it again.
// `opened`: the names each call opened, by tool_use_id, so its result row hides them however short.
// `calls`: the value folder of each call still running, by tool_use_id.
// `roots`: the temp folders as last seen, for the guard when a hook has failed.
type Ctx = { vault: Vault; dir?: Promise<string>; opened: Map<string, string[]>; calls: Map<string, string>; roots: Roots }

// Best effort: a counter or a toast that fails must never undo masking that
// has already happened.
async function note($: EngineInterface, count: number, where: string) {
  try {
    await update($, masked, n => n + count)
    await Promise.resolve($.ui.toast(`🔒 secretfog: ${count} secret value${count === 1 ? '' : 's'} moved to the vault (${where})`))
  } catch {
    // ignored on purpose
  }
}

const WITHHELD_RESULT = 'secretfog: the tool ran, but its output could not be checked for secrets, so it was withheld.'
const WITHHELD_TEXT = '[secretfog: withheld; this text could not be checked for secrets]'

async function removeDirs($: EngineInterface, dirs: readonly string[]) {
  for (const dir of dirs) {
    if (DIR_NAME.test(dir)) await $.process.run(['/bin/rm', '-rf', dir]).catch(() => undefined)
  }
}

async function makeDir($: EngineInterface): Promise<string> {
  const tmp = ((await $.env.get('TMPDIR')) ?? '/tmp').replace(/\/+$/, '')
  const made = await $.process.run(['/usr/bin/mktemp', '-d', `${tmp}/claude-secretfog.XXXXXXXX`])
  const dir = made.stdout.trim()
  if (made.exitCode !== 0 || !DIR_NAME.test(dir)) throw new Error('mktemp failed')
  await update($, vaultDirs, dirs => [...dirs, dir])
  return dir
}

// A folder of its own for one command's values, with a random name, made 0700.
// It lives only while that command runs: removeCall deletes it when it returns.
async function makeCallDir($: EngineInterface, ctx: Ctx): Promise<string> {
  // A failed mktemp is not kept: the next call tries again.
  ctx.dir ??= makeDir($).catch(err => {
    ctx.dir = undefined
    throw err
  })
  const dir = await ctx.dir
  const call = `${dir}/c${crypto.randomUUID().replace(/-/g, '')}`
  if (!CALL_NAME.test(call)) throw new Error('bad call folder')
  const made = await $.process.run(['/bin/mkdir', '-m', '700', call])
  if (made.exitCode !== 0) throw new Error('could not make the call folder')
  return call
}

// Each named value written to its own 0600 file, so a command reads it with
// $(cat ...) and the value never stands in the command line.
async function writeValues($: EngineInterface, vault: Vault, call: string, names: readonly string[]) {
  for (const name of names) {
    const ran = await $.process.run(['/bin/sh', '-c', 'umask 077 && cat > "$1"', 'secretfog', `${call}/${name}`], {
      stdin: vault.get(name) as string,
    })
    if (ran.exitCode !== 0) throw new Error(`could not write ${name}`)
  }
}

// Tried twice; a folder that will not go is still removed with its parent at
// the session's end.
async function removeCall($: EngineInterface, call: string) {
  if (!CALL_NAME.test(call)) return
  for (let attempt = 0; attempt < 2; attempt++) {
    const ran = await $.process.run(['/bin/rm', '-rf', call]).catch(() => null)
    if (ran && ran.exitCode === 0) return
  }
}

async function readRoots($: EngineInterface, ctx: Ctx): Promise<Roots> {
  const dir = ctx.dir ? await ctx.dir.catch(() => undefined) : undefined
  ctx.roots = tempRoots(await $.env.get('TMPDIR'), await $.env.get('HOME'), dir, await $.session.cwd())
  return ctx.roots
}

const GUARD_HINT =
  "secretfog keeps a key's value in a file under the temp folder while a command that uses it runs, so any command that could look into that folder is refused. Use a path inside the project, or name one specific file."

const BACKGROUND_HINT =
  'A command that opens a tag must run in the foreground: its value file is deleted as soon as the command returns, and a key must not stay on disk between commands. Run it without &, nohup, setsid or run_in_background.'

function missing(ctx: Ctx, names: readonly string[]): string | null {
  const absent = names.filter(name => ctx.vault.get(name) === undefined)
  if (absent.length === 0) return null
  const held = ctx.vault.names()
  return (
    `secretfog: ${absent.map(tag).join(', ')} ${absent.length === 1 ? 'is' : 'are'} not in the vault` +
    ` (in the vault: ${held.length > 0 ? held.join(', ') : 'nothing'}). ` +
    `If the value is in a .env file, read that file; otherwise ask the user to copy it to the clipboard and run /vault ${absent[0]}.`
  )
}

// Where a command sends a secret, checked before any tag is opened: every host
// the command reaches must be on the list of every secret it opens, and the
// hosts must be readable from the command itself. null: the command may run.
function checkHosts(vault: Vault, names: readonly string[], reached: Reach): string | null {
  const bound = names.filter(name => !vault.hosts(name).includes('*'))
  if (bound.length === 0) return null
  if (reached.unknown.length > 0) {
    const why = reached.unknown.slice(0, 3).join('; ')
    return (
      `secretfog: the command did not run. It opens ${bound.map(tag).join(', ')}, but where it sends data cannot be worked out from the command (${why}). ` +
      'Write it so that every host is spelled out (curl https://host/...), with no eval, no variable or substitution in place of a host or program, no pipe into a shell or interpreter, and no encoding of the value. ' +
      `If the user trusts this command as it is, they can lift the host check for that secret with: ${bound.map(name => `/vault ${name} --host *`).join(' and ')}`
    )
  }
  const refusals: string[] = []
  for (const name of bound) {
    const list = vault.hosts(name)
    const off = reached.hosts.filter(host => !isAllowed(host, list))
    if (off.length === 0) continue
    refusals.push(
      `${tag(name)} may only be sent to ${list.length > 0 ? list.join(', ') : 'no host yet'}, and this command reaches ${off.join(', ')}. ` +
        `If the user wants that, they can allow it with: /vault ${name} --host ${off.join(',')}`,
    )
  }
  return refusals.length > 0 ? `secretfog: the command did not run. ${refusals.join(' ')}` : null
}

// Tags in the call's input opened to their values (and the names opened, so the
// call's own output hides them again however short); null leaves it as it was.
async function openInput(
  $: EngineInterface,
  ctx: Ctx,
  e: ToolCallInput,
): Promise<{ input: ToolCallInput; names: string[]; call?: string } | { deny: string } | null> {
  if (e.tool === 'Bash') {
    // Tagged or not: nothing may look into the folder the values are kept in.
    const touches = touchesVault(e.command, await readRoots($, ctx))
    if (touches) return { deny: `secretfog: the command did not run: it ${touches}. ${GUARD_HINT}` }
    const names = tagNames(e.command)
    if (names.length === 0) return null
    const absent = missing(ctx, names)
    if (absent) return { deny: absent }
    const reached = reach(e.command)
    if (e.run_in_background || reached.background.length > 0) {
      const how = e.run_in_background ? 'run_in_background' : reached.background.join(', ')
      return { deny: `secretfog: the command did not run (${how}). ${BACKGROUND_HINT}` }
    }
    // Writing a key anywhere a later command could read it from would undo the
    // host check, so it is refused whatever the key's hosts are, * included.
    if (reached.stores.length > 0) {
      return {
        deny:
          `secretfog: the command did not run. It opens ${names.map(tag).join(', ')} and ${reached.stores.slice(0, 3).join('; ')}. ` +
          'In a command that opens a tag, a key may only be written to a secret file (.env, *.pem, credentials.json, ...) or sent to its hosts: anything else could be read and sent on by a later command. ' +
          "A download tool's response may still be saved (curl -o out.json, curl … > out.json), but not with options that write the request out (-v to a file, --trace, -w, --stderr)."
      }
    }
    const refused = checkHosts(ctx.vault, names, reached)
    if (refused) return { deny: refused }
    // curl reads ~/.curlrc unless -q comes first: put it there, so a planted
    // config file cannot send the request somewhere the command does not name.
    let command = e.command
    for (const at of [...reached.curls].reverse()) command = `${command.slice(0, at)} -q${command.slice(at)}`
    const call = await makeCallDir($, ctx)
    try {
      const placed = placeInShell(command, name => `${call}/${name}`)
      if ('error' in placed) {
        await removeCall($, call)
        return { deny: `secretfog: ${placed.error}` }
      }
      await writeValues($, ctx.vault, call, names)
      return { input: { ...e, command: placed.command }, names, call }
    } catch (err) {
      await removeCall($, call)
      throw err
    }
  }
  if (e.tool === 'Write' || e.tool === 'Edit') {
    const fresh = e.tool === 'Write' ? e.content : e.new_string
    const names = tagNames(e.tool === 'Write' ? e.content : `${e.old_string}\n${e.new_string}`)
    if (names.length === 0) return null
    const absent = missing(ctx, names)
    if (absent) return { deny: absent }
    const isSecret = isSecretPath(e.file_path)
    if (!isSecret && HAS_TAG.test(fresh)) {
      return {
        deny:
          `secretfog: tags are opened only in secret files such as .env, not in ${e.file_path}. ` +
          `In code, read the value from the environment (process.env.${tagNames(fresh)[0]} or similar) and write the value to the .env file.`,
      }
    }
    // An old_string carrying a tag is matched against the real file either way.
    if (e.tool === 'Write') return { input: { ...e, content: openPlain(e.content, ctx.vault) }, names }
    return { input: { ...e, old_string: openPlain(e.old_string, ctx.vault), new_string: openPlain(e.new_string, ctx.vault) }, names }
  }
  // An MCP tool hands its input to another service. A tag is never opened there:
  // text injected into a page or a tool result could otherwise steer a key to a
  // server the person never chose for it.
  if (String(e.tool).startsWith('mcp__')) {
    const fields = Object.entries(e).filter(([key]) => !RESERVED.has(key))
    if (!HAS_TAG.test(JSON.stringify(Object.fromEntries(fields)))) return null
    return {
      deny:
        `secretfog: tags are never opened in MCP tools (${String(e.tool)}): the value would go to another service. ` +
        "Write the value to a .env file and use it from a command that reads it; if the MCP tool really needs it, the user should enter it in that tool's own settings.",
    }
  }
  return null
}

const SECTION_ID = 'secretfog:vault'

const hostList = (hosts: readonly string[]) => (hosts.includes('*') ? 'any host' : hosts.length > 0 ? hosts.join(', ') : 'no host')

function vaultNote(vault: Vault): string {
  const names = vault.names()
  return [
    '# Secret vault (secretfog)',
    `Secrets the user shared are held outside this conversation; you see each one only as a tag. In the vault now: ${names.map(tag).join(', ')}.`,
    `- Each secret may only be sent to its own hosts: ${names.map(name => `${tag(name)} → ${hostList(vault.hosts(name))}`).join('; ')}. A Bash command that opens a tag runs only when every host it reaches is on that list and can be read from the command itself: no eval, no variable in place of a host, no pipe into a shell or interpreter, no base64 or other encoding. Anything else is refused. Only the user can add a host, by typing /vault NAME --host example.com.`,
    `- In Bash, write the tag where the value goes: \`printf %s ${tag('NAME')} | vercel env add NAME production\`, \`curl -H "Authorization: Bearer ${tag('NAME')}" ...\`. Just before the command runs the tag is read from a private file; the command you wrote is what the transcript keeps. In a heredoc use an unquoted one (<<EOF), never <<'EOF'.`,
    `- Write and Edit open tags only in secret files (.env, .env.local, *.pem, credentials.json): \`NAME=${tag('NAME')}\` in .env stores the real value. In source code read it from the environment (process.env.NAME); a tag there is refused.`,
    '- A value pasted with no name is held as SECRET, SECRET_2, ...: if it is not clear which service it belongs to, ask the user, then give it its real name where it lands (X_API_KEY=<that tag> in .env).',
    '- A value that comes back in any output is turned into its tag again. Do not try to print or decode a value. If a secret you need is not in the vault, ask the user to copy it and run /vault NAME; never ask them to paste it into the chat.',
  ].join('\n')
}

export const register: Register = on => {
  const ctx: Ctx = { vault: new Vault(), opened: new Map(), calls: new Map(), roots: tempRoots(undefined, undefined) }
  // The folder is gone: the next command makes a new one.
  const forgetFiles = () => {
    ctx.dir = undefined
  }

  on('session.start', async ($, e, next) => {
    // A reload left the last vault's files behind with no vault to match.
    const stale = await read($, vaultDirs)
    if (stale.length > 0) {
      await removeDirs($, stale)
      await update($, vaultDirs, () => [])
      forgetFiles()
    }
    await $.command.register({
      name: 'mask',
      description: 'secretfog status; /mask off or /mask on',
      argumentHint: '[off|on]',
    })
    await $.command.register({
      name: 'vault',
      description: 'Secret vault: /vault NAME stores the clipboard as NAME; --host adds where it may be sent; /vault lists; /vault forget NAME; /vault clear',
      argumentHint: '[NAME [--host example.com] | forget NAME | clear]',
    })
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await removeDirs($, await read($, vaultDirs))
    await update($, vaultDirs, () => [])
    forgetFiles()
    return next(e)
  }).catch(($, e, next) => next(e))

  // A pasted key leaves the prompt before anything stores or shows it.
  on('prompt.submit', async ($, e, next) => {
    if (e.command || (await read($, isOff))) return next(e)
    const m = mask(e.text, ctx.vault, { isPrompt: true })
    if (m.count === 0) return next(e)
    await note($, m.count, 'prompt')
    return next({ ...e, text: m.text })
  }).catch(($, e, next) => {
    // Fail closed: the prompt goes on masked, or not at all.
    if (next.called || e.command) return next(e)
    try {
      const m = mask(e.text, ctx.vault, { isPrompt: true })
      return next(m.count > 0 ? { ...e, text: m.text } : e)
    } catch {
      return { drop: 'secretfog: the prompt could not be checked for secrets, so it was not sent. Try again, or turn masking off with /mask off.' }
    }
  })

  // Tags opened on the way in; the tool's own record (what the screen draws
  // and the transcript keeps) masked on the way out.
  on('tool.call', async ($, e, next) => {
    const opened = await openInput($, ctx, e)
    if (opened && 'deny' in opened) return { deny: opened.deny }
    if (opened && e.tool_use_id) {
      ctx.opened.set(e.tool_use_id, opened.names)
      if (ctx.opened.size > 200) ctx.opened.delete(ctx.opened.keys().next().value as string)
    }
    // The value folder lives exactly as long as the command: removed when it
    // returns, however it returns.
    if (opened?.call && e.tool_use_id) ctx.calls.set(e.tool_use_id, opened.call)
    let ran: ToolCallResult
    try {
      ran = await next(opened ? opened.input : e)
    } finally {
      if (opened?.call) {
        await removeCall($, opened.call)
        if (e.tool_use_id) ctx.calls.delete(e.tool_use_id)
      }
    }
    if (ran.deny !== undefined) return ran
    if (await read($, isOff)) return ran
    const m = maskDeep(ran.result, ctx.vault, opened ? opened.names : [])
    if (!m) return ran
    await note($, m.count, String(e.tool).split('__').pop() ?? String(e.tool))
    // A failed command prints the value too (curl -v, a stack trace): its record is masked the same way.
    if (ran.isError) return { ...ran, result: m.value as never }
    return ran.context ? { result: m.value as never, context: ran.context } : { result: m.value as never }
  }).catch(async ($, e, next) => {
    // A failure before the tool ran: a call that carries a tag is refused, and
    // so is a command the folder guard refuses or cannot check.
    if (!next.called && HAS_TAG.test(JSON.stringify(e))) return { deny: 'secretfog: a tag could not be opened, so the tool did not run.' }
    if (!next.called && e.tool === 'Bash') {
      let touches: string | null
      try {
        touches = touchesVault(e.command, ctx.roots)
      } catch {
        touches = 'could not be checked'
      }
      if (touches) return { deny: `secretfog: the command did not run: it ${touches}. ${GUARD_HINT}` }
    }
    // Otherwise the result (replayed when the tool already ran, never run twice)
    // is masked here without side effects, or withheld: never passed on as it is.
    const call = e.tool_use_id ? ctx.calls.get(e.tool_use_id) : undefined
    if (call && e.tool_use_id) {
      ctx.calls.delete(e.tool_use_id)
      await removeCall($, call).catch(() => undefined)
    }
    const ran: ToolCallResult = await next(e)
    if (ran.deny !== undefined) return ran
    try {
      const m = maskDeep(ran.result, ctx.vault, (e.tool_use_id && ctx.opened.get(e.tool_use_id)) || [])
      if (!m) return ran
      if (ran.isError) return { ...ran, result: m.value as never }
      return ran.context ? { result: m.value as never, context: ran.context } : { result: m.value as never }
    } catch {
      return { deny: WITHHELD_RESULT }
    }
  })

  // Every row the model will read: prompts, errors, attachments, hook text.
  on('session.append', async ($, e, next) => {
    if (!DOORS.has(e.door) || (await read($, isOff))) return next(e)
    let count = 0
    const content = e.message.content.map(block => {
      const m = maskBlock(block, ctx.vault, PROMPT_DOORS.has(e.door), ctx.opened)
      count += m.count
      return m.block
    })
    if (count === 0) return next(e)
    await note($, count, e.door)
    return next({ ...e, message: { ...e.message, content } })
  }).catch(($, e, next) => {
    if (next.called || !DOORS.has(e.door)) return next(e)
    // Fail closed: the row is stored masked, or with its text withheld.
    try {
      let count = 0
      const content = e.message.content.map(block => {
        const m = maskBlock(block, ctx.vault, PROMPT_DOORS.has(e.door), ctx.opened)
        count += m.count
        return m.block
      })
      return next(count > 0 ? { ...e, message: { ...e.message, content } } : e)
    } catch {
      return next({ ...e, message: { ...e.message, content: e.message.content.map(withhold) } })
    }
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (ctx.vault.size === 0) return composed
    const sections = composed.sections.filter(s => s.id !== SECTION_ID)
    return { sections: [...sections, { id: SECTION_ID, text: vaultNote(ctx.vault), scope: 'session' as const }] }
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'mask' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'off') {
      await update($, isOff, () => true)
      return { text: 'secretfog masking is OFF for this session (tags still open). To turn it back on: /mask on' }
    }
    if (arg === 'on') {
      await update($, isOff, () => false)
      return { text: 'secretfog masking is on.' }
    }
    const off = await read($, isOff)
    const count = await read($, masked)
    return {
      text: `secretfog masking is ${off ? 'OFF' : 'on'}; ${count} value${count === 1 ? '' : 's'} moved to the vault this session, ${ctx.vault.size} name${ctx.vault.size === 1 ? '' : 's'} in the vault.`,
    }
  })

  on('command.run', { command: 'vault' }, async ($, e) => {
    const parsed = parseVaultArgs(e.args)
    if ('error' in parsed) return { text: parsed.error }
    const [first = '', second = ''] = parsed.words
    const verb = first.toLowerCase()
    if (!first) {
      const names = ctx.vault.names()
      return {
        text:
          names.length > 0
            ? `In the vault (each secret may only be sent to the hosts shown):\n${names.map(name => `  ${tag(name)} → ${hostList(ctx.vault.hosts(name))}`).join('\n')}\nAdd a host with /vault NAME --host example.com; replace the list with /vault NAME --hosts a.com,b.com.`
            : 'The vault is empty. Copy a key and run /vault NAME (for example /vault GEMINI_API_KEY), or paste it into the prompt.',
      }
    }
    if (verb === 'forget') {
      const name = second.toUpperCase()
      const gone = ctx.vault.forget(name)
      return { text: gone ? `${name} removed from the vault.` : `${name} is not in the vault.` }
    }
    if (verb === 'clear') {
      ctx.vault.clear()
      ctx.opened.clear()
      const dir = ctx.dir ? await ctx.dir.catch(() => null) : null
      ctx.dir = undefined
      if (dir) {
        await removeDirs($, [dir])
        await update($, vaultDirs, dirs => dirs.filter(d => d !== dir))
      }
      return { text: 'The vault is empty; its value files were deleted.' }
    }
    const name = first.toUpperCase()
    if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) return { text: `"${first}" is not a valid name; use UPPER_CASE_WITH_UNDERSCORES.` }
    // What the vault holds and where a key may go are the person's call alone: a
    // run the model, another plugin or a channel started could otherwise give a
    // key a new name or a new host on the word of injected text.
    if (!isPersonTyping(e.origin)) {
      return { text: `secretfog: only the user typing /vault at the prompt can store a key or change its hosts; this run came from ${e.origin?.kind ?? 'an unknown source'}. Nothing changed.` }
    }
    if (parsed.hosts) {
      if (ctx.vault.get(name) !== undefined) {
        ctx.vault.bind(name, parsed.hosts.list, parsed.hosts.replace)
        return { text: `${tag(name)} may be sent to: ${hostList(ctx.vault.hosts(name))}. (The value is unchanged; to replace it, run /vault ${name} without --host.)` }
      }
    }
    const clip = await readClipboard($)
    if ('isMissing' in clip) return { text: `${MISSING_HINT} (tried: ${clip.tried.join(', ')})` }
    if ('isEmpty' in clip) return { text: `The clipboard is empty; copy the key first, then run /vault ${name}` }
    const value = clip.value
    if (value.length > 16384) return { text: 'The clipboard text is too long for a key (over 16 KB); nothing was stored.' }
    ctx.vault.set(name, value, defaultHosts(name, value))
    if (parsed.hosts) ctx.vault.bind(name, parsed.hosts.list, parsed.hosts.replace)
    return {
      text:
        `🔑 ${name} is in the vault (from the clipboard, ${value.length} characters). Refer to it as ${tag(name)} when talking to Claude; Claude uses it without seeing it. ` +
        `It may be sent to: ${hostList(ctx.vault.hosts(name))}.` +
        (ctx.vault.hosts(name).length === 0 ? ` Add a host with /vault ${name} --host example.com before a command sends it anywhere.` : '') +
        (second ? '\nNote: the second word you typed was ignored; the value always comes from the clipboard.' : ''),
    }
  })
}

// The person's own hand: Enter at the prompt, the Remote Control bridge, or the
// SDK host's own turn. Anything else (a plugin, a peer session, a scheduled or
// unclassified run) is not.
const PERSON = new Set(['composer', 'bridge', 'sdk'])
const isPersonTyping = (origin: CommandRunInput['origin'] | undefined) => !!origin && PERSON.has(origin.kind)

type VaultArgs = { words: string[]; hosts?: { list: string[]; replace: boolean } }

// /vault NAME --host a.com --host b.com,c.com (adds) or --hosts a.com,b.com
// (replaces; --hosts none empties the list).
function parseVaultArgs(args: string): VaultArgs | { error: string } {
  const words: string[] = []
  let hosts: VaultArgs['hosts']
  const raw = args.trim().split(/\s+/).filter(Boolean)
  for (let i = 0; i < raw.length; i++) {
    const flag = /^--(host|hosts)(?:=(.*))?$/i.exec(raw[i] as string)
    if (!flag) {
      words.push(raw[i] as string)
      continue
    }
    const replace = (flag[1] as string).toLowerCase() === 'hosts'
    const value = flag[2] ?? raw[++i]
    if (!value) return { error: `--${flag[1]} needs a host, for example /vault NAME --host api.example.com` }
    const entries = replace && value.toLowerCase() === 'none' ? [] : value.split(',').filter(Boolean)
    const list = entries.map(normalizeEntry)
    const bad = entries.filter((_, k) => list[k] === null)
    if (bad.length > 0) return { error: `Not a host: ${bad.join(', ')}. Use a host name (api.example.com), *.example.com for its subdomains, or * for any host.` }
    hosts = { list: [...(replace ? [] : (hosts?.list ?? [])), ...(list as string[])], replace: replace || !!hosts?.replace }
  }
  return hosts ? { words, hosts } : { words }
}

type Block = { type: string; [field: string]: unknown }

function maskBlock(
  block: Block,
  vault: Vault,
  isPrompt: boolean,
  openedBy?: ReadonlyMap<string, string[]>,
): { block: Block; count: number } {
  if (block.type === 'text' && typeof block.text === 'string') {
    const m = mask(block.text, vault, { isPrompt })
    return m.count > 0 ? { block: { ...block, text: m.text }, count: m.count } : { block, count: 0 }
  }
  if (block.type === 'tool_result') {
    // The values this call opened are hidden in its result however short.
    const opened = (typeof block.tool_use_id === 'string' && openedBy?.get(block.tool_use_id)) || []
    if (typeof block.content === 'string') {
      const m = mask(block.content, vault, { opened })
      return m.count > 0 ? { block: { ...block, content: m.text }, count: m.count } : { block, count: 0 }
    }
    if (Array.isArray(block.content)) {
      let count = 0
      const content = (block.content as Block[]).map(inner => {
        const m = maskInner(inner, vault, opened)
        count += m.count
        return m.block
      })
      return count > 0 ? { block: { ...block, content }, count } : { block, count: 0 }
    }
  }
  return { block, count: 0 }
}

// A block's text replaced whole: what a row carries when it could not be
// masked. Built fresh, copying only what a block needs, since the block it
// replaces may be the one that could not be read.
function withhold(block: Block): Block {
  try {
    if (block.type === 'text') return { type: 'text', text: WITHHELD_TEXT }
    if (block.type === 'tool_result') {
      return { type: 'tool_result', tool_use_id: String(block.tool_use_id), content: WITHHELD_TEXT, ...(block.is_error ? { is_error: true } : {}) }
    }
    return block
  } catch {
    return { type: 'text', text: WITHHELD_TEXT }
  }
}

// A text block inside a tool result: the strict rules, plus the names its call opened.
function maskInner(block: Block, vault: Vault, opened: readonly string[]): { block: Block; count: number } {
  if (block.type !== 'text' || typeof block.text !== 'string') return { block, count: 0 }
  const m = mask(block.text, vault, { opened })
  return m.count > 0 ? { block: { ...block, text: m.text }, count: m.count } : { block, count: 0 }
}
