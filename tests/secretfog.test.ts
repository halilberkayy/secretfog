import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { mask } from '../hooks/mask'
import { Vault, placeInShell, tag } from '../hooks/vault'

// Built at run time so this file holds no key-shaped literal itself.
const KEY = 'sk-' + 'ant-' + 'api03-' + 'A'.repeat(40)
const GH = 'gh' + 'p_' + 'b'.repeat(36)
const GEMINI = 'q7Rk2' + 'x9Lm4' + 'Vt8Wn3Zp'
// The tag of earlier versions, built in pieces for the same reason.
const oldTag = (name: string) => '«s' + 'ır:' + name + '»'

const DIR = '/tmp/claude-secretfog.TEST1234'
type Run = { argv: readonly string[]; init?: { stdin?: string } }
type Call = Record<string, string>

function out(stdout: string) {
  return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
}

// Everything beneath the plugin a test needs, registered before the first
// call on $: the host's TMPDIR and platform, mktemp, the 0600 writes and the
// clipboard, the tool itself (answering through `tool`), and what a prompt became.
function rig(on: Parameters<TestBody>[1]) {
  const r = {
    files: new Map<string, string>(),
    calls: [] as Call[],
    prompt: '',
    clipboard: '',
    removed: [] as string[],
    runs: [] as Run[],
    tool: (_e: Call): unknown => ({ result: { stdout: '', stderr: '' } }),
  }
  on('ui.toast', () => ({ value: undefined }) as never)
  on('env.get', () => ({ value: '/tmp/' }) as never)
  on('session.info', () => ({ value: { platform: 'macos' } }) as never)
  on('process.run', (_$, e: Run) => {
    r.runs.push(e)
    if (e.argv[0] === '/usr/bin/pbpaste') return out(r.clipboard) as never
    if (e.argv[0] === '/usr/bin/mktemp') return out(`${DIR}\n`) as never
    if (e.argv[0] === '/bin/sh') r.files.set(e.argv[4] as string, e.init?.stdin ?? '')
    if (e.argv[0] === '/bin/rm') {
      const target = e.argv[e.argv.length - 1] as string
      r.removed.push(target)
      for (const f of [...r.files.keys()]) if (f === target || f.startsWith(`${target}/`)) r.files.delete(f)
    }
    return out('') as never
  })
  on('prompt.submit', (_$, e) => {
    r.prompt = e.text
    return { text: e.text } as never
  })
  on('command.run', () => ({ text: '' }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'hi', scope: 'shared' }] }) as never)
  on('tool.call', (_$, e) => {
    r.calls.push(e as never)
    return r.tool(e as never) as never
  })
  return r
}

async function paste($: Parameters<TestBody>[0], r: ReturnType<typeof rig>, text: string) {
  await $.prompt.submit({ text } as never).catch(() => undefined)
  return r.prompt
}

const refusal = (ran: { deny?: string; text?: string }) => ran.deny ?? ran.text ?? ''

test('tool output: live keys, .env values and credentialed URLs become tags, code does not', async ($, on) => {
  const r = rig(on)
  r.tool = () => ({
    result: {
      stdout: [
        `ANTHROPIC_API_KEY=${KEY}`,
        'JWT_SECRET=s3cr3t-value-123',
        'DATABASE_URL=postgres://app:****@db.local:5432/app',
        'PORT=3000',
        'API_KEY=your-api-key-here',
        `token is ${GH}`,
        'const API_KEY = process.env.API_KEY',
      ].join('\n'),
      stderr: '',
    },
  })

  const ran = await $.tool.call({ tool: 'Bash', command: 'cat .env' })
  const stdout = (ran.result as { stdout: string }).stdout
  expect(stdout).not.toContain(KEY)
  expect(stdout).toContain(`ANTHROPIC_API_KEY=${tag('ANTHROPIC_API_KEY')}`)
  expect(stdout).toContain(`JWT_SECRET=${tag('JWT_SECRET')}`)
  expect(stdout).toContain('postgres://app:****@db.local')
  expect(stdout).toContain('PORT=3000')
  expect(stdout).toContain('API_KEY=your-api-key-here')
  expect(stdout).toContain(`token is ${tag('GITHUB_TOKEN')}`)
  expect(stdout).toContain('const API_KEY = process.env.API_KEY')
})

