// Which hosts a shell command reaches. A secret may only be opened into a
// command whose every host is on that secret's list, so this reading has to
// fail closed: whatever it cannot read for certain (a computed program name or
// host, code run by an interpreter or a second shell, encoded data, a program
// it does not know) is reported in `unknown`, and the command is refused.
//
// Two readings are joined. The first parses the command (quotes, escapes,
// substitutions, pipes, redirections, wrappers) and reads each program's
// arguments. The second reads the raw text for every URL, every /dev/tcp
// path and every interpreter in a command position, so a command the parser
// reads differently from the shell can only add hosts or doubts, never hide one.

// `background`: what would leave part of the command running after it returns
// (a lone &, nohup, setsid, ...); a command that opens a tag must not.
export type Reach = { hosts: string[]; unknown: string[]; background: string[] }

type Word = { text: string; dyn: boolean; glob: boolean; quoted: boolean }
type Cmd = { words: Word[]; redirects: Word[] }
type Out = { cmds: Cmd[]; unknown: string[]; hosts: Set<string>; background: string[] }

// Stands for a part of a word only known when the command runs.
const DYN = '\u0000'

export function reach(command: string): Reach {
  const out: Out = { cmds: [], unknown: [], hosts: new Set(), background: [] }
  try {
    scan(command, 0, out)
    for (const cmd of out.cmds) classify(cmd, out)
    rawReading(command, out)
  } catch {
    out.unknown.push('the command could not be read')
  }
  // A command the parser could not read whole may hide a lone & from it.
  if (out.unknown.length > 0 && LONE_AMPERSAND.test(command)) out.background.push('&')
  return { hosts: [...out.hosts], unknown: [...new Set(out.unknown)], background: [...new Set(out.background)] }
}

const LONE_AMPERSAND = /(?<![&|>])&(?![&>])/

// ---------------------------------------------------------------------------
// Hosts

const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/
const IPV6 = /^[0-9a-f:.]+$/

// A host as written, checked and made lowercase; null when it cannot be read.
export function normalizeHost(raw: string): string | null {
  let host = raw.trim().toLowerCase().replace(/\.$/, '')
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (!host || host.includes(DYN)) return null
  if (HOST_NAME.test(host)) return host
  if (host.includes(':') && IPV6.test(host)) return host
  return null
}

function addHost(raw: string, out: Out, what: string) {
  const host = normalizeHost(raw)
  if (host) out.hosts.add(host)
  else out.unknown.push(`cannot read the host in ${what}`)
}

// The host of a URL's authority: user info and port dropped.
function authorityHost(authority: string): string {
  if (/[\\%\s]/.test(authority)) return authority // unreadable on purpose: normalizeHost refuses it
  const at = authority.lastIndexOf('@')
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority
  if (hostPort.startsWith('[')) return hostPort.slice(0, hostPort.indexOf(']') + 1)
  return hostPort.replace(/:[^:]*$/, '')
}

// A URL with a scheme, or (for tools that take one) a bare host[:port][/path].
function urlHost(text: string, out: Out, allowBare: boolean) {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(text)
  if (m) {
    const scheme = (m[1] as string).toLowerCase()
    if (scheme === 'file' || scheme === 'unix') return
    addHost(authorityHost(m[2] as string), out, text)
    return
  }
  if (!allowBare) return
  // httpie's :3000/path is localhost.
  if (/^:\d*(?:\/|$)/.test(text)) return void out.hosts.add('localhost')
  const bare = /^([^/?#]*)/.exec(text)?.[1] ?? ''
  addHost(authorityHost(bare), out, text)
}

// [user@]host:path (scp, rsync, git), host::module (rsync).
function remotePath(text: string, out: Out): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    urlHost(text, out, false)
    return true
  }
  const m = /^([^/:]+):/.exec(text)
  if (!m) return false
  const left = m[1] as string
  addHost(left.slice(left.lastIndexOf('@') + 1), out, text)
  return true
}

// ---------------------------------------------------------------------------
// Parsing

function fresh(): Word & { started: boolean } {
  return { text: '', dyn: false, glob: false, quoted: false, started: false }
}

// The index of the parenthesis that closes the one before `start`, with
// `depth` open; quotes and backticks skipped. -1 when none.
function closeParen(src: string, start: number, depth = 1): number {
  let i = start
  while (i < src.length) {
    const c = src[i]
    if (c === '\\') i += 2
    else if (c === "'") {
      const end = src.indexOf("'", i + 1)
      if (end < 0) return -1
      i = end + 1
    } else if (c === '"') {
      i = closeDouble(src, i + 1)
      if (i < 0) return -1
      i++
    } else if (c === '`') {
      const end = closeBacktick(src, i + 1)
      if (end < 0) return -1
      i = end + 1
    } else if (c === '(') {
      depth++
      i++
    } else if (c === ')') {
      depth--
      if (depth === 0) return i
      i++
    } else i++
  }
  return -1
}

function closeBrace(src: string, start: number): number {
  let depth = 1
  for (let i = start; i < src.length; i++) {
    const c = src[i]
    if (c === '\\') i++
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i
  }
  return -1
}

// The index of the " that closes a double-quoted string starting at `start`.
function closeDouble(src: string, start: number): number {
  for (let i = start; i < src.length; i++) {
    const c = src[i]
    if (c === '\\') i++
    else if (c === '"') return i
    else if (c === '`') {
      const end = closeBacktick(src, i + 1)
      if (end < 0) return -1
      i = end
    } else if (c === '$' && src[i + 1] === '(') {
      const end = closeParen(src, i + 2)
      if (end < 0) return -1
      i = end
    }
  }
  return -1
}

function closeBacktick(src: string, start: number): number {
  for (let i = start; i < src.length; i++) {
    if (src[i] === '\\') i++
    else if (src[i] === '`') return i
  }
  return -1
}

