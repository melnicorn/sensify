// Notification channel drivers. Each driver knows how to deliver a message
// for one channel type; its config shape is validated by the matching schema
// in schemas.ts (CHANNEL_CONFIG_SCHEMAS). Adding a channel type = one driver
// entry here + one config schema + a form in the admin UI.
import type { ChannelType } from './schemas'
import { recordChannelResult, type Channel } from './repo'

export interface ChannelMessage {
  title: string
  text: string
}

interface ChannelDriver {
  send(config: Record<string, string>, message: ChannelMessage): Promise<void>
}

const SEND_TIMEOUT_MS = 10_000

const telegram: ChannelDriver = {
  async send(config, message) {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const res = await fetch(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      body: JSON.stringify({
        chat_id: config.chatId,
        text: `<b>${esc(message.title)}</b>\n${esc(message.text)}`,
        parse_mode: 'HTML',
      }),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`Telegram HTTP ${res.status}: ${body.slice(0, 200)}`)
    }
  },
}

const PESKYBIRD_API = 'https://peskybird.app/api/v1'

interface PeskyBirdError {
  code: string
  message: string
  details?: { reason?: string }
}

async function peskybirdError(res: Response): Promise<PeskyBirdError> {
  const text = await res.text().catch(() => '')
  try {
    const parsed = JSON.parse(text) as { error?: PeskyBirdError }
    if (parsed.error?.code) return parsed.error
  } catch {
    // not JSON; fall through
  }
  return { code: `http_${res.status}`, message: text.slice(0, 200) || res.statusText }
}

function peskybirdFailure(err: PeskyBirdError): Error {
  return new Error(`PeskyBird ${err.code}: ${err.message}`)
}

const peskybird: ChannelDriver = {
  async send(config, message) {
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${config.appToken}` }
    const payload = JSON.stringify({
      topic: config.topic,
      title: message.title.slice(0, 256),
      body: (message.text || message.title).slice(0, 2048),
    })
    // Fresh key per send attempt: a replay of the same request returns the
    // first result instead of notifying twice. The post-create resend gets a
    // new key so it isn't answered with the cached unknown_topic failure.
    const sendOnce = () =>
      fetch(`${PESKYBIRD_API}/messages`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': crypto.randomUUID() },
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        body: payload,
      })

    let res = await sendOnce()
    if (res.ok) return
    const err = await peskybirdError(res)
    if (err.code !== 'not_found' || err.details?.reason !== 'unknown_topic') throw peskybirdFailure(err)

    // Sends never create topics; try creating it once (idempotent), then resend.
    const created = await fetch(`${PESKYBIRD_API}/topics`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      body: JSON.stringify({ name: config.topic }),
    })
    if (!created.ok) {
      const createErr = await peskybirdError(created)
      if (createErr.code === 'forbidden') {
        throw new Error(
          `PeskyBird topic '${config.topic}' doesn't exist — create it in the PeskyBird dashboard or give the token topics:create`,
        )
      }
      throw peskybirdFailure(createErr)
    }
    res = await sendOnce()
    if (!res.ok) throw peskybirdFailure(await peskybirdError(res))
  },
}

export const DRIVERS: Record<ChannelType, ChannelDriver> = { telegram, peskybird }

/** Deliver to one channel, recording the outcome for the admin UI. Throws on
 *  failure so callers can aggregate. */
export async function sendToChannel(channel: Channel, message: ChannelMessage): Promise<void> {
  try {
    await DRIVERS[channel.type].send(channel.config, message)
    recordChannelResult(channel.id, true)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    recordChannelResult(channel.id, false, detail)
    throw new Error(`${channel.name}: ${detail}`)
  }
}
