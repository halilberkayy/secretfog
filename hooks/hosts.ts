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
// `stores`: why the command would write a key where a later command could read
// it (a file that is not a secret file, the clipboard, a git commit, a request
// log). `curls`: where to put -q in the command, right after each curl, so no
// ~/.curlrc is read.
import { HAS_TAG, isSecretPath } from './vault'

export type Reach = { hosts: string[]; unknown: string[]; background: string[]; stores: string[]; curls: number[] }

// `end`: the word's end in the whole command. `tagged`: it carries a tag.
// `splits`: an expansion outside double quotes, which the shell may split
// into several words.
type Word = { text: string; dyn: boolean; glob: boolean; quoted: boolean; end: number; tagged: boolean; splits: boolean }
// `op`: >, >>, >|, >&, &>, &>>, <, <>, <&, <<<; `fd`: the number written before it.
type Redirect = { op: string; fd: string; word: Word }
type Cmd = { words: Word[]; redirects: Redirect[] }
type Out = { cmds: Cmd[]; unknown: string[]; hosts: Set<string>; background: string[]; stores: string[]; curls: number[]; cmd?: Cmd; program?: string }

// Stands for a part of a word only known when the command runs.
const DYN = '\u0000'

export function reach(command: string): Reach {
  const out: Out = { cmds: [], unknown: [], hosts: new Set(), background: [], stores: [], curls: [] }
  try {
    scan(command, 0, out)
    for (const cmd of out.cmds) classify(cmd, out)
    rawReading(command, out)
  } catch {
    out.unknown.push('the command could not be read')
  }
  // A command the parser could not read whole may hide a lone & from it.
  if (out.unknown.length > 0 && LONE_AMPERSAND.test(command)) out.background.push('&')
  return {
    hosts: [...out.hosts],
    unknown: [...new Set(out.unknown)],
    background: [...new Set(out.background)],
    stores: [...new Set(out.stores)],
    curls: [...new Set(out.curls)].sort((a, b) => a - b),
  }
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
  // file: reads or writes a local file (curl -T - file:///x writes stdin there).
  if (/^file:/i.test(text)) return void out.stores.push(`${text} is a local file, not a host`)
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(text)
  if (m) {
    const scheme = (m[1] as string).toLowerCase()
    if (scheme === 'unix') return void out.unknown.push(`${text} is a local socket, which may pass the data on`)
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
  return { text: '', dyn: false, glob: false, quoted: false, started: false, end: 0, tagged: false, splits: false }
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
function dollar(src: string, i: number, depth: number, out: Out, base: number): number {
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
    scan(src.slice(i + 2, end), depth + 1, out, base + i + 2)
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
function scan(src: string, depth: number, out: Out, base = 0): void {
  if (depth > MAX_DEPTH) {
    out.unknown.push('commands nested too deep')
    return
  }
  let cmd: Cmd = { words: [], redirects: [] }
  let w = fresh()
  let redirect: false | 'file' | 'heredoc' | 'herestring' = false
  let redirectOp = ''
  let redirectFd = ''
  let isStripped = false
  const heredocs: Array<{ delim: string; quoted: boolean; stripped: boolean }> = []

  const endWord = () => {
    if (!w.started) return
    const word: Word = { text: w.text, dyn: w.dyn, glob: w.glob, quoted: w.quoted, end: base + i, tagged: HAS_TAG.test(w.text), splits: w.splits }
    if (redirect === 'heredoc') heredocs.push({ delim: w.text.replace(DYN, ''), quoted: w.quoted, stripped: isStripped })
    else if (redirect) cmd.redirects.push({ op: redirectOp, fd: redirectFd, word })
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
          const after = dollar(src, j, depth, out, base)
          if (after < 0) return fail('an unclosed substitution')
          if (after === 0) {
            w.text += '$'
            j++
          } else {
            w.text += DYN
            w.dyn = true
            // "$@", "${a[@]}" and "${!p@}" are several words even in quotes.
            if (/^\$(?:@|\{[^}]*@[^}]*\})/.test(src.slice(j, after))) w.splits = true
            j = after
          }
        } else if (d === '`') {
          const close = closeBacktick(src, j + 1)
          scan(src.slice(j + 1, close), depth + 1, out, base + j + 1)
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
      const after = dollar(src, i, depth, out, base)
      if (after < 0) return fail('an unclosed substitution')
      if (after === 0) {
        w.text += '$'
        w.started = true
        i++
      } else {
        w.text += DYN
        w.dyn = true
        w.splits = true
        w.started = true
        i = after
      }
      continue
    }
    if (c === '`') {
      const close = closeBacktick(src, i + 1)
      if (close < 0) return fail('an unclosed backtick')
      scan(src.slice(i + 1, close), depth + 1, out, base + i + 1)
      w.text += DYN
      w.dyn = true
      w.splits = true
      w.started = true
      i = close + 1
      continue
    }
    if ((c === '<' || c === '>') && src[i + 1] === '(') {
      // Process substitution: a command whose output or input is a path.
      const end = closeParen(src, i + 2)
      if (end < 0) return fail('an unclosed process substitution')
      scan(src.slice(i + 2, end), depth + 1, out, base + i + 2)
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
        redirectFd = ''
        redirectOp = src[i + 2] === '>' ? '&>>' : '&>'
        i += redirectOp.length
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
      let fd = ''
      if (w.started && /^\d+$/.test(w.text) && !w.quoted && !w.dyn) {
        fd = w.text
        w = fresh()
      }
      endWord()
      const start = i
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
      redirectOp = src.slice(start, i)
      redirectFd = fd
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
    'dirname basename realpath readlink date mktemp printenv seq stat du df'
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
    const tcp = /^\/dev\/(?:tcp|udp)\/([^/]*)\//.exec(r.word.text)
    if (tcp) addHost(tcp[1] as string, out, r.word.text)
  }
  out.cmd = cmd
  out.program = undefined
  const words = [...cmd.words]
  while (words.length > 0 && KEYWORDS.has(words[0]?.text as string) && !words[0]?.quoted) words.shift()
  if (words.length > 0 && !NOT_COMMANDS.has(words[0]?.text as string)) {
    while (words.length > 0 && assignment(words[0] as Word, out)) words.shift()
    if (words.length > 0) run(words, out, 0)
  }
  outputs(cmd, out)
}

// Where a value may be written: a secret file, or nowhere a later command
// could read it from.
const SINK = /^\/dev\/(?:null|stdout|stderr|fd\/[12])$/
// Tools whose standard output is the server's response, not what was sent.
const RESPONSE_OUT = new Set(['curl', 'wget', 'http', 'https', 'xh', 'xhs'])

function store(word: Word | undefined, out: Out, how: string) {
  if (!word) return
  if (word.tagged) return void out.stores.push(`${how} names a file after the key`)
  if (word.dyn) return void out.stores.push(`${how} writes to a computed file`)
  if (SINK.test(word.text) || isSecretPath(word.text)) return
  out.stores.push(`${how} writes to ${word.text}, which is not a secret file`)
}

// The value of an option that names a file: refused when the key is in the name.
// The letters of a group of short options (-sSo), up to the first that takes
// a value; `rest` is that value when it is written on (-ofile).
function shortFlags(t: string, valued: string): { letters: string; rest: string } {
  if (!/^-[A-Za-z]/.test(t) || t.startsWith('--')) return { letters: '', rest: '' }
  for (let i = 1; i < t.length; i++) if (valued.includes(t[i] as string)) return { letters: t.slice(1, i + 1), rest: t.slice(i + 1) }
  return { letters: t.slice(1), rest: '' }
}

function fileOption(args: Word[], k: number, valued: string, short: string, long: string[], out: Out, how: string) {
  const w = args[k] as Word
  const t = w.text
  let value: Word | undefined
  if (t.startsWith('--')) {
    const opt = t.split('=')[0] as string
    if (isOption(opt, long)) value = t.includes('=') ? w : args[k + 1]
  } else {
    const { letters, rest } = shortFlags(t, valued)
    const last = letters[letters.length - 1]
    if (last && short.includes(last)) value = rest ? w : args[k + 1]
  }
  if (value?.tagged) out.stores.push(`${how} names a file after the key`)
}

// An output redirection to a file (not to another descriptor, not to /dev/null).
const toFile = (r: Redirect) =>
  (r.op.includes('>') || r.op === '<>') && !((r.op === '>&' || r.op === '<&') && /^(?:\d+|-)$/.test(r.word.text)) && !SINK.test(r.word.text)

function outputs(cmd: Cmd, out: Out) {
  for (const r of cmd.redirects) {
    if (!toFile(r)) continue
    // A download tool's standard output is the response: `curl … > out.json`.
    const isStdout = (r.fd === '' || r.fd === '1') && !r.op.startsWith('&') && r.op !== '>&' && r.op !== '<>'
    if (isStdout && out.program && RESPONSE_OUT.has(out.program) && !r.word.tagged && !r.word.dyn) continue
    store(r.word, out, `${r.fd}${r.op}`)
  }
}

const redirected = (out: Out) => (out.cmd?.redirects ?? []).some(toFile)

// Programs that keep what they are given where a later command can read it.
const KEEPERS: Record<string, string> = {
  pbcopy: 'copies it to the clipboard',
  'wl-copy': 'copies it to the clipboard',
  xclip: 'copies it to the clipboard',
  xsel: 'copies it to the clipboard',
  clip: 'copies it to the clipboard',
  security: 'stores it in the keychain',
  'secret-tool': 'stores it in the keyring',
  keyctl: 'stores it in the kernel keyring',
  logger: 'writes it to the system log',
  'systemd-cat': 'writes it to the system log',
  wall: 'sends it to every terminal',
  write: 'sends it to another terminal',
}

// File writes by the programs secretfog lets run.
function writes(name: string, args: Word[], out: Out): boolean {
  if (!['tee', 'cp', 'mv', 'install', 'ln', 'touch', 'mkdir', 'sort', 'uniq'].includes(name)) return false
  for (const w of args) {
    const why = computedWord(w, '')
    if (why) out.stores.push(`${name}: ${why}`)
  }
  const plain = args.filter(w => !w.text.startsWith('-') || w.text === '-')
  switch (name) {
    case 'tee':
      for (const w of plain) store(w, out, 'tee')
      return true
    case 'ln':
      // A link would let a secret file's name point at any file.
      out.stores.push('ln could point a secret file name at another file')
      return true
    case 'cp':
    case 'mv':
    case 'install':
      for (const w of plain) if (w.tagged) out.stores.push(`${name} names a file after the key`)
      // -t DIR: the target is not the last word. Any group of short options
      // with a t in it counts, whatever comes before it.
      const shortGroup = (w: Word, letters: string) => /^-[^-]/.test(w.text) && [...letters].some(l => w.text.slice(1).includes(l))
      if (args.some(w => isOption(w.text.split('=')[0] as string, ['--target-directory']) || shortGroup(w, 't'))) {
        out.stores.push(`${name} -t writes into a folder named by an option`)
      }
      // cp -s and -l make links, like ln.
      if (name === 'cp' && args.some(w => isOption(w.text.split('=')[0] as string, ['--symbolic-link', '--link']) || shortGroup(w, 'sl'))) {
        out.stores.push('cp -s or -l could point a secret file name at another file')
      }
      store(plain[plain.length - 1], out, name)
      return true
    case 'touch':
    case 'mkdir':
      for (const w of plain) if (w.tagged) out.stores.push(`${name} names a file after the key`)
      return true
    case 'sort':
      for (const [k, w] of args.entries()) {
        const opt = w.text.split('=')[0] as string
        if (opt.startsWith('--') && isOption(opt, ['--output'])) {
          store(w.text.includes('=') ? { ...w, text: w.text.slice(w.text.indexOf('=') + 1) } : args[k + 1], out, 'sort -o')
        } else {
          const { letters, rest } = shortFlags(w.text, 'koStT')
          if (letters.endsWith('o')) store(rest ? { ...w, text: rest } : args[k + 1], out, 'sort -o')
        }
      }
      return true
    case 'uniq':
      store(plain[1], out, 'uniq')
      return true
  }
  return false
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
  out.program = name
  if (name === 'curl' && args[0]?.text !== '-q' && args[0]?.text !== '--disable') out.curls.push(first.end)
  const keeper = KEEPERS[name]
  if (keeper) return void out.stores.push(`${name} ${keeper}`)
  if (writes(name, args, out)) return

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

// `abbrev`: the tool takes any unambiguous prefix of a long option (getopt_long,
// argparse, git's parse-options), so --exec may be --execute.
type OptionTable = {
  valued: string
  long: Set<string>
  hostShort?: string
  hostLong?: Set<string>
  refuseShort?: string
  refuseLong?: Set<string>
  abbrev?: boolean
  // Options known to take no value, so that the checks below can tell them
  // from one that would take the next word.
  flags?: Set<string>
  shortFlags?: string
  // `strict`: every option of the tool is listed, and any other is refused.
  strict?: boolean
  // `single`: the tool reads one positional word as where it connects, so an
  // option secretfog does not know, followed by an address, is refused: if
  // it takes a value, the address the tool uses is another word.
  single?: boolean
}

// A word that looks like where a tool connects: a URL, user@host:path, a
// host name, localhost, or :port.
const ADDRESS = /^(?:[a-z][a-z0-9+.-]*:\/\/|[^\s/:=@]+@[^\s/:]+:|(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d*)?(?:[/:?#]|$)|localhost(?::\d+)?(?:[/?#]|$)|:\d*\/)/i

// Whether `opt` names one of `names`, written in full or, where the tool takes
// prefixes, cut short (three characters at least, --x).
function isOption(opt: string, names: Iterable<string>, abbrev = true): boolean {
  for (const n of names) if (n === opt || (abbrev && opt.length >= 3 && opt.startsWith('--') && n.startsWith(opt))) return true
  return false
}

// Why a word may be or become an option secretfog cannot read, or null: an
// unquoted variable or substitution (it may split into options), or an option
// whose name, or whose group of short flags before the first that takes a
// value, is computed (--e$(x)ecute, -b$X).
function computedWord(w: Word, valued: string): string | null {
  if (!w.dyn) return null
  if (w.splits) return `${w.text.replaceAll(DYN, '$…')}: an unquoted variable or substitution may expand into options`
  // "$OPT", -$X, --$X: whether it is an option at all is computed.
  if (/^-*$/.test(w.text.slice(0, w.text.indexOf(DYN)))) return `${w.text.replaceAll(DYN, '$…')}: a word that may be an option is computed`
  if (!w.text.startsWith('-')) return null
  if (w.text.startsWith('--')) return (w.text.split('=')[0] as string).includes(DYN) ? 'an option whose name is computed' : null
  for (const c of w.text.slice(1)) {
    if (c === DYN) return 'an option whose name is computed'
    if (valued.includes(c)) return null
  }
  return null
}

// Why a long option cannot be read, or null: cut short (the tool may take it
// as an option that takes a value, or one that reroutes), or unknown to a
// strict table.
function unreadableLong(opt: string, t: OptionTable): string | null {
  const known = (n: string) => t.long.has(n) || t.hostLong?.has(n) || t.refuseLong?.has(n) || t.flags?.has(n)
  if (known(opt)) return null
  const all = [...t.long, ...(t.hostLong ?? []), ...(t.refuseLong ?? []), ...(t.flags ?? [])]
  if (t.abbrev && all.some(n => isOption(opt, [n]))) return `${opt} is cut short; write the option in full`
  if (t.strict && !(opt.startsWith('--no-') && known(`--${opt.slice(5)}`))) return `secretfog does not know the option ${opt}`
  return null
}

// Splits a tool's arguments into positional words, handing each host-bearing
// option's value to `onHost`. Unknown options are taken as flags with no
// value: a value read as positional can only add a host, never hide one.
function options(args: Word[], t: OptionTable, out: Out, onHost: (w: Word | undefined, opt: string) => void): Word[] {
  const positional: Word[] = []
  // A value an option takes may split into more options too.
  for (const w of args) if (w.splits) out.unknown.push(`${w.text.replaceAll(DYN, '$…')}: an unquoted variable or substitution may expand into options`)
  for (let k = 0; k < args.length; k++) {
    const w = args[k] as Word
    const text = w.text
    // Words in the place of an option or a positional; an option's value is
    // skipped below and may be computed.
    const why = computedWord(w, t.valued + (t.hostShort ?? '') + (t.refuseShort ?? ''))
    if (why) out.unknown.push(why)
    if (text === '--') {
      positional.push(...args.slice(k + 1))
      break
    }
    if (text.startsWith('--')) {
      const eq = text.indexOf('=')
      const opt = eq >= 0 ? text.slice(0, eq) : text
      const why = unreadableLong(opt, t)
      if (why) out.unknown.push(why)
      const unknownLong = !t.long.has(opt) && !t.hostLong?.has(opt) && !t.refuseLong?.has(opt) && !t.flags?.has(opt)
      const next = args[k + 1]
      if (t.single && unknownLong && eq < 0 && !opt.startsWith('--no-') && next && !next.text.startsWith('-')) {
        out.unknown.push(`cannot tell whether ${next.text} is the value of ${opt} or where the command connects`)
      }
      if (t.refuseLong?.has(opt)) out.unknown.push(`${opt} hides where the command connects`)
      const takes = t.long.has(opt) || t.hostLong?.has(opt) || t.refuseLong?.has(opt)
      const value = eq >= 0 ? { ...w, text: text.slice(eq + 1) } : takes ? args[++k] : undefined
      if (t.hostLong?.has(opt)) onHost(value, opt)
      continue
    }
    // (A computed option name was refused above; -d"$BODY" is -d with a value.)
    if (text.startsWith('-') && text.length > 1) {
      for (let p = 1; p < text.length; p++) {
        const letter = text[p] as string
        if (t.refuseShort?.includes(letter)) out.unknown.push(`-${letter} hides where the command connects`)
        const isKnown = t.valued.includes(letter) || t.hostShort?.includes(letter) || t.refuseShort?.includes(letter) || t.shortFlags?.includes(letter)
        if (!isKnown && t.strict) out.unknown.push(`secretfog does not know the option -${letter}`)
        if (!isKnown && t.single && p === text.length - 1 && args[k + 1] && !args[k + 1]?.text.startsWith('-')) {
          out.unknown.push(`cannot tell whether ${args[k + 1]?.text} is the value of -${letter} or where the command connects`)
        }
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
  refuseLong: new Set(['--config', '--connect-to', '--resolve', '--location-trusted', '--unix-socket', '--abstract-unix-socket']),
}

// Options that write the request itself (its headers, the key among them, or
// its URL) to a file or to output a redirection can catch.
const CURL_LEAKS = new Set(['--libcurl', '--write-out', '--stderr', '--cookie-jar'])

function curl(args: Word[], out: Out) {
  let verbose = false
  let remoteName = false
  for (const [k, w] of args.entries()) {
    const t = w.text
    if (t === '--') break
    fileOption(args, k, CURL.valued, 'oD', ['--output', '--dump-header', '--output-dir', '--etag-save', '--hsts', '--alt-svc'], out, 'curl')
    if (t === '--remote-name' || t === '--remote-name-all' || t === '--remote-header-name' || /[OJ]/.test(shortFlags(t, CURL.valued).letters)) remoteName = true
    if (t.startsWith('--')) {
      const opt = t.split('=')[0] as string
      if (opt.startsWith('--trace') || CURL_LEAKS.has(opt)) out.stores.push(`curl ${opt} writes the request out`)
      if (opt === '--verbose') verbose = true
    } else {
      const { letters } = shortFlags(t, CURL.valued + (CURL.hostShort ?? '') + (CURL.refuseShort ?? ''))
      if (letters.includes('v')) verbose = true
      if (letters.includes('w')) out.stores.push('curl -w can print the request URL and headers')
      if (letters.includes('c')) out.stores.push('curl -c writes cookies to a file')
    }
  }
  if (verbose && redirected(out)) out.stores.push('curl -v with its output sent to a file writes the request headers there')
  const positional = options(args, CURL, out, w => valueHost(w, out, true))
  if (remoteName && positional.some(w => w.tagged)) out.stores.push('curl -O names the saved file after a URL that holds the key')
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
  abbrev: true,
}

function wget(args: Word[], out: Out) {
  let named = false
  for (const [k, w] of args.entries()) {
    const t = w.text
    if (t === '--') break
    fileOption(args, k, WGET.valued, 'OP', ['--output-document', '--directory-prefix'], out, 'wget')
    if (isOption(t.split('=')[0] as string, ['--output-document']) || shortFlags(t, WGET.valued).letters.endsWith('O')) named = true
    const opt = t.split('=')[0] as string
    if (isOption(opt, ['--debug', '--output-file', '--append-output', '--save-cookies'])) out.stores.push(`wget ${opt} writes the request out`)
    else for (const letter of shortFlags(t, WGET.valued + (WGET.refuseShort ?? '')).letters) if ('doa'.includes(letter)) out.stores.push(`wget -${letter} writes the request out`)
  }
  const urls = options(args, WGET, out, () => undefined)
  if (!named && urls.some(w => w.tagged)) out.stores.push('wget names the saved file after a URL that holds the key')
  for (const w of urls) {
    if (w.dyn) out.unknown.push('a computed URL')
    else urlHost(w.text, out, true)
  }
}

// HTTPie's whole option list, from httpie/cli/definition.py; argparse takes
// prefixes, and every --OPTION also has a --no-OPTION.
const HTTPIE_VALUED = 'aAopsP'
const HTTPIE: OptionTable = {
  valued: HTTPIE_VALUED,
  long: new Set(
    (
      '--boundary --raw --pretty --style --response-charset --response-mime --format-options --print --history-print --output --session ' +
      '--session-read-only --auth --auth-type --max-redirects --max-headers --timeout --verify --ssl --ciphers --cert --cert-key --cert-key-pass --default-scheme'
    ).split(' '),
  ),
  hostLong: new Set(['--proxy']),
  flags: new Set(
    (
      '--json --form --multipart --compress --sorted --unsorted --headers --meta --body --verbose --all --stream --download --continue --quiet ' +
      '--ignore-netrc --offline --follow --check-status --path-as-is --chunked --ignore-stdin --help --manual --version --traceback --debug'
    ).split(' '),
  ),
  shortFlags: 'jfxhmbvSdcqFI',
  abbrev: true,
  strict: true,
}

function httpie(args: Word[], out: Out) {
  // --verbose, --offline and --print with H or B print the request; with the
  // output in a file (a redirection, --output) the key would land there.
  let showsRequest = false
  let downloads = false
  let toOutput = redirected(out)
  for (const [k, w] of args.entries()) {
    const t = w.text
    if (t === '--') break
    const opt = t.split('=')[0] as string
    const value = t.includes('=') ? t.slice(t.indexOf('=') + 1) : args[k + 1]?.text ?? ''
    if (isOption(opt, ['--verbose', '--offline', '--all']) || /^-v+$/.test(t)) showsRequest = true
    if ((isOption(opt, ['--print']) || t === '-p') && /[HB]/.test(value)) showsRequest = true
    if (/^-p[A-Za-z]+$/.test(t) && /[HB]/.test(t.slice(2))) showsRequest = true
    if (isOption(opt, ['--output']) || t === '-o' || /^-o./.test(t)) toOutput = true
    fileOption(args, k, HTTPIE_VALUED, 'o', ['--output', '--session', '--session-read-only'], out, 'http')
    if (isOption(opt, ['--download']) || shortFlags(t, HTTPIE_VALUED).letters.includes('d')) downloads = true
    if (isOption(opt, ['--session', '--session-read-only'])) out.stores.push('http --session saves the request headers to a file')
  }
  if (showsRequest && toOutput) out.stores.push('http with the request shown and its output in a file writes the key there')
  if (downloads && !args.some(w => isOption(w.text.split('=')[0] as string, ['--output']) || /^-o/.test(w.text)) && args.some(w => w.tagged && /:\/\/|^[^\s:=@]+\.[a-z]{2,}\//i.test(w.text)))
    out.stores.push('http --download names the saved file after a URL that holds the key')
  const positional = options(
    args,
    HTTPIE,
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
      flags: new Set(['--compress', '--checksum', '--partial', '--backup']),
      abbrev: true,
    },
    out,
    () => undefined,
  )
  for (const w of positional) {
    if (w.dyn && /^[^/]*\u0000[^/]*:/.test(w.text)) out.unknown.push('a computed remote path')
    else remotePath(w.text, out)
  }
}

const GIT_RISKY_CONFIG = /^(?:core\.sshcommand|core\.gitproxy|core\.askpass|core\.hookspath|core\.fsmonitor|core\.editor|core\.pager|credential\..*|include\..*|includeif\..*|alias\..*|url\..*|.*\.uploadpack|.*\.receivepack|remote\..*\.(?:url|pushurl|proxy)|protocol\..*|gpg\..*program|diff\..*\.(?:command|textconv)|filter\..*|submodule\..*)$/i
const GIT_LOCAL = new Set(
  (
    'add commit status log diff show config init checkout switch branch tag merge rebase reset restore stash rm mv grep blame rev-parse ' +
    'rev-list describe notes apply cherry-pick revert clean worktree ls-files ls-tree cat-file hash-object shortlog reflog show-ref ' +
    'symbolic-ref update-ref var version help bisect format-patch whatchanged count-objects fsck gc prune'
  ).split(' '),
)
// git subcommands that only read.
const GIT_READ = new Set(
  'status log diff show rev-parse rev-list describe ls-files ls-tree cat-file blame grep shortlog reflog show-ref var version help count-objects fsck whatchanged'.split(' '),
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
  if (rest.some(w => /^--(?:recursive|recurse-submodules|remote-submodules)(?:=(?!no$)|$)/.test(w.text))) {
    out.unknown.push(`git ${sub.text} with submodules reaches their remotes, whose URLs are in the repository`)
  }
  if (sub.text === 'config' && !rest.some(w => /^(?:--get|--get-all|--get-regexp|--list|-l)$/.test(w.text))) out.stores.push('git config stores data in the repository')
  if (sub.text === 'config') {
    // Setting a remote URL, a URL rewrite, a proxy or an ssh command here would
    // steer a later push in the same command away from the host it names.
    for (const w of rest) {
      if (w.dyn) return void out.unknown.push('a computed git config key')
      if (!w.text.startsWith('-')) gitConfig(w.text.includes('=') ? w.text : `${w.text}=`, out)
    }
    return
  }
  if (GIT_LOCAL.has(sub.text)) {
    const plain = rest.filter(w => !w.text.startsWith('-'))
    const isRead = GIT_READ.has(sub.text) || ((sub.text === 'branch' || sub.text === 'tag' || sub.text === 'stash') && plain.length === 0)
    if (!isRead) out.stores.push(`git ${sub.text} stores data in the repository`)
    return
  }
  if (!GIT_NETWORK.has(sub.text)) return void out.unknown.push(`git ${sub.text} may run an alias or another program`)
  const positional = options(
    rest,
    {
      valued: 'bojo',
      long: new Set(['--branch', '--origin', '--depth', '--reference', '--filter', '--shallow-since', '--shallow-exclude', '--jobs', '--template', '--separate-git-dir', '--push-option', '--server-option', '--name', '--format', '--prefix', '--output']),
      hostShort: 'c',
      hostLong: new Set(['--config']),
      // -u is --upload-pack for clone, fetch and pull; for push it is --set-upstream.
      refuseShort: sub.text === 'push' ? '' : 'u',
      refuseLong: new Set(['--upload-pack', '--receive-pack', '--exec']),
      shortFlags: 'fnqv46dpPtlaku',
      flags: new Set(
        (
          '--force --force-with-lease --force-if-includes --tags --all --mirror --dry-run --porcelain --delete --follow-tags --atomic --verify ' +
          '--verbose --quiet --progress --set-upstream --prune --prune-tags --thin --ipv4 --ipv6 --recurse-submodules --signed --append --keep ' +
          '--unshallow --update-shallow --update-head-ok --multiple --rebase --ff --ff-only --squash --commit --edit --stat --autostash --bare ' +
          '--recursive --single-branch --shallow-submodules --sparse --local --shared --dissociate --also-filter-submodules --remote-submodules --heads --refs --symref --exit-code --get-url'
        ).split(' '),
      ),
      abbrev: true,
      single: true,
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
    { valued: 'pswiqXOIPTV', long: new Set(), hostShort: 'x', refuseShort: 'ecl', refuseLong: new Set(['--exec', '--sh-exec', '--lua-exec', '--listen']), abbrev: true },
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
    const computed = computedWord(w, '')
    if (computed) {
      out.unknown.push(`${name}: ${computed}`)
      reached = true
      continue
    }
    if (/\b(?:hostaddr|service)\s*=/i.test(t) || (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) && /[?&](?:host|hostaddr|service)=/i.test(t))) {
      out.unknown.push(`${name}: a connection string that names another host or a service file`)
      reached = true
      continue
    }
    const long = t.startsWith('--') ? (t.split('=')[0] as string) : ''
    if (long && isOption(long, ['--defaults-file', '--defaults-extra-file', '--defaults-group-suffix', '--login-path'])) {
      out.unknown.push(`${name} ${long} reads where to connect from a file`)
      reached = true
      continue
    }
    if ((long && isOption(long, ['--socket'])) || (name !== 'psql' && /^-S/.test(t)) || (name === 'redis-cli' && t === '-s')) {
      out.unknown.push(`${name} ${long || t} connects through a local socket`)
      reached = true
      continue
    }
    // --hos=… is --host to getopt_long.
    if (long && long !== '--host' && isOption(long, ['--host']) && long.length >= 4) {
      const v = t.includes('=') ? t.slice(t.indexOf('=') + 1) : args[k + 1]?.text
      if (v === undefined || args[k + 1]?.dyn) out.unknown.push('a computed database host')
      else for (const h of v.split(',')) addHost(h.replace(/:\d+$/, ''), out, `${name} ${long}`)
      reached = true
      continue
    }
    if (w.dyn && (t.includes('://') || /host\s*=/.test(t))) {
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
    } else if (/(?:^|\s)host\s*=/.test(t)) {
      for (const m of t.matchAll(/(?:^|\s)host\s*=\s*'?([^\s']+)/g)) for (const h of (m[1] as string).split(',')) addHost(h.replace(/:\d+$/, ''), out, `${name} host=`)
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
