import type { EngineInterface } from 'claude-code'

// The clipboard readers to try, in order, for each platform. The first one
// that runs and prints something wins. One that is not installed (the call
// rejects) or cannot reach a clipboard (no Wayland or X display: a non-zero
// exit) hands over to the next.
const PBPASTE = ['/usr/bin/pbpaste']
const WL_PASTE = ['wl-paste', '--no-newline']
const XCLIP = ['xclip', '-o', '-selection', 'clipboard']
const POWERSHELL = ['powershell', '-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw']
const POWERSHELL_EXE = ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw']

export type Platform = 'macos' | 'windows' | 'wsl' | 'linux' | 'unknown'

export function readers(platform: Platform): string[][] {
  switch (platform) {
    case 'macos':
      return [PBPASTE]
    case 'linux':
      return [WL_PASTE, XCLIP]
    // Under WSL the Windows clipboard is the one the person copied to.
    case 'wsl':
      return [WL_PASTE, XCLIP, POWERSHELL_EXE]
    case 'windows':
      return [POWERSHELL, POWERSHELL_EXE]
    default:
      return [PBPASTE, WL_PASTE, XCLIP, POWERSHELL, POWERSHELL_EXE]
  }
}

export type Clipboard = { value: string } | { isEmpty: true } | { isMissing: true; tried: string[] }

// What the clipboard holds, trimmed. `isEmpty` when a reader ran but found
// nothing; `isMissing` when no reader for this platform could run at all.
export async function readClipboard($: EngineInterface): Promise<Clipboard> {
  const info = await $.session.info().catch(() => undefined)
  const list = readers((info?.platform as Platform | undefined) ?? 'unknown')
  let didRun = false
  for (const argv of list) {
    const ran = await $.process.run(argv).catch(() => null)
    if (!ran) continue
    didRun = true
    const value = ran.stdout.trim()
    if (ran.exitCode === 0 && value) return { value }
  }
  return didRun ? { isEmpty: true } : { isMissing: true, tried: list.map(argv => argv[0] as string) }
}

export const MISSING_HINT =
  'No clipboard tool was found. On Linux install wl-clipboard (Wayland) or xclip (X11); ' +
  'on Windows PowerShell must be on PATH. Or paste the key into the prompt instead: it is turned into a tag before Claude sees it.'
