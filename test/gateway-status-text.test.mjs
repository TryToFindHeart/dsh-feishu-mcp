import test from 'node:test'
import assert from 'node:assert/strict'

// client.js 是 classic script IIFE，Node 下只执行纯函数定义并写入 internals。
await import('../client.js')
const { gatewayStatusText } = globalThis.__FEISHU_MCP_INTERNALS__

// 各连接态映射为可读文案；同族分支合并进一个测试，覆盖不减、计数收敛。
test('gatewayStatusText：已连接态（ready / connected）', () => {
  const ready = gatewayStatusText({ phase: 'ready', connected: true, detail: '', lastError: '' })
  assert.equal(ready.label, '已连接')
  assert.equal(ready.tone, 'ok')
  // 老 Host 只回传 connected 也可能，没有 phase 同样认作已连接。
  const connected = gatewayStatusText({ connected: true })
  assert.equal(connected.label, '已连接')
})

test('gatewayStatusText：连接中 / 重连中 / 重试中保留错误详情', () => {
  assert.equal(gatewayStatusText({ phase: 'connecting' }).label, '连接中')
  const reconnecting = gatewayStatusText({ phase: 'reconnecting', detail: '对端断开' })
  assert.equal(reconnecting.label, '重连中')
  assert.match(reconnecting.detail, /对端断开/)
  const retrying = gatewayStatusText({ phase: 'retrying', attempt: 3 })
  assert.equal(retrying.label, '重试中')
  assert.match(retrying.detail, /第 3 次/)
})

test('gatewayStatusText：失败 / 未启用 / 缺省兜底', () => {
  const failed = gatewayStatusText({ phase: 'error', lastError: '认证失败' })
  assert.equal(failed.label, '连接失败')
  assert.equal(failed.tone, 'error')
  assert.match(failed.detail, /认证失败/)
  assert.equal(gatewayStatusText({ phase: 'disabled' }).label, '未启用')
  // 没有 gateway 字段（老 Host）也要显示"未连接"，而不是空白造成假活。
  assert.equal(gatewayStatusText(undefined).label, '未连接')
  assert.equal(gatewayStatusText(null).tone, 'muted')
})
