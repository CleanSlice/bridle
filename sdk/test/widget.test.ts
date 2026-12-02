// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { hub, flush, resetFakes, sockets, socketIoMock } from './fakeSocket'

vi.mock('socket.io-client', () => socketIoMock())

const BridleChat = (await import('../src/BridleChat.ce.vue')).default

const valid = new Set<string>()
let wrapper: VueWrapper | null = null
// `emitted()` does not see events of a component compiled as a custom element,
// so emits are observed through their prop handlers.
let onTokenExpired = vi.fn()

async function settle(): Promise<void> {
  await flush(30)
  // ERROR_SETTLE_MS: the banner only shows an error still standing after 1.5 s.
  await vi.advanceTimersByTimeAsync(2_000)
  await flush(10)
}

function mountChat(props: Record<string, unknown>) {
  wrapper = mount(BridleChat as any, {
    props: { apiUrl: 'http://hub', agentId: 'agent', mode: 'inline', onTokenExpired, ...props },
  })
  return wrapper
}

/** The agent answers on the live socket, as it would before the token expired. */
function agentSays(text: string) {
  sockets.at(-1)!.trigger('stream_end', { messageId: `m-${text}`, text })
}

beforeEach(() => {
  vi.useFakeTimers()
  resetFakes()
  valid.clear()
  onTokenExpired = vi.fn()
  hub.check = (auth) => (valid.has(auth.token) ? null : 'TOKEN_EXPIRED')
  // Transcript replay: nothing stored server-side, so whatever stays on screen
  // after a reconnect is what the widget kept itself.
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ messages: [] }), { status: 200 })))
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('BridleChat with a token provider', () => {
  it('renews an expired token on reconnect without a banner and keeps the conversation', async () => {
    let n = 0
    valid.add('tok-1').add('tok-2')
    const chat = mountChat({ tokenProvider: () => `tok-${++n}` })
    await settle()
    agentSays('Turbo: 256 hp on premium')
    await flush()

    valid.delete('tok-1')
    sockets.at(-1)!.drop()
    await vi.advanceTimersByTimeAsync(5_000)
    await settle()

    expect(sockets.at(-1)!.handshakes.map((h) => h.token)).toEqual(['tok-1', 'tok-1', 'tok-2'])
    expect(chat.find('.bridle__banner').exists()).toBe(false)
    expect(chat.text()).toContain('Turbo: 256 hp on premium')
    expect(onTokenExpired).not.toHaveBeenCalled()
  })

  it('reconnects on its own when renewal fails, with no expired-session banner and no raw code', async () => {
    const chat = mountChat({ tokenProvider: () => 'dead' })
    await settle()

    expect(chat.find('.bridle__banner--error').exists()).toBe(false)
    const strip = chat.find('.bridle__banner--muted')
    expect(strip.text()).toBe('Reconnecting…')
    expect(chat.text()).not.toContain('Your session has expired')
    expect(chat.text()).not.toContain('TOKEN_EXPIRED')

    valid.add('dead')
    await vi.advanceTimersByTimeAsync(5_000)
    await settle()
    expect(chat.find('.bridle__banner').exists()).toBe(false)
  })
})

describe('BridleChat with a static token', () => {
  it('emits token-expired, and setToken reconnects keeping the conversation', async () => {
    valid.add('static-1')
    const chat = mountChat({ token: 'static-1' })
    await settle()
    agentSays('Hybrid: 219 hp combined')
    await flush()

    valid.delete('static-1')
    sockets.at(-1)!.drop()
    await vi.advanceTimersByTimeAsync(5_000)
    await settle()

    expect(onTokenExpired).toHaveBeenCalledTimes(1)
    expect(chat.find('.bridle__banner--error').exists()).toBe(false)
    expect(chat.find('.bridle__banner--muted').text()).toContain('Reconnecting…')

    valid.add('static-2')
    await chat.setProps({ token: 'static-2' })
    await settle()

    expect(sockets.at(-1)!.handshakes.at(-1)!.token).toBe('static-2')
    expect(chat.find('.bridle__banner').exists()).toBe(false)
    expect(chat.text()).toContain('Hybrid: 219 hp combined')
  })

  it('tells the host once per outage, however many attempts the outage takes', async () => {
    mountChat({ token: 'stale' })
    await settle()
    expect(onTokenExpired).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5_000 + 10_000 + 20_000)
    await flush(30)
    expect(sockets.at(-1)!.attempts).toBe(4)
    expect(onTokenExpired).toHaveBeenCalledTimes(1)
  })
})

describe('BridleChat while reconnecting', () => {
  it('keeps a message typed during the reconnect and sends it after welcome', async () => {
    let n = 0
    valid.add('tok-1').add('tok-2')
    const chat = mountChat({ tokenProvider: () => `tok-${++n}` })
    await settle()

    // Socket down, renewal not answered yet: the visitor keeps typing.
    valid.delete('tok-1')
    const socket = sockets.at(-1)!
    socket.connected = false
    socket.trigger('disconnect', 'transport close')
    await flush()

    await chat.find('textarea').setValue('Is the Turbo premium only?')
    await chat.find('form').trigger('submit')
    expect(chat.text()).toContain('Is the Turbo premium only?')
    expect(socket.sent).toEqual([])

    socket.connect()
    await settle()
    expect(socket.sent).toEqual([
      { text: 'Is the Turbo premium only?', parts: [{ type: 'text', text: 'Is the Turbo premium only?' }] },
    ])
  })
})