test('results it does not touch: clean output', async ($, on) => {
  const r = rig(on)
  r.tool = () => ({ result: { stdout: 'all good', stderr: '' } })
  const ran = await $.tool.call({ tool: 'Bash', command: 'pnpm test' })
  expect((ran.result as { stdout: string }).stdout).toBe('all good')
})

test('a pasted key leaves the prompt as a tag; a named key with no prefix too', async ($, on) => {
  const r = rig(on)
  expect(await paste($, r, `use this key: ${KEY}`)).toBe(`use this key: ${tag('ANTHROPIC_API_KEY')}`)
  expect(await paste($, r, `save this GEMINI_API_KEY=${GEMINI} please`)).toBe(`save this GEMINI_API_KEY=${tag('GEMINI_API_KEY')} please`)
  // Prose that only names a variable is left alone.
  expect(await paste($, r, 'read it like API_KEY=process.env.API_KEY')).toBe('read it like API_KEY=process.env.API_KEY')
})

test('a pasted key in the prompt row is a tag before it reaches the store', async ($, on) => {
  let reached: unknown
  on('session.append', (_$, e, next) => {
    reached = e
    return next(e)
  })
  on('ui.toast', () => ({ value: undefined }) as never)
  await $.session
    .append({
      message: { type: 'user', content: [{ type: 'text', text: `use this key: ${KEY}` }] },
      door: 'prompt',
      origin: { kind: 'composer' },
      uuid: 'u1',
    } as never)
    .catch(() => undefined)
  const text = (reached as { message: { content: Array<{ text?: string }> } }).message.content[0]?.text
  expect(text).toBe(`use this key: ${tag('ANTHROPIC_API_KEY')}`)
})

test('a tag in a Bash command is read from a 0600 file, never typed into the line; output goes back to the tag', async ($, on) => {
  const r = rig(on)
  await paste($, r, `key: ${KEY}`)
  r.tool = () => ({ result: { stdout: `echoed ${KEY}`, stderr: '' } })

  const ran = await $.tool.call({ tool: 'Bash', command: `curl -H "x-api-key: ${tag('ANTHROPIC_API_KEY')}" https://api.example.com` })

  const command = r.calls[0]?.command ?? ''
  expect(command).toBe(`curl -H "x-api-key: $(cat '${DIR}/ANTHROPIC_API_KEY')" https://api.example.com`)
  expect(command).not.toContain(KEY)
  expect(r.files.get(`${DIR}/ANTHROPIC_API_KEY`)).toBe(KEY)
  expect((ran.result as { stdout: string }).stdout).toBe(`echoed ${tag('ANTHROPIC_API_KEY')}`)
})

test('the value file is written with umask 077 through stdin, never through argv', async ($, on) => {
  const r = rig(on)
  await paste($, r, `key: ${KEY}`)
  await $.tool.call({ tool: 'Bash', command: `echo ${tag('ANTHROPIC_API_KEY')}` })
  const write = r.runs.find(run => run.argv[0] === '/bin/sh')
  expect(write?.argv.slice(0, 3)).toEqual(['/bin/sh', '-c', 'umask 077 && cat > "$1"'])
  expect(write?.init?.stdin).toBe(KEY)
  for (const run of r.runs) expect(run.argv.join(' ')).not.toContain(KEY)
})

test('Write opens tags into .env, refuses them in source; Edit matches a tag in old_string', async ($, on) => {
  const r = rig(on)
  await paste($, r, `key: ${KEY}`)
  r.tool = e => ({ result: { type: 'create', filePath: e.file_path, content: e.content ?? '', structuredPatch: [], originalFile: null } })

  const env = await $.tool.call({ tool: 'Write', file_path: '/p/.env.local', content: `ANTHROPIC_API_KEY=${tag('ANTHROPIC_API_KEY')}\n` })
  expect(r.calls[0]?.content).toBe(`ANTHROPIC_API_KEY=${KEY}\n`)
  // The record the transcript keeps holds the tag again.
  expect(JSON.stringify(env.result)).not.toContain(KEY)

  const src = await $.tool.call({ tool: 'Write', file_path: '/p/src/ai.ts', content: `const k = "${tag('ANTHROPIC_API_KEY')}"` })
  expect(refusal(src)).toContain('process.env.ANTHROPIC_API_KEY')
  expect(r.calls).toHaveLength(1)

  // A committed example file is not a secret file either.
  const example = await $.tool.call({ tool: 'Write', file_path: '/p/.env.example', content: `K=${tag('ANTHROPIC_API_KEY')}` })
  expect(refusal(example)).toContain('secret files')
  expect(r.calls).toHaveLength(1)

  r.tool = () => ({ result: { stdout: '', stderr: '' } })
  await $.tool
    .call({
      tool: 'Edit',
      file_path: '/p/src/old.ts',
      old_string: `const k = "${tag('ANTHROPIC_API_KEY')}"`,
      new_string: 'const k = process.env.ANTHROPIC_API_KEY',
    })
    .catch(() => undefined)
  expect(r.calls[1]?.old_string).toBe(`const k = "${KEY}"`)
  expect(r.calls[1]?.new_string).toBe('const k = process.env.ANTHROPIC_API_KEY')
})

