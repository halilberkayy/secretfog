import type { TestBody } from 'claude-code/testing'

// The test rig the engine-level tests share.

export const DIR = '/tmp/claude-secretfog.TEST1234'
export type Run = { argv: readonly string[]; init?: { stdin?: string } }
export type Call = Record<string, string>

export function out(stdout: string) {
  return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
}

// Everything beneath the plugin a test needs, registered before the first
// call on $: the host's TMPDIR and platform, mktemp, the 0600 writes and the
// clipboard, the tool itself (answering through `tool`), and what a prompt became.
// `cwd: null`: nothing answers $.session.cwd(), as when it fails.
export function rig(on: Parameters<TestBody>[1], options: { cwd?: string | null } = {}) {
  const r = {
    files: new Map<string, string>(),
    calls: [] as Call[],
    prompt: '',
    clipboard: '',
    removed: [] as string[],
    // Every value file written, in order, kept after the file is gone.
    writes: [] as Array<{ path: string; value: string }>,
    runs: [] as Run[],
    tool: (_e: Call): unknown => ({ result: { stdout: '', stderr: '' } }),
  }
  on('ui.toast', () => ({ value: undefined }) as never)
  on('env.get', () => ({ value: '/tmp/' }) as never)
  on('session.info', () => ({ value: { platform: 'macos' } }) as never)
  if (options.cwd !== null) on('session.cwd', () => ({ value: options.cwd ?? '/home/me/project' }) as never)
  on('process.run', (_$, e: Run) => {
    r.runs.push(e)
    if (e.argv[0] === '/usr/bin/pbpaste') return out(r.clipboard) as never
    if (e.argv[0] === '/usr/bin/mktemp') return out(`${DIR}\n`) as never
    if (e.argv[0] === '/bin/sh') {
      r.files.set(e.argv[4] as string, e.init?.stdin ?? '')
      r.writes.push({ path: e.argv[4] as string, value: e.init?.stdin ?? '' })
    }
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

export async function paste($: Parameters<TestBody>[0], r: ReturnType<typeof rig>, text: string) {
  await $.prompt.submit({ text } as never).catch(() => undefined)
  return r.prompt
}

export const refusal = (ran: { deny?: string; text?: string }) => ran.deny ?? ran.text ?? ''

// The value file a call wrote for `name`: a folder of its own under DIR.
export const CALL_FILE = (name: string) => new RegExp(`^${DIR.replace(/[.]/g, '\\.')}/c[0-9a-f]{32}/${name}$`)
export function writtenFor(r: { writes: Array<{ path: string; value: string }> }, name: string, nth = 0) {
  return r.writes.filter(w => CALL_FILE(name).test(w.path))[nth]
}
