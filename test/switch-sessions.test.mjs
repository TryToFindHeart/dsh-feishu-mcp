import test from 'node:test'
import assert from 'node:assert/strict'

import { createInbound } from '../lib/inbound-full.js'
import { shortSessionId } from '../lib/sessions.js'
import { turnNotice } from '../lib/notify-full.js'

function makeState(overrides = {}) {
  return {
    version: 3,
    appId: 'cli_test',
    appSecret: 'secret_test',
    domain: 'feishu',
    enableInbound: true,
    allowedOpenIds: ['ou_user_1'],
    ownerOpenId: '',
    homeChatId: '',
    chatSessions: {},
    allowCommands: true,
    inboundReply: true,
    sessionSwitchLimit: 3,
    sessionMode: 'perChat',
    trace: false,
    ...overrides,
  }
}

function switchEvent(overrides = {}) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
    message: {
      message_id: 'om_switch_1',
      chat_id: 'oc_chat_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: '切换会话' }),
      ...overrides,
    },
  }
}

test('发送「切换会话」返回按钮卡片，按钮数量按 sessionSwitchLimit 配置', async () => {
  const state = makeState()
  const listed = []
  const cards = []
  const sessions = {
    list: async ({ query, limit }) => {
      listed.push({ query, limit })
      return Array.from({ length: 8 }, (_, index) => ({
        sessionId: `session_${index + 1}`,
        label: `会话 ${index + 1}`,
        updatedAt: Date.now() - index * 1000,
      }))
    },
    remember: () => {},
    current: async () => undefined,
    relativeTime: () => '刚刚',
  }
  const inbound = createInbound({
    ctx: { get: () => undefined },
    readState: async () => state,
    writeState: async (next) => ({ ...state, ...next }),
    log: () => {},
    trace: () => {},
    sessions,
    postCard: async (chatId, card) => {
      cards.push({ chatId, card })
      return { messageId: 'om_card_1' }
    },
  })

  await inbound.handle(switchEvent())

  assert.equal(listed.length, 1)
  assert.equal(listed[0].limit, 3)
  assert.equal(cards.length, 1)
  assert.equal(cards[0].chatId, 'oc_chat_1')
  const buttons = cards[0].card.elements
    .filter((element) => element.tag === 'action')
    .flatMap((element) => element.actions)
    .filter((action) => action.tag === 'button')
  assert.equal(buttons.length, 3)
  assert.equal(buttons[0].value.k, 'resume')
  assert.match(buttons[0].text.content, /^1\. 会话 1 · #SESSION1$/)
  // 每个按钮独占一行，序列整齐，不散乱。
  assert.ok(cards[0].card.elements.slice(1).every((element) => element.tag === 'action' && element.actions.length === 1))
  assert.match(cards[0].card.elements[0].content, /最多 3 个/)
})

test('sessionSwitchLimit 为 0 时不限制展示，最多取 20 个会话', async () => {
  const state = makeState({ sessionSwitchLimit: 0 })
  const listed = []
  const cards = []
  const sessions = {
    list: async ({ query, limit }) => {
      listed.push(limit)
      return Array.from({ length: 8 }, (_, index) => ({
        sessionId: `session_${index + 1}`,
        label: `会话 ${index + 1}`,
        updatedAt: Date.now(),
      }))
    },
    remember: () => {},
    current: async () => undefined,
    relativeTime: () => '刚刚',
  }
  const inbound = createInbound({
    ctx: { get: () => undefined },
    readState: async () => state,
    writeState: async (next) => ({ ...state, ...next }),
    log: () => {},
    trace: () => {},
    sessions,
    postCard: async (chatId, card) => { cards.push({ chatId, card }); return { messageId: 'om_card_2' } },
  })

  await inbound.handle(switchEvent({ message_id: 'om_switch_2' }))

  assert.deepEqual(listed, [20])
  const buttons = cards[0].card.elements
    .filter((element) => element.tag === 'action')
    .flatMap((element) => element.actions)
  assert.equal(buttons.length, 8)
  assert.match(cards[0].card.elements[0].content, /最多 20 个/)
})

function forkEvent(overrides = {}) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
    message: {
      message_id: 'om_fork_1',
      chat_id: 'oc_fork_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: '/fork' }),
      ...overrides,
    },
  }
}

