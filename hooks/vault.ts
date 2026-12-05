// The session's vault: every secret the mask finds is kept here under a
// name, and the model only ever sees its tag («secret:NAME»). Tool inputs
// that carry a tag get the real value just before the tool runs.

export const tag = (name: string) => `«secret:${name}»`

// «secret:NAME» is the tag. The Turkish tag of earlier versions (the same
// shape with `sır`, or its ASCII spelling `sir`, in place of `secret`) still
// opens, so transcripts and .env lines written with it keep working.
const TAG = /«(?:secret|s[ıi]r):([A-Z][A-Z0-9_]*)»/g
const TAG_AT = /«(?:secret|s[ıi]r):([A-Z][A-Z0-9_]*)»/y
export const HAS_TAG = /«(?:secret|s[ıi]r):/
// A tag opening that ends exactly where a match starts.
export const TAG_OPENING_BEFORE = /«(?:secret|s[ıi]r):$/

// Values shorter than this stay in the vault but are not hunted down in
// free text: a short password would turn up inside unrelated words. In the
// output of the call that opened them they are hidden from MIN_OPENED up.
const MIN_KNOWN = 8
const MIN_OPENED = 3

export class Vault {
  #byName = new Map<string, string>()
  #byValue = new Map<string, string>()
  // The hosts each name may be sent to (see hosts.ts); empty: none.
  #hosts = new Map<string, string[]>()

  get size() {
    return this.#byName.size
  }