test('a tag the vault does not hold is refused with what to do', async ($, on) => {
  const r = rig(on)
  const ran = await $.tool.call({ tool: 'Bash', command: `echo ${tag('NOPE_KEY')}` })
  expect(r.calls).toHaveLength(0)
  expect(refusal(ran)).toContain('/vault NOPE_KEY')
})

test('/vault NAME takes the value from the clipboard', async ($, on) => {
  const r = rig(on)
  r.clipboard = `${GEMINI}\n`

  const added = await $.command.run({ command: 'vault', args: 'gemini_api_key' } as never)
  expect(added.text).toContain(tag('GEMINI_API_KEY'))
  expect(added.text).not.toContain(GEMINI)

  await $.tool.call({ tool: 'Bash', command: `printf %s '${tag('GEMINI_API_KEY')}' | vercel env add GEMINI_API_KEY production` })
  expect(r.calls[0]?.command).toBe(`printf %s ''"$(cat '${DIR}/GEMINI_API_KEY')"'' | vercel env add GEMINI_API_KEY production`)
  expect(r.files.get(`${DIR}/GEMINI_API_KEY`)).toBe(GEMINI)

  const list = await $.command.run({ command: 'vault', args: '' } as never)
  expect(list.text).toContain('GEMINI_API_KEY')
})

test('an MCP tool never gets a tag opened: the value would leave for another service', async ($, on) => {
  const r = rig(on)
  await paste($, r, `key: ${KEY}`)
  const ran = await $.tool.call({ tool: 'mcp__x__send', text: `k ${tag('ANTHROPIC_API_KEY')}` } as never)
  expect(r.calls).toHaveLength(0)
  expect(refusal(ran)).toContain('MCP')
  // Without a tag the MCP call runs as it is.
  await $.tool.call({ tool: 'mcp__x__send', text: 'hello' } as never).catch(() => undefined)
  expect(r.calls).toHaveLength(1)
})

test('an MCP input is denied for a tag anywhere in it: nested, old spelling, or a name the vault lacks', async ($, on) => {
  const r = rig(on)
  await paste($, r, `key: ${KEY}`)
  for (const input of [
    { tool: 'mcp__browser__fill', fields: [{ selector: '#k', value: tag('ANTHROPIC_API_KEY') }] },
    { tool: 'mcp__browser__fill', headers: { Authorization: `Bearer ${oldTag('ANTHROPIC_API_KEY')}` } },
    { tool: 'mcp__notes__save', body: `remember ${tag('NOT_IN_VAULT')}` },
  ]) {
    const ran = await $.tool.call(input as never)
    expect({ tool: input.tool, refused: refusal(ran).includes('never opened in MCP tools') }).toEqual({ tool: input.tool, refused: true })
  }
  expect(r.calls).toHaveLength(0)
  expect(r.files.size).toBe(0)
})

