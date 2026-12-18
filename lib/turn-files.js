/**
 * 按轮次从 session/event 折叠「本轮改了 / 交付了哪些文件」。
 *
 * DSH 已经把这些信息写进会话日志，本模块只做读取与折叠，不另存副本、
 * 不猜测：拿不到事件就输出空段落。数据来源三类：
 *   - 成功的 write / edit / 变更型 str_replace_editor 调用（produced）；
 *   - deliverables/presented 事件里显式声明的文件（presented）；
 *   - workspace/changes 事件只带 turn，但事件 seq 可在 Host 的
 *     ctx.workspaceChanges.summary(sessionId, seq) 查到带增删行的文件清单，
 *     这是「修改的文件」的权威来源；查不到时回退到上面两类。
 *
 *   注意：服务必须每轮惰性从 ctx.get 取，不能在插件 apply 时取一次缓存，
 *   否则冷启动时 workspace-changes 尚未激活会导致权威摘要永久落空。
 *
 * 逻辑对齐 DSH 官方 dsh-client-ui-deliverables 的 mutationPath /
 * mutationResultPath，保证与 Web 端「本轮文件」口径一致。
 */

import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'

const MAX_FILES = 20

/**
 * 符号链接解析后的路径；不存在的路径通过最近的已存在祖先拼接还原。
 * 对齐 DSH dsh-workspace-changes/src/paths.ts 的 canonicalPath。
 */
function canonicalPath(path) {
  const missing = []
  let head = path
  for (;;) {
    try {
      return join(realpathSync(head), ...missing)
    } catch {
      const parent = dirname(head)
      if (parent === head || dirname(parent) === parent) return path
      missing.unshift(basename(head))
      head = parent
    }
  }
}

/**
 * 系统临时根目录集合（原文 + 符号链接解析形式），与 DSH 的
 * temporaryRoots(['/tmp', tmpdir()]) 一致。缓存一次，避免每个文件都 realpath。
 */
let cachedTemporaryRoots = null
function temporaryRoots() {
  if (cachedTemporaryRoots) return cachedTemporaryRoots
  const roots = new Set()
  for (const root of ['/tmp', tmpdir()]) {
    roots.add(root)
    roots.add(canonicalPath(root))
  }
  cachedTemporaryRoots = [...roots]
  return cachedTemporaryRoots
}

