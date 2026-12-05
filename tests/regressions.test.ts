import { expect, test } from 'claude-code/testing'

import { mask } from '../hooks/mask'
import { Vault, placeInShell, tag } from '../hooks/vault'

// Regressions from a logic review of the masking rules. Values are made up
// and built in pieces, so no scanner reads this file as holding a key.
const V = 'Qz7' + 'pL2x' + 'Rv9mT4' + 'wK8n'
const HEX = '9f3a' + '1c7e' + '5b2d' + '8a6f' + '0e4c' + '7d1b' + '3f9a' + '6c2e'
const inOutput = (text: string) => mask(text, new Vault())
const inPrompt = (text: string) => mask(text, new Vault(), { isPrompt: true })

test('a secret line is found behind what grep, a diff and export -p put before it', () => {
  for (const [line, name] of [
    [`.env:3:JWT_SECRET=${V}`, 'JWT_SECRET'],
    [`3:DB_PASSWORD=${V}`, 'DB_PASSWORD'],
    [`+SESSION_SECRET=${V}`, 'SESSION_SECRET'],
    [`-OLD_API_KEY=${V}`, 'OLD_API_KEY'],
    [`declare -x ADMIN_PASSWORD="${V}"`, 'ADMIN_PASSWORD'],
    [`export STRIPE_SECRET=${V}`, 'STRIPE_SECRET'],
  ] as const) {
    const m = inOutput(line)
    expect({ line, hidden: m.text.includes(tag(name)) && !m.text.includes(V) }).toEqual({ line, hidden: true })
  }
})

test('a value is taken whole: a # or a quote inside it is part of it', () => {
  const vault = new Vault()
  const hash = `abc#Def${V}`
  expect(mask(`DB_PASSWORD=${hash}`, vault).text).toBe(`DB_PASSWORD=${tag('DB_PASSWORD')}`)
  expect(vault.get('DB_PASSWORD')).toBe(hash)
  const quoted = `it's${V}`
  expect(mask(`APP_PASSWORD="${quoted}"`, vault).text).toBe(`APP_PASSWORD="${tag('APP_PASSWORD')}"`)
  expect(vault.get('APP_PASSWORD')).toBe(quoted)
  expect(mask(`API_KEY=${V} # prod`, new Vault()).text).toBe(`API_KEY=${tag('API_KEY')} # prod`)
})

test('plain settings with a secret-sounding name stay as they are', () => {
  for (const line of [
    'NEXTAUTH_URL=http://localhost:3000',
    'AWS_SIGNING_REGION=us-east-1',
    'ENCRYPTION_ALGORITHM=aes-256-gcm',
    'MAX_TOKENS=200000',
    'NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=myapp.firebaseapp.com',
    'CACHE_KEY=user-list',
    'SECRET_KEY = config.secret_key',
    "AUTH_USER_MODEL = 'users.User'",
    'PASSWORD_HASHERS = [',
    'Authorization: Bearer token',
    'Authorization: Basic credentials are sent',
  ]) {
    expect({ line, count: inOutput(line).count }).toEqual({ line, count: 0 })
  }
  // The same names with a value that reads like a secret are still hidden.
  expect(inOutput(`ENCRYPTION_KEY=${HEX}`).text).toBe(`ENCRYPTION_KEY=${tag('ENCRYPTION_KEY')}`)
  expect(inOutput(`AUTH_TOKEN=${V}`).text).toBe(`AUTH_TOKEN=${tag('AUTH_TOKEN')}`)
  expect(inOutput(`Authorization: Bearer ${V}`).text).toBe(`Authorization: Bearer ${tag('BEARER_TOKEN')}`)
  expect(inOutput(`SESSION_SECRET=correct-horse`).count).toBe(1)
})

test('a credentialed URL in a prompt keeps its host, and its tag is not read as a described key', () => {
  for (const [scheme, host] of [
    ['postgres', 'ep-cool-night-1234567.eu-central-1.aws.neon.tech/neondb'],
    ['redis', 'eu1-fast-cat-31337.upstash.io:31337'],
  ] as const) {
    const m = inPrompt(`${scheme}://app:${V}@${host} connect`)
    expect(m.text).toBe(`${scheme}://app:${tag(`${scheme.toUpperCase()}_PASSWORD`)}@${host} connect`)
    expect(m.count).toBe(1)
  }
})

