import test from 'node:test'
import assert from 'node:assert/strict'

import { createInbound, isAllowedUser } from '../lib/inbound-full.js'

function makeState(overrides = {}) {
  return {
    version: 3,
    webhookUrl: 'https://example.invalid/hook',
    enableWebhook: false,
    webhookAtAll: true,
    notifyTurnEnd: true,
    cardTitle: 'DSH 任务结束提醒',
    maxChars: 1200,
    appId: 'cli_test',
    appSecret: 'secret_test',
    domain: 'feishu',
    enableInbound: true,
    allowedOpenIds: ['ou_user_1'],
    ownerOpenId: 'ou_user_1',
    homeChatId: '',
    botName: '测试机器人',
    botOpenId: '',
    sessionMode: 'active',
    sessionCwd: '~/dsh-feishu-mcp',
    workspaceTitle: '飞书 DSH',
    allowCommands: true,
    inboundReply: true,
    followNoticeSwitch: true,
    lastNoticeSessionId: 'session-notice',
    lastNoticeAt: Date.now(),
    chatSessions: {},
    notify: { turnEnd: true, approval: true, question: true },
    trace: false,
    updatedAt: 0,
    ...overrides,
  }
}

function event() {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
    message: {
      message_id: 'om_follow_1',
      chat_id: 'oc_follow_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: '继续刚才那个任务' }),
    },
  }
}

test('飞书私聊静默跟随最近通知所属会话，而不是另开新会话', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes('tenant_access_token')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-token' }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }

  let state = makeState()
  const promptCalls = []
  const traces = []
  const ctx = {
    get(name) {
      if (name === 'sessionController') {
        return {
          create: async () => { throw new Error('不应该新建会话') },
          prompt: async (request) => { promptCalls.push(request) },
        }
      }
      return undefined
    },
  }
  const inbound = createInbound({
    ctx,
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    replyText: async () => {},
    log() {},
    trace: (name, data) => { traces.push({ name, data }) },
    sessions: {
      current: async () => undefined,
      ensureWorkspace: async () => undefined,
    },
  })

  try {
    await inbound.handle(event())
    assert.equal(promptCalls.length, 1)
    assert.equal(promptCalls[0].sessionId, 'session-notice')
    assert.equal(state.chatSessions.oc_follow_1, 'session-notice')
    assert.equal(state.lastNoticeSessionId, '')
    assert.ok(traces.some((entry) => entry.name === 'silent-follow-notice'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('关闭跟随时不采用最近通知会话', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes('tenant_access_token')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-token' }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }

  let state = makeState({ followNoticeSwitch: false })
  const promptCalls = []
  const ctx = {
    get(name) {
      if (name === 'sessionController') {
        return {
          create: async () => ({ sessionId: 'session_fresh' }),
          prompt: async (request) => { promptCalls.push(request) },
        }
      }
      return undefined
    },
  }
  const inbound = createInbound({
    ctx,
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    replyText: async () => {},
    log() {},
    trace() {},
    sessions: {
      current: async () => undefined,
      ensureWorkspace: async () => undefined,
    },
  })

  try {
    await inbound.handle(event())
    assert.equal(promptCalls.length, 1)
    assert.equal(promptCalls[0].sessionId, 'session_fresh')
  } finally {
    globalThis.fetch = originalFetch
  }
})

function currentEvent(chatId, messageId) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: '/current' }),
    },
  }
}

function messagesOf(replies) {
  return {
    get(name) {
      if (name === 'sessions') {
        return {
          get: (id) => ({
            deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: replies[id] || '' }] }],
          }),
        }
      }
      return undefined
    },
  }
}

test('/current：关闭跟随时直接返回最近一次 DSH 回复', async () => {
  let state = makeState({ followNoticeSwitch: false, chatSessions: { oc_current_1: 'session-bound' } })
  const cards = []
  const inbound = createInbound({
    ctx: messagesOf({ 'session-bound': '这是最近一次回复' }),
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    log() {},
    trace() {},
    postCard: async (chatId, card) => { cards.push({ chatId, card }) },
    sessions: { current: async () => undefined, ensureWorkspace: async () => undefined },
  })

  await inbound.handle(currentEvent('oc_current_1', 'om_current_1'))
  assert.equal(cards.length, 1)
  assert.equal(cards[0].card.header.title.content, '上一条消息')
  assert.match(JSON.stringify(cards[0].card), /这是最近一次回复/)
})