function isInside(root, path) {
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 是否位于系统临时目录（模型草稿），这类文件永不进入变更摘要。
 * 对齐 DSH dsh-workspace-changes/src/paths.ts 的 isTemporaryPath。
 * 只判断绝对路径：相对路径无法判定，遵循「拿不到不猜测」原则保留。
 * @param {string} path 绝对路径
 * @param {string[]} roots 临时根目录，默认取系统临时目录
 * @returns {boolean}
 */
export function isTemporaryPath(path, roots = temporaryRoots()) {
  if (!isAbsolutePath(path)) return false
  const canonical = canonicalPath(path)
  return roots.some((root) => isInside(root, canonical))
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pathValue(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : ''
}

function isAbsolutePath(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

function validEditArgs(args) {
  return typeof args.old_string === 'string'
    && args.old_string.length > 0
    && typeof args.new_string === 'string'
    && args.old_string !== args.new_string
    && (args.replace_all === undefined || typeof args.replace_all === 'boolean')
}

function editorMutationPath(args) {
  const path = pathValue(args.path)
  if (!path) return ''
  switch (args.command) {
    case 'create':
      return typeof args.file_text === 'string' ? path : ''
    case 'str_replace':
      return typeof args.old_str === 'string'
        && args.old_str.length > 0
        && (args.new_str === undefined || typeof args.new_str === 'string')
        ? path
        : ''
    case 'insert':
      return typeof args.insert_line === 'number'
        && Number.isInteger(args.insert_line)
        && args.insert_line >= 0
        && typeof args.new_str === 'string'
        ? path
        : ''
    default:
      return ''
  }
}

/**
 * 从一次 tool/call 提取被修改的文件路径；非变更类工具返回空串。
 * @param {string} name 工具名
 * @param {string} argsRaw 模型产出的 JSON 参数字符串
 * @returns {string} 文件路径或空串
 */
export function mutationPath(name, argsRaw) {
  if (typeof argsRaw !== 'string') return ''
  let args
  try {
    args = JSON.parse(argsRaw)
  } catch {
    return ''
  }
  if (!isRecord(args)) return ''
  switch (name) {
    case 'write':
      return typeof args.content === 'string' ? pathValue(args.file_path) : ''
    case 'edit':
      return validEditArgs(args) ? pathValue(args.file_path) : ''
    case 'str_replace_editor':
      return editorMutationPath(args)
    default:
      return ''
  }
}

/**
 * 成功 mutation 的最终路径：优先用结果 meta 里记录的绝对路径，
 * 否则回退到调用参数里的路径（旧版本兼容）。
 * @param {string} argumentPath 调用参数中的路径
 * @param {unknown} meta tool/result 的 meta
 * @returns {string} 最终路径或空串
 */
export function mutationResultPath(argumentPath, meta) {
  if (!isRecord(meta) || !Object.hasOwn(meta, 'path')) return argumentPath || ''
  if (typeof meta.path === 'string' && isAbsolutePath(meta.path)) return meta.path
  return isAbsolutePath(argumentPath) ? argumentPath : ''
}

/**
 * 创建一个按轮次累积文件事实的收集器。
 * 收集器折叠 tool/call + tool/result 得到 produced 路径，收集
 * deliverables/presented 得到 presented 路径；workspace/changes 的 seq
 * 可由 onEvent 事件写入，也可由 noteChangesSeq 从 session.log 倒查写入，
 * 供 turn/end 向 Host 查询带增删行的权威摘要。
 * @returns {{onEvent:Function, noteChangesSeq:Function, summary:Function}}
 */
export function createTurnFiles() {
  /** callId → 调用参数里的路径（空串表示非变更工具） */
  const calls = new Map()
  /** path → { path, argumentPath? }，保持首次出现顺序并去重 */
  const produced = new Map()
  /** path → description，保持首次出现顺序并去重 */
  const presented = new Map()
  /** 本轮最后一条 workspace/changes 事件的 seq（Host 按它提供带增删行的摘要） */
  let changesSeq = 0

  function addProduced(path, argumentPath) {
    if (!path || produced.has(path)) return
    produced.set(path, argumentPath && argumentPath !== path ? { path, argumentPath } : { path })
  }

  function addPresented(file) {
    const path = pathValue(file && file.path)
    if (!path || presented.has(path)) return
    presented.set(path, typeof file.description === 'string' ? file.description : '')
  }

  return {
    /**
     * 直接写入 workspace/changes 的 seq。workspace/changes 是 session 的
     * log-only 事件，只在 session 自己的 emitCtx 作用域派发，插件全局的
     * ctx.on('session/event') 收不到；turn/end 时由调用方从 session.log
     * 倒查到 seq 后注入这里。
     */
    noteChangesSeq(seq) {
      if (Number.isSafeInteger(seq) && seq > 0) changesSeq = seq
    },
    onEvent(event) {
      if (!event || typeof event.type !== 'string' || !isRecord(event.data)) return
      const data = event.data
      if (event.type === 'tool/call') {
        const callId = data.callId == null ? '' : String(data.callId)
        if (!callId || typeof data.name !== 'string') return
        calls.set(callId, mutationPath(data.name, data.arguments))
        return
      }
      if (event.type === 'tool/result') {
        if (data.message && data.message.isError === true) return
        const callId = data.message && data.message.source && data.message.source.callId != null
          ? String(data.message.source.callId)
          : ''
        if (!callId || !calls.has(callId)) return
        const argumentPath = calls.get(callId)
        calls.delete(callId)
        addProduced(mutationResultPath(argumentPath, data.meta), argumentPath)
        return
      }
      if (event.type === 'deliverables/presented') {
        if (!Array.isArray(data.files)) return
        for (const file of data.files) addPresented(file)
        return
      }
      if (event.type === 'workspace/changes') {
        const seq = event.seq
        if (Number.isSafeInteger(seq) && seq > 0) changesSeq = seq
      }
    },
    summary() {
      return {
        produced: [...produced.values()],
        presented: [...presented].map(([path, description]) => ({ path, description })),
        changesSeq,
      }
    },
  }
}

/**
 * 从 Host 的 workspaceChanges 服务取本轮带增删行的权威文件摘要。
 *
 * workspace/changes 事件本身只带 turn；真正的明细（path/display/added/deleted）
 * 由 Host 按事件 seq 保存。插件与 Web 端一样经 ctx.workspaceChanges.summary 读取，
 * 而不是走需要认证的 HTTP 路由。任何一步拿不到都返回 null，由调用方回退到
 * tool/call+result 折叠出的路径，绝不猜测行数。
 *
 * @param {unknown} workspaceChanges ctx.workspaceChanges 服务
 * @param {string} sessionId 会话 id
 * @param {number} changesSeq workspace/changes 事件的 seq
 * @returns {{files:Array, total:number, added:number, deleted:number}|null}
 */
export function resolveChanges(workspaceChanges, sessionId, changesSeq) {
  if (!workspaceChanges || typeof workspaceChanges.summary !== 'function') return null
  if (!Number.isSafeInteger(changesSeq) || changesSeq <= 0) return null
  try {
    const raw = workspaceChanges.summary(sessionId, changesSeq)
    if (!raw || !Array.isArray(raw.files)) return null
    const files = []
    for (const file of raw.files) {
      if (!file || typeof file !== 'object') continue
      const display = typeof file.display === 'string' && file.display ? file.display : ''
      const path = typeof file.path === 'string' && file.path ? file.path : ''
      const label = display || path
      if (!label) continue
      files.push({
        path: label,
        added: Number.isSafeInteger(file.added) ? file.added : 0,
        deleted: Number.isSafeInteger(file.deleted) ? file.deleted : 0,
        binary: file.binary === true,
        oversized: file.oversized === true,
      })
    }
    if (files.length === 0) return null
    return {
      files,
      total: Number.isSafeInteger(raw.total) ? raw.total : files.length,
      added: Number.isSafeInteger(raw.added) ? raw.added : 0,
      deleted: Number.isSafeInteger(raw.deleted) ? raw.deleted : 0,
    }
  } catch {
    return null
  }
}

/**
 * 把文件事实渲染成追加到正文末尾的段落；没有任何事实时返回空串。
 * 修改的文件优先用 Host 的 workspace/changes 摘要（带增删行），
 * 拿不到时回退到 tool/call+result 折叠出的路径（不带行数）。
 * @param {{produced:Array, presented:Array, changes?:object}} summary
 * @param {number} maxFiles 每类最多展示的文件数
 * @returns {string} markdown 段落
 */
export function filesMarkdown(summary, maxFiles = MAX_FILES) {
  if (!summary) return ''
  const presented = Array.isArray(summary.presented) ? summary.presented : []
  const changeFiles = summary.changes && Array.isArray(summary.changes.files)
    ? summary.changes.files
    : []
  const produced = Array.isArray(summary.produced) ? summary.produced : []
  const producedPaths = produced
    .map((entry) => (typeof entry === 'string' ? entry : entry && entry.path))
    .filter((path) => typeof path === 'string' && path.length > 0)
    // 与 DSH 一致：系统临时目录里的草稿文件不算本轮改动
    .filter((path) => !isTemporaryPath(path))
  // 有权威摘要就用它；否则回退到折叠出的路径，两者都没有才返回空。
  const modified = changeFiles.length > 0
    ? changeFiles
    : producedPaths.map((path) => ({ path, added: 0, deleted: 0 }))
  if (modified.length === 0 && presented.length === 0) return ''

  const lines = ['**本轮文件**']
  if (modified.length > 0) {
    lines.push('')
    const total = summary.changes && Number.isSafeInteger(summary.changes.total) && summary.changes.total > modified.length
      ? summary.changes.total
      : modified.length
    lines.push(`修改的文件（${total}）：`)
    for (const file of modified.slice(0, maxFiles)) {
      const path = typeof file === 'string' ? file : file && file.path
      if (typeof path !== 'string' || !path) continue
      let line = `- \`${path}\``
      if (file && file.binary === true) line += '（二进制）'
      else if (file && file.oversized === true) line += '（过大）'
      else if (file && (file.added > 0 || file.deleted > 0)) line += ` (+${file.added} -${file.deleted})`
      lines.push(line)
    }
    if (modified.length > maxFiles) lines.push(`- ……另有 ${modified.length - maxFiles} 个文件`)
  }
  if (presented.length > 0) {
    lines.push('')
    lines.push(`交付的文件（${presented.length}）：`)
    for (const file of presented.slice(0, maxFiles)) {
      const path = file && file.path
      if (typeof path !== 'string' || !path) continue
      lines.push(file.description ? `- \`${path}\` — ${file.description}` : `- \`${path}\``)
    }
    if (presented.length > maxFiles) lines.push(`- ……另有 ${presented.length - maxFiles} 个文件`)
  }
  // 二选一分支后可能只剩标题而无条目，兜底避免空段落
  if (lines.length <= 1) return ''
  return lines.join('\n')
}

/**
 * 把文件段落合并进通知正文；无改动时原样返回正文。
 * @param {string} markdown 通知正文
 * @param {{produced:Array, presented:Array}} summary
 * @returns {string}
 */
export function withTurnFiles(markdown, summary) {
  const section = filesMarkdown(summary)
  if (!section) return markdown || ''
  return [markdown || '', section].filter(Boolean).join('\n\n')
}