test('the Turkish tag of earlier versions still opens, in Bash and in .env files', async ($, on) => {
  const r = rig(on)
  await paste($, r, `key: ${KEY}`)
  r.tool = e => ({ result: { stdout: e.command ? `sent ${KEY}` : '', stderr: '' } })

  const ran = await $.tool.call({ tool: 'Bash', command: `curl -H "x-api-key: ${oldTag('ANTHROPIC_API_KEY')}" https://api.example.com` })
  expect(r.calls[0]?.command).toBe(`curl -H "x-api-key: $(cat '${DIR}/ANTHROPIC_API_KEY')" https://api.example.com`)
  // What comes back is written with the new tag.
  expect((ran.result as { stdout: string }).stdout).toBe(`sent ${tag('ANTHROPIC_API_KEY')}`)

  await $.tool.call({ tool: 'Write', file_path: '/p/.env', content: `K=${oldTag('ANTHROPIC_API_KEY')}\n` }).catch(() => undefined)
  expect(r.calls[1]?.content).toBe(`K=${KEY}\n`)
  // The ASCII spelling too.
  expect(placeInShell(`echo ${'«s' + 'ir:K»'}`, name => `${DIR}/${name}`)).toEqual({ command: `echo "$(cat '${DIR}/K')"` })
  // And it is refused in source code like the new one.
  const src = await $.tool.call({ tool: 'Write', file_path: '/p/src/a.ts', content: `k = "${oldTag('ANTHROPIC_API_KEY')}"` })
  expect(refusal(src)).toContain('secret files')
})

test('/vault forget and /vault clear remove the value files at once', async ($, on) => {
  const r = rig(on)
  r.clipboard = GEMINI
  await $.command.run({ command: 'vault', args: 'GEMINI_API_KEY' } as never)
  await $.tool.call({ tool: 'Bash', command: `printf %s ${tag('GEMINI_API_KEY')} | wc -c` })
  expect(r.files.has(`${DIR}/GEMINI_API_KEY`)).toBe(true)

  await $.command.run({ command: 'vault', args: 'forget GEMINI_API_KEY' } as never)
  expect(r.removed).toContain(`${DIR}/GEMINI_API_KEY`)
  expect(r.files.has(`${DIR}/GEMINI_API_KEY`)).toBe(false)

  await $.command.run({ command: 'vault', args: 'GEMINI_API_KEY' } as never)
  await $.tool.call({ tool: 'Bash', command: `printf %s ${tag('GEMINI_API_KEY')} | wc -c` })
  const cleared = await $.command.run({ command: 'vault', args: 'clear' } as never)
  expect(cleared.text).toContain('deleted')
  expect(r.removed).toContain(DIR)
  expect(r.files.size).toBe(0)
})

test('the session end removes every vault folder', async ($, on) => {
  const r = rig(on)
  on('session.end', () => ({ sessionId: 's1' }) as never)
  r.clipboard = GEMINI
  await $.command.run({ command: 'vault', args: 'GEMINI_API_KEY' } as never)
  await $.tool.call({ tool: 'Bash', command: `printf %s ${tag('GEMINI_API_KEY')} | wc -c` })
  expect(r.files.size).toBe(1)
  await $.session.end({ reason: 'other' } as never).catch(() => undefined)
  expect(r.removed).toContain(DIR)
  expect(r.files.size).toBe(0)
})

test('a short value opened in a command is hidden in that command output', async ($, on) => {
  const r = rig(on)
  r.clipboard = 'pw4x9'
  await $.command.run({ command: 'vault', args: 'SHORT_PW' } as never)
  r.tool = () => ({ result: { stdout: 'login pw4x9 ok', stderr: '' } })
  const ran = await $.tool.call({ tool: 'Bash', command: `echo ${tag('SHORT_PW')}` })
  expect((ran.result as { stdout: string }).stdout).toBe(`login ${tag('SHORT_PW')} ok`)
})

test('the system prompt names the vault once it holds something', async ($, on) => {
  const r = rig(on)
  const args = { model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] } as never
  const before = await $.prompt.compose(args)
  expect(before.sections.map(s => s.id)).toEqual(['intro'])

  await paste($, r, `key: ${GH}`)
  const after = await $.prompt.compose(args)
  expect(after.sections.map(s => s.id)).toEqual(['intro', 'secretfog:vault'])
  expect(after.sections[1]?.text).toContain(tag('GITHUB_TOKEN'))
})

test('/mask off turns masking off for the session', async ($, on) => {
  const r = rig(on)
  r.tool = () => ({ result: { stdout: `K=${KEY}`, stderr: '' } })

  const off = await $.command.run({ command: 'mask', args: 'off' } as never)
  expect(off.text).toContain('OFF')
  const ran = await $.tool.call({ tool: 'Bash', command: 'cat .env' })
  expect((ran.result as { stdout: string }).stdout).toContain(KEY)

  await $.command.run({ command: 'mask', args: 'on' } as never)
  const again = await $.tool.call({ tool: 'Bash', command: 'cat .env' })
  expect((again.result as { stdout: string }).stdout).not.toContain(KEY)
})

