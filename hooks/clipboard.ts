import type { EngineInterface } from 'claude-code'

// The clipboard readers to try, in order, for each platform. The first one
// that runs and prints something wins. One that is not installed (the call
// rejects) or cannot reach a clipboard (no Wayland or X display: a non-zero
// exit) hands over to the next.
//
// Each program is run by an absolute path: its usual system locations first,
// then the absolute folders on PATH. A relative PATH entry (`.`, an empty
// entry, `node_modules/.bin`) is never used, so a program of that name in the
// project folder cannot stand in for the real one.
export type Reader = { program: string; args: string[]; known: string[] }

const PS_ARGS = ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw']
const PBPASTE: Reader = { program: 'pbpaste', args: [], known: ['/usr/bin/pbpaste'] }
const WL_PASTE: Reader = { program: 'wl-paste', args: ['--no-newline'], known: ['/usr/bin/wl-paste', '/usr/local/bin/wl-paste'] }
const XCLIP: Reader = { program: 'xclip', args: ['-o', '-selection', 'clipboard'], known: ['/usr/bin/xclip', '/usr/local/bin/xclip'] }
// Windows: under %SystemRoot%, filled in at run time.
const POWERSHELL: Reader = { program: 'powershell.exe', args: PS_ARGS, known: [] }
// WSL: the Windows PowerShell through the default C: mount.
const POWERSHELL_WSL: Reader = {
  program: 'powershell.exe',
  args: PS_ARGS,
  known: ['/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'],
}

export type Platform = 'macos' | 'windows' | 'wsl' | 'linux' | 'unknown'

export function readers(platform: Platform): Reader[] {
  switch (platform) {
    case 'macos':
      return [PBPASTE]
    case 'linux':
      return [WL_PASTE, XCLIP]
    // Under WSL the Windows clipboard is the one the person copied to.
    case 'wsl':
      return [WL_PASTE, XCLIP, POWERSHELL_WSL]
    case 'windows':
      return [POWERSHELL]
    default:
      return [PBPASTE, WL_PASTE, XCLIP, POWERSHELL_WSL]
  }
}

const isAbsolute = (dir: string, isWindows: boolean) => (isWindows ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(dir) : dir.startsWith('/'))

// The absolute paths a reader is tried at, in order, each once. macOS's
// pbpaste is only ever /usr/bin/pbpaste.
export function candidates(reader: Reader, platform: Platform, path: string | undefined, systemRoot: string | undefined): string[] {
  if (reader === PBPASTE) return reader.known
  const isWindows = platform === 'windows'
  const sep = isWindows ? '\\' : '/'
  const out = [...reader.known]
  if (isWindows && systemRoot && isAbsolute(systemRoot, true)) {
    out.unshift(`${systemRoot.replace(/[\\/]+$/, '')}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`)
  }
  for (const dir of (path ?? '').split(isWindows ? ';' : ':')) {
    if (!isAbsolute(dir, isWindows)) continue
    out.push(`${dir.replace(/[\\/]+$/, '')}${sep}${reader.program}`)
  }
  return [...new Set(out)]
}

export type Clipboard = { value: string } | { isEmpty: true } | { isMissing: true; tried: string[] }

// What the clipboard holds, trimmed. `isEmpty` when a reader ran but found
// nothing; `isMissing` when no reader for this platform could run at all.
export async function readClipboard($: EngineInterface): Promise<Clipboard> {
  const info = await $.session.info().catch(() => undefined)
  const platform = (info?.platform as Platform | undefined) ?? 'unknown'
  const path = await $.env.get('PATH').catch(() => undefined)
  const systemRoot = platform === 'windows' ? await $.env.get('SystemRoot').catch(() => undefined) : undefined
  const list = readers(platform)
  let didRun = false
  for (const reader of list) {
    for (const exe of candidates(reader, platform, path ?? undefined, systemRoot ?? undefined)) {
      const ran = await $.process.run([exe, ...reader.args]).catch(() => null)
      if (!ran) continue
      didRun = true
      const value = ran.stdout.trim()
      if (ran.exitCode === 0 && value) return { value }
      // The program ran but this reader found nothing: on to the next reader.
      break
    }
  }
  return didRun ? { isEmpty: true } : { isMissing: true, tried: [...new Set(list.map(r => r.program))] }
}

export const MISSING_HINT =
  'No clipboard tool was found. On Linux install wl-clipboard (Wayland) or xclip (X11); ' +
  'on Windows PowerShell must be installed. Or paste the key into the prompt instead: it is turned into a tag before Claude sees it.'
