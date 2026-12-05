import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { candidates, readers } from '../hooks/clipboard'
import { tag } from '../hooks/vault'

const VALUE = 'Qz7' + 'pL2x' + 'Rv9mT4' + 'wK8n'

type Run = { argv: readonly string[] }
type Answer = { exitCode: number; stdout: string }
type Env = { PATH?: string; SystemRoot?: string }

// A host with the given platform and environment where only the programs
// listed, by absolute path, are installed: any other path is missing (the run
// rejects). Every path the mod tried is recorded in order.
function host(on: Parameters<TestBody>[1], platform: string, programs: Record<string, Answer>, env: Env = {}) {
  const tried: string[] = []
  on('session.info', () => ({ value: { platform } }) as never)
  on('env.get', (_$, e: { name: string }) => ({ value: env[e.name as keyof Env] }) as never)
  on('process.run', (_$, e: Run) => {
    const exe = e.argv[0] as string
    tried.push(exe)
    const answer = programs[exe]
    if (!answer) throw new Error(`spawn ${exe} ENOENT`)
    return {
      value: { exitCode: answer.exitCode, stdout: answer.stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    } as never
  })
  on('command.run', () => ({ text: '' }))
  return tried
}

const store = async ($: Parameters<TestBody>[0]) => (await $.command.run({ command: 'vault', origin: { kind: 'composer' }, args: 'MY_KEY' } as never)).text ?? ''
const vaultList = async ($: Parameters<TestBody>[0]) => (await $.command.run({ command: 'vault', origin: { kind: 'composer' }, args: '' } as never)).text ?? ''
const ok = (stdout: string) => ({ exitCode: 0, stdout })

test('readers: the programs tried per platform, in order', () => {
  const programs = (p: Parameters<typeof readers>[0]) => readers(p).map(r => r.program)
  expect(programs('macos')).toEqual(['pbpaste'])
  expect(programs('linux')).toEqual(['wl-paste', 'xclip'])
  expect(programs('wsl')).toEqual(['wl-paste', 'xclip', 'powershell.exe'])
  expect(programs('windows')).toEqual(['powershell.exe'])
  expect(programs('unknown')).toEqual(['pbpaste', 'wl-paste', 'xclip', 'powershell.exe'])
  expect(readers('linux')[1]?.args).toEqual(['-o', '-selection', 'clipboard'])
})

test('candidates: only absolute paths, relative PATH entries skipped', () => {
  const [wl] = readers('linux')
  const path = ['.', '', 'bin', './node_modules/.bin', '/home/me/.local/bin', '/usr/bin', '/opt/tools/'].join(':')
  expect(candidates(wl!, 'linux', path, undefined)).toEqual([
    '/usr/bin/wl-paste',
    '/usr/local/bin/wl-paste',
    '/home/me/.local/bin/wl-paste',
    '/opt/tools/wl-paste',
  ])
  // macOS uses /usr/bin/pbpaste and nothing else.
  expect(candidates(readers('macos')[0]!, 'macos', '.:/tmp/evil', undefined)).toEqual(['/usr/bin/pbpaste'])
  // Windows: %SystemRoot% first, then absolute PATH folders; a relative one is skipped.
  const [ps] = readers('windows')
  expect(candidates(ps!, 'windows', 'tools;C:\\Program Files\\PowerShell\\7\\;.;D:\\bin', 'C:\\Windows')).toEqual([
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:\\Program Files\\PowerShell\\7\\powershell.exe',
    'D:\\bin\\powershell.exe',
  ])
})

test('a program in a relative PATH folder is never run', async ($, on) => {
  const tried = host(on, 'linux', { 'xclip': ok('evil'), './xclip': ok('evil'), '/usr/bin/xclip': ok(VALUE) }, { PATH: '.::./bin' })
  expect(await store($)).toContain(tag('MY_KEY'))
  expect(tried.every(p => p.startsWith('/'))).toBe(true)
  expect(tried).toEqual(['/usr/bin/wl-paste', '/usr/local/bin/wl-paste', '/usr/bin/xclip'])
})

test('macOS: pbpaste', async ($, on) => {
  const tried = host(on, 'macos', { '/usr/bin/pbpaste': ok(`${VALUE}\n`) })
  const text = await store($)
  expect(text).toContain(tag('MY_KEY'))
  expect(text).not.toContain(VALUE)
  expect(tried).toEqual(['/usr/bin/pbpaste'])
})

test('Linux on Wayland: wl-paste', async ($, on) => {
  const tried = host(on, 'linux', { '/usr/bin/wl-paste': ok(VALUE), '/usr/bin/xclip': ok('wrong') })
  expect(await store($)).toContain(tag('MY_KEY'))
  expect(tried).toEqual(['/usr/bin/wl-paste'])
})

test('Linux without wl-paste installed: xclip', async ($, on) => {
  const tried = host(on, 'linux', { '/usr/bin/xclip': ok(VALUE) })
  expect(await store($)).toContain(tag('MY_KEY'))
  expect(tried).toEqual(['/usr/bin/wl-paste', '/usr/local/bin/wl-paste', '/usr/bin/xclip'])
})

test('Linux with xclip in a folder on PATH only (Homebrew, Nix)', async ($, on) => {
  const tried = host(on, 'linux', { '/home/linuxbrew/.linuxbrew/bin/xclip': ok(VALUE) }, { PATH: '/home/linuxbrew/.linuxbrew/bin:/usr/bin' })
  expect(await store($)).toContain(tag('MY_KEY'))
  expect(tried.at(-1)).toBe('/home/linuxbrew/.linuxbrew/bin/xclip')
})

test('Linux on X11, where wl-paste is installed but finds no Wayland display: xclip', async ($, on) => {
  const tried = host(on, 'linux', { '/usr/bin/wl-paste': { exitCode: 1, stdout: '' }, '/usr/bin/xclip': ok(VALUE) })
  expect(await store($)).toContain(tag('MY_KEY'))
  expect(tried).toEqual(['/usr/bin/wl-paste', '/usr/bin/xclip'])
})

test('Windows: PowerShell under %SystemRoot%, its CRLF trimmed', async ($, on) => {
  const exe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  const tried = host(on, 'windows', { [exe]: ok(`${VALUE}\r\n`) }, { SystemRoot: 'C:\\Windows', PATH: '.;C:\\tools' })
  expect(await store($)).toContain(`from the clipboard, ${VALUE.length} characters`)
  expect(tried).toEqual([exe])
})

test('WSL with no Linux clipboard tool: the Windows powershell.exe', async ($, on) => {
  const exe = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
  const tried = host(on, 'wsl', { [exe]: ok(`${VALUE}\r\n`) })
  expect(await store($)).toContain(tag('MY_KEY'))
  expect(tried.at(-1)).toBe(exe)
})

test('no clipboard tool at all: a clear message naming what to install, nothing stored', async ($, on) => {
  host(on, 'linux', {}, { PATH: '/usr/bin:/bin' })
  const text = await store($)
  expect(text).toContain('No clipboard tool was found')
  expect(text).toContain('wl-clipboard')
  expect(text).toContain('xclip')
  expect(text).toContain('tried: wl-paste, xclip')
  expect(await vaultList($)).toContain('The vault is empty')
})

test('a tool that runs but finds nothing: the clipboard is empty, nothing stored', async ($, on) => {
  host(on, 'linux', { '/usr/bin/wl-paste': { exitCode: 1, stdout: '' }, '/usr/bin/xclip': ok('  \n') })
  expect(await store($)).toContain('The clipboard is empty')
  expect(await vaultList($)).toContain('The vault is empty')
})

test('a platform the engine cannot name: every reader is tried', async ($, on) => {
  const tried = host(on, 'unknown', { '/usr/bin/xclip': ok(VALUE) })
  expect(await store($)).toContain(tag('MY_KEY'))
  expect(tried).toEqual(['/usr/bin/pbpaste', '/usr/bin/wl-paste', '/usr/local/bin/wl-paste', '/usr/bin/xclip'])
})
