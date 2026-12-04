import test from 'node:test'
import assert from 'node:assert/strict'

// client.js 是 classic script 的 IIFE，Node 下 import 只执行纯函数定义并写入
// globalThis 的 internals，不会进入 window 分支，可安全加载做单元测试。
await import('../client.js')
const { shouldScrollAfterConnect } = globalThis.__FEISHU_MCP_INTERNALS__

test('扫码连接成功后 onboard 区块移除才滚动', () => {
  // 新用户：prev=true（未绑定显示 onboard），连接后 needOnboard=false，由
  // onConnected 置位 justConnected=true —— 三条件齐备，应滚动。
  assert.equal(shouldScrollAfterConnect(true, false, true), true)
})

test('首次加载已是绑定用户，不滚动', () => {
  // 没有 onConnected 触发，justConnected=false；即使 needOnboard 为 false 也不滚。
  assert.equal(shouldScrollAfterConnect(true, false, false), false)
  assert.equal(shouldScrollAfterConnect(false, false, false), false)
})

test('非 onboard 移除的跳变不滚动', () => {
  // prev=false → needOnboard=false：onboard 区块本来就不在，无需滚动。
  assert.equal(shouldScrollAfterConnect(false, false, true), false)
  // prev=false → needOnboard=true：用户主动重新授权，onboard 反而出现，不滚。
  assert.equal(shouldScrollAfterConnect(false, true, true), false)
  // prev=true → needOnboard=true：状态保持，onboard 仍在，不滚。
  assert.equal(shouldScrollAfterConnect(true, true, true), false)
})
