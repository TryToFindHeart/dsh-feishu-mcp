/**
 * Outbound notifications.
 *
 * The Host emits `session/event` after every committed durable event, so this
 * listener must stay cheap: it folds only the three event types a turn summary
 * needs and does everything else on `turn/end`.
 *
 * Rules:
 *   - subagent children are skipped (their parent reports the outcome);
 *   - a turn the plugin started from Feishu is answered by the inbound path,
 *     not by the generic notice, so it is suppressed once;
 *   - cancelled turns are silent; completed / failed / max-tokens announce.
 *
 * File-change lines follow the Web UI exactly. `workspace/changes` is appended
 * by the workspace-changes plugin only after an ASYNC git diff in
 * `agent/turn-stopping`, so it reaches our global `ctx.on('session/event')`
 * a few milliseconds AFTER `turn/end` (measured 11-21ms). The old "log-only,
 * never reaches us" assumption was wrong. On `turn/end` we keep the collector
 * alive for a short window so the late event folds in, then backfill from
 * `session.log` (the Web UI's own source) as a fallback, and ask the Host's
 * workspaceChanges service for the authoritative summary.
 */
import { addReaction, getTenantToken, removeReaction, sendCard, sendText } from './feishu.js'
import { buildContentCards } from './markdown.js'
import { buildContentCards as buildWebhookCards } from './card.js'
import { sendWebhookCard } from './webhook.js'
import { shortSessionId } from './sessions.js'
import { modelFooter } from './models.js'
import { createTurnFiles, resolveChanges, withTurnFiles } from './turn-files.js'

const MAX_BODY_CHARS = 1200
/** turn/end 后等待 workspace/changes 异步 append 的短窗口（毫秒）。 */
const CHANGES_SETTLE_MS = 80

function sessionLabel(session) {
  const cwd = session?.header?.cwd || ''
  const base = cwd.split('/').filter(Boolean).pop() || 'session'
  const code = shortSessionId(session?.id)
  return `${base} · #${code}`
}

function assistantText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

function truncate(text, limit = MAX_BODY_CHARS) {
  if (!text) return ''
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n…（已截断，共 ${text.length} 字）`
}

function reasonLine(reason) {
  if (!reason || typeof reason !== 'object') return ''
  if (reason.kind === 'error') return `结束原因：出错（${reason.error?.message || reason.error?.code || '未知错误'}）`
  if (reason.kind === 'max-tokens') return '结束原因：达到 max-tokens 上限'
  return ''
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`
}

/**
 * Compose the text of one turn notice. Pure, so it is unit-testable without a
 * connection.
 * @param input.session - the session that ended a turn.
 * @param input.reason - the durable `turn/end` reason.
 * @param input.text - the last assistant text of the turn.
 * @param input.durationMs - wall clock time from turn start to end.
 * @returns the message body sent to Feishu.
 */
export function turnNotice({ session, reason, text, durationMs, label }) {
  const kind = reason?.kind
  const duration = Number.isFinite(durationMs) && durationMs > 0 ? formatDuration(durationMs) : ''
  // 用时与结束原因都放进卡片底部灰色小字（note），而非正文顶部的大字：
  // 正文只讲结论，元信息统一沉到页脚，与「模型：…」同一行。
  const noteMeta = [duration ? `用时：${duration}` : '', reasonLine(reason)].filter((line) => line !== '')
  const base = label || sessionLabel(session)
  const code = shortSessionId(session?.id)
  const subtitle = code && !base.includes(`#${code}`) ? `${base} · #${code}` : base
  return {
    title: kind === 'completed' ? '✅ DSH 任务完成' : '⚠️ DSH 任务结束',
    template: kind === 'completed' ? 'green' : 'red',
    subtitle,
    // The whole answer goes out; the card builder paginates it, never cuts it.
    markdown: text || '（这一轮没有文本输出）',
    note: noteMeta.join(' · '),
  }
}