test('everyday words that hold key or token are not keys', () => {
  for (const text of [
    'tokenizer: cl100k_base please',
    'keyword: something123',
    'keyboard: layout2024tr',
    '<Tab key="tab-12345678" />',
    "key: 'row-item-42x'",
    'use this price price_1Nabc23DEfgh45IJklmn67op',
  ]) {
    expect({ text, out: inPrompt(text).text }).toEqual({ text, out: text })
  }
  // Named, or long enough to read as a key, they still are.
  expect(inPrompt(`gemini key: ${V}`).text).toBe(`gemini key: ${tag('GEMINI_API_KEY')}`)
  expect(inPrompt(`my token ${HEX}`).count).toBe(1)
  // The same in Turkish ("its password", "my token").
  expect(inPrompt(`şifresi: ${V}`).text).toBe(`şifresi: ${tag('PASSWORD')}`)
  expect(inPrompt(`tokenim ${HEX}`).count).toBe(1)
})

test('a private key cut before its END line is still hidden', () => {
  const head = `-----BEGIN ${'PRIVATE'} KEY-----`
  const body = `MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC${HEX}\nq1w2e3r4t5y6u7i8o9p0${HEX}`
  const m = inOutput(`${head}\n${body}\n`)
  expect(m.text).toBe(`${tag('PRIVATE_KEY')}\n`)
  // The header alone, as a doc or a search string names it, is left.
  expect(inOutput(`look for "${head}" in the file`).count).toBe(0)
})

test('a tag is not opened into a script another shell parses again; arithmetic << is no heredoc', () => {
  const t = tag('K')
  const path = (name: string) => `/tmp/v/${name}`
  for (const command of [`bash -c 'printf %s ${t}'`, `ssh host "echo ${t} > f"`, `eval "use ${t}"`]) {
    expect({ command, refused: 'error' in placeInShell(command, path) }).toEqual({ command, refused: true })
  }
  // Outside the quoted script the same commands take it.
  expect(placeInShell(`printf %s ${t} | ssh host 'cat > f'`, path)).toEqual({
    command: `printf %s "$(cat '/tmp/v/K')" | ssh host 'cat > f'`,
  })
  expect(placeInShell(`echo $((1<<4))\nprintf %s '${t}'`, path)).toEqual({
    command: `echo $((1<<4))\nprintf %s ''"$(cat '/tmp/v/K')"''`,
  })
})

type Run = { argv: readonly string[] }
const ran = (exitCode: number, stdout: string) => ({
  value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
})

test('a failed mktemp is tried again, a failed command is masked like any other, CLEAR in capitals clears', async ($, on) => {
  let mktempWorks = false
  let tool: () => unknown = () => ({ result: { stdout: '', stderr: '' } })
  on('ui.toast', () => ({ value: undefined }) as never)
  on('env.get', () => ({ value: '/tmp/' }) as never)
  on('session.info', () => ({ value: { platform: 'macos' } }) as never)
  on('session.cwd', () => ({ value: '/home/me/project' }) as never)
  on('process.run', (_$, e: Run) => {
    if (e.argv[0] === '/usr/bin/pbpaste') return ran(0, V) as never
    if (e.argv[0] === '/usr/bin/mktemp') return (mktempWorks ? ran(0, '/tmp/claude-secretfog.TEST1234\n') : ran(1, '')) as never
    return ran(0, '') as never
  })
  on('command.run', () => ({ text: '' }))
  on('tool.call', () => tool() as never)

  await $.command.run({ command: 'vault', origin: { kind: 'composer' }, args: 'MY_KEY --host example.com' } as never)
  const t = tag('MY_KEY')

  // The folder could not be made: the call is refused, and the next one tries again.
  const refused = (await $.tool.call({ tool: 'Bash', command: `echo ${t}` })) as { deny?: string; text?: string; isError?: boolean }
  expect(`${refused.deny ?? ''}${refused.text ?? ''}`).toContain('secretfog')
  mktempWorks = true

  tool = () => ({ result: { stdout: '', stderr: `> Authorization: Bearer ${V}\ncurl: (22) 401` }, isError: true })
  const failed = await $.tool.call({ tool: 'Bash', command: `curl -fv -H "Authorization: Bearer ${t}" https://example.com` })
  expect(failed.isError).toBe(true)
  expect(JSON.stringify(failed.result)).not.toContain(V)
  expect(JSON.stringify(failed.result)).toContain(t)

  await $.command.run({ command: 'vault', origin: { kind: 'composer' }, args: 'CLEAR' } as never)
  expect((await $.command.run({ command: 'vault', origin: { kind: 'composer' }, args: '' } as never)).text).toContain('The vault is empty')
})
