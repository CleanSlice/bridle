# Headless Client

When you don't want the built-in widget UI and would rather render your own. The `BridleClient` gives you the wire-level connection — events in, `send()` out — and stays out of your way.

## Install

```bash
bun add @cleanslice/bridle
# or: npm i / pnpm add / yarn add @cleanslice/bridle
```

## Usage

```ts
import { BridleClient } from '@cleanslice/bridle'

const client = new BridleClient({
  apiUrl: 'https://your-hub.example.com',
  agentId: 'agent-abc-123',
  token: 'eyJhbG...',           // string or () => string | Promise<string>
})

client.on('open', () => console.log('connected'))
client.on('close', () => console.log('disconnected'))
client.on('error', (err) => console.error(err))

client.on('message', (m) => {
  // Final, complete agent message.
  console.log('[assistant]', m.text)
})

client.on('stream', (m) => {
  // Partial agent text — accumulated, not delta. Replace whatever is rendered.
  console.log('[partial]', m.text)
})

client.on('stream_end', (m) => {
  // Stream finished; m.text is the final value.
  console.log('[done]', m.text)
})

client.on('typing', () => {
  // Agent indicated it's thinking.
})

await client.connect()
client.send('Hello')
```

## API

### `new BridleClient(options)`

```ts
interface IBridleClientOptions {
  apiUrl: string
  agentId: string
  token: string | (() => string | Promise<string>)
  // Optional: your own token source, used instead of `token`. `force: true`
  // must bypass any cache (the hub just rejected the current token).
  getToken?: (options?: { force?: boolean }) => Promise<string>
  canRefreshToken?: boolean // default: true with getToken, "token is a function" otherwise
  channel?: string         // optional; default 'web'
}
```

### `client.authorizedFetch(url, init?): Promise<Response>`

`fetch` against the hub with the current token as `Authorization: Bearer`. On `401` it renews the token (when it can) and retries once. Use it for the HTTP endpoints, e.g. `/api/agent/:id/transcript`.

### `client.connect(): Promise<void>`

Opens the WebSocket. Resolves immediately after `socket.connect()` is called — the actual `open` event fires asynchronously via the listener.

### `client.send(text: string, parts?: BridlePart[]): void`

Sends a user message to the agent. If `parts` is omitted, a text-only part is constructed from `text`. To send rich content (images, files), pass parts explicitly:

```ts
client.send('See this image', [
  { type: 'text', text: 'See this image' },
  { type: 'image', base64: '...', mediaType: 'image/png' },
])
```

### `client.disconnect(): void`

Closes the WebSocket. Idempotent.

### `client.on(event, handler)`

Subscribe to events:

| Event | Payload | When |
|-------|---------|------|
| `open` | — | Socket connected and authed |
| `close` | — | Socket disconnected |
| `error` | `Error` | Connection error |
| `welcome` | `{ clientId: string }` | Hub assigned a clientId |
| `typing` | — | Agent is typing |
| `message` | `IBridleMessage` | Final agent message |
| `stream` | `IBridleMessage` | Partial agent text (accumulated, not delta) |
| `stream_end` | `IBridleMessage` | Streaming finished |

### `client.off(event, handler)`

Remove a previously-attached listener.

### `client.getClientId(): string | null`

Returns the server-assigned `clientId` after the `welcome` event, otherwise `null`.

## Event ordering

A typical streaming response from the agent looks like:

```
typing
stream      { messageId: 'm-1', text: 'Hello' }
stream      { messageId: 'm-1', text: 'Hello, how' }
stream      { messageId: 'm-1', text: 'Hello, how can' }
stream_end  { messageId: 'm-1', text: 'Hello, how can I help?' }
```

A non-streaming response:

```
typing
message     { messageId: 'm-2', text: 'Hello, how can I help?' }
```

Handle both — agents may stream some responses and not others (e.g., quick canned replies, tool-call results).

## Reconnect behavior

The client reconnects by itself after losing the hub (network drop, sleep, hub restart, a rejected token): 5 s after the loss, then 10 s, then 20 s, then every 30 s for as long as it takes. Every handshake asks for the current token. Each wait is announced with `reconnecting`, and `welcome` ends the outage:

```ts
client.on('reconnecting', ({ failedAttempts, delayMs }) => {
  // failedAttempts: reconnect attempts that failed since the last welcome
  showStrip(failedAttempts >= 3 ? 'offer a page reload' : 'reconnecting')
})
client.on('welcome', () => hideStrip())
```

`client.retryNow()` makes the waiting attempt at once, e.g. on the browser's `online` event. A refusal that no retry can fix (`ORIGIN_NOT_ALLOWED`, `MISSING_AGENT_ID`, `MISSING_TOKEN` without a token function) is reported through `error` and not retried.

With a **function** `token` the client renews on its own: it caches the token until ~60 s before its `exp`, refreshes it then, and when the hub still rejects a token (`bridle_error` `TOKEN_EXPIRED` / `INVALID_TOKEN`, after which the hub drops the socket) it calls the function again and reconnects. A renewed token that is rejected again within 30 s is reported through `error` as a `BridleAuthError`; the next try waits for the reconnect schedule instead of looping on your function.

With a **string** `token` nothing can be renewed: the rejection arrives as a `BridleAuthError` with `code: 'TOKEN_EXPIRED'` (or `'INVALID_TOKEN'`). The client keeps retrying on the schedule; create a new client with a fresh token to continue.

## When to use headless vs the widget

- **Use the widget** for marketing sites, support chats, anything where the built-in UI is fine.
- **Use headless** when you have a custom message renderer (e.g., showing tool calls, images with captions, agent step traces) or need to integrate with an existing chat UI in your app.