// 造一段会话事件历史：user/assistant 交替，每条带 seq 和可见 text 块。
function fakeMessageRecords(count = 9) {
  return Array.from({ length: count }, (_, index) => ({
    event: {
      seq: index + 1,
      type: index % 2 === 0 ? 'user/message' : 'assistant/message',
      data: { message: { content: [{ type: 'text', text: `消息 ${index + 1}` }] } },
    },
  }))
}

test('/fork 返回当前会话最近 5 条消息的按钮卡片，并带取消按钮', async () => {
  const cards = []
  const sessions = {
    current: async () => 'session_current',
  }
  const ctx = {
    get: (name) => (name === 'sessionController' ? {
      events: async () => ({ records: fakeMessageRecords(9) }),
    } : undefined),
  }
  const inbound = createInbound({
    ctx,
    readState: async () => makeState({ chatSessions: { oc_fork_1: 'session_current' } }),
    writeState: async (next) => next,
    log: () => {},
    trace: () => {},
    sessions,
    postCard: async (chatId, card) => { cards.push({ chatId, card }); return { messageId: 'om_fork_card' } },
  })

  await inbound.handle(forkEvent())

  assert.equal(cards.length, 1)
  assert.equal(cards[0].card.header.title.content, '🌱 从最近消息分叉')
  const buttons = cards[0].card.elements
    .filter((element) => element.tag === 'action')
    .flatMap((element) => element.actions)
  // 5 条消息按钮 + 1 个取消按钮
  assert.equal(buttons.length, 6)
  const msgButtons = buttons.filter((button) => button.value.v === 'at')
  assert.equal(msgButtons.length, 5)
  assert.equal(msgButtons[0].value.k, 'fork')
  assert.equal(msgButtons[0].value.sid, 'session_current')
  assert.equal(msgButtons[0].value.seq, 5)
  assert.equal(msgButtons[0].value.c, 'oc_fork_1')
  assert.match(msgButtons[0].text.content, /我：消息 5/)
  assert.equal(msgButtons[0].value.text, '消息 5')
  // 更早的消息不在最近 5 条里
  assert.ok(!msgButtons.some((button) => button.value.seq === 1))
  const cancel = buttons.find((button) => button.value.v === 'noop')
  assert.ok(cancel)
  assert.match(cancel.text.content, /什么都不做/)
})

test('/fork 按钮文案清理消息原文的缩进与 markdown 空格', async () => {
  const cards = []
  const inbound = createInbound({
    ctx: { get: (name) => (name === 'sessionController' ? {
      events: async () => ({
        records: [{ event: {
          seq: 3, type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: '\u200B我先确认了来源—— `package.json` 里有两个字段' }] } },
        } }],
      }),
    } : undefined) },
    readState: async () => makeState({ chatSessions: { oc_fork_5: 'session_current' } }),
    writeState: async (next) => next,
    log: () => {}, trace: () => {},
    sessions: { current: async () => 'session_current' },
    postCard: async (chatId, card) => { cards.push({ chatId, card }); return { messageId: 'om' } },
  })
  await inbound.handle(forkEvent({ message: {
    message_id: 'om_fork_5', chat_id: 'oc_fork_5', chat_type: 'p2p',
    message_type: 'text', content: JSON.stringify({ text: '/fork' }),
  } }))
  const buttons = cards[0].card.elements
    .filter((element) => element.tag === 'action').flatMap((element) => element.actions)
  const text = buttons.find((button) => button.value.v === 'at').text.content
  assert.ok(!text.includes('\u200B'))
  assert.ok(!text.includes(' —— '))          // markdown 符号前空格已清理
  assert.match(text, /来源——`package.json`/)
  assert.match(text, /^1\. DSH：/)            // 文案从固定前缀开始，无缩进
})