/**
 * Compose the answer posted back into the Feishu chat that asked. Unlike the
 * generic notice this carries no "task finished" header: the chat is mid
 * conversation, so the body is the answer plus one metadata line.
 */
export function replyNotice({ text, durationMs, reason, label, sessionId }) {
  const code = shortSessionId(sessionId)
  const subtitle = code && !String(label || '').includes(`#${code}`) ? `${label || ''} · #${code}`.trim() : label
  // The session label rides the card subtitle, so the footer only carries facts.
  const meta = []
  if (Number.isFinite(durationMs) && durationMs > 0) meta.push(formatDuration(durationMs))
  if (reason?.kind === 'error') meta.push(`出错：${reason.error?.message || '未知错误'}`)
  if (reason?.kind === 'max-tokens') meta.push('达到 max-tokens 上限')
  return {
    title: '💬 DSH 回复',
    template: reason?.kind === 'error' ? 'red' : 'blue',
    subtitle,
    markdown: text || '（这一轮没有文本输出）',
    note: meta.join(' · '),
  }
}

/**
 * Create the notifier bound to this plugin activation.
 * @param options.readState - resolves the current connection state.
 * @param options.log - diagnostic sink.
 */
export function createNotifier({ readState, writeState, log, trace, takeReply, takeTyping, describe, chatOfSession, models, workspaceChanges, getWorkspaceChanges }) {
  /** sessionId → the last assistant text of the open turn. */
  const lastText = new Map()
  /** sessionId → turn start timestamp (ms). */
  const turnStart = new Map()
  /** sessionId → how many upcoming turn ends to keep quiet. */
  const suppressed = new Map()
  /** sessionId → this turn's produced / presented file facts. */
  const turnFiles = new Map()
  /** sessionId → session.log 长度快照，标记本轮起点 seq。 */
  const turnStartSeq = new Map()

  /** Mark the next turn end of a session as answered elsewhere. */
  function suppressNext(sessionId) {
    const key = String(sessionId)
    suppressed.set(key, (suppressed.get(key) || 0) + 1)
  }

  /** Small-print model footer for every card, so an expensive route is never silent. */
  async function modelNote(sessionId, session) {
    return modelFooter(models, sessionId, session, { used: true })
  }

  async function deliver(notice, override, sessionId, session) {
    const state = await readState()
    const footer = [notice.note, await modelNote(sessionId, session)].filter(Boolean).join(' · ')
    if (!override && !state.notify?.turnEnd) return trace?.('deliver-skip', { reason: 'notify-off' })

    // 由飞书私聊发起的轮次必须回原对话，始终走应用机器人。
    // 其它轮次：开启 Webhook 时只发群卡片；关闭后才由应用机器人补位，避免双份通知。
    if (!override && state.enableWebhook !== false && state.webhookUrl) {
      const cards = buildWebhookCards({
        title: notice.title,
        template: notice.template,
        subtitle: notice.subtitle,
        markdown: notice.markdown,
        note: footer,
        tableMode: 'markdown',
        mentionAll: Boolean(state.webhookAtAll),
        bodyLimit: state.maxChars,
      })
      try {
        for (const card of cards) await sendWebhookCard(state, card)
        return trace?.('deliver-webhook-ok', { parts: cards.length })
      } catch (error) {
        trace?.('deliver-webhook-failed', { message: String((error && error.message) || error) })
        if (!state.appId || !state.appSecret) return
      }
    }

    if (!state.appId || !state.appSecret) return trace?.('deliver-skip', { reason: 'not-configured' })

    // Webhook 关闭时，把结果自动送回这个 DSH 会话绑定的飞书对话；未绑定再回退到主人/首页。
    let boundChat = ''
    if (!override && sessionId && typeof chatOfSession === 'function') {
      const bound = await chatOfSession(sessionId).catch(() => undefined)
      if (bound?.chatId) boundChat = bound.chatId
    }
    const target = override?.chatId
      ? { id: override.chatId, type: 'chat_id' }
      : boundChat
        ? { id: boundChat, type: 'chat_id' }
        : state.homeChatId
          ? { id: state.homeChatId, type: 'chat_id' }
          : state.ownerOpenId || state.allowedOpenIds[0]
            ? { id: state.ownerOpenId || state.allowedOpenIds[0], type: 'open_id' }
            : null
    if (!target) return trace?.('deliver-skip', { reason: 'no-target' })

    // 关闭 Webhook 时，立即把收到通知的飞书对话绑定到这条通知所属会话；
    // 这样用户接着在这条私聊里回复时，会直接进入正确的 DSH 会话，而不是
    // 仍旧停在旧的绑定会话上。只有拿不到 chat_id 时才退回 lastNotice，由
    // 入站链路在下一条消息到达时静默认领。
    if (!override && sessionId && state.followNoticeSwitch !== false && typeof writeState === 'function') {
      try {
        const next = { ...state, lastNoticeSessionId: sessionId, lastNoticeAt: Date.now() }
        if (target.type === 'chat_id') {
          next.chatSessions = { ...(state.chatSessions || {}), [target.id]: sessionId }
          next.lastNoticeSessionId = ''
          next.lastNoticeAt = 0
        }
        await writeState(next)
        trace?.('notice-follow-save', {
          chat: target.id.slice(0, 8),
          session: String(sessionId).slice(0, 12),
          rebound: target.type === 'chat_id',
        })
      } catch (error) {
        trace?.('notice-follow-save-failed', { message: String((error && error.message) || error) })
      }
    }

    // 会话/项目/短码已由卡片 header 的 subtitle 展示，正文不再重复这一行。
    const appMarkdown = notice.markdown
    const cards = buildContentCards({
      title: notice.title,
      template: notice.template,
      subtitle: notice.subtitle,
      markdown: appMarkdown,
      note: footer,
      bodyLimit: state.maxChars,
    })
    const token = await getTenantToken(state.appId, state.appSecret, state.domain)
    trace?.('deliver-send', { to: target.type, id: target.id.slice(0, 8), parts: cards.length, chars: notice.markdown.length })
    try {
      try {
        for (const card of cards) {
          const sent = await sendCard(state, { receiveId: target.id, receiveIdType: target.type }, card)
          trace?.('deliver-ok', { messageId: sent?.messageId || '' })
        }
        return
      } catch (error) {
        // The native `table` element is Card 2.0-only; an older app/client may
        // refuse the whole card. Rebuild with markdown tables before falling back
        // to plain text.
        trace?.('deliver-native-table-failed', { message: String((error && error.message) || error) })
        const legacy = buildContentCards({
          title: notice.title,
          template: notice.template,
          subtitle: notice.subtitle,
          markdown: appMarkdown,
          note: footer,
          tableMode: 'markdown',
          bodyLimit: state.maxChars,
        })
        for (const card of legacy) {
          const sent = await sendCard(state, { receiveId: target.id, receiveIdType: target.type }, card)
          trace?.('deliver-ok-markdown-table', { messageId: sent?.messageId || '' })
        }
        return
      }
    } catch (error) {
      // A refused card (app version, missing scope) must not swallow the answer.
      trace?.('deliver-card-failed', { message: String((error && error.message) || error) })
      const text = [notice.title, '', truncate(notice.markdown, 1500), footer].filter(Boolean).join('\n')
      const sent = await sendText(token, state.domain, { receiveId: target.id, receiveIdType: target.type, text })
      trace?.('deliver-fallback-ok', { messageId: sent.messageId })
    }
  }

  /**
   * Drop the progress reaction and, when the turn failed, leave a failure mark
   * where the typing badge was.
   */
  async function clearTyping(standing, failed) {
    const state = await readState()
    if (!state.appId || !state.appSecret) return
    const token = await getTenantToken(state.appId, state.appSecret, state.domain)
    const removed = await removeReaction(token, state.domain, standing.messageId, standing.reactionId)
    if (!removed?.ok) {
      trace?.('typing-clear-failed', { error: String(removed?.error || 'unknown') })
      return
    }
    if (failed) await addReaction(token, state.domain, standing.messageId, 'CrossMark')
  }

  /** Feed one committed session event. Never throws into the session loop. */
  function onSessionEvent(session, event) {
    try {
      if (!event || !session) return
      const sessionId = String(session.id)
      if (event.type === 'turn/start' || event.type === 'turn/end') trace?.('event', { type: event.type, session: sessionId.slice(0, 12), reason: event.data?.reason?.kind })
      if (event.type === 'workspace/changes') trace?.('ws-changes-in', { session: sessionId.slice(0, 12), seq: event.seq, hasCollector: !!turnFiles.get(sessionId) })
      if (session.header?.origin === 'subagent') return

      if (event.type === 'turn/start') {
        turnStart.set(sessionId, Date.now())
        lastText.delete(sessionId)
        turnFiles.set(sessionId, createTurnFiles())
        // workspace/changes 是异步 git diff 的产物，会晚于 turn/end 到达；记下
        // 本轮在 log 中的起点，供 turn/end 短窗口结束后的兜底倒查使用。
        turnStartSeq.set(sessionId, Array.isArray(session.log) ? session.log.length : 0)
        return
      }

      // Fold the file facts DSH already recorded into this turn. The collector
      // ignores everything except the four event types it cares about.
      const collector = turnFiles.get(sessionId)
      if (collector) collector.onEvent(event)

      if (event.type === 'assistant/message') {
        const text = assistantText(event.data?.message)
        if (text) lastText.set(sessionId, text)
        return
      }

      if (event.type !== 'turn/end') return

      const pending = suppressed.get(sessionId) || 0
      if (pending > 0) {
        if (pending === 1) suppressed.delete(sessionId)
        else suppressed.set(sessionId, pending - 1)
        return
      }

      const reason = event.data?.reason
      const kind = reason?.kind
      const announce = kind === 'completed' || kind === 'error' || kind === 'max-tokens'

      // 一次性资源必须在 turn/end 同步取走并快照，避免延迟窗口期间被下一轮覆盖。
      const started = turnStart.get(sessionId)
      turnStart.delete(sessionId)
      const label = describe?.(session)?.text
      const pendingReply = announce ? takeReply?.(sessionId) : undefined
      const standingReaction = takeTyping?.(sessionId)
      const answerText = lastText.get(sessionId) || ''
      lastText.delete(sessionId)

      // Clear the progress reaction for *every* terminal reason. A cancelled or
      // otherwise unannounced turn still ended: leaving the Typing badge on the
      // user's message is misleading and was the reason it sometimes survived.
      if (standingReaction) {
        void clearTyping(standingReaction, kind === 'error').catch(() => {})
      }

      // 工作副本捕获本轮的 collector 引用。workspace/changes 由异步 git diff
      // 产出，实测晚于 turn/end 11-21ms；窗口期内全局 ctx.on 仍会拿到 map 中
      // 的同一个 collector 并经 onEvent 补上 changesSeq。这里保留 map 不清，
      // 正是为了让那条晚到的事件路径生效。
      const workingCollector = collector
      const from = turnStartSeq.get(sessionId) ?? 0
      turnStartSeq.delete(sessionId)

      // 从 session.log 本轮区间倒查 workspace/changes 的 seq，与 Web 端同源。
      // 事件派发是主路径，倒查是兜底：窗口结束时再跑一次即可捕获期间 append 的
      // 事件，即便事件监听器因故没收到也不会漏。
      const backfill = () => {
        if (!workingCollector) return 0
        const log = Array.isArray(session.log) ? session.log : null
        if (!log) return 0
        let seq = 0
        for (let i = from; i < log.length; i++) {
          const e = log[i]
          if (e && e.type === 'workspace/changes' && Number.isSafeInteger(e.seq) && e.seq > 0) {
            workingCollector.noteChangesSeq(e.seq)
            seq = e.seq
          }
        }
        return seq
      }

      backfill()
      const snapNow = workingCollector ? workingCollector.summary() : { produced: [], changesSeq: 0 }
      const earlySeq = snapNow.changesSeq || 0
      const hasFiles = (snapNow.produced || []).length > 0
      trace?.('changes-backfill', {
        session: sessionId.slice(0, 12),
        from,
        logLen: Array.isArray(session.log) ? session.log.length : -1,
        seq: earlySeq,
        produced: (snapNow.produced || []).length,
      })

      // 收尾统一在 finalize 里做：解析权威增删行 + 发通知 + 清理 collector。
      const finalize = () => {
        try {
          // 窗口结束时再倒查一次，捕获期间异步 append 的 workspace/changes。
          const lateSeq = backfill()
          const fileSummary = workingCollector ? workingCollector.summary() : { produced: [], presented: [] }
          // 增删行数据来自 Host 的 workspace/changes 摘要（按事件 seq 查询），与
          // Web 端同源。查询失败时 resolveChanges 返回 null，正文仍按 produced
          // 路径渲染，不猜测行数。惰性取服务以兼容冷启动晚加载。
          const changesService = typeof getWorkspaceChanges === 'function'
            ? getWorkspaceChanges()
            : workspaceChanges
          if (changesService && fileSummary.changesSeq) {
            fileSummary.changes = resolveChanges(changesService, sessionId, fileSummary.changesSeq)
          }
          trace?.('changes-resolve', {
            session: sessionId.slice(0, 12),
            seq: fileSummary.changesSeq || 0,
            svc: !!changesService,
            ok: !!fileSummary.changes,
            files: fileSummary.changes ? fileSummary.changes.files.length : 0,
            late: lateSeq > earlySeq,
          })
          // 仅当 map 里仍是本轮 collector 时才删除，避免误删下一轮新建的。
          if (turnFiles.get(sessionId) === workingCollector) turnFiles.delete(sessionId)

          if (!announce) return

          if (pendingReply) {
            const answer = replyNotice({
              text: withTurnFiles(answerText, fileSummary),
              durationMs: started ? Date.now() - started : 0,
              reason,
              label,
              sessionId,
            })
            trace?.('reply-send', { chat: String(pendingReply.chatId).slice(0, 10), chars: answer.markdown.length })
            void deliver(answer, { chatId: pendingReply.chatId }, sessionId, session).catch((error) => {
              trace?.('reply-failed', { message: String((error && error.message) || error) })
            })
            return
          }

          const notice = turnNotice({
            session,
            reason,
            text: withTurnFiles(answerText, fileSummary),
            durationMs: started ? Date.now() - started : 0,
            label,
          })
          void deliver(notice, null, sessionId, session).catch((error) => {
            trace?.('deliver-failed', { message: String((error && error.message) || error) })
            log(`[feishu-mcp] notification failed: ${(error && error.message) || error}`)
          })
        } catch (error) {
          log(`[feishu-mcp] notifier finalize error: ${(error && error.message) || error}`)
        }
      }

      // 变更已就绪（事件先到或 log 已有）或本轮没有文件产出（纯聊天，不会有晚到
      // 的 workspace/changes）就立即发；只有改了文件、变更可能晚到才等一个短窗口。
      if (earlySeq || !hasFiles) finalize()
      else setTimeout(finalize, CHANGES_SETTLE_MS)
    } catch (error) {
      log(`[feishu-mcp] notifier error: ${(error && error.message) || error}`)
    }
  }

  return { onSessionEvent, suppressNext }
}