const MAX_DEPTH = 8

// A `$` at src[i] (unquoted or inside double quotes): what it expands to is
// only known at run time. Command substitutions are parsed as commands.
// Returns the index after it, or -1 when it cannot be read.
function dollar(src: string, i: number, depth: number, out: Out): number {
  const next = src[i + 1]
  if (src.startsWith('$((', i)) {
    const end = closeParen(src, i + 3, 2)
    if (end < 0) return -1
    const inner = src.slice(i + 3, end - 1)
    if (/\$\(|`/.test(inner)) out.unknown.push('a command inside arithmetic')
    return end + 1
  }
  if (next === '(') {
    const end = closeParen(src, i + 2)
    if (end < 0) return -1
    scan(src.slice(i + 2, end), depth + 1, out)
    return end + 1
  }
  if (next === '{') {
    const end = closeBrace(src, i + 2)
    if (end < 0) return -1
    const inner = src.slice(i + 2, end)
    // ${NAME} is plain; ${NAME:0:8}, ${NAME#...}, ${NAME/...} cut or change the value.
    if (!/^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])$/.test(inner)) out.unknown.push('a ${...} expansion that changes the value')
    return end + 1
  }
  if (next !== undefined && /[A-Za-z_0-9@*#?$!-]/.test(next)) {
    let j = i + 1
    if (/[A-Za-z_]/.test(next)) while (j < src.length && /[A-Za-z0-9_]/.test(src[j] as string)) j++
    else j++
    return j
  }
  return 0 // a plain $
}

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'time', 'esac', 'in'])
const NOT_COMMANDS = new Set(['for', 'select', 'case'])

// Splits `src` into simple commands (out.cmds), parsing every command
// substitution, process substitution and subshell it holds.
function scan(src: string, depth: number, out: Out): void {
  if (depth > MAX_DEPTH) {
    out.unknown.push('commands nested too deep')
    return
  }
  let cmd: Cmd = { words: [], redirects: [] }
  let w = fresh()
  let redirect: false | 'file' | 'heredoc' | 'herestring' = false
  let isStripped = false
  const heredocs: Array<{ delim: string; quoted: boolean; stripped: boolean }> = []

  const endWord = () => {
    if (!w.started) return
    const word: Word = { text: w.text, dyn: w.dyn, glob: w.glob, quoted: w.quoted }
    if (redirect === 'heredoc') heredocs.push({ delim: w.text.replace(DYN, ''), quoted: w.quoted, stripped: isStripped })
    else if (redirect) cmd.redirects.push(word)
    else cmd.words.push(word)
    redirect = false
    w = fresh()
  }
  const endCmd = () => {
    endWord()
    if (redirect) out.unknown.push('a redirection with no target')
    redirect = false
    if (cmd.words.length > 0 || cmd.redirects.length > 0) out.cmds.push(cmd)
    cmd = { words: [], redirects: [] }
  }
  const fail = (why: string) => {
    out.unknown.push(why)
  }

  let i = 0
  while (i < src.length) {
    const c = src[i] as string

    if (c === '\n') {
      endCmd()
      i++
      // Here-document bodies start on the next line.
      while (heredocs.length > 0) {
        const doc = heredocs.shift() as { delim: string; quoted: boolean; stripped: boolean }
        let body = ''
        let closed = false
        while (i < src.length) {
          const end = src.indexOf('\n', i)
          const line = src.slice(i, end < 0 ? src.length : end)
          i = end < 0 ? src.length : end + 1
          if ((doc.stripped ? line.replace(/^\t+/, '') : line) === doc.delim) {
            closed = true
            break
          }
          body += `${line}\n`
        }
        if (!closed && i >= src.length && body === '' && heredocs.length === 0) break
        if (!doc.quoted && /\$\(|`/.test(body)) fail('a here-document runs a command')
      }
      continue
    }
    if (c === ' ' || c === '\t') {
      endWord()
      i++
      continue
    }
    if (c === '#' && !w.started) {
      const end = src.indexOf('\n', i)
      i = end < 0 ? src.length : end
      continue
    }
    if (c === '\\') {
      if (src[i + 1] === '\n') {
        i += 2
        continue
      }
      w.text += src[i + 1] ?? ''
      w.started = true
      w.quoted = true
      i += 2
      continue
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1)
      if (end < 0) return fail('an unclosed quote')
      w.text += src.slice(i + 1, end)
      w.started = true
      w.quoted = true
      i = end + 1
      continue
    }
    if (c === '$' && src[i + 1] === "'") {
      let j = i + 2
      let text = ''
      while (j < src.length && src[j] !== "'") {
        if (src[j] === '\\') {
          w.dyn = true // an escape the shell decodes: \x63url is curl
          text += DYN
          j += 2
        } else text += src[j++]
      }
      if (j >= src.length) return fail('an unclosed quote')
      w.text += text
      w.started = true
      w.quoted = true
      i = j + 1
      continue
    }
    if (c === '"') {
      const end = closeDouble(src, i + 1)
      if (end < 0) return fail('an unclosed quote')
      let j = i + 1
      while (j < end) {
        const d = src[j] as string
        if (d === '\\') {
          w.text += src[j + 1] ?? ''
          j += 2
        } else if (d === '$') {
          const after = dollar(src, j, depth, out)
          if (after < 0) return fail('an unclosed substitution')
          if (after === 0) {
            w.text += '$'
            j++
          } else {
            w.text += DYN
            w.dyn = true
            j = after
          }
        } else if (d === '`') {
          const close = closeBacktick(src, j + 1)
          scan(src.slice(j + 1, close), depth + 1, out)
          w.text += DYN
          w.dyn = true
          j = close + 1
        } else {
          w.text += d
          j++
        }
      }
      w.started = true
      w.quoted = true
      i = end + 1
      continue
    }
    if (c === '$') {
      const after = dollar(src, i, depth, out)
      if (after < 0) return fail('an unclosed substitution')
      if (after === 0) {
        w.text += '$'
        w.started = true
        i++
      } else {
        w.text += DYN
        w.dyn = true
        w.started = true
        i = after
      }
      continue
    }
    if (c === '`') {
      const close = closeBacktick(src, i + 1)
      if (close < 0) return fail('an unclosed backtick')
      scan(src.slice(i + 1, close), depth + 1, out)
      w.text += DYN
      w.dyn = true
      w.started = true
      i = close + 1
      continue
    }
    if ((c === '<' || c === '>') && src[i + 1] === '(') {
      // Process substitution: a command whose output or input is a path.
      const end = closeParen(src, i + 2)
      if (end < 0) return fail('an unclosed process substitution')
      scan(src.slice(i + 2, end), depth + 1, out)
      w.text += DYN
      w.dyn = true
      w.started = true
      i = end + 1
      continue
    }
    if (c === '(') {
      if (w.started) return fail('a function definition')
      if (src[i + 1] === '(' && cmd.words.length === 0) {
        // An arithmetic command: (( ... )).
        const end = closeParen(src, i + 2, 2)
        if (end < 0) return fail('an unclosed arithmetic command')
        if (/\$\(|`/.test(src.slice(i + 2, end))) fail('a command inside arithmetic')
        i = end + 1
        continue
      }
      endCmd()
      i++
      continue
    }
    if (c === ')') {
      endCmd()
      i++
      continue
    }
    if (c === ';' || c === '|') {
      endCmd()
      i += c === '|' && src[i + 1] === '&' ? 2 : 1
      continue
    }
    if (c === '&') {
      if (src[i + 1] === '>') {
        // &> and &>>: both streams to a file.
        endWord()
        redirect = 'file'
        i += src[i + 2] === '>' ? 3 : 2
        continue
      }
      if (src[i + 1] === '&') {
        endCmd()
        i += 2
        continue
      }
      // A lone &: the command before it runs in the background.
      out.background.push('&')
      endCmd()
      i++
      continue
    }
    if (c === '<' || c === '>') {
      // A number right before it names a file descriptor, not a word.
      if (w.started && /^\d+$/.test(w.text) && !w.quoted && !w.dyn) w = fresh()
      endWord()
      if (src.startsWith('<<<', i)) {
        redirect = 'herestring'
        i += 3
      } else if (src.startsWith('<<', i)) {
        isStripped = src[i + 2] === '-'
        redirect = 'heredoc'
        i += isStripped ? 3 : 2
      } else {
        redirect = 'file'
        i++
        if (src[i] === '>' || src[i] === '|' || src[i] === '&' || (c === '<' && src[i] === '>')) i++
      }
      continue
    }
    // An ordinary character.
    if (c === '*' || c === '?' || c === '[') w.glob = true
    if (c === '{' && w.started) w.glob = true
    if (c === '{' && !w.started && src[i + 1] !== undefined && !/[\s;]/.test(src[i + 1] as string)) w.glob = true
    w.text += c
    w.started = true
    i++
  }
  endCmd()
}

// ---------------------------------------------------------------------------
// Reading each command

const LOCAL = new Set(
  (
    'printf echo cat tee head tail wc sort uniq grep egrep fgrep rg jq yq test [ [[ true false : cd pushd popd ' +
    'mkdir cp mv rm touch chmod chown ln ls pwd unset read sleep wait diff cmp comm ' +
    'sha1sum sha224sum sha256sum sha384sum sha512sum shasum md5 md5sum cksum b2sum column paste fold fmt nl expand unexpand ' +
    'dirname basename realpath readlink date mktemp pbcopy wl-copy printenv seq stat du df security'
  ).split(' '),
)
const INTERPRETERS = new Set(
  (
    'sh bash zsh dash ksh mksh fish csh tcsh eval source . exec-shell python python2 python3 node nodejs deno bun ruby perl php lua ' +
    'luajit awk gawk mawk nawk osascript pwsh powershell rscript Rscript java jshell sed xargs find watch parallel make just ' +
    'npm yarn tmux screen expect script socat ftp busybox'
  ).split(' '),
)
const ENCODERS = new Set('base64 base32 basenc xxd od hexdump uuencode uudecode rev tr cut fold dd gzip gunzip bzip2 xz zstd compress iconv gpg age'.split(' '))
const IMPLICIT: Record<string, string[]> = {
  gh: ['api.github.com', 'github.com'],
  vercel: ['api.vercel.com'],
  netlify: ['api.netlify.com'],
  wrangler: ['api.cloudflare.com'],
  supabase: ['api.supabase.com'],
  fly: ['api.fly.io'],
  flyctl: ['api.fly.io'],
  heroku: ['api.heroku.com'],
  stripe: ['api.stripe.com'],
  aws: ['*.amazonaws.com'],
  gcloud: ['*.googleapis.com'],
  firebase: ['*.googleapis.com'],
}
// Variables that change which program runs or where a connection goes.
const RISKY_VARS = /^(?:BASH_ENV|ENV|PROMPT_COMMAND|SHELLOPTS|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_\w+|NODE_OPTIONS|PATH|IFS|GIT_SSH|GIT_SSH_COMMAND|GIT_PROXY_COMMAND|GIT_CONFIG\w*|GIT_EXEC_PATH|GIT_ASKPASS|SSH_ASKPASS|CURL_HOME|WGETRC|GH_HOST|GH_ENTERPRISE_TOKEN|HOSTALIASES|LOCALDOMAIN|RES_OPTIONS|PGSERVICE|PGSERVICEFILE|DOCKER_HOST|DOCKER_CONFIG|PYTHON\w+|PERL5\w+|RUBY\w+)$/
const PROXY_VARS = /^(?:https?|all|ftp)_proxy$/i
const DB_HOST_VARS = /^(?:PGHOST|PGHOSTADDR|MYSQL_HOST|REDISCLI_HOST)$/
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=([\s\S]*)$/

function assignment(word: Word, out: Out): boolean {
  const m = ASSIGNMENT.exec(word.text)
  if (!m) return false
  const name = m[1] as string
  const value = m[2] as string
  if (RISKY_VARS.test(name)) out.unknown.push(`${name}= changes what the command runs or where it connects`)
  else if (PROXY_VARS.test(name)) urlHost(value, out, true)
  else if (DB_HOST_VARS.test(name)) addHost(value, out, name)
  return true
}

const program = (word: Word) => (word.text.split('/').pop() ?? word.text).replace(/\.exe$/i, '')
// A program named by path is taken for the tool it is named after only in a
// system folder: ./curl or /tmp/curl may be anything.
const SYSTEM_DIR = /^\/(?:usr\/(?:local\/)?s?bin|s?bin|opt\/homebrew\/bin|home\/linuxbrew\/\.linuxbrew\/bin)\/[^/]+$/
// Options of any command-line tool that name where it connects.
const HOST_OPTION = /^--?[a-z0-9-]*(?:url|host|api|endpoint|server|base|registry|proxy|domain)[a-z0-9-]*$/i

function classify(cmd: Cmd, out: Out) {
  for (const r of cmd.redirects) {
    const tcp = /^\/dev\/(?:tcp|udp)\/([^/]*)\//.exec(r.text)
    if (tcp) addHost(tcp[1] as string, out, r.text)
  }
  const words = [...cmd.words]
  while (words.length > 0 && KEYWORDS.has(words[0]?.text as string) && !words[0]?.quoted) words.shift()
  if (words.length === 0) return
  if (NOT_COMMANDS.has(words[0]?.text as string)) return
  while (words.length > 0 && assignment(words[0] as Word, out)) words.shift()
  if (words.length === 0) return
  run(words, out, 0)
}

// Skips a wrapper's options; `valued` names those that take a value.
function skipOptions(words: Word[], valued: string): Word[] {
  let k = 1
  while (k < words.length) {
    const t = words[k]?.text as string
    if (t === '--') return words.slice(k + 1)
    if (!t.startsWith('-') || t === '-') break
    if (t.length === 2 && valued.includes(t[1] as string)) k += 2
    else k++
  }
  return words.slice(k)
}

function run(words: Word[], out: Out, hops: number): void {
  if (hops > 6) return void out.unknown.push('too many wrappers')
  const first = words[0] as Word
  if (first.dyn || (first.glob && first.text !== '[' && first.text !== '[[')) {
    return void out.unknown.push('the program name is computed')
  }
  if (first.text.includes('/') && !SYSTEM_DIR.test(first.text)) return void out.unknown.push(`${first.text} is not a system program`)
  const name = program(first)
  const args = words.slice(1)
  if (BACKGROUND.has(name)) out.background.push(name)

  // Wrappers: the program they run is what counts.
  switch (name) {
    case 'export':
    case 'declare':
    case 'typeset':
    case 'local':
    case 'readonly':
      for (const w of args) assignment(w, out)
      return
    case 'env': {
      let rest = skipOptions(words, 'uCP')
      if (words.some(w => /^-[a-zA-Z]*S/.test(w.text) || w.text.startsWith('--split-string'))) return void out.unknown.push('env -S runs a string as a command')
      while (rest.length > 0 && assignment(rest[0] as Word, out)) rest = rest.slice(1)
      return rest.length > 0 ? run(rest, out, hops + 1) : undefined
    }
    case 'command':
    case 'builtin':
    case 'exec':
    case 'nohup':
    case 'time':
    case 'caffeinate':
    case 'stdbuf':
    case 'nice':
    case 'doas':
    case 'ionice': {
      if (name === 'command' && args.some(w => w.text === '-v' || w.text === '-V')) return
      const rest = skipOptions(words, WRAPPER_VALUED[name] ?? '')
      return rest.length > 0 ? run(rest, out, hops + 1) : undefined
    }
    case 'timeout': {
      const rest = skipOptions(words, 'sk').slice(1)
      return rest.length > 0 ? run(rest, out, hops + 1) : undefined
    }
    case 'sudo': {
      const rest = skipOptions(words, 'ugCDhprtUT')
      const own = args.slice(0, args.length - rest.length)
      if (own.some(w => /^-[a-zA-Z]*[si]/.test(w.text) || /^--(?:shell|login)$/.test(w.text))) return void out.unknown.push('sudo -s / -i starts a shell')
      return rest.length > 0 ? run(rest, out, hops + 1) : undefined
    }
    case 'npx':
    case 'pnpx':
    case 'bunx':
      return pkgRunner(skipOptions(words, 'p'), out, hops)
    case 'pnpm':
    case 'yarn':
      if (args[0]?.text === 'dlx' || args[0]?.text === 'exec') return pkgRunner(skipOptions(args, ''), out, hops)
      break
  }

  if (LOCAL.has(name)) return
  if (ENCODERS.has(name)) return void out.unknown.push(`${name} encodes or transforms the data`)
  if (INTERPRETERS.has(name) || /^python\d/.test(name)) return void out.unknown.push(`${name} runs code whose hosts cannot be read`)
  const implicit = IMPLICIT[name]
  if (implicit) {
    for (const h of implicit) out.hosts.add(h)
    hostOptions(args, out)
    return
  }
  switch (name) {
    case 'curl':
      return curl(args, out)
    case 'wget':
      return wget(args, out)
    case 'http':
    case 'https':
    case 'xh':
    case 'xhs':
      return httpie(args, out)
    case 'ssh':
      return ssh(args, out)
    case 'scp':
      return scp(args, out, false)
    case 'sftp':
      return scp(args, out, true)
    case 'rsync':
      return rsync(args, out)
    case 'git':
      return git(args, out)
    case 'nc':
    case 'ncat':
    case 'netcat':
    case 'telnet':
      return netcat(args, out)
    case 'openssl':
      return openssl(args, out)
    case 'psql':
    case 'mysql':
    case 'mariadb':
    case 'redis-cli':
    case 'mongosh':
    case 'mongo':
      return database(name, args, out)
    case 'docker':
    case 'podman':
      return docker(args, out)
  }
  out.unknown.push(`secretfog does not know where ${name} sends data`)
}

// Programs that leave a command running after the shell returns.
const BACKGROUND = new Set('nohup setsid disown daemon daemonize at batch screen tmux systemd-run start-stop-daemon launchctl coproc bg'.split(' '))

const WRAPPER_VALUED: Record<string, string> = { exec: 'a', time: 'fo', caffeinate: 'tw', stdbuf: 'ioe', nice: 'n', doas: 'uC', ionice: 'cnp' }

function pkgRunner(rest: Word[], out: Out, hops: number) {
  if (rest.length === 0) return
  const pkg = rest[0] as Word
  // @scope/name@1.2.3 → name
  const bare = pkg.text.replace(/^@[^/]+\//, '').replace(/@.*$/, '')
  run([{ ...pkg, text: bare }, ...rest.slice(1)], out, hops + 1)
}

// --api-url x, --hostname=x, --endpoint-url x and the like: a host the tool is told to use.
function hostOptions(args: Word[], out: Out) {
  for (const [k, w] of args.entries()) {
    const eq = w.text.indexOf('=')
    const opt = eq >= 0 ? w.text.slice(0, eq) : w.text
    if (!HOST_OPTION.test(opt)) continue
    valueHost(eq >= 0 ? { ...w, text: w.text.slice(eq + 1) } : args[k + 1], out, true)
  }
}

function valueHost(word: Word | undefined, out: Out, bare: boolean) {
  if (!word) return void out.unknown.push('an option with no value')
  if (word.dyn) return void out.unknown.push('a computed host')
  urlHost(word.text, out, bare)
}

type OptionTable = { valued: string; long: Set<string>; hostShort?: string; hostLong?: Set<string>; refuseShort?: string; refuseLong?: Set<string> }

// Splits a tool's arguments into positional words, handing each host-bearing
// option's value to `onHost`. Unknown options are taken as flags with no
// value: a value read as positional can only add a host, never hide one.
function options(args: Word[], t: OptionTable, out: Out, onHost: (w: Word | undefined, opt: string) => void): Word[] {
  const positional: Word[] = []
  for (let k = 0; k < args.length; k++) {
    const w = args[k] as Word
    const text = w.text
    if (text === '--') {
      positional.push(...args.slice(k + 1))
      break
    }
    if (text.startsWith('--')) {
      const eq = text.indexOf('=')
      const opt = eq >= 0 ? text.slice(0, eq) : text
      if (t.refuseLong?.has(opt)) out.unknown.push(`${opt} hides where the command connects`)
      const takes = t.long.has(opt) || t.hostLong?.has(opt) || t.refuseLong?.has(opt)
      const value = eq >= 0 ? { ...w, text: text.slice(eq + 1) } : takes ? args[++k] : undefined
      if (t.hostLong?.has(opt)) onHost(value, opt)
      continue
    }
    if (text.startsWith('-') && text.length > 1 && !w.dyn) {
      for (let p = 1; p < text.length; p++) {
        const letter = text[p] as string
        if (t.refuseShort?.includes(letter)) out.unknown.push(`-${letter} hides where the command connects`)
        if (t.valued.includes(letter) || t.hostShort?.includes(letter) || t.refuseShort?.includes(letter)) {
          const attached = text.slice(p + 1)
          const value = attached ? { ...w, text: attached } : args[++k]
          if (t.hostShort?.includes(letter)) onHost(value, `-${letter}`)
          break
        }
      }
      continue
    }
    positional.push(w)
  }
  return positional
}

const CURL: OptionTable = {
  valued: 'AbcCdDeEFHmoPQrtTuUwXyYz',
  long: new Set(
    (
      '--data --data-raw --data-binary --data-urlencode --data-ascii --json --header --proxy-header --user-agent --user --output --request ' +
      '--form --form-string --cookie --cookie-jar --max-time --connect-timeout --retry --retry-delay --retry-max-time --referer --write-out ' +
      '--upload-file --cacert --capath --cert --cert-type --key --key-type --pass --oauth2-bearer --aws-sigv4 --variable --range --limit-rate ' +
      '--max-filesize --interface --unix-socket --abstract-unix-socket --keepalive-time --tls-max --ciphers --proxy-user --output-dir ' +
      '--url-query --expand-data --expand-url --dump-header --trace --trace-ascii --stderr --continue-at --speed-limit --speed-time ' +
      '--max-redirs --local-port --hostpubmd5 --hostpubsha256 --pubkey --krb --delegation --sasl-authzid --login-options --mail-from ' +
      '--mail-rcpt --mail-auth --netrc-file --ftp-port --ftp-account --quote --telnet-option --tlsuser --tlspassword --engine --egd-file'
    ).split(' '),
  ),
  hostShort: 'x',
  hostLong: new Set(['--url', '--proxy', '--preproxy', '--socks4', '--socks4a', '--socks5', '--socks5-hostname', '--doh-url']),
  refuseShort: 'K',
  // --location-trusted sends credentials on to wherever a redirect points.
  refuseLong: new Set(['--config', '--connect-to', '--resolve', '--location-trusted']),
}

function curl(args: Word[], out: Out) {
  const positional = options(args, CURL, out, w => valueHost(w, out, true))
  for (const w of positional) {
    if (w.dyn && /^[^/?#]*\u0000/.test(w.text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''))) out.unknown.push('a computed URL')
    else if (w.glob && /^[^/]*[{[]/.test(w.text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''))) out.unknown.push('a URL pattern in the host')
    else urlHost(w.text, out, true)
  }
}

const WGET: OptionTable = {
  valued: 'OoatTwUPQlARDIX',
  long: new Set(
    (
      '--output-document --output-file --append-output --header --user-agent --post-data --post-file --body-data --body-file --method ' +
      '--user --password --http-user --http-password --tries --timeout --directory-prefix --load-cookies --save-cookies --referer ' +
      '--ca-certificate --certificate --private-key --limit-rate --wait --quota --level --accept --reject --domains --include-directories --exclude-directories'
    ).split(' '),
  ),
  refuseShort: 'eiB',
  refuseLong: new Set(['--execute', '--input-file', '--config', '--base']),
}

function wget(args: Word[], out: Out) {
  for (const w of options(args, WGET, out, () => undefined)) {
    if (w.dyn) out.unknown.push('a computed URL')
    else urlHost(w.text, out, true)
  }
}

function httpie(args: Word[], out: Out) {
  const positional = options(
    args,
    { valued: 'aAo', long: new Set(['--auth', '--auth-type', '--output', '--session', '--session-read-only', '--verify', '--cert', '--cert-key', '--timeout', '--print', '--pretty', '--style', '--format-options', '--default-scheme']), hostLong: new Set(['--proxy']) },
    out,
    w => {
      if (!w || w.dyn) return void out.unknown.push('a computed proxy')
      urlHost(w.text.replace(/^[a-z]+:/i, ''), out, true)
    },
  )
  const rest = /^[A-Z]+$/.test(positional[0]?.text ?? '') ? positional.slice(1) : positional
  const url = rest[0]
  if (!url) return
  if (url.dyn) return void out.unknown.push('a computed URL')
  urlHost(url.text, out, true)
}

function sshOption(w: Word | undefined, out: Out) {
  if (!w || w.dyn) return void out.unknown.push('a computed ssh option')
  const m = /^([A-Za-z]+)\s*=?\s*(.*)$/.exec(w.text)
  const key = (m?.[1] ?? '').toLowerCase()
  const value = m?.[2] ?? ''
  if (['proxycommand', 'localcommand', 'permitlocalcommand', 'knownhostscommand', 'remotecommand', 'include', 'match'].includes(key)) {
    out.unknown.push(`ssh -o ${m?.[1]} runs or loads other commands`)
  } else if (key === 'proxyjump') for (const hop of value.split(',')) sshHost(hop, out)
  else if (key === 'hostname') addHost(value, out, 'ssh -o HostName')
}

function sshHost(text: string, out: Out) {
  if (/^ssh:\/\//i.test(text)) return urlHost(text, out, false)
  const at = text.lastIndexOf('@')
  addHost((at >= 0 ? text.slice(at + 1) : text).replace(/:\d+$/, ''), out, text)
}

const SSH: OptionTable = { valued: 'bcDEeIilmOpQSwB', long: new Set(), hostShort: 'JLRW', refuseShort: 'F' }

function ssh(args: Word[], out: Out) {
  const positional = options(args, { ...SSH, hostShort: 'JLRWo' }, out, (w, opt) => {
    if (!w || w.dyn) return void out.unknown.push(`a computed value for ${opt}`)
    if (opt === '-o') return sshOption(w, out)
    if (opt === '-J') for (const hop of w.text.split(',')) sshHost(hop, out)
    else {
      // -L [bind:]port:host:hostport, -R likewise, -W host:port.
      const parts = w.text.split(':')
      const host = opt === '-W' ? parts[0] : parts.length >= 3 ? parts[parts.length - 2] : undefined
      if (host) addHost(host, out, `${opt} ${w.text}`)
    }
  })
  const dest = positional[0]
  if (!dest) return
  if (dest.dyn) return void out.unknown.push('a computed ssh host')
  sshHost(dest.text, out)
  // The remote command runs on that host; URLs in it are read by the raw reading.
}

// scp: [user@]host:path among local paths. sftp: its first word is the host,
// with or without a :path.
function scp(args: Word[], out: Out, isSftp: boolean) {
  const positional = options(args, { valued: 'cilPDb', long: new Set(), hostShort: 'Jo', refuseShort: 'FS' }, out, (w, opt) => {
    if (!w || w.dyn) return void out.unknown.push(`a computed value for ${opt}`)
    if (opt === '-o') return sshOption(w, out)
    for (const hop of w.text.split(',')) sshHost(hop, out)
  })
  if (isSftp) {
    const dest = positional[0]
    if (!dest) return
    if (dest.dyn) return void out.unknown.push('a computed sftp host')
    if (!remotePath(dest.text, out)) sshHost(dest.text, out)
    return
  }
  for (const w of positional) {
    if (w.dyn && /^[^/]*\u0000[^/]*:/.test(w.text)) out.unknown.push('a computed remote path')
    else remotePath(w.text, out)
  }
}

function rsync(args: Word[], out: Out) {
  const positional = options(
    args,
    {
      valued: 'fTBM',
      long: new Set(
        (
          '--exclude --include --exclude-from --include-from --files-from --filter --chmod --chown --usermap --groupmap --port --password-file ' +
          '--bwlimit --timeout --contimeout --log-file --log-file-format --backup-dir --suffix --temp-dir --compare-dest --link-dest --copy-dest ' +
          '--partial-dir --max-size --min-size --info --debug --out-format --rsync-path --skip-compress --compress-level --block-size --modify-window --iconv --sockopts --outbuf --checksum-choice --compress-choice'
        ).split(' '),
      ),
      refuseShort: 'e',
      refuseLong: new Set(['--rsh', '--connect-program']),
    },
    out,
    () => undefined,
  )
  for (const w of positional) {
    if (w.dyn && /^[^/]*\u0000[^/]*:/.test(w.text)) out.unknown.push('a computed remote path')
    else remotePath(w.text, out)
  }
}

const GIT_RISKY_CONFIG = /^(?:core\.sshcommand|core\.gitproxy|core\.askpass|core\.hookspath|core\.fsmonitor|core\.editor|core\.pager|credential\..*|include\..*|includeif\..*|alias\..*|url\..*|.*\.uploadpack|.*\.receivepack|remote\..*\.(?:url|pushurl|proxy)|protocol\..*|gpg\..*program|diff\..*\.(?:command|textconv)|filter\..*)$/i
const GIT_LOCAL = new Set(
  (
    'add commit status log diff show config init checkout switch branch tag merge rebase reset restore stash rm mv grep blame rev-parse ' +
    'rev-list describe notes apply cherry-pick revert clean worktree ls-files ls-tree cat-file hash-object shortlog reflog show-ref ' +
    'symbolic-ref update-ref var version help bisect format-patch whatchanged count-objects fsck gc prune'
  ).split(' '),
)
const GIT_NETWORK = new Set(['clone', 'fetch', 'pull', 'push', 'ls-remote', 'remote', 'submodule', 'archive'])

function gitConfig(pair: string, out: Out) {
  const eq = pair.indexOf('=')
  const key = eq >= 0 ? pair.slice(0, eq) : pair
  const value = eq >= 0 ? pair.slice(eq + 1) : ''
  if (/^https?\.(?:[^.]+\.)*proxy$/i.test(key)) urlHost(value, out, true)
  else if (GIT_RISKY_CONFIG.test(key)) out.unknown.push(`git -c ${key} runs other commands or redirects the remote`)
}

function git(args: Word[], out: Out) {
  let k = 0
  // Options before the subcommand.
  while (k < args.length) {
    const t = (args[k] as Word).text
    if (!t.startsWith('-')) break
    if (t === '-c') {
      const pair = args[k + 1]
      if (!pair || pair.dyn) out.unknown.push('a computed git -c value')
      else gitConfig(pair.text, out)
      k += 2
    } else if (t === '-C' || t === '--git-dir' || t === '--work-tree' || t === '--namespace') k += 2
    else if (t.startsWith('--exec-path') || t.startsWith('--config-env')) {
      out.unknown.push(`git ${t} changes what git runs`)
      k++
    } else k++
  }
  const sub = args[k]
  if (!sub) return
  if (sub.dyn) return void out.unknown.push('a computed git subcommand')
  const rest = args.slice(k + 1)
  if (sub.text === 'config') {
    // Setting a remote URL, a URL rewrite, a proxy or an ssh command here would
    // steer a later push in the same command away from the host it names.
    for (const w of rest) {
      if (w.dyn) return void out.unknown.push('a computed git config key')
      if (!w.text.startsWith('-')) gitConfig(w.text.includes('=') ? w.text : `${w.text}=`, out)
    }
    return
  }
  if (GIT_LOCAL.has(sub.text)) return
  if (!GIT_NETWORK.has(sub.text)) return void out.unknown.push(`git ${sub.text} may run an alias or another program`)
  const positional = options(
    rest,
    {
      valued: 'bojOn',
      long: new Set(['--branch', '--origin', '--depth', '--reference', '--filter', '--shallow-since', '--shallow-exclude', '--jobs', '--template', '--separate-git-dir', '--push-option', '--server-option', '--name', '--format', '--prefix', '--output']),
      hostShort: 'c',
      hostLong: new Set(['--config']),
      // -u is --upload-pack for clone, fetch and pull; for push it is --set-upstream.
      refuseShort: sub.text === 'push' ? '' : 'u',
      refuseLong: new Set(['--upload-pack', '--receive-pack', '--exec']),
    },
    out,
    w => {
      if (!w || w.dyn) return void out.unknown.push('a computed git config value')
      gitConfig(w.text, out)
    },
  )
  let urls = positional
  if (sub.text === 'remote') {
    const action = positional[0]?.text
    if (action === 'add') urls = positional.slice(2)
    else if (action === 'set-url') urls = positional.slice(2)
    else return
  } else if (sub.text === 'submodule') {
    if (positional[0]?.text !== 'add') return void out.unknown.push(`git submodule ${positional[0]?.text ?? ''} reaches the submodules' remotes`)
    urls = positional.slice(1, 2)
  } else if (sub.text === 'clone') urls = positional.slice(0, 1)
  else if (sub.text === 'archive') {
    const remote = rest.find(w => w.text.startsWith('--remote='))
    if (!remote) return
    urls = [{ ...remote, text: remote.text.slice('--remote='.length) }]
  } else urls = positional.slice(0, 1)
  if (urls.length === 0) return void out.unknown.push(`git ${sub.text} uses a remote whose URL is in git config`)
  const url = urls[0] as Word
  if (url.dyn) return void out.unknown.push('a computed git remote')
  if (!remotePath(url.text, out)) {
    // A local path is fine; a bare name is a remote whose URL is in git config.
    if (/^[./~]/.test(url.text)) return
    out.unknown.push(`git ${sub.text} ${url.text}: the remote's URL is in git config, not in the command`)
  }
}

function netcat(args: Word[], out: Out) {
  const positional = options(
    args,
    { valued: 'pswiqXOIPTV', long: new Set(), hostShort: 'x', refuseShort: 'ecl', refuseLong: new Set(['--exec', '--sh-exec', '--lua-exec', '--listen']) },
    out,
    w => {
      if (!w || w.dyn) return void out.unknown.push('a computed proxy')
      addHost(w.text.replace(/:\d+$/, ''), out, 'nc -x')
    },
  )
  // The host, then a port; a word that is not a port is read as a host too.
  for (const w of positional) {
    if (w.dyn) out.unknown.push('a computed host')
    else if (!/^\d+(?:-\d+)?$/.test(w.text)) addHost(w.text, out, 'nc')
  }
}

// openssl subcommands that work on local data only.
const OPENSSL_LOCAL = new Set('dgst mac kdf rand genrsa genpkey gendsa ecparam dhparam req x509 rsa ec pkey pkeyutl pkcs12 pkcs8 verify passwd version sha1 sha256 sha384 sha512 md5 list prime speed'.split(' '))

function openssl(args: Word[], out: Out) {
  const sub = args[0]?.text ?? ''
  if (sub === 's_client') {
    // -connect host:port, -proxy host:port, or (3.x) host:port on its own.
    // Any other bare word is read as a host as well: what cannot be told
    // apart from a host only ever adds one.
    let reached = false
    for (let k = 1; k < args.length; k++) {
      const w = args[k] as Word
      const isHostOption = w.text === '-connect' || w.text === '-proxy'
      const v = isHostOption ? args[++k] : w.text.startsWith('-') ? undefined : w
      if (!isHostOption && !v) continue
      if (!v || v.dyn) out.unknown.push('a computed openssl host')
      else addHost(v.text.replace(/^\[|\](?=:)/g, '').replace(/:\d+$/, ''), out, `openssl s_client ${v.text}`)
      reached = true
    }
    if (!reached) out.hosts.add('localhost')
    return
  }
  if (OPENSSL_LOCAL.has(sub)) return
  out.unknown.push(`openssl ${sub} encodes the data or connects somewhere secretfog cannot read`)
}

function database(name: string, args: Word[], out: Out) {
  let reached = false
  for (const [k, w] of args.entries()) {
    const t = w.text
    if (w.dyn && (t.includes('://') || /host=/.test(t))) {
      out.unknown.push('a computed database host')
      reached = true
      continue
    }
    if (t === '-h' || t === '--host' || (name === 'redis-cli' && t === '-u')) {
      const v = args[k + 1]
      if (!v || v.dyn) out.unknown.push('a computed database host')
      else if (v.text.startsWith('/')) out.hosts.add('localhost')
      else if (v.text.includes('://')) urlHost(v.text, out, false)
      else for (const h of v.text.split(',')) addHost(h.replace(/:\d+$/, ''), out, `${name} ${t}`)
      reached = true
    } else if (/^(?:-h|--host=)/.test(t) && t.length > 2 && !t.startsWith('--help')) {
      const v = t.startsWith('--host=') ? t.slice(7) : t.slice(2)
      for (const h of v.split(',')) addHost(h.replace(/:\d+$/, ''), out, `${name} ${t}`)
      reached = true
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
      urlHost(t, out, false)
      reached = true
    } else if (/(?:^|\s)host=/.test(t)) {
      for (const m of t.matchAll(/(?:^|\s)host=([^\s]+)/g)) addHost(m[1] as string, out, `${name} host=`)
      reached = true
    }
  }
  if (!reached) out.hosts.add('localhost')
}

function docker(args: Word[], out: Out) {
  const positional = options(args, { valued: 'upcH', long: new Set(['--username', '--password', '--config', '--context', '--host', '--log-level']) }, out, () => undefined)
  if (args.some(w => /^(?:-H|--host|-c|--context|--config)(?:=|$)/.test(w.text))) return void out.unknown.push('docker is pointed at another daemon or config')
  if (positional[0]?.text !== 'login') return void out.unknown.push(`docker ${positional[0]?.text ?? ''} runs a container whose hosts cannot be read`)
  const server = positional[1]
  if (!server) return void out.hosts.add('index.docker.io')
  if (server.dyn) return void out.unknown.push('a computed registry')
  urlHost(server.text, out, true)
}

// ---------------------------------------------------------------------------
// The raw reading

const RAW_URL = /\b([a-z][a-z0-9+.-]*):\/\/([^\s/?#'"`<>|;&()]*)/gi
const RAW_TCP = /\/dev\/(?:tcp|udp)\/([^/\s'"]+)\//g
const RAW_INTERPRETER =
  /(?:^|[\n;&|({]|\$\(|`)\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:\S*\/)?(sh|bash|zsh|dash|ksh|fish|eval|source|python[\d.]*|node|deno|bun|ruby|perl|php|awk|gawk|osascript|pwsh|powershell)(?=[\s;&|)]|$)/g

function rawReading(command: string, out: Out) {
  for (const m of command.matchAll(RAW_URL)) {
    const scheme = (m[1] as string).toLowerCase()
    if (scheme === 'file' || scheme === 'unix') continue
    const authority = m[2] as string
    if (/[$`]/.test(authority)) {
      out.unknown.push('a computed URL')
      continue
    }
    addHost(authorityHost(authority), out, m[0])
  }
  for (const m of command.matchAll(RAW_TCP)) addHost(m[1] as string, out, m[0])
  for (const m of command.matchAll(RAW_INTERPRETER)) out.unknown.push(`${m[1]} runs code whose hosts cannot be read`)
}

// ---------------------------------------------------------------------------
// Lists

// A host list entry: a host, `*.domain` for every subdomain, or `*` for any
// host, including commands whose hosts cannot be read.
export function normalizeEntry(raw: string): string | null {
  const t = raw.trim().toLowerCase()
  if (t === '*') return '*'
  if (t.startsWith('*.')) {
    const rest = normalizeHost(t.slice(2))
    return rest && !rest.includes(':') ? `*.${rest}` : null
  }
  return normalizeHost(t)
}

export function isAllowed(host: string, list: readonly string[]): boolean {
  if (list.includes('*')) return true
  if (host.startsWith('*.')) return list.includes(host)
  return list.some(entry => entry === host || (entry.startsWith('*.') && host.endsWith(entry.slice(1))))
}
