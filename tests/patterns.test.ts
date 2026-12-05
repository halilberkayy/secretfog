import { expect, test } from 'claude-code/testing'

import { LIVE_KEYS, mask } from '../hooks/mask'
import { Vault, tag } from '../hooks/vault'

// Every sample is fake and assembled at run time: no file in this repository
// holds a string a secret scanner would flag.
const body = (n: number, alphabet = 'aZ3kQ9mX2pL7wR5t') => Array.from({ length: n }, (_, i) => alphabet[i % alphabet.length]).join('')
const UPPER = 'Q7Z3K9X2M5L8W4R6'

const SAMPLES: Array<[name: string, sample: string]> = [
  ['ANTHROPIC_API_KEY', 'sk-' + 'ant-' + 'api03-' + body(40)],
  ['OPENAI_API_KEY', 'sk-' + 'proj-' + body(40)],
  ['OPENAI_API_KEY', 'sk-' + body(48)],
  ['STRIPE_SECRET_KEY', 'sk_' + 'live_' + body(24)],
  ['STRIPE_RESTRICTED_KEY', 'rk_' + 'live_' + body(24)],
  ['STRIPE_WEBHOOK_SECRET', 'wh' + 'sec_' + body(32)],
  ['AWS_ACCESS_KEY_ID', 'AK' + 'IA' + UPPER],
  ['GITHUB_TOKEN', 'gh' + 'p_' + body(36)],
  ['GITHUB_TOKEN', 'gh' + 'o_' + body(36)],
  ['GITHUB_TOKEN', 'gh' + 's_' + body(36)],
  ['GITHUB_TOKEN', 'github' + '_pat_' + body(22) + '_' + body(59)],
  ['GITLAB_TOKEN', 'gl' + 'pat-' + body(20)],
  ['SLACK_TOKEN', 'xo' + 'xb-' + '1234567890-' + body(24)],
  ['NPM_TOKEN', 'np' + 'm_' + body(36)],
  ['SENDGRID_API_KEY', 'S' + 'G.' + body(22) + '.' + body(43)],
  ['GOOGLE_API_KEY', 'AI' + 'za' + body(35)],
  ['HF_TOKEN', 'h' + 'f_' + body(34)],
  ['GROQ_API_KEY', 'gs' + 'k_' + body(52)],
  ['XAI_API_KEY', 'xa' + 'i-' + body(80)],
  ['JWT', 'ey' + 'J' + body(20) + '.ey' + 'J' + body(30) + '.' + body(43)],
]

test('every built-in key pattern has a sample here', () => {
  const covered = new Set(SAMPLES.map(([name]) => name))
  expect(LIVE_KEYS.map(rule => rule.name).filter(name => !covered.has(name))).toEqual([])
})

for (const [name, sample] of SAMPLES) {
  test(`${name}: ${sample.slice(0, 7)}… becomes ${tag(name)} in tool output and in a prompt`, () => {
    for (const isPrompt of [false, true]) {
      const vault = new Vault()
      const m = mask(`found ${sample} here`, vault, { isPrompt })
      expect({ isPrompt, text: m.text }).toEqual({ isPrompt, text: `found ${tag(name)} here` })
      expect(vault.get(name)).toBe(sample)
    }
  })
}

test('a private key block becomes PRIVATE_KEY, whatever its type', () => {
  for (const kind of ['RSA PRIVATE', 'EC PRIVATE', 'OPENSSH PRIVATE', 'PRIVATE']) {
    const block = `-----BEGIN ${kind} KEY-----\n${body(64)}\n${body(64)}\n-----END ${kind} KEY-----`
    const vault = new Vault()
    const m = mask(`key:\n${block}\ndone`, vault)
    expect({ kind, text: m.text }).toEqual({ kind, text: `key:\n${tag('PRIVATE_KEY')}\ndone` })
    expect(vault.get('PRIVATE_KEY')).toBe(block)
  }
})

test('a password in a URL is hidden, the user and host stay', () => {
  const pw = body(14)
  for (const [scheme, name] of [
    ['postgres', 'POSTGRES_PASSWORD'],
    ['mongodb+srv', 'MONGODB_SRV_PASSWORD'],
    ['redis', 'REDIS_PASSWORD'],
    ['https', 'HTTPS_PASSWORD'],
  ] as const) {
    const m = mask(`${scheme}://admin:${pw}@db.example.com/app`, new Vault())
    expect(m.text).toBe(`${scheme}://admin:${tag(name)}@db.example.com/app`)
  }
})

test('a placeholder in a URL from the docs stays as it is and is not vaulted', () => {
  // `user:pass` + `word@host` is the usual example in READMEs. Vaulting it would then mask that
  // common word everywhere for the rest of the session.
  for (const pw of ['pass' + 'word', 'pass', 'secret', 'changeme', '<' + 'pass' + 'word>', '${DB_PASS}']) {
    const vault = new Vault()
    const text = `postgres://user:${pw}@localhost:5432/app`
    expect(mask(text, vault).text).toBe(text)
    expect(vault.names().length).toBe(0)
  }
})

test('an Authorization header value is hidden as BEARER_TOKEN', () => {
  const token = body(32)
  for (const kind of ['Bearer', 'Basic', 'Token']) {
    const m = mask(`Authorization: ${kind} ${token}`, new Vault())
    expect(m.text).toBe(`Authorization: ${kind} ${tag('BEARER_TOKEN')}`)
  }
})

test('look-alikes that are not live keys stay', () => {
  for (const text of [
    'sk_' + 'test_' + body(24), // a Stripe test key is not a live one
    'AK' + 'IA' + 'short', // too short for an AWS key id
    'gh' + 'p_' + body(10), // too short for a GitHub token
    'sk-' + 'ant-' + 'short', // too short for an Anthropic key
  ]) {
    expect({ text, out: mask(text, new Vault()).text }).toEqual({ text, out: text })
  }
})
