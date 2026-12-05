import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, ToolCallInput, ToolCallResult } from 'claude-code'

import { MISSING_HINT, readClipboard } from './clipboard'
import { mask, maskDeep } from './mask'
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

// The vault's values live in module memory only (a value in $.state is
// readable by every plugin); a reload empties it, and the next .env read
// fills it again.
// `opened`: the names each call opened, by tool_use_id, so its result row hides them however short.
type Ctx = { vault: Vault; dir?: Promise<string>; written: Map<string, string>; opened: Map<string, string[]> }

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

// Each named value written to its own 0600 file, so a command reads it with
// $(cat ...) and the value never stands in the command line.
async function writeValues($: EngineInterface, ctx: Ctx, names: readonly string[]): Promise<string> {
  // A failed mktemp is not kept: the next call tries again.
  ctx.dir ??= makeDir($).catch(err => {
    ctx.dir = undefined
    throw err
  })
  const dir = await ctx.dir
  for (const name of names) {
    const value = ctx.vault.get(name) as string
    if (ctx.written.get(name) === value) continue
    const ran = await $.process.run(['/bin/sh', '-c', 'umask 077 && cat > "$1"', 'secretfog', `${dir}/${name}`], {
      stdin: value,
    })
    if (ran.exitCode !== 0) throw new Error(`could not write ${name}`)
    ctx.written.set(name, value)
  }
  return dir
}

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

// Tags in the call's input opened to their values (and the names opened, so the
// call's own output hides them again however short); null leaves it as it was.
async function openInput(
  $: EngineInterface,
  ctx: Ctx,
  e: ToolCallInput,
): Promise<{ input: ToolCallInput; names: string[] } | { deny: string } | null> {
  if (e.tool === 'Bash') {
    const names = tagNames(e.command)
    if (names.length === 0) return null
    const absent = missing(ctx, names)
    if (absent) return { deny: absent }
    const dir = await writeValues($, ctx, names)
    const placed = placeInShell(e.command, name => `${dir}/${name}`)
    return 'error' in placed ? { deny: `secretfog: ${placed.error}` } : { input: { ...e, command: placed.command }, names }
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

// A file whose name left the vault, or whose value changed, is removed at once
// rather than waiting for the session to end.
async function prune($: EngineInterface, ctx: Ctx) {
  if (!ctx.dir || ctx.written.size === 0) return
  const dir = await ctx.dir.catch(() => null)
  if (!dir) return
  for (const [name, value] of [...ctx.written]) {
    if (ctx.vault.get(name) === value) continue
    await $.process.run(['/bin/rm', '-f', `${dir}/${name}`]).catch(() => undefined)
    ctx.written.delete(name)
  }
}

const SECTION_ID = 'secretfog:vault'

function vaultNote(names: readonly string[]): string {
  return [
    '# Secret vault (secretfog)',
    `Secrets the user shared are held outside this conversation; you see each one only as a tag. In the vault now: ${names.map(tag).join(', ')}.`,
    `- In Bash, write the tag where the value goes: \`printf %s ${tag('NAME')} | vercel env add NAME production\`, \`curl -H "Authorization: Bearer ${tag('NAME')}" ...\`. Just before the command runs the tag is read from a private file; the command you wrote is what the transcript keeps. In a heredoc use an unquoted one (<<EOF), never <<'EOF'.`,
    `- Write and Edit open tags only in secret files (.env, .env.local, *.pem, credentials.json): \`NAME=${tag('NAME')}\` in .env stores the real value. In source code read it from the environment (process.env.NAME); a tag there is refused.`,
    '- A value pasted with no name is held as SECRET, SECRET_2, ...: if it is not clear which service it belongs to, ask the user, then give it its real name where it lands (X_API_KEY=<that tag> in .env).',
    '- A value that comes back in any output is turned into its tag again. Do not try to print or decode a value. If a secret you need is not in the vault, ask the user to copy it and run /vault NAME; never ask them to paste it into the chat.',
  ].join('\n')
}

export const register: Register = on => {
  const ctx: Ctx = { vault: new Vault(), written: new Map(), opened: new Map() }
  // The folder is gone: what was written there has to be written again.
  const forgetFiles = () => {
    ctx.dir = undefined
    ctx.written.clear()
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
      description: 'Secret vault: /vault NAME stores the clipboard as NAME; /vault lists; /vault forget NAME; /vault clear',
      argumentHint: '[NAME | forget NAME | clear]',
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
    const ran: ToolCallResult = await next(opened ? opened.input : e)
    if (ran.deny !== undefined) return ran
    if (await read($, isOff)) return ran
    const m = maskDeep(ran.result, ctx.vault, opened ? opened.names : [])
    if (!m) return ran
    await note($, m.count, String(e.tool).split('__').pop() ?? String(e.tool))
    // A failed command prints the value too (curl -v, a stack trace): its record is masked the same way.
    if (ran.isError) return { ...ran, result: m.value as never }
    return ran.context ? { result: m.value as never, context: ran.context } : { result: m.value as never }
  }).catch(async ($, e, next) => {
    // A failure before the tool ran: a call that carries a tag is refused.
    if (!next.called && HAS_TAG.test(JSON.stringify(e))) return { deny: 'secretfog: a tag could not be opened, so the tool did not run.' }
    // Otherwise the result (replayed when the tool already ran, never run twice)
    // is masked here without side effects, or withheld: never passed on as it is.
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
    return { sections: [...sections, { id: SECTION_ID, text: vaultNote(ctx.vault.names()), scope: 'session' as const }] }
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
    const [first = '', second = ''] = e.args.trim().split(/\s+/)
    const verb = first.toLowerCase()
    if (!first) {
      const names = ctx.vault.names()
      return {
        text:
          names.length > 0
            ? `In the vault: ${names.map(tag).join(', ')}`
            : 'The vault is empty. Copy a key and run /vault NAME (for example /vault GEMINI_API_KEY), or paste it into the prompt.',
      }
    }
    if (verb === 'forget') {
      const name = second.toUpperCase()
      const gone = ctx.vault.forget(name)
      await prune($, ctx)
      return { text: gone ? `${name} removed from the vault.` : `${name} is not in the vault.` }
    }
    if (verb === 'clear') {
      ctx.vault.clear()
      ctx.written.clear()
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
    const clip = await readClipboard($)
    if ('isMissing' in clip) return { text: `${MISSING_HINT} (tried: ${clip.tried.join(', ')})` }
    if ('isEmpty' in clip) return { text: `The clipboard is empty; copy the key first, then run /vault ${name}` }
    const value = clip.value
    if (value.length > 16384) return { text: 'The clipboard text is too long for a key (over 16 KB); nothing was stored.' }
    ctx.vault.set(name, value)
    await prune($, ctx)
    return {
      text:
        `🔑 ${name} is in the vault (from the clipboard, ${value.length} characters). Refer to it as ${tag(name)} when talking to Claude; Claude uses it without seeing it.` +
        (second ? '\nNote: the second word you typed was ignored; the value always comes from the clipboard.' : ''),
    }
  })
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
