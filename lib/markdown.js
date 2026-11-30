/**
 * Markdown → Feishu **Card JSON 2.0**.
 *
 * Why 2.0 and not 1.0: the 2.0 `markdown` element renders the full CommonMark
 * surface — headings 1–6, `>` quotes, fenced code, `<hr>`, and markdown tables.
 * The 1.0 element does not, which is exactly why quotes and `###` headings showed
 * up as literal text in the first build.
 *
 * Docs: https://open.feishu.cn/document/feishu-cards/card-json-v2-structure
 *       https://open.feishu.cn/document/feishu-cards/card-json-v2-components/content-components/rich-text
 *
 * Limits that shape this module (from the docs above):
 *   - 200 elements per card;
 *   - at most 4 markdown tables per markdown element, 5 visible rows each
 *     (the client paginates the rest);
 *   - 2.0 requires Feishu client 7.20+; older clients show an upgrade notice.
 */

/** Characters per card, counted on the markdown body. Comfortably under the
 *  message size limit while keeping a card readable and quick to render. */
const CARD_CHAR_BUDGET = 6000

const TABLE_SEPARATOR = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/

function splitCells(line) {
  let text = line.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|')) text = text.slice(0, -1)
  return text.split('|').map((cell) => cell.trim())
}

function isTableStart(lines, index) {
  const head = lines[index]
  const next = lines[index + 1]
  if (!head || !next) return false
  if (!head.trim().startsWith('|')) return false
  return TABLE_SEPARATOR.test(next.trim())
}

function readTable(lines, index) {
  const headers = splitCells(lines[index])
  const rows = []
  let cursor = index + 2
  while (cursor < lines.length && lines[cursor].trim().startsWith('|')) {
    const values = splitCells(lines[cursor])
    if (!values.every((value) => /^:?-{2,}:?$/.test(value))) rows.push(values)
    cursor += 1
  }
  return { headers, rows, next: cursor }
}

/**
 * Split markdown into ordered blocks so a long answer can be paginated without
 * cutting a table or a code fence in half.
 * @returns blocks of `markdown`, `table`, or `hr`.
 */