test('/fork 点消息按钮：带 atSeq 分叉出新会话并把当前对话绑定到它', async () => {
  let state = makeState({ chatSessions: { oc_fork_2: 'session_source' } })
  const forked = []
  const ctx = {
    get: (name) => (name === 'sessionController' ? {
      events: async () => ({ records: fakeMessageRecords() }),
      fork: async (request) => { forked.push(request); return { sessionId: 'session_forked_new' } },
    } : undefined),
  }
  const inbound = createInbound({
    ctx,
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    log: () => {},
    trace: () => {},
    sessions: { current: async () => 'session_source' },
  })

  const result = await inbound.handleCardAction({
    action: { value: {
      k: 'fork', v: 'at', sid: 'session_source', seq: 7,
      label: '第 5 条（我）', text: '帮我查一下昨天的日志', c: 'oc_fork_2',
    } },
    operator: { open_id: 'ou_user_1' },
  })

  assert.deepEqual(forked, [{ sessionId: 'session_source', atSeq: 7 }])
  assert.equal(state.chatSessions.oc_fork_2, 'session_forked_new')
  assert.equal(result.toast.type, 'success')
  assert.equal(result.card.data.header.title.content, '🌱 已分叉并跟随')
  const cardText = JSON.stringify(result.card)
  assert.match(cardText, /第 5 条（我）/)       // 分叉点标签
  assert.match(cardText, /位置 7/)             // 事件位置
  assert.match(cardText, /帮我查一下昨天的日志/) // 原消息内容
  assert.match(cardText, /session_forked_new|SESSION_FORKED_NEW|NEW/) // 新会话
  assert.match(cardText, /\/sessions/)         // 退回提示
  // 引用块用受支持的 div+lark_md，而非未验证的 blockquote
  assert.ok(!cardText.includes('blockquote'))
})

test('/fork 点「什么都不做」：不改会话绑定，只收起卡片', async () => {
  let state = makeState({ chatSessions: { oc_fork_4: 'session_source' } })
  const inbound = createInbound({
    ctx: { get: () => undefined },
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    log: () => {},
    trace: () => {},
    sessions: { current: async () => 'session_source' },
  })
  const result = await inbound.handleCardAction({
    action: { value: { k: 'fork', v: 'noop', c: 'oc_fork_4' } },
    operator: { open_id: 'ou_user_1' },
  })
  assert.equal(result.toast.type, 'info')
  assert.equal(result.card.data.header.title.content, '已取消')
  assert.equal(state.chatSessions.oc_fork_4, 'session_source')
})

test('/fork 分叉服务不可用时给出明确错误，不误改绑定', async () => {
  let state = makeState({ chatSessions: { oc_fork_3: 'session_source' } })
  const inbound = createInbound({
    ctx: { get: () => undefined },
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    log: () => {},
    trace: () => {},
    sessions: { current: async () => undefined },
  })
  const result = await inbound.handleCardAction({
    action: { value: { k: 'fork', v: 'at', sid: 'session_source', seq: 3, c: 'oc_fork_3' } },
    operator: { open_id: 'ou_user_1' },
  })
  assert.equal(result.toast.type, 'error')
  assert.equal(state.chatSessions.oc_fork_3, 'session_source')
})

test('通知卡片副标题携带会话 ID 短码，自动重命名后也能定位', () => {
  const sessionId = 'session-12a08070-deadbeef'
  assert.equal(shortSessionId(sessionId), 'DEADBEEF')
  const notice = turnNotice({
    session: { id: sessionId, header: { cwd: '/tmp/syscraft' } },
    reason: { kind: 'completed' },
    text: '完成',
    durationMs: 1000,
    label: '自动重命名后的标题',
  })
  assert.match(notice.subtitle, /#DEADBEEF$/)
})
