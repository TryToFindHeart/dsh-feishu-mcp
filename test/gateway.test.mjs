import test from 'node:test'
import assert from 'node:assert/strict'

import { createGateway } from '../lib/gateway-full.js'

const readyState = {
  enableInbound: true,
  appId: 'cli_a',
  appSecret: 'sec',
  domain: 'feishu',
}

const disabledState = { ...readyState, enableInbound: false }

/** 构造一个可控的假 SDK：可让 start 抛错、延迟触发 onReady、记录构造参数。 */
function fakeSdkFactory(options = {}) {
  const { failFirst = 0, readyDelayMs = 0 } = options
  const clients = []
  let attempt = 0
  const sdk = {
    Domain: { Feishu: 'feishu', Lark: 'lark' },
    LoggerLevel: { warn: 'warn' },
    EventDispatcher: class {
      register() { return this }
    },
    WSClient: class {
      constructor(params) {
        this.params = params
        this.closed = false
        clients.push(this)
      }
      async start() {
        attempt += 1
        if (attempt <= failFirst) throw new Error(`start failed #${attempt}`)
        if (readyDelayMs > 0) {
          setTimeout(() => this.params.onReady?.(), readyDelayMs)
        } else {
          this.params.onReady?.()
        }
      }
      async close() { this.closed = true }
    },
  }
  return { sdk, clients, get attempt() { return attempt } }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('握手看门狗：handshakeTimeoutMs 传给 WSClient，连接态在 onReady 后为 ready/connected', async () => {
  const { sdk, clients } = fakeSdkFactory()
  const traces = []
  const gw = createGateway({
    inbound: { handle() {} },
    loadSdk: async () => sdk,
    trace: (name, detail) => traces.push({ name, detail }),
  })

  await gw.ensure(readyState)

  assert.equal(clients.length, 1)
  assert.ok(clients[0].params.handshakeTimeoutMs > 0, '必须给 SDK 传握手超时以启用看门狗')
  const status = gw.status()
  assert.equal(status.phase, 'ready')
  assert.equal(status.connected, true)
  assert.ok(status.readyAt > 0)
  assert.ok(traces.some((t) => t.name === 'gateway-ready'))
  await gw.stop()
})

test('启动失败退避重试：首次抛错不缓存为已连接，重试后自愈', async () => {
  const { sdk, clients } = fakeSdkFactory({ failFirst: 1 })
  const logs = []
  const gw = createGateway({
    inbound: { handle() {} },
    loadSdk: async () => sdk,
    log: (m) => logs.push(m),
    retryBaseMs: 5,
  })

  // 首次 ensure 因 start 抛错而 reject，但已安排退避重试。
  await assert.rejects(() => gw.ensure(readyState), /start failed #1/)
  assert.ok(['error', 'retrying'].includes(gw.status().phase), '失败后应处于 error/retrying')
  assert.equal(gw.status().connected, false)
  assert.ok(logs.some((m) => m.includes('长连接启动失败')), '失败必须写日志，不能静默吞掉')

  // 等退避重试把连接建起来。
  for (let i = 0; i < 50 && !gw.status().connected; i++) await sleep(10)
  assert.equal(gw.status().connected, true, '退避重试后应自愈为已连接')
  assert.equal(gw.status().phase, 'ready')
  assert.ok(clients.length >= 2, '应创建新 client 重试')
  await gw.stop()
})

test('首连超时重建：onReady 迟迟不来时强制断开并重建', async () => {
  // 第一次 client 永不 onReady；第二次立即 onReady。
  const { sdk, clients } = fakeSdkFactory()
  const originalStart = sdk.WSClient.prototype.start
  sdk.WSClient.prototype.start = async function () {
    if (clients.length === 1) return // 首连卡住：不触发 onReady
    return originalStart.call(this)
  }
  const traces = []
  const gw = createGateway({
    inbound: { handle() {} },
    loadSdk: async () => sdk,
    trace: (name, detail) => traces.push({ name, detail }),
    firstReadyTimeoutMs: 20,
    retryBaseMs: 5,
  })

  await gw.ensure(readyState)
  assert.equal(gw.status().connected, false, '首连未 ready 时不应显示已连接')

  for (let i = 0; i < 50 && !gw.status().connected; i++) await sleep(10)
  assert.equal(gw.status().connected, true, '首连超时后应重建并连上')
  assert.ok(
    traces.some((t) => t.name === 'gateway-first-ready-timeout'),
    '必须记录首连超时',
  )
  assert.ok(clients[0].closed, '卡住的首连必须被强制关闭')
  await gw.stop()
})

test('连接态暴露：关闭入站后 phase 变 disabled，stop 后不再重试', async () => {
  const { sdk, clients } = fakeSdkFactory()
  const gw = createGateway({
    inbound: { handle() {} },
    loadSdk: async () => sdk,
  })

  await gw.ensure(readyState)
  assert.equal(gw.status().connected, true)
  const createdBefore = clients.length

  await gw.ensure(disabledState)
  assert.equal(gw.status().phase, 'disabled')
  assert.equal(gw.status().connected, false)
  assert.ok(clients[0].closed, '关闭入站应断开旧连接')

  await gw.stop()
  assert.equal(gw.status().phase, 'idle')

  // stop 后即使再 ensure 也不启动新连接。
  await gw.ensure(readyState)
  assert.equal(clients.length, createdBefore, '卸载后不应再建连')
})
