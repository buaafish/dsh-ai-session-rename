/**
 * Host half of dsh-ai-session-rename.
 *
 * One operation, two entry points:
 *  - POST /api/ai-session-rename  -> returns a title generated from the session's own log
 *  - session_rename_ai tool       -> generates that title and applies it to the calling session
 *
 * Reading the log and generating the title are separate steps so the
 * observation lease is released before the model call starts.
 *
 * The conversation goes in whole: every human message at full length, no
 * excerpt cap. Only the output side stays bounded so one call cannot run away.
 *
 * Failures carry a stable machine `code` next to a readable Chinese `message`,
 * plus the underlying transport detail when there is one, so the UI can render
 * every failure in the reader's own language instead of echoing Host wording.
 */

export const name = 'dsh-ai-session-rename'

export const inject = ['connection', 'llm', 'sessionQuery', 'tools']

const ROUTE_PATH = '/api/ai-session-rename'
const PURPOSE_LABEL = 'ai-session-rename'

/**
 * Bounded, but with headroom for reasoning models: their thinking tokens
 * count against the same budget, and 96 left none for the title line.
 */
const MAX_OUTPUT_TOKENS = 512
const TIMEOUT_MS = 45000
const MAX_TITLE_CHARS = 24

/** Lowest first: a title needs no deep reasoning, so prefer the cheapest effort. */
const EFFORT_PREFERENCE = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * The cheapest reasoning effort this model accepts, else its default, else
 * the adapter's first listed effort. Never forces an effort the model
 * rejects: `prepareCall` validation rejects unsupported explicit efforts.
 */
function cheapestEffort(model) {
  const reasoning = model?.reasoning
  const ids = Array.isArray(reasoning?.efforts)
    ? reasoning.efforts.map(effort => effort?.id).filter(id => typeof id === 'string' && id.length > 0)
    : []
  if (ids.length === 0) return undefined
  for (const preferred of EFFORT_PREFERENCE) {
    if (ids.includes(preferred)) return preferred
  }
  if (typeof reasoning.defaultEffort === 'string' && ids.includes(reasoning.defaultEffort)) {
    return reasoning.defaultEffort
  }
  return ids[0]
}

const SYSTEM_PROMPT = [
  'You name a chat session from what it was about.',
  'Return only the title on one line, in plain text, in the language the user writes in.',
  'No quotes, no prefix, no explanation, no Markdown, no code, no emoji, no trailing punctuation.',
  'For Chinese, Japanese, or Korean aim for about 8 to 14 characters; otherwise aim for 3 to 6 words.',
  'Describe the concrete topic or task, never the act of chatting.',
].join('\n')

