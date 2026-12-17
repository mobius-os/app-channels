// Run: node --test test/*.test.mjs
// Changes to one channel must reach the server in the order they were made,
// however the network orders the replies.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  addChannel, changesPending, channelActivity, listChannels, refused, removeChannel, updateChannel,
} from '../api.js'

// A fetch whose replies the test releases by hand, in any order.
function heldFetch() {
  const sent = []
  globalThis.fetch = (path, init) => new Promise((resolve, reject) => {
    sent.push({
      path, method: init.method, body: init.body && JSON.parse(init.body),
      reply: (status = 200) => resolve(new Response(JSON.stringify({}), { status })),
      fail: () => reject(new TypeError('network down')),
    })
  })
  return sent
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('a second change waits until the first has been answered', async () => {
  const sent = heldFetch()
  const first = updateChannel('t', 'ch1', { include_body: true })
  const second = updateChannel('t', 'ch1', { include_body: false })
  await tick()
  // The reversed-reply race needs both on the wire at once; only the first is.
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].body, { include_body: true })
  assert.equal(changesPending('ch1'), true)
  sent[0].reply()
  await first
  await tick()
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[1].body, { include_body: false })
  assert.equal(changesPending('ch1'), true)
  sent[1].reply()
  await second
  assert.equal(changesPending('ch1'), false)
})

test('a failed change does not hold up the next one', async () => {
  const sent = heldFetch()
  const first = updateChannel('t', 'ch2', { accept_posts: true })
  const second = updateChannel('t', 'ch2', { accept_posts: false })
  await tick()
  sent[0].fail()
  await assert.rejects(first, /network down/)
  await tick()
  assert.equal(sent.length, 2)
  sent[1].reply()
  await second
  assert.equal(changesPending('ch2'), false)
})

test('a refused change still rejects with the server’s reason', async () => {
  const sent = heldFetch()
  const write = updateChannel('t', 'ch3', { include_body: true })
  await tick()
  sent[0].reply(400)
  await assert.rejects(write, (error) => error.status === 400)
  assert.equal(changesPending('ch3'), false)
})

test('different channels do not wait for each other', async () => {
  const sent = heldFetch()
  const a = updateChannel('t', 'a', { include_body: true })
  const b = updateChannel('t', 'b', { include_body: true })
  await tick()
  assert.deepEqual(sent.map((each) => each.path), ['/api/channels/a', '/api/channels/b'])
  sent[1].reply()
  sent[0].reply()
  await Promise.all([a, b])
})

test('an interrupted body read still reports a timeout after the response headers arrive', async t => {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, status: 200,
    async json() { throw new DOMException('interrupted', 'AbortError') },
  }))
  await assert.rejects(listChannels('t'), /too long/)
})

test('a broken success body rejects the change without blocking the next write', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => new Response(++calls === 1 ? '{' : '{"id":"c"}'))
  const first = updateChannel('t', 'c', { label: 'first' })
  const second = updateChannel('t', 'c', { label: 'second' })
  await assert.rejects(first, (error) => error.accepted === true)
  assert.deepEqual(await second, { id: 'c' })
  assert.equal(changesPending('c'), false)
})

test('an invalid list is not a successful empty refresh', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{}'))
  await assert.rejects(listChannels('t'))
  await assert.rejects(channelActivity('t', 'c'))
})

test('an empty deletion succeeds and a non-JSON failure keeps its status', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, init) => init.method === 'DELETE'
    ? new Response(null, { status: 204 })
    : new Response('unavailable', { status: 503 }))
  assert.equal(await removeChannel('t', 'c'), null)
  await assert.rejects(listChannels('t'), { status: 503 })
})

test('a change cannot succeed on a list response', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('[]'))
  await assert.rejects(updateChannel('t', 'c', { label: 'new' }))
  assert.equal(changesPending('c'), false)
})

test('a create whose answer is cut off after it succeeded is reported as saved, not refused', async t => {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, status: 201,
    async json() { throw new DOMException('interrupted', 'AbortError') },
  }))
  await assert.rejects(addChannel('t', { url: 'https://example.test/hook' }), (error) =>
    error.accepted === true && /too long/.test(error.message) && !refused(error))
})

test('only a refusal proves that a write changed nothing', async t => {
  let reply
  t.mock.method(globalThis, 'fetch', async () => reply())
  const failure = async (next) => {
    reply = next
    return addChannel('t', {}).then(() => assert.fail('the create should fail'), (error) => error)
  }
  const rejected = await failure(() => new Response('{"detail":"bad link"}', { status: 400 }))
  assert.equal(refused(rejected), true)
  assert.equal(rejected.accepted, undefined)
  // A server failure, a lost connection or a timeout may come after the save.
  assert.equal(refused(await failure(() => new Response('oops', { status: 500 }))), false)
  const offline = await failure(() => { throw new TypeError('network down') })
  assert.equal(refused(offline), false)
  assert.equal(offline.accepted, undefined)
})