test('/current：开启跟随时发卡片选会话，点击后返回该会话最后回复', async () => {
  let state = makeState({
    followNoticeSwitch: true,
    chatSessions: { oc_current_2: 'session-bound' },
    lastNoticeSessionId: 'session-notice',
  })
  const cards = []
  const inbound = createInbound({
    ctx: messagesOf({ 'session-bound': '绑定会话回复', 'session-notice': '通知会话回复' }),
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    log() {},
    trace() {},
    postCard: async (chatId, card) => { cards.push({ chatId, card }) },
    sessions: { current: async () => undefined, ensureWorkspace: async () => undefined },
  })

  await inbound.handle(currentEvent('oc_current_2', 'om_current_2'))
  assert.equal(cards.length, 1)
  assert.equal(cards[0].card.header.title.content, '想看哪一条最后回复？')
  const values = cards[0].card.elements
    .filter((element) => element.tag === 'action')
    .map((element) => element.actions[0].value)
  assert.deepEqual(values.map((value) => value.s), ['session-bound', 'session-notice'])

  await inbound.handleCardAction({
    action: { value: { k: 'lastmsg', c: 'oc_current_2', s: 'session-notice' } },
    operator: { open_id: 'ou_user_1' },
  })
  assert.equal(cards.length, 2)
  assert.match(JSON.stringify(cards[1].card), /通知会话回复/)
})

test('/current：冷启动时从会话历史返回最后一条 DSH 回复', async () => {
  let state = makeState({ followNoticeSwitch: false, chatSessions: { oc_current_3: 'session-cold' } })
  const cards = []
  const ctx = {
    get: (name) => (name === 'sessionController' ? {
      events: async () => ({
        cursor: 8,
        hasMore: false,
        records: [{ type: 'event', event: { type: 'assistant/message', seq: 8, data: { message: { content: '冷启动的回复' } } } }],
      }),
    } : undefined),
  }
  const inbound = createInbound({
    ctx,
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    log() {},
    trace() {},
    postCard: async (chatId, card) => { cards.push({ chatId, card }) },
    sessions: { current: async () => undefined, ensureWorkspace: async () => undefined },
  })

  await inbound.handle(currentEvent('oc_current_3', 'om_current_3'))
  assert.equal(cards.length, 1)
  assert.match(JSON.stringify(cards[0].card), /冷启动的回复/)
})

test('/current：新会话明确提示还没有 DSH 回复', async () => {
  let state = makeState({ followNoticeSwitch: false, chatSessions: { oc_current_4: 'session-new' } })
  const cards = []
  const ctx = messagesOf({})
  const inbound = createInbound({
    ctx: {
      get: (name) => (name === 'sessions'
        ? { get: () => ({ deriveMessages: () => [{ role: 'user', content: '你好' }] }) }
        : ctx.get(name)),
    },
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    log() {},
    trace() {},
    postCard: async (chatId, card) => { cards.push({ chatId, card }) },
    sessions: { current: async () => undefined, ensureWorkspace: async () => undefined },
  })

  await inbound.handle(currentEvent('oc_current_4', 'om_current_4'))
  assert.equal(cards.length, 1)
  assert.match(JSON.stringify(cards[0].card), /新会话，还没有 DSH 回复/)
})

test('/current：正文用 Card 2.0 markdown 渲染，保留标题与列表格式', async () => {
  let state = makeState({ followNoticeSwitch: false, chatSessions: { oc_page: 'session-page' } })
  const cards = []
  const text = '## 当前情况\n已修复。\n\n## 做了哪些\n- 第一项\n- 第二项'
  const inbound = createInbound({
    ctx: messagesOf({ 'session-page': text }),
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    log() {},
    trace() {},
    postCard: async (chatId, card) => { cards.push({ chatId, card }) },
    sessions: { current: async () => undefined, ensureWorkspace: async () => undefined },
  })

  await inbound.handle(currentEvent('oc_page', 'om_page'))
  assert.equal(cards.length, 1)
  assert.equal(cards[0].card.schema, '2.0')
  assert.equal(cards[0].card.header.title.content, '上一条消息')
  const all = JSON.stringify(cards[0].card.body.elements)
  assert.ok(cards[0].card.body.elements.some((element) => element.tag === 'markdown'))
  assert.match(all, /## 当前情况/)
  assert.match(all, /- 第一项/)
  assert.match(all, /当前会话的最后一条 DSH 回复/)
})

test('/current：正文超长时自动分页，标题带页码，不截断不丢失', async () => {
  let state = makeState({ followNoticeSwitch: false, chatSessions: { oc_long: 'session-long' } })
  const cards = []
  const longText = Array.from({ length: 120 }, (_, i) => `第${i + 1}行：${'内容'.repeat(30)}`).join('\n')
  const inbound = createInbound({
    ctx: messagesOf({ 'session-long': longText }),
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    log() {},
    trace() {},
    postCard: async (chatId, card) => { cards.push({ chatId, card }) },
    sessions: { current: async () => undefined, ensureWorkspace: async () => undefined },
  })

  await inbound.handle(currentEvent('oc_long', 'om_long'))
  assert.ok(cards.length >= 2, `期望多页，实际 ${cards.length} 页`)
  assert.match(cards[0].card.header.title.content, /^上一条消息（1\/\d+）$/)
  assert.match(cards[cards.length - 1].card.header.title.content, new RegExp(`^上一条消息（${cards.length}/\\d+）$`))
  const all = JSON.stringify(cards.map((c) => c.card.body.elements))
  assert.match(all, /第120行/)
  assert.doesNotMatch(all, /已截断/)
})

test('/current：思考过程被过滤，只展示用户可见正文', async () => {
  let state = makeState({ followNoticeSwitch: false, chatSessions: { oc_reason: 'session-reason' } })
  const cards = []
  const inbound = createInbound({
    ctx: {
      get: (name) => (name === 'sessions' ? {
        get: () => ({
          deriveMessages: () => [{ role: 'assistant', content: [
            { type: 'reasoning', text: '这里是内部思考，不能出现' },
            { type: 'text', text: '这是给用户看的正文' },
          ] }],
        }),
      } : undefined),
    },
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    log() {},
    trace() {},
    postCard: async (chatId, card) => { cards.push({ chatId, card }) },
    sessions: { current: async () => undefined, ensureWorkspace: async () => undefined },
  })

  await inbound.handle(currentEvent('oc_reason', 'om_reason'))
  assert.equal(cards.length, 1)
  assert.match(JSON.stringify(cards[0].card), /这是给用户看的正文/)
  assert.doesNotMatch(JSON.stringify(cards[0].card), /这里是内部思考，不能出现/)
})

function authEvent(openId, messageId = 'om_auth_1') {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: openId } },
    message: {
      message_id: messageId,
      chat_id: 'oc_auth_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: '帮我做点事' }),
    },
  }
}