  names(): string[] {
    return [...this.#byName.keys()]
  }

  get(name: string): string | undefined {
    return this.#byName.get(name)
  }

  hosts(name: string): string[] {
    return [...(this.#hosts.get(name) ?? [])]
  }

  // Adds hosts to a name's list, or with `replace` sets the list to them.
  bind(name: string, hosts: readonly string[], replace = false): boolean {
    if (!this.#byName.has(name)) return false
    const list = replace ? [] : this.hosts(name)
    this.#hosts.set(name, [...new Set([...list, ...hosts])])
    return true
  }

  // The name a value goes by: the one it already has, else `wanted`, else
  // `wanted_2`, `wanted_3` when that name holds another value.
  // `hosts`: where a new name may be sent. A value already held keeps its name
  // and its list: text that repeats a value never widens where it may go.
  put(value: string, wanted: string, hosts: readonly string[] = []): string {
    const known = this.#byValue.get(value)
    if (known) return known
    let name = wanted
    for (let n = 2; this.#byName.has(name); n++) name = `${wanted}_${n}`
    this.#byName.set(name, value)
    this.#byValue.set(value, name)
    this.#hosts.set(name, [...new Set(hosts)])
    return name
  }

  // A name the person gave (/vault NAME) takes the value over. The name keeps
  // the hosts the person gave it before, joined by `hosts`.
  set(name: string, value: string, hosts: readonly string[] = []) {
    const kept = this.hosts(name)
    const old = this.#byValue.get(value)
    if (old) this.forget(old)
    this.forget(name)
    this.#byName.set(name, value)
    this.#byValue.set(value, name)
    this.#hosts.set(name, [...new Set([...kept, ...hosts])])
  }

  forget(name: string): boolean {
    const value = this.#byName.get(name)
    if (value === undefined) return false
    this.#byName.delete(name)
    this.#byValue.delete(value)
    this.#hosts.delete(name)
    return true
  }

  clear() {
    this.#byName.clear()
    this.#byValue.clear()
    this.#hosts.clear()
  }

  // Every known value in the text turned into its tag, longest first; `opened`
  // names (tags this call opened) are hidden even when short.
  hideKnown(text: string, opened: readonly string[] = []): { text: string; count: number } {
    let count = 0
    let out = text
    const extra = new Set(opened.map(n => this.#byName.get(n)).filter((v): v is string => !!v && v.length >= MIN_OPENED))
    const values = [...this.#byValue.keys()]
      .filter(v => v.length >= MIN_KNOWN || extra.has(v))
      .sort((a, b) => b.length - a.length)
    for (const value of values) {
      if (!out.includes(value)) continue
      const parts = out.split(value)
      count += parts.length - 1
      out = parts.join(tag(this.#byValue.get(value) as string))
    }
    return { text: out, count }
  }
}

// The names of the tags in a text, each once, in order.
export function tagNames(text: string): string[] {
  return [...new Set([...text.matchAll(TAG)].map(m => m[1] as string))]
}

// Tags replaced by the values themselves: for secret files, where the value
// is meant to land.
export function openPlain(text: string, vault: Vault): string {
  return text.replace(TAG, (found, name: string) => vault.get(name) ?? found)
}

// The files a secret belongs in. A value is opened into these only, never
// into source code, docs or a committed example file.
const SAFE_ENV = /\.(example|sample|template|dist|defaults?|schema)$/i

export function isSecretPath(path: string): boolean {
  const base = path.split(/[\\/]/).pop() ?? path
  if (/^\.env(\..+)?$/i.test(base)) return !SAFE_ENV.test(base)
  if (/^id_(rsa|ed25519|ecdsa|dsa)$/.test(base)) return true
  if (/\.(pem|p8|p12|pfx|jks|keystore|key)$/i.test(base)) return true
  return /^(key\.properties|credentials\.json|secrets?\.(json|ya?ml|toml)|service[-_]?account.*\.json|.*firebase-adminsdk.*\.json)$/i.test(
    base,
  )
}

// Where a tag sits in a shell command decides how its value is read in:
// `$(cat '<file>')`, quoted to fit, so the value itself never appears in the
// command line (the permission prompt, ps, other hooks that read commands).
type Mode = 'n' | 's' | 'd' | 'a' | 'h' | 'H'
type Heredoc = { delim: string; isQuoted: boolean; isStripped: boolean }

const WORD_END = /[\s;&|<>()]/
// A quoted script another shell parses again: a value read into it would be
// expanded, or run, by that shell, and would sit in its argument list.
const INNER_SHELL = /(?:^|[\s;&|(])(?:(?:ba|z|da|k|fi)?sh\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*c|eval|ssh)(?=\s)/

export function placeInShell(command: string, pathOf: (name: string) => string): { command: string } | { error: string } {
  let out = ''
  let mode: Mode = 'n'
  const outer: Array<{ mode: Mode; closer: string }> = []
  const pending: Heredoc[] = []
  let heredoc: Heredoc | undefined
  let i = 0

  const read = (name: string) => `$(cat '${pathOf(name)}')`

  while (i < command.length) {
    if (mode === 'h' || mode === 'H') {
      const end = command.indexOf('\n', i)
      const line = command.slice(i, end < 0 ? command.length : end)
      const doc = heredoc as Heredoc
      if ((doc.isStripped ? line.replace(/^\t+/, '') : line) === doc.delim) {
        out += line
        heredoc = pending.shift()
        mode = heredoc ? (heredoc.isQuoted ? 'H' : 'h') : 'n'
      } else if (mode === 'H' && HAS_TAG.test(line)) {
        return { error: "a tag inside a quoted heredoc (<<'EOF') cannot be opened; use an unquoted one (<<EOF)" }
      } else {
        out += line.replace(TAG, (_m, name: string) => read(name))
      }
      if (end < 0) break
      out += '\n'
      i = end + 1
      continue
    }

    if (command[i] === '«') {
      TAG_AT.lastIndex = i
      const m = TAG_AT.exec(command)
      if (m) {
        if (mode !== 'n' && INNER_SHELL.test(command)) {
          return {
            error:
              'a tag inside the quoted script of bash -c, eval or ssh would be parsed again by that shell; ' +
              'pipe the value in instead (printf %s <tag> | ssh host "cat > file") or run the command without the inner shell',
          }
        }
        const value = read(m[1] as string)
        out += mode === 'n' ? `"${value}"` : mode === 's' ? `'"${value}"'` : mode === 'a' ? `'"${value}"$'` : value
        i += m[0].length
        continue
      }
    }

    const c = command[i] as string
    const top = outer[outer.length - 1]

    if (mode === 's') {
      if (c === "'") mode = 'n'
      out += c
      i++
      continue
    }
    if (mode === 'a' || mode === 'd') {
      if (c === '\\') {
        out += command.slice(i, i + 2)
        i += 2
        continue
      }
      if (mode === 'a' && c === "'") mode = 'n'
      else if (mode === 'd' && c === '"') mode = 'n'
      else if (mode === 'd' && command.startsWith('$(', i)) {
        outer.push({ mode: 'd', closer: ')' })
        mode = 'n'
        out += '$('
        i += 2
        continue
      } else if (mode === 'd' && c === '`') {
        outer.push({ mode: 'd', closer: '`' })
        mode = 'n'
      }
      out += c
      i++
      continue
    }

    // mode 'n'
    if (c === '\\') {
      out += command.slice(i, i + 2)
      i += 2
      continue
    }
    if (top && c === top.closer) {
      mode = top.mode
      outer.pop()
    } else if (c === '`') {
      outer.push({ mode: 'n', closer: '`' })
    } else if (c === '(') {
      outer.push({ mode: 'n', closer: ')' })
    } else if (c === "'") {
      mode = 's'
    } else if (c === '"') {
      mode = 'd'
    } else if (c === '$' && command[i + 1] === "'") {
      mode = 'a'
      out += "$'"
      i += 2
      continue
    } else if (c === '#' && (i === 0 || /[\s;&|(]/.test(command[i - 1] as string))) {
      const end = command.indexOf('\n', i)
      out += command.slice(i, end < 0 ? command.length : end)
      i = end < 0 ? command.length : end
      continue
    } else if (command.startsWith('$((', i)) {
      // Arithmetic: its << is a shift, not a here-document.
      const end = command.indexOf('))', i + 3)
      const stop = end < 0 ? command.length : end + 2
      out += command.slice(i, stop)
      i = stop
      continue
    } else if (command.startsWith('<<<', i)) {
      out += '<<<'
      i += 3
      continue
    } else if (command.startsWith('<<', i)) {
      let j = i + 2
      const isStripped = command[j] === '-'
      if (isStripped) j++
      while (command[j] === ' ' || command[j] === '\t') j++
      let k = j
      while (k < command.length && !WORD_END.test(command[k] as string)) k++
      const word = command.slice(j, k)
      if (word) {
        pending.push({ delim: word.replace(/['"\\]/g, ''), isQuoted: /['"\\]/.test(word), isStripped })
        out += command.slice(i, k)
        i = k
        continue
      }
    } else if (c === '\n' && pending.length > 0) {
      out += c
      i++
      heredoc = pending.shift()
      mode = (heredoc as Heredoc).isQuoted ? 'H' : 'h'
      continue
    }
    out += c
    i++
  }
  return { command: out }
}
