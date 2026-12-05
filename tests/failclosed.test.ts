import { expect, test } from 'claude-code/testing'

import { register } from '../hooks/register'
import { tag } from '../hooks/vault'

// When a hook fails (it throws, or runs past its time), the engine runs its
// .catch handler. What that handler passes on must still be masked, or be held
// back, and never the original text. The handlers are called here directly,
// as the engine would: register() is given a stand-in `on` that keeps them.
const KEY = 'sk-' + 'ant-' + 'api03-' + 'B'.repeat(40)

type Handler = (...args: unknown[]) => unknown
function captureCatches(): Map<string, Handler> {
  const catches = new Map<string, Handler>()
  const on = (event: string) => ({
    catch(handler: Handler) {
      catches.set(event, handler)
      return this
    },
  })
  ;(register as unknown as (on: unknown) => void)(on)
  return catches
}

// A `next` as a catch handler gets it: `called` says the hook had called it,
// and a call replays what that call settled to.
function caught(called: boolean, answer: (arg: unknown) => unknown) {
  const calls: unknown[] = []
  const next = Object.assign(
    async (arg: unknown) => {
      calls.push(arg)
      return answer(arg)
    },
    { called, error: { name: 'Error', message: 'hook failed' } },
  )
  return { next, calls }
}

// An object whose field throws when read: masking it fails part way.
const poisoned = (base: Record<string, unknown>, field = 'boom') =>
  Object.defineProperty({ ...base }, field, {
    enumerable: true,
    get() {
      throw new Error('unreadable field')
    },
  })

const $ = {} as never

test('prompt.submit: a hook that failed before sending sends the prompt masked', async () => {
  const handler = captureCatches().get('prompt.submit') as Handler
  const { next, calls } = caught(false, arg => arg)
  await handler($, { text: `my key ${KEY}` }, next)
  expect(calls).toEqual([{ text: `my key ${tag('ANTHROPIC_API_KEY')}` }])
})

test('prompt.submit: a slash command is passed on as typed', async () => {
  const handler = captureCatches().get('prompt.submit') as Handler
  const { next, calls } = caught(false, arg => arg)
  await handler($, { text: '/vault MY_KEY', command: 'vault' }, next)
  expect(calls).toEqual([{ text: '/vault MY_KEY', command: 'vault' }])
})

test('tool.call: a hook that failed after the tool ran still masks the replayed result', async () => {
  const handler = captureCatches().get('tool.call') as Handler
  const raw = { result: { stdout: `ANTHROPIC_API_KEY=${KEY}`, stderr: '' } }
  const { next, calls } = caught(true, () => raw)
  const out = await handler($, { tool: 'Bash', command: 'cat .env', tool_use_id: 't1' }, next)
  expect(JSON.stringify(out)).not.toContain(KEY)
  expect(JSON.stringify(out)).toContain(tag('ANTHROPIC_API_KEY'))
  expect(calls).toHaveLength(1)
})

test('tool.call: a result that cannot be masked is withheld, never passed on', async () => {
  const handler = captureCatches().get('tool.call') as Handler
  const raw = { result: poisoned({ stdout: `ANTHROPIC_API_KEY=${KEY}`, stderr: '' }) }
  const { next } = caught(true, () => raw)
  const out = (await handler($, { tool: 'Bash', command: 'cat .env', tool_use_id: 't1' }, next)) as { deny?: string; result?: unknown }
  expect(out.result).toBeUndefined()
  expect(out.deny).toContain('withheld')
})

test('tool.call: a failure before the tool ran refuses a call that carries a tag', async () => {
  const handler = captureCatches().get('tool.call') as Handler
  const { next, calls } = caught(false, () => ({ result: {} }))
  const out = (await handler($, { tool: 'Bash', command: `echo ${tag('X')}` }, next)) as { deny?: string }
  expect(out.deny).toContain('did not run')
  expect(calls).toHaveLength(0)
})

test('session.append: a hook that failed stores the row masked', async () => {
  const handler = captureCatches().get('session.append') as Handler
  const { next, calls } = caught(false, arg => arg)
  const row = { door: 'prompt', message: { type: 'user', content: [{ type: 'text', text: `use this key: ${KEY}` }] } }
  await handler($, row, next)
  expect(JSON.stringify(calls)).not.toContain(KEY)
  expect(JSON.stringify(calls)).toContain(tag('ANTHROPIC_API_KEY'))
})

test('session.append: a row that cannot be masked is stored with its text withheld', async () => {
  const handler = captureCatches().get('session.append') as Handler
  const { next, calls } = caught(false, arg => arg)
  const row = {
    door: 'tool-result',
    message: { type: 'user', content: [{ type: 'text', text: `use this key: ${KEY}` }, poisoned({ type: 'text' }, 'text')] },
  }
  await (handler($, row, next) as Promise<unknown>).catch(() => undefined)
  expect(calls).toHaveLength(1)
  const first = (calls[0] as { message: { content: Array<{ text: string }> } }).message.content[0]?.text
  expect(first).toContain('withheld')
  expect(first).not.toContain(KEY)
})
