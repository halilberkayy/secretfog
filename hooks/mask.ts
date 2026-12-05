// What counts as a secret in text, and how it is hidden. Each value found
// goes into the session's vault and is replaced by its tag (sk-ant-... →
// «secret:ANTHROPIC_API_KEY»): the model never reads it, yet can still hand it
// to a command or a .env file through the tag.

import { normalizeHost } from './hosts'
import { HAS_TAG, TAG_OPENING_BEFORE, type Vault, tag } from './vault'

// `hosts`: where a key of that kind may be sent until the user adds more with
// /vault NAME --host. Empty: nowhere; a command that would send it to any host
// is refused.
type Rule = { pattern: RegExp; name: string; hosts: readonly string[] }

// Keys whose prefix says what they are. Exported for the docs and tests.
export const LIVE_KEYS: Rule[] = [
  { pattern: /sk-ant-[A-Za-z0-9_-]{20,}/g, name: 'ANTHROPIC_API_KEY', hosts: ['api.anthropic.com'] },
  { pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g, name: 'OPENAI_API_KEY', hosts: ['api.openai.com'] },
  { pattern: /\bsk_live_[0-9a-zA-Z]{20,}/g, name: 'STRIPE_SECRET_KEY', hosts: ['api.stripe.com'] },
  { pattern: /\brk_live_[0-9a-zA-Z]{20,}/g, name: 'STRIPE_RESTRICTED_KEY', hosts: ['api.stripe.com'] },
  { pattern: /\bwhsec_[0-9a-zA-Z]{20,}/g, name: 'STRIPE_WEBHOOK_SECRET', hosts: [] },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, name: 'AWS_ACCESS_KEY_ID', hosts: ['*.amazonaws.com'] },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}/g, name: 'GITHUB_TOKEN', hosts: ['api.github.com', 'github.com'] },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{40,}/g, name: 'GITHUB_TOKEN', hosts: ['api.github.com', 'github.com'] },
  { pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g, name: 'GITLAB_TOKEN', hosts: ['gitlab.com'] },
  { pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, name: 'SLACK_TOKEN', hosts: ['slack.com'] },
  { pattern: /\bnpm_[A-Za-z0-9]{36}\b/g, name: 'NPM_TOKEN', hosts: ['registry.npmjs.org'] },
  { pattern: /\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g, name: 'SENDGRID_API_KEY', hosts: ['api.sendgrid.com'] },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g, name: 'GOOGLE_API_KEY', hosts: ['*.googleapis.com'] },
  { pattern: /\bhf_[A-Za-z0-9]{30,}/g, name: 'HF_TOKEN', hosts: ['huggingface.co', '*.huggingface.co'] },
  { pattern: /\bgsk_[A-Za-z0-9]{40,}/g, name: 'GROQ_API_KEY', hosts: ['api.groq.com'] },
  { pattern: /\bxai-[A-Za-z0-9]{40,}/g, name: 'XAI_API_KEY', hosts: ['api.x.ai'] },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, name: 'JWT', hosts: [] },
]
const IS_LIVE = LIVE_KEYS.map(({ pattern }) => new RegExp(`^(?:${pattern.source})$`))

const URL_HOST = /^[a-z][a-z0-9+.-]*:\/\/(?:[^\s/?#@]*@)?(\[[^\]\s]+\]|[^\s/?#:@]+)/i

// Where a value may be sent by default. A value whose shape names its key type
// goes to that type's hosts, whatever it is called: the first rule it matches,
// as masking reads it (an sk-ant- key is an Anthropic key, though it also has
// the shape of an OpenAI one). Otherwise the hosts of the type its name names
// (GITHUB_TOKEN_2), or, for a value that is itself a URL
// (DATABASE_URL=postgres://...), that URL's host.
export function defaultHosts(name: string, value: string): string[] {
  const byShape = LIVE_KEYS.find((_, i) => IS_LIVE[i]?.test(value))
  if (byShape) return [...byShape.hosts]
  const base = name.replace(/_\d+$/, '')
  const found = new Set(LIVE_KEYS.find(rule => rule.name === base)?.hosts ?? [])
  const url = URL_HOST.exec(value.trim())
  const host = url ? normalizeHost(url[1] as string) : null
  if (host) found.add(host)
  return [...found]
}

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g
// A block cut before its END line (head, a read limit): the key lines after the header.
const PRIVATE_KEY_CUT = /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\\n|\s)+(?:[A-Za-z0-9+/=]{16,}(?:\\n|\s)*)+/g
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*):\/\/([^\s:/@]+):([^\s@/]{3,})@/gi
const BEARER = /(\bAuthorization:\s*(?:Bearer|Basic|Token)\s+)([A-Za-z0-9._~+/=-]{8,})/gi