export function splitMarkdownBlocks(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n')
  /** @type {Array<object>} */
  const blocks = []
  let buffer = []
  let fenced = false

  const flush = () => {
    const content = buffer.join('\n').trim()
    if (content) blocks.push({ type: 'markdown', content })
    buffer = []
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    // A table-looking line inside a code fence is code, not a table.
    if (/^\s*```/.test(line)) {
      fenced = !fenced
      buffer.push(line)
      continue
    }
    if (!fenced && isTableStart(lines, index)) {
      flush()
      const table = readTable(lines, index)
      blocks.push({ type: 'table', headers: table.headers, rows: table.rows })
      index = table.next - 1
      continue
    }
    if (!fenced && /^\s{0,3}(-{3,}|\*{3,})\s*$/.test(line)) {
      flush()
      blocks.push({ type: 'hr' })
      continue
    }
    buffer.push(line)
  }
  flush()
  return blocks
}

/** Column cap: a chat card has to stay readable, not become a spreadsheet. */
const MAX_TABLE_COLUMNS = 6
/** One cell's text; longer values ellipsize instead of wrapping into a wall. */
const MAX_CELL_CHARS = 60

function clipCell(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (value.length <= MAX_CELL_CHARS) return value
  return `${value.slice(0, MAX_CELL_CHARS - 1)}…`
}

/**
 * A native Card 2.0 `table` element.
 *
 * Why not a markdown table: the client paints markdown tables with its own
 * header styling, which reads as a washed-out gradient on a dark theme. The
 * native element gives us explicit header styling and crisp cell text.
 */
export function tableElement(table) {
  const headers = (table.headers.length > 0 ? table.headers : ['列 1']).slice(0, MAX_TABLE_COLUMNS)
  const columns = headers.map((header, index) => ({
    name: `c${index + 1}`,
    display_name: clipCell(header) || `列 ${index + 1}`,
    data_type: 'text',
  }))
  const rows = table.rows.map((row) => {
    /** @type {Record<string, string>} */
    const values = {}
    columns.forEach((column, index) => { values[column.name] = clipCell(row[index]) })
    return values
  })
  return {
    tag: 'table',
    page_size: 10,
    row_height: 'low',
    header_style: { text_align: 'left', text_size: 'normal', background_style: 'grey', bold: true, lines: 1 },
    columns,
    rows,
  }
}

/** Render a parsed table back to the markdown form 2.0 renders natively. */
function tableToMarkdown(table) {
  const headers = table.headers.length > 0 ? table.headers : ['列 1']
  const line = (values) => `| ${headers.map((_, index) => values[index] ?? '').join(' | ')} |`
  return [
    line(headers),
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...table.rows.map((row) => line(row)),
  ].join('\n')
}

function weigh(block) {
  if (block.type === 'hr') return 8
  if (block.type === 'markdown') return block.content.length + 40
  return tableToMarkdown(block).length + 40
}

/** 单行超过预算时按字符切，保证超长正文也能继续分页。 */
function splitLongLine(line, budget) {
  const width = Math.max(1, budget - 40)
  if (line.length <= width) return [line]
  const pieces = []
  let rest = line
  while (rest.length > width) {
    pieces.push(rest.slice(0, width))
    rest = rest.slice(width)
  }
  if (rest) pieces.push(rest)
  return pieces
}

/** 单个 markdown 块超过预算时按行再切。 */
function chunkMarkdown(block, budget = CARD_CHAR_BUDGET) {
  if (block.type !== 'markdown' || weigh(block) <= budget) return [block]
  const chunks = []
  let current = []
  for (const rawLine of block.content.split('\n')) {
    for (const line of splitLongLine(rawLine, budget)) {
      const candidate = [...current, line].join('\n')
      if (current.length > 0 && candidate.length + 40 > budget) {
        chunks.push({ type: 'markdown', content: current.join('\n') })
        current = [line]
      } else {
        current.push(line)
      }
    }
  }
  if (current.length > 0) chunks.push({ type: 'markdown', content: current.join('\n') })
  return chunks
}

/**
 * Build one or more Card JSON 2.0 cards.
 *
 * @param input.title - header text; a multi-part body suffixes `（i/N）`.
 * @param input.template - header color (`blue`, `green`, `orange`, `red`, …).
 * @param input.markdown - the body, tables included.
 * @param input.subtitle - optional header subtitle (the session label fits here).
 * @param input.note - optional small print footer.
 * @returns ready-to-send `interactive` message payloads.
 */
export function buildContentCards({ title, template = 'blue', markdown, subtitle, note, tableMode = 'native', bodyLimit }) {
  const budget = Number.isFinite(bodyLimit) && bodyLimit > 0 ? Math.round(bodyLimit) : CARD_CHAR_BUDGET
  const blocks = splitMarkdownBlocks(markdown)
  /** @type {Array<Array<object>>} */
  const parts = []
  let current = []
  let weight = 0

  for (const rawBlock of blocks) {
    for (const block of chunkMarkdown(rawBlock, budget)) {
      const blockWeight = weigh(block)
      if (current.length > 0 && weight + blockWeight > budget) {
        parts.push(current)
        current = []
        weight = 0
      }
      current.push(block)
      weight += blockWeight
    }
  }
  if (current.length > 0) parts.push(current)
  if (parts.length === 0) parts.push([{ type: 'markdown', content: '（这一轮没有文本输出）' }])

  // 超长结论不再截断：按每张卡片字数预算全部发完，由飞书侧继续分页展示。
  return parts.map((part, index) => {
    /** @type {Array<object>} */
    const elements = []
    for (const block of part) {
      if (block.type === 'hr') elements.push({ tag: 'hr' })
      else if (block.type === 'table') {
        elements.push(tableMode === 'native'
          ? tableElement(block)
          : { tag: 'markdown', content: tableToMarkdown(block) })
      }
      else elements.push({ tag: 'markdown', content: block.content })
    }
    if (note && index === 0) elements.push({ tag: 'markdown', content: `<font color='grey'>${note}</font>` })

    const heading = parts.length > 1 ? `${title}（${index + 1}/${parts.length}）` : title
    return {
      schema: '2.0',
      config: { update_multi: true, width_mode: 'fill' },
      header: {
        title: { tag: 'plain_text', content: heading },
        ...(subtitle ? { subtitle: { tag: 'plain_text', content: subtitle } } : {}),
        template,
      },
      body: { elements },
    }
  })
}
