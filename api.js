// Same-origin helpers for the platform's outside channels (/api/channels).
// The app token reaches them through permissions.channels_manage. A channel's
// link is a credential: it is sent once when added or replaced and never
// comes back; responses carry only a short hint of it.

async function request(token, path, { method = 'GET', body, timeoutMs = 20000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let accepted = false
  try {
    const res = await fetch(path, {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
    if (!res.ok) {
      let detail = ''
      try {
        const data = await res.json()
        if (typeof data?.detail === 'string') detail = data.detail
      } catch { /* The HTTP status still identifies a non-JSON failure. */ }
      const error = new Error(detail || 'Möbius could not do that. Try again.')
      error.status = res.status
      throw error
    }
    accepted = true
    if (res.status === 204 && method === 'DELETE') return null
    // The deadline also covers reading the body after the headers arrive.
    const data = await res.json()
    const expectsList = method === 'GET'
    if (!data || typeof data !== 'object' || Array.isArray(data) !== expectsList) {
      throw new Error('Möbius returned an unexpected response.')
    }
    return data
  } catch (error) {
    const failure = error?.name === 'AbortError' ? new Error('Möbius took too long to answer. Try again.') : error
    // A success status means the server has already done it: the platform
    // saves a write before it answers, so only the answer was lost.
    if (accepted) failure.accepted = true
    throw failure
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Whether a failed write certainly changed nothing because the server refused
 * it. A write that timed out, lost its connection, failed inside the server or
 * whose answer could not be read may already be saved (`error.accepted` says it
 * is), so offering the same write again could repeat it.
 */
export const refused = (error) => error?.status >= 400 && error.status < 500

const one = (id) => `/api/channels/${encodeURIComponent(id)}`

export const listChannels = (token) => request(token, '/api/channels')
export const addChannel = (token, payload) => request(token, '/api/channels', { method: 'POST', body: payload })

// The server applies each change to a channel as it arrives, so two in flight
// can land in reverse and keep the older choice (such as sharing message
// text). Changes to one channel therefore go out one at a time, in the order
// they were made; a failed one does not hold up the next.
const writes = new Map() // channel id → { tail, count }

export function updateChannel(token, id, payload) {
  const queue = writes.get(id) || { tail: Promise.resolve(), count: 0 }
  writes.set(id, queue)
  queue.count += 1
  const write = queue.tail.then(() => request(token, one(id), { method: 'PATCH', body: payload }))
  queue.tail = write.catch(() => {})
  const done = () => {
    queue.count -= 1
    if (!queue.count && writes.get(id) === queue) writes.delete(id)
  }
  write.then(done, done)
  return write
}

/** True while a change to this channel is still waiting or on its way. */
export const changesPending = (id) => writes.has(id)
export const removeChannel = (token, id) => request(token, one(id), { method: 'DELETE' })
export const channelActivity = (token, id) => request(token, `${one(id)}/activity`)
// The test links back to this app, so a tap in Slack lands on Channels.
export const testChannel = (token, id, link) => request(token, `${one(id)}/test`, { method: 'POST', body: { link } })

export async function listApps(token) {
  const apps = await request(token, '/api/apps/')
  return apps
    .filter((app) => app && app.id != null && app.name)
    .sort((a, b) => a.name.localeCompare(b.name))
}