// .env-style lines: KEY=value with a key that names a secret.
// What may stand before the name: a file name and line number (grep -n, rg), a
// diff's + or -, `export`, `declare -x`. A quoted value runs to its own quote; an
// unquoted one to the first space, so a # or a quote inside it stays part of it.
const ENV_LINE =
  /^(\s*(?:[^\s=:]+:)?(?:\d+[\t→:]\s*)?(?:[+-]\s?)?(?:(?:export|declare\s+-x)\s+)?([A-Z][A-Z0-9_]*)\s*=\s*)(?:"([^"\n]*)"|'([^'\n]*)'|([^\s'"#]\S*))(\s*(?:#.*)?)$/gm
const SECRET_NAME =
  /(SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|PRIVATE|ACCESS_KEY|CLIENT_SECRET|DATABASE_URL|DB_URL|_DSN$|CREDENTIAL|SIGNING|ENCRYPTION|SERVICE_ROLE|_AUTH$|AUTH_|_KEY$)/
// Names that say outright the value is a secret; the rest of SECRET_NAME (TOKEN,
// SIGNING, ENCRYPTION, AUTH, _KEY) also names plain settings (MAX_TOKENS,
// AWS_SIGNING_REGION, CACHE_KEY), so there the value has to read like a secret too.
const STRONG_NAME =
  /(SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|PRIVATE|ACCESS_KEY|CLIENT_SECRET|DATABASE_URL|DB_URL|_DSN$|CREDENTIAL|SERVICE_ROLE)/
// Shipped to the browser by definition.
const PUBLIC_NAME = /^(NEXT_PUBLIC_|NUXT_PUBLIC_|EXPO_PUBLIC_|REACT_APP_|VITE_|PUBLIC_)/
// Code, not a value: brackets alone, or a dotted name that reads the value from elsewhere.
const NOT_A_VALUE = /^(?:[[\]{}(),;]+|[A-Za-z_$][A-Za-z_$]*(?:\.[A-Za-z_$][\w$]*)+(?:\(.*\))?)$/
const IS_URL = /^[a-z][a-z0-9+.-]*:\/\//i
const PLACEHOLDER =
  /^(|\.{3}|x{3,}|\*+|<.*>|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|your[-_].*|changeme|change[-_]me|example|placeholder|test|todo|password|pass|passwd|pwd|pw|secret|null|none|undefined|true|false|\d{1,5})$/i
const CODE_REF = /^(?:process\.env|import\.meta\.env|os\.environ|Deno\.env)\b/