test('owner 与白名单脱节时，owner 的消息仍进入 DSH 而不是被静默丢弃', async () => {
  // 先验证统一鉴权判断本体（收敛后并入本用例，覆盖不减）。
  const judge = { ownerOpenId: 'ou_owner', allowedOpenIds: ['ou_other'] }
  assert.equal(isAllowedUser(judge, 'ou_owner'), true)
  assert.equal(isAllowedUser(judge, 'ou_other'), true)
  assert.equal(isAllowedUser(judge, 'ou_stranger'), false)
  assert.equal(isAllowedUser(judge, ''), false)
  assert.equal(isAllowedUser({ ownerOpenId: '', allowedOpenIds: [] }, 'ou_first'), false)

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes('tenant_access_token')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-token' }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }

  // owner 是扫码人，但白名单还停留在上一次的人——脱节场景。
  let state = makeState({
    ownerOpenId: 'ou_owner',
    allowedOpenIds: ['ou_old_owner'],
    chatSessions: { oc_auth_1: 'session-bound' },
  })
  const promptCalls = []
  const traces = []
  const ctx = {
    get(name) {
      if (name === 'sessionController') {
        return {
          create: async () => { throw new Error('不应新建会话') },
          prompt: async (request) => { promptCalls.push(request) },
        }
      }
      return undefined
    },
  }
  const inbound = createInbound({
    ctx,
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    replyText: async () => {},
    log() {},
    trace: (name, data) => { traces.push({ name, data }) },
    sessions: { current: async () => undefined, ensureWorkspace: async () => undefined },
  })

  try {
    await inbound.handle(authEvent('ou_owner'))
    assert.equal(promptCalls.length, 1, 'owner 的消息应送达 DSH')
    assert.equal(promptCalls[0].sessionId, 'session-bound')
    assert.ok(!traces.some((entry) => entry.name === 'inbound-denied'), 'owner 不应被记为拒绝')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('非白名单陌生人被明确拒绝并收到提示，而不是静默丢弃', async () => {
  const originalFetch = globalThis.fetch
  const sentTexts = []
  globalThis.fetch = async (url, options) => {
    const target = String(url)
    if (target.includes('tenant_access_token')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-token' }), { status: 200 })
    }
    if (target.includes('/im/v1/messages') && options?.body) {
      try {
        const body = JSON.parse(options.body)
        if (body.msg_type === 'text' && typeof body.content === 'string') {
          const content = JSON.parse(body.content)
          if (content.text) sentTexts.push(content.text)
        }
      } catch {}
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }

  let state = makeState({ ownerOpenId: 'ou_owner', allowedOpenIds: ['ou_owner'], chatSessions: {} })
  const promptCalls = []
  const traces = []
  const ctx = {
    get(name) {
      if (name === 'sessionController') {
        return {
          create: async () => ({ sessionId: 'session_fresh' }),
          prompt: async (request) => { promptCalls.push(request) },
        }
      }
      return undefined
    },
  }
  const inbound = createInbound({
    ctx,
    readState: async () => state,
    writeState: async (next) => { state = { ...state, ...next }; return state },
    log() {},
    trace: (name, data) => { traces.push({ name, data }) },
    sessions: { current: async () => undefined, ensureWorkspace: async () => undefined },
  })

  try {
    await inbound.handle(authEvent('ou_stranger', 'om_auth_stranger'))
    assert.equal(promptCalls.length, 0, '陌生人消息不应进入 DSH')
    assert.ok(traces.some((entry) => entry.name === 'inbound-denied'), '应记录拒绝')
    assert.ok(sentTexts.some((text) => text.includes('没有权限')), '应明确告知没有权限')
  } finally {
    globalThis.fetch = originalFetch
  }
})