/*
 * `enableImages` has to close both halves of the door. The capability list is
 * covered in client.test.ts; what matters here is the half a user can see -
 * and that documents still have a way in when an upload endpoint exists.
 */
describe('BridleChat with pictures turned off', () => {
  it('offers the picker and advertises images by default', async () => {
    valid.add('t')
    mountChat({ token: 't' })
    await settle()

    expect(wrapper!.find('.bridle__attach').exists()).toBe(true)
    expect(sockets.at(-1)!.handshakes[0].capabilities).toEqual(['streaming', 'images', 'files', 'ui'])
  })

  it('hides the picker and stops advertising images', async () => {
    valid.add('t')
    mountChat({ token: 't', enableImages: false })
    await settle()

    expect(wrapper!.find('.bridle__attach').exists()).toBe(false)
    expect(sockets.at(-1)!.handshakes[0].capabilities).toEqual(['streaming', 'files', 'ui'])
  })

  it('reads the flag when it arrives as an attribute string', async () => {
    // Through `init()` the value crosses an HTML attribute, so the widget sees
    // "false", not false - a plain truthiness check would miss it.
    valid.add('t')
    mountChat({ token: 't', enableImages: 'false' })
    await settle()

    expect(wrapper!.find('.bridle__attach').exists()).toBe(false)
  })

  it('keeps the picker for documents when an upload endpoint is configured', async () => {
    valid.add('t')
    mountChat({ token: 't', enableImages: false, uploadUrl: 'https://files.example.com/upload' })
    await settle()

    expect(wrapper!.find('.bridle__attach').exists()).toBe(true)
  })
})

describe('BridleChat when the hub cannot be reached', () => {
  it('shows a grey Reconnecting… strip, never a red banner or the raw transport message', async () => {
    valid.add('tok')
    hub.network = () => 'websocket error'
    const chat = mountChat({ token: 'tok' })
    await settle()

    expect(chat.find('.bridle__banner--error').exists()).toBe(false)
    const strip = chat.find('.bridle__banner--muted')
    expect(strip.text()).toBe('Reconnecting…')
    expect(strip.find('button').exists()).toBe(false)
    expect(chat.text()).not.toContain('websocket error')
    expect(onTokenExpired).not.toHaveBeenCalled()
  })

  it('offers Refresh after the third failed attempt, and keeps trying', async () => {
    valid.add('tok')
    hub.network = () => 'websocket error'
    const chat = mountChat({ token: 'tok' })
    await flush(30)
    const strip = () => chat.find('.bridle__banner--muted')

    // Attempts at +5 s and +15 s have failed: two, not yet three.
    await vi.advanceTimersByTimeAsync(34_999)
    expect(strip().text()).toBe('Reconnecting…')
    expect(strip().find('button').exists()).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await flush(10)
    expect(strip().text()).toContain('Reconnecting…')
    expect(strip().findAll('button').map((b) => b.text())).toEqual(['Refresh'])

    const before = sockets.at(-1)!.attempts
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sockets.at(-1)!.attempts).toBe(before + 1)
  })

  it('comes back without anybody pressing anything once the network is back', async () => {
    valid.add('tok')
    hub.network = () => 'websocket error'
    const chat = mountChat({ token: 'tok' })
    await settle()
    expect(chat.find('.bridle__banner--muted').exists()).toBe(true)

    hub.network = undefined
    await vi.advanceTimersByTimeAsync(5_000)
    await settle()

    expect(sockets.at(-1)!.connected).toBe(true)
    expect(chat.find('.bridle__banner').exists()).toBe(false)
  })

  it('tries at once when the browser reports the network is back', async () => {
    valid.add('tok')
    hub.network = () => 'websocket error'
    const chat = mountChat({ token: 'tok' })
    await settle()

    hub.network = undefined
    window.dispatchEvent(new Event('online'))
    await flush(30)

    expect(sockets.at(-1)!.connected).toBe(true)
    expect(chat.find('.bridle__banner').exists()).toBe(false)
  })

  it("takes the integrator's wording for the strip and the button", async () => {
    valid.add('tok')
    hub.network = () => 'websocket error'
    const chat = mountChat({ token: 'tok', reconnectingLabel: 'Trying to reach the assistant…', reloadLabel: 'Reload' })
    await vi.advanceTimersByTimeAsync(35_000)
    await flush(10)

    const strip = chat.find('.bridle__banner--muted')
    expect(strip.text()).toContain('Trying to reach the assistant…')
    expect(strip.find('button').text()).toBe('Reload')
  })
})

describe('BridleChat refused because of how the embed is set up', () => {
  it('stays red and does not pretend to reconnect', async () => {
    hub.check = () => 'ORIGIN_NOT_ALLOWED'
    const chat = mountChat({ token: 'tok' })
    await settle()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(chat.find('.bridle__banner--error').text()).toContain("isn't whitelisted")
    expect(chat.find('.bridle__banner--muted').exists()).toBe(false)
    expect(sockets.at(-1)!.attempts).toBe(1)
  })
})
