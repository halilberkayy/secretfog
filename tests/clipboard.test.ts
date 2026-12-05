import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { readers } from '../hooks/clipboard'
import { tag } from '../hooks/vault'

const VALUE = 'Qz7' + 'pL2x' + 'Rv9mT4' + 'wK8n'

type Run = { argv: readonly string[] }
type Answer = 'missing' | { exitCode: number; stdout: string }

// A host with the given platform where each clipboard program either is not
// installed ('missing': the run rejects) or answers as given. Every program
// the mod tried is recorded in order.
function host(on: Parameters<TestBody>[1], platform: string, programs: Record<string, Answer>) {
  const tried: string[] = []
  on('session.info', () => ({ value: { platform } }) as never)
  on('process.run', (_$, e: Run) => {
    const program = e.argv[0] as string
    tried.push(program)
    const answer = programs[program] ?? 'missing'
    if (answer === 'missing') throw new Error(`spawn ${program} ENOENT`)
    return {
      value: { exitCode: answer.exitCode, stdout: answer.stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    } as never
  })
  on('command.run', () => ({ text: '' }))
  return tried
}

const store = async ($: Parameters<TestBody>[0]) => (await $.command.run({ command: 'vault', args: 'MY_KEY' } as never)).text ?? ''
const vaultList = async ($: Parameters<TestBody>[0]) => (await $.command.run({ command: 'vault', args: '' } as never)).text ?? ''
const ok = (stdout: string) => ({ exitCode: 0, stdout })

test('readers: the programs tried per platform, in order', () => {
  expect(readers('macos').map(a => a[0])).toEqual(['/usr/bin/pbpaste'])
  expect(readers('linux').map(a => a[0])).toEqual(['wl-paste', 'xclip'])
  expect(readers('wsl').map(a => a[0])).toEqual(['wl-paste', 'xclip', 'powershell.exe'])
  expect(readers('windows').map(a => a[0])).toEqual(['powershell', 'powershell.exe'])
  expect(readers('unknown').map(a => a[0])).toEqual(['/usr/bin/pbpaste', 'wl-paste', 'xclip', 'powershell', 'powershell.exe'])
  expect(readers('linux')[1]).toEqual(['xclip', '-o', '-selection', 'clipboard'])
})

test('macOS: pbpaste', async ($, on) => {
  const tried = host(on, 'macos', { '/usr/bin/pbpaste': ok(`${VALUE}\n`) })
  const text = await store($)
  expect(text).toContain(tag('MY_KEY'))
  expect(text).not.toContain(VALUE)
  expect(tried).toEqual(['/usr/bin/pbpaste'])
})

test('Linux on Wayland: wl-paste', async ($, on) => {
  const tried = host(on, 'linux', { 'wl-paste': ok(VALUE), xclip: ok('wrong') })
  expect(await store($)).toContain(tag('MY_KEY'))
  expect(tried).toEqual(['wl-paste'])
})

test('Linux without wl-paste installed: xclip', async ($, on) => {
  const tried = host(on, 'linux', { xclip: ok(VALUE) })
  expect(await store($)).toContain(tag('MY_KEY'))
  expect(tried).toEqual(['wl-paste', 'xclip'])
})

test('Linux on X11, where wl-paste is installed but finds no Wayland display: xclip', async ($, on) => {
  const tried = host(on, 'linux', { 'wl-paste': { exitCode: 1, stdout: '' }, xclip: ok(VALUE) })
  expect(await store($)).toContain(tag('MY_KEY'))
  expect(tried).toEqual(['wl-paste', 'xclip'])
})

test('Windows: PowerShell Get-Clipboard, its CRLF trimmed', async ($, on) => {
  const tried = host(on, 'windows', { powershell: ok(`${VALUE}\r\n`) })
  expect(await store($)).toContain(`from the clipboard, ${VALUE.length} characters`)
  expect(tried).toEqual(['powershell'])
})

test('WSL with no Linux clipboard tool: powershell.exe', async ($, on) => {
  const tried = host(on, 'wsl', { 'powershell.exe': ok(`${VALUE}\r\n`) })
  expect(await store($)).toContain(tag('MY_KEY'))
  expect(tried).toEqual(['wl-paste', 'xclip', 'powershell.exe'])
})

test('no clipboard tool at all: a clear message naming what to install, nothing stored', async ($, on) => {
  host(on, 'linux', {})
  const text = await store($)
  expect(text).toContain('No clipboard tool was found')
  expect(text).toContain('wl-clipboard')
  expect(text).toContain('xclip')
  expect(text).toContain('tried: wl-paste, xclip')
  expect(await vaultList($)).toContain('The vault is empty')
})

test('a tool that runs but finds nothing: the clipboard is empty, nothing stored', async ($, on) => {
  host(on, 'linux', { 'wl-paste': { exitCode: 1, stdout: '' }, xclip: ok('  \n') })
  expect(await store($)).toContain('The clipboard is empty')
  expect(await vaultList($)).toContain('The vault is empty')
})

test('a platform the engine cannot name: every reader is tried', async ($, on) => {
  const tried = host(on, 'unknown', { xclip: ok(VALUE) })
  expect(await store($)).toContain(tag('MY_KEY'))
  expect(tried).toEqual(['/usr/bin/pbpaste', 'wl-paste', 'xclip'])
})