/** Text blocks of one message, as plain text. */
function textOf(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * Human prompts only: `source.kind === 'user'` excludes injected context,
 * goal continuation rounds, and tool traffic. Nothing is dropped or shortened.
 */
function userPrompts(messages) {
  const prompts = []
  for (const message of messages) {
    if (message?.role !== 'user') continue
    if (message.source?.kind !== 'user') continue
    const text = textOf(message)
    if (text.length === 0) continue
    prompts.push(text)
  }
  return prompts
}

/** A failure: stable code, readable Chinese message, optional underlying detail. */
function fail(code, message, detail) {
  const error = new Error(message)
  error.code = code
  if (typeof detail === 'string' && detail.length > 0) error.detail = detail
  return error
}

/** A failure's readable text, whatever shape it arrived in. */
function messageOf(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  const message = error?.message
  return typeof message === 'string' ? message : String(error ?? '')
}

/** Trim markdown/quote decoration models sometimes wrap a one-line answer in. */
function stripDecorations(input) {
  let text = String(input ?? '').trim()
  const LEADING = /^[#>*_\-`"'“”‘’「」『』【】[\]()（）。，．,.;；:：!！?？\s]+/u
  const TRAILING = /[#>*_\-`"'“”‘»』】[\]()（）。，．,.;；:：!！?？\s]+$/u
  for (let round = 0; round < 3; round += 1) {
    const before = text
    text = text.replace(LEADING, '').replace(TRAILING, '').trim()
    if (text === before) break
  }
  return text
}

/** First non-empty line, de-decorated, clamped to a readable length. */
function titleFromOutput(raw) {
  const line = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(part => part.trim())
    .find(part => part.length > 0)
  if (line === undefined) return undefined
  const title = stripDecorations(line)
  if (title.length === 0) return undefined
  const characters = [...title]
  return characters.length > MAX_TITLE_CHARS ? characters.slice(0, MAX_TITLE_CHARS).join('') : title
}

/** The route this session itself last used; the deployment default is the fallback. */
function routeOf(ctx, session) {
  const config = session.requestHeader()?.config
  if (config?.provider && config.model) {
    return { provider: config.provider, model: config.model }
  }
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
  if (selection?.provider && selection.model) {
    return { provider: selection.provider, model: selection.model }
  }
  return undefined
}

/**
 * Read what generation needs from the calling (live) Session. Used by the
 * `session_rename_ai` tool path; the HTTP route reads through
 * `sessionQuery.observeSession` instead.
 * @returns `{ sessionId, prompts, route }`
 */
function readSessionInput(ctx, session) {
  return {
    sessionId: session.id,
    prompts: userPrompts(session.deriveMessages()),
    route: routeOf(ctx, session),
  }
}

/**
 * Generate one title from an already-read session input.
 * @returns `{ sessionId, title, provider, model }`
 */
async function generateTitle(ctx, input, signal) {
  if (input.prompts.length === 0) {
    throw fail('no-user-messages', '这个会话里还没有你的提问，暂时没法根据对话命名。')
  }
  if (input.route === undefined) {
    throw fail('no-model-route', '这个会话没有记录用过的模型，也没有配置默认模型，不知道该用哪个模型生成标题。')
  }
  const framed = [
    'Generate the session title from this JSON array of human messages:',
    JSON.stringify(input.prompts, undefined, 2),
  ].join('\n')
  const deadline = AbortSignal.timeout(TIMEOUT_MS)
  const combined = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
  let call
  try {
    call = await ctx.llm.prepareCall(
      { ...input.route, maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.2 },
      combined,
      (controls, model) => {
        const effort = cheapestEffort(model)
        return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
      },
    )
  } catch (error) {
    throw fail('prepare-failed', '无法发起模型调用，请检查这个会话用的模型是否还能访问。', messageOf(error))
  }
  const options = {
    ...call.config,
    messages: [{ role: 'user', content: [{ type: 'text', text: framed }] }],
    system: SYSTEM_PROMPT,
    sessionId: input.sessionId,
    signal: combined,
  }
  let text = ''
  let finish
  try {
    for await (const chunk of call.stream(options)) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
    }
  } catch (error) {
    throw fail('stream-failed', '生成标题时模型调用中断了，对话可能太长或网络不稳，可以再试一次。', messageOf(error))
  }
  const kind = finish?.kind
  if (kind === 'aborted') throw fail('cancelled', '标题生成被取消了。')
  if (kind === 'error') {
    throw fail('model-error', '模型调用失败，没有返回标题。', messageOf(finish?.failure))
  }
  // A truncated stream still counts when the model already wrote the title
  // line; only a budget fully consumed by reasoning is a real failure.
  if (kind === 'max-tokens' && text.trim().length === 0) {
    throw fail('output-limit', '标题生成撞到了输出上限，没能写完一行标题。')
  }
  if (kind === 'tool-calls') throw fail('not-text', '模型没有直接给标题，而是尝试调用工具；标题必须是一行纯文本。')
  const title = titleFromOutput(text)
  if (title === undefined) throw fail('empty-title', '模型返回了空标题。')
  return { sessionId: input.sessionId, title, provider: call.config.provider, model: call.config.model }
}

/**
 * Fold prompts and the last model route out of one raw event log.
 * `user/message` events carry the human prompt; the latest `request/header`
 * event carries the route this session actually requested.
 */
function inputFromEvents(sessionId, events) {
  const prompts = []
  let route
  for (const event of events ?? []) {
    if (event?.type === 'user/message') {
      const message = event.data
      if (message?.role !== 'user' || message.source?.kind !== 'user') continue
      const text = textOf(message)
      if (text.length > 0) prompts.push(text)
    } else if (event?.type === 'request/header') {
      const config = event.data?.header?.config
      if (config?.provider && config.model) route = { provider: config.provider, model: config.model }
    }
  }
  return { sessionId, prompts, route }
}

/**
 * Read one session's input, translating the lookup's own failures.
 * `observeSession` resolves live, prepared, and persisted sessions alike and
 * rejects for an unknown id; both failure shapes used to surface as English
 * platform text.
 */
async function inspectSession(ctx, sessionId, signal) {
  let observation
  try {
    observation = await ctx.sessionQuery.observeSession(sessionId, { signal })
  } catch (error) {
    const detail = messageOf(error)
    if (/not found|no such session|unknown session/i.test(detail)) {
      throw fail('session-not-found', '找不到这个会话，它可能已经被删除了。', detail)
    }
    throw fail('session-unavailable', '读不到这个会话的内容，它可能正忙或者已经关闭。', detail)
  }
  try {
    const input = inputFromEvents(sessionId, observation.events)
    if (input.route === undefined) {
      const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
      if (selection?.provider && selection.model) {
        input.route = { provider: selection.provider, model: selection.model }
      }
    }
    return input
  } finally {
    observation.dispose?.()
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

/** Turn any thrown value into `{ error: { code, message, detail? } }`. */
function failure(error, status = 500) {
  const code = typeof error?.code === 'string' ? error.code : 'ai-session-rename/failed'
  const message = messageOf(error)
  const body = { code, message }
  const detail = error?.detail
  if (typeof detail === 'string' && detail.length > 0 && detail !== message) body.detail = detail
  return json({ error: body }, status)
}

/** The one agent tool: rename the calling session from its own conversation. */
function renameTool(ctx) {
  return {
    name: 'session_rename_ai',
    description:
      'Rename the current session from its own conversation: reads your messages, asks the session model for a short title, and applies it. The new title is pinned as an explicit rename, so automatic titling stops for this session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Session id to rename. Omit to rename the calling session; any other id is rejected.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          title: { type: 'string' },
        },
        required: ['sessionId', 'title'],
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text', text: `已把会话重命名为「${value.title}」。` }]
      },
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined) {
        throw fail('no-calling-session', 'session_rename_ai 只能在一个会话里被调用，当前没有可用的会话。')
      }
      const requested = typeof args?.sessionId === 'string' ? args.sessionId.trim() : ''
      if (requested.length > 0 && requested !== session.id) {
        throw fail('not-calling-session', `只能重命名当前会话，不能改「${requested}」，以免悄悄改掉你没在看的会话。`)
      }
      const input = readSessionInput(ctx, session)
      const generated = await generateTitle(ctx, input, exec.signal)
      const titles = ctx.get('sessionTitle')
      if (titles === undefined) {
        throw fail('no-title-service', '当前部署没有挂载会话标题服务，没法写入标题。')
      }
      const accepted = titles.rename(session, generated.title)
      return { sessionId: session.id, title: accepted.title }
    },
  }
}

/**
 * @param ctx - Host context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const body = await request.json().catch(() => undefined)
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        if (sessionId.length === 0) {
          return failure(fail('bad-request', '请求里没有会话标识，不知道要给哪个会话改名。'), 400)
        }
        const input = await inspectSession(ctx, sessionId, request.signal)
        return json(await generateTitle(ctx, input, request.signal))
      } catch (error) {
        return failure(error)
      }
    },
  }), `${PURPOSE_LABEL}: POST ${ROUTE_PATH}`)

  ctx.effect(() => ctx.tools.register(renameTool(ctx)), `${PURPOSE_LABEL}: session_rename_ai tool`)
}
