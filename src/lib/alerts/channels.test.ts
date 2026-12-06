import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('./repo', () => ({ recordChannelResult: vi.fn() }))

import { DRIVERS } from './channels'

const config = { appToken: 'pba_test_token', topic: 'garage' }
const message = { title: 'Freezer warm', text: 'Temperature is 5°C' }

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}
const unknownTopic = () =>
  json(404, { error: { code: 'not_found', message: 'topic not found', details: { reason: 'unknown_topic' } } })

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

const call = (i: number) => {
  const [url, init] = fetchMock.mock.calls[i] as [string, RequestInit]
  return { url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) }
}

describe('peskybird driver', () => {
  it('posts to /api/v1/messages with bearer token and an idempotency key', async () => {
    fetchMock.mockResolvedValueOnce(json(201, { messageId: 'm1', queued: true }))
    await DRIVERS.peskybird.send(config, message)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const c = call(0)
    expect(c.url).toBe('https://peskybird.app/api/v1/messages')
    expect(c.headers.authorization).toBe('Bearer pba_test_token')
    expect(c.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/)
    expect(c.body).toEqual({ topic: 'garage', title: 'Freezer warm', body: 'Temperature is 5°C' })
  })

  it('creates an unknown topic once and resends with a new key', async () => {
    fetchMock
      .mockResolvedValueOnce(unknownTopic())
      .mockResolvedValueOnce(json(201, { name: 'garage' }))
      .mockResolvedValueOnce(json(201, { messageId: 'm1', queued: true }))
    await DRIVERS.peskybird.send(config, message)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(call(1).url).toBe('https://peskybird.app/api/v1/topics')
    expect(call(1).body).toEqual({ name: 'garage' })
    expect(call(2).url).toBe('https://peskybird.app/api/v1/messages')
    expect(call(2).headers['idempotency-key']).not.toBe(call(0).headers['idempotency-key'])
  })

  it('explains the fix when the token may not create topics', async () => {
    fetchMock
      .mockResolvedValueOnce(unknownTopic())
      .mockResolvedValueOnce(
        json(403, { error: { code: 'forbidden', message: 'missing scope', details: { reason: 'token_scope' } } }),
      )
    await expect(DRIVERS.peskybird.send(config, message)).rejects.toThrow(
      "PeskyBird topic 'garage' doesn't exist — create it in the PeskyBird dashboard or give the token topics:create",
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('surfaces error code and message for other failures without retrying', async () => {
    fetchMock.mockResolvedValueOnce(json(401, { error: { code: 'unauthorized', message: 'app token is not valid' } }))
    await expect(DRIVERS.peskybird.send(config, message)).rejects.toThrow(
      'PeskyBird unauthorized: app token is not valid',
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('falls back to HTTP status for non-JSON errors', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
    await expect(DRIVERS.peskybird.send(config, message)).rejects.toThrow('PeskyBird http_502: Bad Gateway')
  })
})
