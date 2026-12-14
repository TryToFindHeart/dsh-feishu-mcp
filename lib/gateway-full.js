/**
 * 飞书应用机器人长连接生命周期。
 *
 * WebSocket 的重连由飞书 Node SDK 负责；这里只负责在凭据或开关变化时
 * 启动或停止连接。消息语义不在这一层处理，全部交给 lib/inbound-full.js。
 *
 * 冷启动健壮性：开机时网络/DNS/代理栈可能尚未就绪，首次连接会失败或卡住。
 * 这里做两层防护：
 *   1. 给 WSClient 传 handshakeTimeoutMs，启用 SDK 自带握手看门狗，避免
 *      DNS/代理挂起时 connect() 永久 pending；
 *   2. 插件层看门狗：启动后一段时间内没收到 onReady，就强制重建并退避重试，
 *      不必等 SDK 默认 120s 的重连间隔（用户观察窗口内会误以为"假活"）。
 */
import {
  FSMCP_EVENT_CARD_ACTION,
  FSMCP_EVENT_MESSAGE_RECEIVE,
} from './constants.js'

/** 交给 SDK 的 WebSocket 握手看门狗：卡住的握手在此时限后被判定为失败。 */
const HANDSHAKE_TIMEOUT_MS = 15000
/** 插件层看门狗：启动后多久没 ready 就强制重建（覆盖冷启动网络未就绪）。 */
const FIRST_READY_TIMEOUT_MS = 20000
/** 退避重试的基数与上限。 */
const RETRY_BASE_MS = 3000
const RETRY_MAX_MS = 60000

