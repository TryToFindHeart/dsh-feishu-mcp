/**
 * 「最后一条消息」的读取收口。
 *
 * 数据源就是 DSH 会话日志本身，不另存副本，避免用户隔了很久再来看过期缓存。
 * 读取分两步：先走 live 会话的 deriveMessages()（快、最贴合当前会话），
 * 读不到再走 sessionController.events() 被动冷读历史（不激活会话，支持冷启动）。
 * 结果区分「有回复 / 新会话还没回复 / 读不到」，拿不到就明确提示，不猜测内容。
 */

function get(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/** 冷读历史的最大等待时间，避免卡住命令处理。 */
const COLD_READ_TIMEOUT_MS = 8000

/** 截断到配置长度，超长时留下明确标记；传 Infinity 表示不截断（/current 主动查询用）。 */
function trimTo(text, maxChars) {
  const value = String(text || '').trim()
  if (!value) return ''
  if (maxChars === Infinity) return value
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 1200
  return value.length > limit ? `${value.slice(0, limit)}\n……（已截断）` : value
}

/**
 * 把消息内容里的纯文本取出来，兼容字符串和块数组两种表示。
 *
 * 块数组里只认 type==='text' 的用户可见文本，显式排除 reasoning/thinking 块——
 * 那是 DSH 的思考过程，不属于发给用户的回复正文（DSH 官方投影同样只保留 text 块）。
 */
export function assistantText(content, maxChars = 1200) {
  let text = ''
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    text = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }
  return trimTo(text, maxChars)
}

/** 从 live 会话的消息投影里倒序找最后一条有文本的助手消息。 */
function fromLiveMessages(messages, maxChars) {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (!message || message.role !== 'assistant') continue
    const text = assistantText(message.content, maxChars)
    if (text) return text
  }
  return null
}

/**
 * 被动冷读会话历史，从 assistant/message 记录里倒序取最后一条助手回复。
 *
 * sessionController.events() 只做只读观察，不会激活会话，适合 DSH 重启后的
 * 冷会话。返回 null 表示读取失败或会话不存在；否则返回 {text, isNew}，
 * isNew 表示该会话连一条助手事件都没有，也就是还没有 DSH 回复的新会话。
 */
async function fromColdHistory(controller, sessionId, maxChars) {
  if (!controller || typeof controller.events !== 'function') return null
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), COLD_READ_TIMEOUT_MS)
  try {
    const page = await controller.events(
      { address: { kind: 'session', sessionId }, maxMessages: 200 },
      abort.signal,
    )
    const records = page?.records
    if (!Array.isArray(records)) return null
    let hasAssistant = false
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const event = records[i]?.event
      if (!event || event.type !== 'assistant/message') continue
      hasAssistant = true
      const text = assistantText(event.data?.message?.content, maxChars)
      if (text) return { text, isNew: false }
    }
    return { text: null, isNew: !hasAssistant }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 读取某个会话最后一条 DSH 回复的完整状态。
 *
 * @param {object} ctx Cordis 上下文，用来取 live 会话管理器和 sessionController。
 * @param {string} sessionId 会话 ID。
 * @param {{maxChars?: number}} [options] 返回文本的最大长度。
 * @returns {Promise<{text: string|null, isNew: boolean, available: boolean}>}
 *   text 有值时是回复文本；isNew 表示会话存在但还没有助手回复；
 *   available=false 表示会话不存在或读取失败。
 */
export async function lastReplyInfo(ctx, sessionId, { maxChars = 1200 } = {}) {
  if (!sessionId) return { text: null, isNew: false, available: false }

  // 1) live 会话：投影消息历史，倒序取最后一条助手回复。
  const live = get(ctx, 'sessions')?.get?.(sessionId)
  if (typeof live?.deriveMessages === 'function') {
    let messages
    try {
      messages = live.deriveMessages()
    } catch {
      messages = null
    }
    if (Array.isArray(messages)) {
      const text = fromLiveMessages(messages, maxChars)
      if (text) return { text, isNew: false, available: true }
      const hasAssistant = messages.some((message) => message?.role === 'assistant')
      // 连一条助手消息都没有才是新会话；有助手消息但没文本只是暂时读不到。
      return { text: null, isNew: !hasAssistant, available: true }
    }
  }

  // 2) 冷会话：被动读取落盘的历史，不激活会话。
  const controller = get(ctx, 'sessionController')
  const cold = await fromColdHistory(controller, sessionId, maxChars)
  if (!cold) return { text: null, isNew: false, available: false }
  return { text: cold.text, isNew: cold.isNew, available: true }
}

/**
 * 读取某个会话的最后一条 DSH（助手）回复（兼容旧调用方）。
 *
 * @returns {Promise<string|null>} 有回复返回文本，读不到返回 null。
 */
export async function lastAssistantReply(ctx, sessionId, options = {}) {
  const info = await lastReplyInfo(ctx, sessionId, options)
  return info.text
}

/**
 * 读取某个会话最近的消息（含每条的事件序号 seq），用于从具体消息处分叉。
 *
 * 用 sessionController.events() 被动读取，冷会话也可用；只保留用户/助手的
 * 可见文本消息，过滤掉工具、思考等非对话内容。返回按时间正序、最多 limit 条。
 *
 * @returns {Promise<Array<{seq:number, role:'user'|'assistant', text:string}>>}
 */
export async function recentMessages(ctx, sessionId, limit = 5) {
  if (!sessionId) return []
  const controller = get(ctx, 'sessionController')
  if (!controller || typeof controller.events !== 'function') return []
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), COLD_READ_TIMEOUT_MS)
  try {
    const page = await controller.events(
      { address: { kind: 'session', sessionId }, maxMessages: Math.max(5, limit * 2) },
      abort.signal,
    )
    const records = page?.records
    if (!Array.isArray(records)) return []
    const items = []
    for (const record of records) {
      const event = record?.event
      if (!event) continue
      if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
      const text = assistantText(event.data?.message?.content, 200)
      if (!text) continue
      items.push({
        seq: Number(event.seq),
        role: event.type === 'user/message' ? 'user' : 'assistant',
        text,
      })
    }
    return items.slice(-limit)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 收集 `/current` 的候选会话。
 *
 * 开启会话跟随时，当前聊天绑定的会话和最近通知跟随的会话都可能被用户当成
 * 「当前」，全部列出让他选；没开启时只返回绑定会话，直接给结果。
 *
 * @param {object} state 插件配置。
 * @param {string} chatId 飞书对话 ID。
 */
export function lastReplyCandidates(state, chatId) {
  const boundId = String(state?.chatSessions?.[chatId] || '')
  const following = state?.followNoticeSwitch !== false
  const notedId = following ? String(state?.lastNoticeSessionId || '') : ''
  const candidates = []
  if (boundId) candidates.push({ sessionId: boundId, source: '当前会话' })
  if (notedId && notedId !== boundId) candidates.push({ sessionId: notedId, source: '跟随的通知会话' })
  return { candidates, following, boundId }
}