// In a prompt only: NAME=value or NAME: value anywhere on a line, for keys
// with no known prefix that the person names as they paste them.
const INLINE = /\b([A-Z][A-Z0-9_]{2,})\s*[=:]\s*(['"]?)([A-Za-z0-9_\-+/=.~]{12,})\2(?![A-Za-z0-9_\-+/=.~])/g
const looksRandom = (v: string) => /[A-Za-z]/.test(v) && /\d/.test(v) && !PLACEHOLDER.test(v) && !/^[a-z]+(\.[a-z]+)+$/i.test(v)

// In a prompt only: a key the person describes in words ("x api key: ...",
// "my stripe secret key is ..."). The words before the value name it; with
// no ':' or '=' the value has to look like a key on its own.
// A closing tag (</name>) ends the value: that is the markup around it
// (<access_token>…</access_token>, <subagent_tokens>48213</…>). Any other
// '<' belongs to the value, so a password holding one is hidden whole.
// The keywords and suffixes cover English and Turkish (parola, şifre and
// anahtar mean password, password and key; "şu" means "this is"; endings like
// key'im, şifresi, tokenim are Turkish possessives), so a key described in
// either language is caught.
// It never starts right after « : the word `secret` inside a tag is not a description.
const DESCRIBED =
  /(?<![\p{L}\p{N}_])(?<!«)(?:([\p{L}][\p{L}\p{N}]*)(?:'\p{Ll}+)?[ _-]+)?(api[ _-]?key|secret[ _-]?key|client[ _-]?secret|access[ _-]?token|access[ _-]?key|secret|token|password|passwd|parola|şifre|anahtar|key)(?:'\p{Ll}{1,6}|s|[ıiuü]?m[ıiuü]z|[ıiuü]?n[ıiuü]z|l[ae]r[ıi]?|[sy][ıiuü]|[ıiuü][mn]|[ıiuü]|[mn])?(['"]?\s*(?:(?:is|şu|şudur)(?=[\s:=]))?\s*(?:[:=→>]|->)?\s*)(['"`]?)([^\s'"`]{8,})\4/giu
const CLOSING_TAG = /<\/[\w.:-]*>/
// Words that only point at the value, never a service's name (English, then Turkish).
const NOT_A_SERVICE = new Set(
  'my the your our this that new a an and of for in benim bizim senin sizin onun bu şu o yeni eski bir ve ile için de da gizli'.split(' '),
)
const PART_OF_KEYWORD = new Set(['api', 'secret', 'access', 'bearer', 'auth', 'client'])
const KEYWORD_NAMES: Record<string, string> = {
  apikey: 'API_KEY',
  apianahtar: 'API_KEY',
  key: 'API_KEY',
  anahtar: 'API_KEY',
  apisecret: 'API_SECRET',
  apitoken: 'API_TOKEN',
  secretkey: 'SECRET_KEY',
  clientsecret: 'CLIENT_SECRET',
  accesstoken: 'ACCESS_TOKEN',
  accesskey: 'ACCESS_KEY',
  bearertoken: 'BEARER_TOKEN',
  authtoken: 'AUTH_TOKEN',
  password: 'PASSWORD',
  passwd: 'PASSWORD',
  parola: 'PASSWORD',
  şifre: 'PASSWORD',
}
// A word as a variable name: Turkish letters folded to ASCII (the 'tr' locale
// lowers a capital I to ı, which then folds to i).
const ascii = (word: string) =>
  word
    .toLocaleLowerCase('tr')
    .replace(/[çğıöşü]/g, c => ({ ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u' })[c] as string)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')

function describedName(service: string | undefined, keyword: string): string {
  const words = keyword.toLocaleLowerCase('tr').split(/[ _-]+/)
  let lead = service?.toLocaleLowerCase('tr')
  if (lead && PART_OF_KEYWORD.has(lead)) {
    words.unshift(lead)
    lead = undefined
  }
  const joined = words.join('')
  const name = KEYWORD_NAMES[joined] ?? words.map(ascii).join('_')
  const prefix = lead && !NOT_A_SERVICE.has(lead) ? ascii(lead) : ''
  return /^[A-Z]/.test(prefix) ? `${prefix}_${name}` : name
}

// After "...: " a value only needs letters and digits; paths, URLs, file
// names and code that reads the value are not it.
const looksTyped = (v: string) =>
  v.length >= 8 &&
  looksRandom(v) &&
  !CODE_REF.test(v) &&
  !v.includes('://') &&
  !/^[./~$<{]/.test(v) &&
  !/\.[a-z]{1,5}$/.test(v) &&
  !/^[A-Za-z_$][\w$]*(?:\.[\w$]+)+$/.test(v)

// In a prompt only: a key pasted on its own, with no name and no known
// prefix. A token of 20+ key characters, standing alone in the text.
const BARE = /(?<![^\s'"`<>()[\]{},;:=])[A-Za-z0-9_\-+/]{20,}={0,2}(?=[.,;:!?]*(?:[\s'"`<>()[\]{}]|$))/g
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// A full git commit id: pasted far more often than a 40-hex key, and once
// in the vault it would turn every later git log line into a tag.
const GIT_SHA = /^[0-9a-f]{40}$/
// Ids the API hands out (tool-use ids in task notices, message and request
// ids in error lines): they name a call, not a credential.
// So do a payment provider's object ids (price_, cus_, sub_...).
const API_ID = /^(?:toolu|srvtoolu|msg|msgbatch|req|price|prod|cus|sub|pi|pm|ch|evt|acct|seti|cs|in)_[A-Za-z0-9]+$/

// Whether a token reads as a key rather than a name built from words
// (getUserById2Async, feature/auth-v2-migration, /Users/x/Projects2024).
// The token is judged with - _ / + taken out: in a name that joins the words
// (auth-v2 → authv2), in a base64 key they were random characters anyway.
export function looksLikeKey(token: string): boolean {
  if (token.length < 20 || UUID.test(token) || GIT_SHA.test(token) || API_ID.test(token) || PLACEHOLDER.test(token)) return false
  if (/^[/~-]/.test(token)) return false
  const text = token.replace(/[-_/+=]+/g, '')
  const letters = text.replace(/[^A-Za-z]/g, '').length
  if (text.length < 16 || letters < 3 || text.length - letters < 2) return false
  // Names split into words: a lowercase run of 2+ letters, a capital and its
  // lowercase run, an acronym of 2+ capitals, a number. A lone letter outside
  // that, or letters and digits that keep trading places, is random text.
  const runs = text.match(/[A-Z]+|[a-z]+|\d+/g) ?? []
  const isDigit = (run: string) => /^\d/.test(run)
  let switches = 0
  for (let i = 1; i < runs.length; i++) if (isDigit(runs[i] as string) !== isDigit(runs[i - 1] as string)) switches++
  if (switches >= 5) return true
  // Mostly words with a stray letter (report_q2026a1024) is still a name.
  const inWords = (text.match(/[A-Z]?[a-z]{3,}/g) ?? []).join('').length
  if (inWords / letters >= 0.6) return false
  return runs.some((run, i) => {
    const prev = runs[i - 1] ?? ''
    const next = runs[i + 1] ?? ''
    // A version letter opening the token (v2, a1) is a name.
    if (/^[a-z]/.test(run)) return run.length < 2 && !/^[A-Z]/.test(prev) && !(i === 0 && isDigit(next))
    // A lone capital closing a number (Vector3D, 4K) is a name.
    if (/^[A-Z]/.test(run)) return run.length < 2 && !/^[a-z]/.test(next) && !(next === '' && isDigit(prev))
    return false
  })
}

export type Masked = { text: string; count: number }
export type MaskOptions = { isPrompt?: boolean; opened?: readonly string[] }

export function mask(text: string, vault: Vault, options: MaskOptions = {}): Masked {
  const known = vault.hideKnown(text, options.opened)
  let count = known.count
  const hide = (value: string, name: string, hosts: readonly string[] = []) => {
    count++
    return tag(vault.put(value, name, [...defaultHosts(name, value), ...hosts]))
  }

  let out = known.text.replace(
    ENV_LINE,
    (line, head: string, name: string, dq: string | undefined, sq: string | undefined, bare: string | undefined, tail: string) => {
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : ''
      const v = dq ?? sq ?? bare ?? ''
      // process.env.X only points at the value.
      if (CODE_REF.test(v) || HAS_TAG.test(v) || v.includes('****') || PLACEHOLDER.test(v.trim())) return line
      if (!IS_LIVE.some(re => re.test(v))) {
        if (!SECRET_NAME.test(name) || PUBLIC_NAME.test(name) || NOT_A_VALUE.test(v)) return line
        if (!STRONG_NAME.test(name)) {
          // A URL's password part is hidden below; a region, a cipher name or a number is no secret.
          if (IS_URL.test(v) || v.length < 12 || !/[A-Za-z]/.test(v) || !/\d/.test(v)) return line
        }
      }
      return `${head}${quote}${hide(v, name)}${quote}${tail}`
    },
  )
  out = out.replace(PRIVATE_KEY, block => hide(block, 'PRIVATE_KEY'))
  out = out.replace(PRIVATE_KEY_CUT, block => hide(block.trimEnd(), 'PRIVATE_KEY') + block.slice(block.trimEnd().length))
  for (const { pattern, name } of LIVE_KEYS) out = out.replace(pattern, m => hide(m, name))
  out = out
    .replace(URL_CREDENTIALS, (m, scheme: string, user: string, pw: string, at: number, whole: string) => {
      if (HAS_TAG.test(pw) || PLACEHOLDER.test(pw)) return m
      // The host the URL names is where this value is meant to go.
      const host = normalizeHost(URL_HOST.exec(`x://${whole.slice(at + m.length)}`)?.[1] ?? '')
      const name = `${scheme.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_PASSWORD`
      return `${scheme}://${user}:${hide(pw, name, host ? [host] : [])}@`
    })
    // A plain word after Bearer is documentation ("Authorization: Bearer token"), not a token.
    .replace(BEARER, (m, head: string, token: string) =>
      PLACEHOLDER.test(token) || (/^[A-Za-z_-]+$/.test(token) && token.length < 20) ? m : `${head}${hide(token, 'BEARER_TOKEN')}`,
    )
  if (options.isPrompt) {
    out = out.replace(INLINE, (m, name: string, quote: string, value: string) =>
      SECRET_NAME.test(name) && looksRandom(value) ? m.replace(`${quote}${value}${quote}`, hide(value, name)) : m,
    )
    out = out.replace(
      DESCRIBED,
      (m, service: string | undefined, keyword: string, connector: string, quote: string, raw: string, at: number, whole: string) => {
        const close = raw.search(CLOSING_TAG)
        const value = (close >= 0 ? raw.slice(0, close) : raw).replace(/[.,;:!?)\]]+$/, '')
        // A tag made above is not text to read again: its name holds these very words (POSTGRES_PASSWORD).
        if (HAS_TAG.test(raw) || raw.includes('»') || TAG_OPENING_BEFORE.test(whole.slice(Math.max(0, at - 8), at))) return m
        if (PLACEHOLDER.test(value)) return m
        // `key`, `token`, `anahtar` on their own are everyday words (key="tab-1", token: cl100k_base):
        // with no service named, the value has to read like a key even after a colon.
        const named = service !== undefined && !NOT_A_SERVICE.has(service.toLocaleLowerCase('tr'))
        // key="..." with no space is an attribute in markup or code (<Tab key="tab-1" />), whatever stands before it.
        const loose = /^(key|token|anahtar)$/i.test(keyword) && (!named || (connector === '=' && quote !== ''))
        if (!(/[:=→>]/.test(connector) && !loose ? looksTyped(value) : looksLikeKey(value))) return m
        const head = m.slice(0, m.length - quote.length * 2 - raw.length)
        return `${head}${quote}${hide(value, describedName(service, keyword))}${raw.slice(value.length)}${quote}`
      },
    )
    out = out.replace(BARE, token => (looksLikeKey(token) ? hide(token, 'SECRET') : token))
  }
  return { text: out, count }
}

// Every string inside a value masked, the shape kept; null when nothing was.
export function maskDeep(value: unknown, vault: Vault, opened: readonly string[] = []): { value: unknown; count: number } | null {
  let count = 0
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') {
      const m = mask(v, vault, { opened })
      count += m.count
      return m.count > 0 ? m.text : v
    }
    if (depth > 12 || v === null || typeof v !== 'object') return v
    if (Array.isArray(v)) return v.map(item => walk(item, depth + 1))
    const out: Record<string, unknown> = {}
    for (const [k, item] of Object.entries(v as Record<string, unknown>)) out[k] = walk(item, depth + 1)
    return out
  }
  const value2 = walk(value, 0)
  return count > 0 ? { value: value2, count } : null
}