export function createGateway({
  inbound,
  cardAction,
  log,
  trace,
  loadSdk,
  retryBaseMs = RETRY_BASE_MS,
  firstReadyTimeoutMs = FIRST_READY_TIMEOUT_MS,
}) {
  const importSdk = loadSdk || (() => import('@larksuiteoapi/node-sdk'))

  /** @type {{ key: string, client: any } | null} */
  let running = null
  let pendingStart = null
  let retryTimer = null
  let firstReadyTimer = null
  let retryAttempt = 0
  let disposed = false
  let lifecycle = { phase: 'idle', detail: '', readyAt: 0, attempt: 0, lastError: '' }

  function keyOf(state) {
    return `${state.domain}:${state.appId}:${state.appSecret}:${state.enableInbound ? 1 : 0}`
  }

  function setLifecycle(patch) {
    lifecycle = { ...lifecycle, ...patch }
  }

  function clearTimers() {
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    if (firstReadyTimer) {
      clearTimeout(firstReadyTimer)
      firstReadyTimer = null
    }
  }

  /** 强制断开当前连接并清掉定时器，但不改变 disposed 生命周期。 */
  async function stopCurrent() {
    clearTimers()
    const current = running
    running = null
    if (!current) return
    try {
      // 凭据变化或入站关闭时必须立即断开旧应用，不能等 SDK 的优雅握手超时。
      await current.client.close({ force: true })
      trace?.('gateway-stopped', {})
    } catch (error) {
      trace?.('gateway-stop-failed', { message: String((error && error.message) || error) })
    }
  }

  /** 安排一次退避重试；不依赖配置变化，冷启动失败后能自愈。 */
  function scheduleRetry(state) {
    if (disposed) return
    if (!state.enableInbound || !state.appId || !state.appSecret) return
    if (retryTimer) return
    const delay = Math.min(retryBaseMs * (2 ** retryAttempt), RETRY_MAX_MS)
    retryAttempt += 1
    setLifecycle({
      phase: 'retrying',
      detail: `第 ${retryAttempt} 次重试，${delay}ms 后`,
      attempt: retryAttempt,
    })
    trace?.('gateway-retry-scheduled', { delay, attempt: retryAttempt })
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (disposed) return
      void ensure(state).catch(() => {})
    }, delay)
  }

  /** 一次启动尝试。真正的连接成功以 SDK 的 onReady 为准。 */
  async function startOnce(state) {
    const key = keyOf(state)
    const sdk = await importSdk()
    const dispatcher = new sdk.EventDispatcher({}).register({
      [FSMCP_EVENT_MESSAGE_RECEIVE]: (data) => inbound.handle(data),
      [FSMCP_EVENT_CARD_ACTION]: (data) => cardAction?.(data),
    })

    let firstReadyFired = false
    const client = new sdk.WSClient({
      appId: state.appId,
      appSecret: state.appSecret,
      domain: state.domain === 'lark' ? sdk.Domain.Lark : sdk.Domain.Feishu,
      loggerLevel: sdk.LoggerLevel.warn,
      // 冷启动时 DNS/代理/NAT 路径可能挂起：没有看门狗时 connect() 会永久等待。
      handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
      onReady: () => {
        firstReadyFired = true
        retryAttempt = 0
        setLifecycle({ phase: 'ready', detail: '', readyAt: Date.now(), lastError: '', attempt: 0 })
        if (firstReadyTimer) {
          clearTimeout(firstReadyTimer)
          firstReadyTimer = null
        }
        trace?.('gateway-ready', {})
      },
      onError: (error) => {
        const message = String((error && error.message) || error).slice(0, 300)
        setLifecycle({ detail: message, lastError: message })
        trace?.('gateway-error', { message })
      },
      onReconnecting: () => {
        // 已经 ready 过的连接交给 SDK 自己重连；未 ready 的交给看门狗。
        setLifecycle({ phase: lifecycle.readyAt ? 'reconnecting' : 'connecting' })
        trace?.('gateway-reconnecting', {})
      },
    })

    trace?.('gateway-connecting', { domain: state.domain, attempt: retryAttempt })
    setLifecycle({ phase: 'connecting', detail: '', readyAt: 0 })
    // SDK 的 start() 内部 reConnect(true) 不 await，几乎立即返回；是否真正连上
    // 要看 onReady。因此这里不能把 start() 返回当成连接成功。
    await client.start({ eventDispatcher: dispatcher })
    running = { key, client }
    trace?.('gateway-started', { domain: state.domain })

    firstReadyTimer = setTimeout(() => {
      firstReadyTimer = null
      if (firstReadyFired || disposed) return
      if (!running || running.key !== key) return
      const message = `首次连接 ${firstReadyTimeoutMs}ms 内未就绪`
      log?.(`[feishu-mcp] ${message}，重建长连接`)
      trace?.('gateway-first-ready-timeout', { attempt: retryAttempt })
      setLifecycle({ phase: 'error', detail: message, lastError: message })
      // 强制断开可能卡死的握手，再由退避重试重建。
      void stopCurrent().finally(() => scheduleRetry(state))
    }, firstReadyTimeoutMs)
  }

  /** 让长连接与当前配置保持一致。 */
  async function ensure(state) {
    if (disposed) return
    if (!state.enableInbound || !state.appId || !state.appSecret) {
      clearTimers()
      await stopCurrent()
      retryAttempt = 0
      setLifecycle({ phase: 'disabled', detail: '', readyAt: 0, lastError: '', attempt: 0 })
      return
    }
    const key = keyOf(state)
    // 同一配置已有 client 在跑（含尚未 ready 的）就交给它自己的看门狗，不重复启动。
    if (running && running.key === key) return
    if (running && running.key !== key) {
      clearTimers()
      retryAttempt = 0
      await stopCurrent()
    }
    if (pendingStart === key) return pendingStart
    pendingStart = (async () => {
      try {
        await startOnce(state)
      } catch (error) {
        const message = String((error && error.message) || error)
        log?.(`[feishu-mcp] 长连接启动失败：${message}`)
        trace?.('gateway-failed', { message: message.slice(0, 300) })
        setLifecycle({ phase: 'error', detail: message.slice(0, 300), lastError: message.slice(0, 300) })
        // 启动失败不能缓存为 running，安排退避重试；配置变化也能立即重试。
        running = null
        scheduleRetry(state)
        throw error
      } finally {
        pendingStart = null
      }
    })()
    return pendingStart
  }

  /** 暴露真实连接态，供状态接口与排障核对，避免 UI 只显示配置开关造成"假活"。 */
  function status() {
    return {
      phase: lifecycle.phase,
      detail: lifecycle.detail,
      readyAt: lifecycle.readyAt,
      lastError: lifecycle.lastError,
      attempt: lifecycle.attempt,
      connected: Boolean(running && lifecycle.readyAt),
    }
  }

  async function stop() {
    disposed = true
    clearTimers()
    await stopCurrent()
    pendingStart = null
    retryAttempt = 0
    setLifecycle({ phase: 'idle', detail: '', readyAt: 0, lastError: '', attempt: 0 })
  }

  return { ensure, stop, status }
}
