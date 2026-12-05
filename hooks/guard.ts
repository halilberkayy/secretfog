// While a command that opens a tag runs, the values it uses sit in files under
// the temp folder. A command without a tag could read them from there and send
// them anywhere, past the host check, so any Bash command that could reach that
// folder is refused, tagged or not. Like hosts.ts it reads the command's text
// and fails closed: what might reach the folder is refused.

const NAME = /secret\W{0,3}fog/i
const GLOB = /[*?[\]{}]/
// The temp folder as a shell variable, in any spelling the shell expands.
const TMP_VAR = /\$\{(?:TMPDIR|TMP|TEMP|TEMPDIR)\b[^}]*\}|\$(?:TMPDIR|TMP|TEMP|TEMPDIR)\b/g
const HOME_VAR = /\$\{HOME\}|\$HOME\b/g
// Ways a program finds the temp folder on its own: Python's tempfile and
// gettempdir, Node's os.tmpdir, Ruby's Dir.tmpdir, PHP, Go, Java, .NET, and
// the variable named from code (process.env.TMPDIR, os.environ["TMP"]).
const TEMP_API = /tmpdir|tempdir|gettemp|get_temp|tempfile|mkdtemp|java\.io\.tmpdir|GetTempPath/i
const TEMP_ENV_NAME = /\b(?:TMP|TEMP)\b/
// Tools that search the whole disk by name.
const DISK_SEARCH = /(?:^|[\s;&|(`])(?:locate|plocate|mlocate|mdfind|updatedb)(?=\s|$)/
// A variable or substitution followed by a path that climbs or globs: the
// folder it starts from is not known, so it may be the temp folder.
const COMPUTED_PATH = /(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\$\([^)]*\)|`[^`]*`)["']?\/(?:[^\s;&|]*[*?[]|\.\.(?:[/\s"';&|]|$))/
// dirname of a temp file, or a temp file's parent: the temp folder itself.
const TEMP_PARENT = /mktemp[^;&|]*\)?["']?\/\.\.|dirname[^;&|]*mktemp|mktemp[^;&|]*\|\s*xargs\s+dirname/
// Changing into a folder named by a variable or substitution.
const COMPUTED_CD = /(?:^|[\s;&|(])(?:cd|pushd)\s+["']?(?:\$|`)/
// What lists, searches or copies a folder's contents.
const LISTING = /(?:^|[\s;&|(`])(?:ls|find|fd|tree|du|tar|zip|7z|rsync|cp|scp|grep|egrep|rg|ag|ack|stat|cat|head|tail|xargs)(?=\s|$)|[*?[]/

// `cwd`: the session's current folder, which a cd in an earlier command may
// have moved; relative paths are read from there.
export type Roots = { temp: string[]; home?: string; cwd?: string }

const clean = (path: string) => normalize(path.replace(/\/+$/, '') || '/')

// The temp folders a value file may sit in, with the names macOS also gives
// them (/var is /private/var, /tmp is /private/tmp).
export function tempRoots(tmpdir: string | undefined, home: string | undefined, dir?: string, cwd?: string): Roots {
  const temp = new Set(['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp'])
  const parent = dir ? dir.replace(/\/[^/]+$/, '') : undefined
  for (const raw of [tmpdir, parent]) {
    if (!raw || !raw.startsWith('/')) continue
    const t = clean(raw)
    temp.add(t)
    if (t.startsWith('/private/')) temp.add(t.slice('/private'.length))
    else if (/^\/(?:var|tmp|etc)(?:\/|$)/.test(t)) temp.add(`/private${t}`)
  }
  const roots: Roots = { temp: [...temp] }
  if (home && home.startsWith('/')) roots.home = clean(home)
  if (cwd && cwd.startsWith('/')) roots.cwd = clean(cwd)
  return roots
}

// /a/./b/../c → /a/c
function normalize(path: string): string {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

// Every folder above a temp folder, and the temp folders themselves.
function guarded(roots: Roots): Set<string> {
  const set = new Set<string>(['/'])
  for (const root of roots.temp) {
    const parts = root.split('/').filter(Boolean)
    for (let k = 1; k <= parts.length; k++) set.add(`/${parts.slice(0, k).join('/')}`)
  }
  return set
}

// Why an absolute path could reach a value file, or null.
function pathReason(path: string, near: Set<string>): string | null {
  const p = normalize(path)
  if (near.has(p)) return `names ${p}, a folder that holds secretfog's value files or one above it`
  // The deepest guarded folder the path is in, and the next part under it.
  let base = '/'
  for (const folder of near) if (folder !== '/' && (p === folder || p.startsWith(`${folder}/`)) && folder.length > base.length) base = folder
  const next = p.slice(base === '/' ? 1 : base.length + 1).split('/')[0] ?? ''
  if (GLOB.test(next)) return `matches a pattern (${path}) under ${base}, which could reach secretfog's value files`
  return null
}

// Why the command could reach secretfog's value files, or null when it cannot.
export function touchesVault(command: string, roots: Roots): string | null {
  if (NAME.test(command)) return "names secretfog's value folder"
  if (DISK_SEARCH.test(command)) return 'searches the whole disk by name'
  if (TEMP_PARENT.test(command)) return 'works out the temp folder from a temp file'
  if (COMPUTED_PATH.test(command)) return 'uses a pattern or .. under a folder named by a variable or substitution'
  if (COMPUTED_CD.test(command) && LISTING.test(command)) return 'changes into a computed folder and lists or reads from it'

  const tmp = roots.temp.find(t => !t.startsWith('/private/') && t !== '/tmp' && t !== '/var/tmp') ?? '/tmp'
  let text = command.replace(TMP_VAR, tmp)
  if (TEMP_API.test(text) || TEMP_ENV_NAME.test(text)) return 'asks for the temp folder'
  if (roots.home) text = text.replace(HOME_VAR, roots.home).replace(/(^|[\s=:'"(])~(?=\/|\s|$)/g, `$1${roots.home}`)

  const near = guarded(roots)
  // The session sits in the temp folder or one above it: a bare ls, grep -r .
  // or a script listing its own folder reads it with no path to check. Only a
  // plain cd to a folder outside it may run.
  if (roots.cwd && near.has(roots.cwd)) {
    const to = /^\s*cd(?:\s+(["']?)(\/[^\s"';&|<>`$*?[]*|~[^\s"';&|<>`$*?[]*)\1)?\s*$/.exec(text)
    // cd alone goes home; ~ is home.
    const target = (to?.[2] ?? '~').replace(/^~(?=\/|$)/, roots.home ?? '~')
    if (!to || !target.startsWith('/') || pathReason(target, near)) {
      return `runs in ${roots.cwd}, the temp folder that holds secretfog's value files or a folder above it; cd into the project first`
    }
    return null
  }
  const tokens = text
    .replace(/\\(.)/g, '$1')
    .replace(/['"]/g, '')
    .split(/[\s;&|()<>=,@`:]+/)
    .filter(Boolean)
  // Climbing out of the working folder (cd ../.., ../../x) may end anywhere,
  // the temp folder included: relative paths are then read as if from /.
  const climbs = tokens.filter(t => /(?:^|\/)\.\.(?:\/|$)/.test(t) && !t.startsWith('/')).length
  const climbed = climbs >= 2 || tokens.some(t => /^(?:\.\.\/){2,}/.test(t))
  for (const token of tokens) {
    if (token.startsWith('/')) {
      const why = pathReason(token.replace(/\/{2,}/g, '/'), near)
      if (why) return why
    } else if (roots.cwd && (GLOB.test(token) || token.includes('/') || token === '..')) {
      // A relative path, read from the folder the session is in now.
      const why = pathReason(`${roots.cwd}/${token}`, near)
      if (why) return `reads from ${roots.cwd}: it ${why}`
    }
    if (token.startsWith('/')) continue
    if (climbed && (GLOB.test(token) || token.includes('/'))) {
      const why = pathReason(`/${token.replace(/^(?:\.\.\/)+/, '')}`, near)
      if (why) return `climbs out of the working folder and ${why}`
    } else if (/(?:^|\/)\.\.\//.test(token) && GLOB.test(token)) {
      return `climbs out of the working folder with a pattern (${token})`
    }
  }
  return null
}