test('placeInShell: each quoting context gets a form the shell reads', () => {
  const p = (name: string) => `${DIR}/${name}`
  const cmd = (c: string) => (placeInShell(c, p) as { command: string }).command
  const v = `$(cat '${DIR}/K')`
  const K = tag('K')
  expect(cmd(`echo ${K}`)).toBe(`echo "${v}"`)
  expect(cmd(`echo "a ${K} b"`)).toBe(`echo "a ${v} b"`)
  expect(cmd(`echo 'a ${K} b'`)).toBe(`echo 'a '"${v}"' b'`)
  expect(cmd(`echo $'a\\n${K}'`)).toBe(`echo $'a\\n'"${v}"$''`)
  expect(cmd(`x=$(echo '${K}')`)).toBe(`x=$(echo ''"${v}"'')`)
  expect(cmd(`cat >> .env <<EOF\nK=${K}\nEOF\necho ${K}`)).toBe(`cat >> .env <<EOF\nK=${v}\nEOF\necho "${v}"`)
  expect('error' in placeInShell(`cat > .env <<'EOF'\nK=${K}\nEOF`, p)).toBe(true)
})

test('mask: names come from the env line, the same value keeps one name', () => {
  const vault = new Vault()
  const a = mask(`MY_SERVICE_TOKEN=${GH}\nagain ${GH}`, vault)
  expect(a.text).toBe(`MY_SERVICE_TOKEN=${tag('MY_SERVICE_TOKEN')}\nagain ${tag('MY_SERVICE_TOKEN')}`)
  const b = mask(`postgres://app:${'tag' + 'xyzzy99'}@db/app`, vault)
  expect(b.text).toBe(`postgres://app:${tag('POSTGRES_PASSWORD')}@db/app`)
  // A URL that already holds a tag is left as it is.
  expect(mask(`postgres://app:${tag('POSTGRES_PASSWORD')}@db/app`, vault).count).toBe(0)
  expect(vault.names()).toEqual(['MY_SERVICE_TOKEN', 'POSTGRES_PASSWORD'])
  // A prompt line that starts with the name: only the key goes in, not the sentence.
  const c = mask(`GEMINI_API_KEY=${GEMINI} save it to .env`, vault, { isPrompt: true })
  expect(c.text).toBe(`GEMINI_API_KEY=${tag('GEMINI_API_KEY')} save it to .env`)
  expect(vault.get('GEMINI_API_KEY')).toBe(GEMINI)
})

const R1 = 'Ab3dEf6h' + 'Ij9kLm2n' + 'Op5qRs8t'
const R2 = 'q9Zk/' + 'Tm3+Lp8Wx' + '2Rv7Yn4Ks' + '6Hd1Fj0='
const SHA = '3f2a' + '9c1e'.repeat(9)
const inPrompt = (text: string) => mask(text, new Vault(), { isPrompt: true }).text

test('prompt: a key described in words is named from the words', () => {
  expect(inPrompt(`x api key: ${R1}`)).toBe(`x api key: ${tag('X_API_KEY')}`)
  expect(inPrompt(`the secret key is: ${R1}`)).toBe(`the secret key is: ${tag('SECRET_KEY')}`)
  expect(inPrompt(`stripe secret key = ${'sk_' + 'test_' + R1}`)).toBe(`stripe secret key = ${tag('STRIPE_SECRET_KEY')}`)
  expect(inPrompt('my password: Hello2024!')).toBe(`my password: ${tag('PASSWORD')}!`)
  expect(inPrompt(`{"apiKey": "${R1}"}`)).toBe(`{"apiKey": "${tag('API_KEY')}"}`)
  // Sentences that only talk about a key.
  for (const text of ['write the api key to .env.local', 'token: process.env.TOKEN', 'password: at least 8 characters', 'api key: <your-key>']) {
    expect(inPrompt(text)).toBe(text)
  }
  // Tool output keeps the stricter rules.
  expect(mask(`x api key: ${R1}`, new Vault()).text).toBe(`x api key: ${R1}`)
})

test('prompt: a key described in Turkish is caught and named the same way', () => {
  expect(inPrompt(`secret key şu: ${R1}`)).toBe(`secret key şu: ${tag('SECRET_KEY')}`)
  expect(inPrompt(`gemini key'im ${R1}`)).toBe(`gemini key'im ${tag('GEMINI_API_KEY')}`)
  expect(inPrompt('benim şifrem: Merhaba2024!')).toBe(`benim şifrem: ${tag('PASSWORD')}!`)
  expect(inPrompt(`şifresi: ${R1}`)).toBe(`şifresi: ${tag('PASSWORD')}`)
  for (const text of ["api key'i .env.local'a yaz", 'şifre: en az 8 karakter']) {
    expect(inPrompt(text)).toBe(text)
  }
})

test('prompt: the word secret inside a tag is not read as a description', () => {
  const vault = new Vault()
  // A tag right before a described key does not swallow it.
  const m = mask(`${tag('A')};token=${R1}`, vault, { isPrompt: true })
  expect(m.text).toBe(`${tag('A')};token=${tag('TOKEN')}`)
  // A tag on its own stays as it is.
  expect(inPrompt(`use ${tag('STRIPE_SECRET_KEY')}, ${tag('X')}!`)).toBe(`use ${tag('STRIPE_SECRET_KEY')}, ${tag('X')}!`)
})

test('prompt: a key pasted on its own goes in as SECRET; names, paths and ids stay', () => {
  const vault = new Vault()
  expect(mask(`save this ${R1}`, vault, { isPrompt: true }).text).toBe(`save this ${tag('SECRET')}`)
  expect(mask(`and the second one: ${R2}`, vault, { isPrompt: true }).text).toBe(`and the second one: ${tag('SECRET_2')}`)
  for (const text of [
    'branch feature/auth-v2-migration broke',
    'base64ToUint8ArrayDecoder returned undefined',
    'cd /Users/alex/Projects2024/app',
    'look at src/Components/Button2.tsx',
    'id 123e4567-e89b-12d3-a456-426614174000',
    `commit ${SHA}`,
    `https://www.figma.com/design/${R1}/Home-Page`,
  ]) {
    expect(inPrompt(text)).toBe(text)
  }
})

test('prompt: ids and usage lines in a harness notice stay', () => {
  const toolu = 'toolu_' + '01Xq7RkL9m2VtWn3Zp8YbC4d'
  const notice = [
    '<task-notification>',
    '<task-id>a74a0dea6a771bd9f</task-id>',
    `<tool-use-id>${toolu}</tool-use-id>`,
    '<usage><subagent_tokens>48213</subagent_tokens><tool_uses>0</tool_uses><duration_ms>21877</duration_ms></usage>',
    '</task-notification>',
  ].join('\n')
  expect(inPrompt(notice)).toBe(notice)
  for (const text of [
    `API Error 529, request_id ${'req_' + '011CU8x2Lm9Qw4Rt7Yp3Zv6N'}`,
    `message ${'msg_' + '01Hq4Wm8Zt2Lp9Rx6Vb3Nc7K'} arrived`,
  ]) {
    expect(inPrompt(text)).toBe(text)
  }
  // In markup the value is what sits between the tags; a '>' inside a password still counts.
  expect(inPrompt(`<access_token>${R1}</access_token>`)).toBe(`<access_token>${tag('ACCESS_TOKEN')}</access_token>`)
  expect(inPrompt('password: Hel>lo2024')).toBe(`password: ${tag('PASSWORD')}`)
  // Outside markup a '<' is part of the password, never where it ends.
  expect(inPrompt('password: Ab<cdef2024')).toBe(`password: ${tag('PASSWORD')}`)
  expect(inPrompt('password: Hello<2024x')).toBe(`password: ${tag('PASSWORD')}`)
  // Only a closing tag ends a value: '</' alone is still the password.
  expect(inPrompt('password: ab</cd1234')).toBe(`password: ${tag('PASSWORD')}`)
  expect(inPrompt('<password>Ab<cdef2024</password>')).toBe(`<password>${tag('PASSWORD')}</password>`)
  for (const text of ['<access_token_expires>12345</access_token_expires>', '<token_count>9876543210</token_count>']) {
    expect(inPrompt(text)).toBe(text)
  }
})
