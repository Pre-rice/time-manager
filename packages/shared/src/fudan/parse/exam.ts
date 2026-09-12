import { FudanParseError, FudanValidationError } from '../errors.js'
import { wallClockToUtc } from '../time.js'
import type { FudanExam } from '../types.js'
import { assertNotLogonPage } from './logon.js'

/**
 * 考试安排页（`exam-arrange`）的 HTML 解析器 —— **纯函数**。
 *
 * ⚠️ **本文件的 HTML 结构与列名尚未经真实样本确认。**
 * 现在依据的是 `__fixtures__/exam-arrange.html`（**占位结构**，不是真实响应）
 * 与旧项目 Python 代码里解析过的字段（`title` / `date` / `time_range` /
 * `location` / `seat` / `teacher`）。真实样本取法见
 * `docs/数据一致性与任务可靠性设计.md` §2.5 末表。
 *
 * 失败语义（铁律）：
 *   - 拿回登录页 → `FudanAuthError`（由 `assertNotLogonPage` 抛）
 *   - 找不到表格 / 表头列名不符 → `FudanParseError`，**带上实际表头**
 *   - 某一行的时间区间解析不出来 → `FudanParseError`，**带上该行原文**
 *   - **绝不**硬编码考试时间。旧项目在 `fudan_service.py:1226-1231` 解析失败时
 *     硬编码成 `08:00–10:00`，于是「解析不出来」变成「凭空造出一场 08:30 的考试」
 */

/** 表头列名 → 内部字段。列名对不上时报错并列出实际表头，便于核对真实样本 */
const COLUMN_ALIASES = {
  title: ['考试名称', '考试科目', '课程名称', '科目'],
  date: ['考试日期', '日期'],
  time: ['考试时间', '时间'],
  location: ['考试地点', '考场', '地点'],
  seat: ['座位号', '座位'],
  teachers: ['监考教师', '主考教师', '监考', '教师'],
} as const

type ColumnKey = keyof typeof COLUMN_ALIASES

/**
 * 解析考试安排页 HTML。
 *
 * @param html 页面原文
 * @throws {FudanAuthError} 页面是登录跳转页
 * @throws {FudanParseError} 表格结构或表头不符、某行字段缺失
 * @throws {FudanValidationError} 时间区间不合理（结束早于开始）
 */
export function parseExamArrange(html: string): FudanExam[] {
  assertNotLogonPage(html, 'exam-arrange')

  if (html.trim().length === 0) {
    throw new FudanParseError('exam-arrange 响应体为空，无法解析', {
      expected: '包含考试安排表格的 HTML',
      actual: html,
      source: 'fudan_exam',
    })
  }

  const table = extractFirstTable(html)
  if (table === null) {
    throw new FudanParseError(
      'exam-arrange 页面里找不到 <table>。' +
        '可能是页面改版、也可能是这次真的没有考试安排 —— 两者必须区分：' +
        '如果是「没有考试」，页面上会有一句明确的提示文案，而不是连表格都没有。',
      {
        expected: '含考试安排的 <table>',
        actual: html.slice(0, 4_000),
        source: 'fudan_exam',
      },
    )
  }

  const headerCells = extractHeaderCells(table)
  if (headerCells.length === 0) {
    throw new FudanParseError('exam-arrange 的表格里没有表头（<th> 或首行 <td>）', {
      expected: '表头行',
      actual: table.slice(0, 4_000),
      source: 'fudan_exam',
    })
  }

  const columnIndex = mapColumns(headerCells, table)

  const rows = extractBodyRows(table)
  if (rows.length === 0) {
    // 有表格、有表头、但没有数据行 —— 这是「确实没有考试安排」的合法状态
    return []
  }

  return rows.map((row, index) => parseExamRow(row, index, columnIndex))
}

/** 取出第一个 `<table>…</table>` 原文 */
function extractFirstTable(html: string): string | null {
  const match = /<table\b[^>]*>([\s\S]*?)<\/table>/i.exec(html)
  return match === null ? null : match[0]
}

/** 取表头单元格文本 */
function extractHeaderCells(table: string): string[] {
  const headMatch = /<thead\b[^>]*>([\s\S]*?)<\/thead>/i.exec(table)
  const headHtml = headMatch?.[1]

  if (headHtml !== undefined) {
    const cells = extractCells(headHtml, 'th')
    if (cells.length > 0) return cells
  }

  // 没有 <thead> 时退回「第一个 <tr>」
  const firstRow = /<tr\b[^>]*>([\s\S]*?)<\/tr>/i.exec(table)?.[1]
  if (firstRow === undefined) return []
  return extractCells(firstRow, 'th').length > 0
    ? extractCells(firstRow, 'th')
    : extractCells(firstRow, 'td')
}

/** 一个数据行：拆好的单元格 + 原始行 HTML（出错时给人看） */
interface BodyRow {
  cells: string[]
  html: string
}

/** 取数据行（跳过表头行） */
function extractBodyRows(table: string): BodyRow[] {
  const bodyMatch = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i.exec(table)
  const scope = bodyMatch?.[1] ?? table

  const rows: BodyRow[] = []
  const rowPattern = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi
  let match: RegExpExecArray | null
  while ((match = rowPattern.exec(scope)) !== null) {
    const rowHtml = match[1]
    if (rowHtml === undefined) continue
    // 表头行（全是 <th>）没有 <td>，自然被跳过
    const cells = extractCells(rowHtml, 'td')
    if (cells.length > 0) rows.push({ cells, html: rowHtml })
  }
  return rows
}

function extractCells(html: string, tag: 'th' | 'td'): string[] {
  const cells: string[] = []
  const pattern = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(html)) !== null) {
    if (match[1] !== undefined) cells.push(stripTags(match[1]))
  }
  return cells
}

/** 去掉标签、解码常见实体、压缩空白 */
function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 表头列名 → 列下标。
 *
 * 对不上就抛错，**并把实际表头列出来** —— 这是「教务改版了、请给我新样本」
 * 与「我猜错了列名」这两种情况的区分依据。
 */
function mapColumns(headerCells: string[], table: string): Record<ColumnKey, number> {
  const normalized = headerCells.map((cell) => cell.replace(/\s+/g, ''))

  const result = {} as Record<ColumnKey, number>
  const missing: string[] = []

  for (const [key, aliases] of Object.entries(COLUMN_ALIASES) as [
    ColumnKey,
    readonly string[],
  ][]) {
    const index = normalized.findIndex((cell) => aliases.some((alias) => cell.includes(alias)))
    if (index === -1) {
      missing.push(`${key}（接受列名：${aliases.join(' / ')}）`)
      continue
    }
    result[key] = index
  }

  // 只有 title / date / time 是排日程必需的；location / seat / teachers 缺了可以留空，
  // 但**仍然报错** —— 因为缺列通常意味着页面改版，而改版必须被看见。
  if (missing.length > 0) {
    throw new FudanParseError(
      `exam-arrange 表格缺少必需的列：${missing.join('；')}。` +
        `实际的表头是：${headerCells.map((c) => JSON.stringify(c)).join('、') || '（无）'}。` +
        `这说明页面结构与预期不同 —— 需要新的真实样本，不靠猜列名继续解析。`,
      {
        expected: Object.values(COLUMN_ALIASES).map((aliases) => aliases[0]).join(' / '),
        actual: table.slice(0, 4_000),
        source: 'fudan_exam',
      },
    )
  }

  return result
}

/** 解析一行考试 */
function parseExamRow(row: BodyRow, index: number, columns: Record<ColumnKey, number>): FudanExam {
  const { cells, html: rowHtml } = row
  const path = `exam-arrange 表格第 ${index + 1} 个数据行`

  const cellAt = (key: ColumnKey): string => {
    const columnIndex = columns[key]
    const value = cells[columnIndex]
    if (value === undefined || value.trim().length === 0) {
      throw new FudanParseError(`${path} 的「${COLUMN_ALIASES[key][0]}」列是空的`, {
        expected: '非空',
        actual: stripTags(rowHtml),
        source: 'fudan_exam',
      })
    }
    return value.trim()
  }

  const title = cellAt('title')
  const dateRaw = cellAt('date')
  const timeRangeRaw = cellAt('time')

  const date = parseExamDate(dateRaw, path, rowHtml)
  const { startWallClock, endWallClock } = parseExamTimeRange(timeRangeRaw, path, rowHtml)

  const startAt = wallClockToUtc(date, startWallClock, `${path} 的开始时刻`)
  const endAt = wallClockToUtc(date, endWallClock, `${path} 的结束时刻`)
  const durationMin = Math.round((endAt.getTime() - startAt.getTime()) / 60_000)

  if (durationMin <= 0) {
    // 跨零点的考试（如「23:30-01:00」）会落到这里。不替它加一天 —— 先问清楚。
    throw new FudanValidationError(
      `${path} 的考试时长算出来是 ${durationMin} 分钟（开始 ${startWallClock}、结束 ${endWallClock}）。` +
        `如果这是一场跨零点的考试，需要显式规则（现在没有），不能猜。`,
      {
        expected: '结束时刻晚于开始时刻',
        actual: `${dateRaw} ${timeRangeRaw}`,
        itemRef: title,
        source: 'fudan_exam',
      },
    )
  }

  return {
    title,
    startAt,
    durationMin,
    location: optionalCell(cells, columns.location),
    seat: optionalCell(cells, columns.seat),
    teachers: splitTeachers(optionalCell(cells, columns.teachers)),
    dateRaw,
    timeRangeRaw,
  }
}

function optionalCell(cells: string[], index: number): string | null {
  const value = cells[index]
  if (value === undefined) return null
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
}

/** 教师列可能用 `/`、`、`、`,`、空格分隔 */
function splitTeachers(value: string | null): string[] {
  if (value === null) return []
  return value
    .split(/[/、,，\s]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
}

/**
 * 解析考试日期。只接受 `YYYY-MM-DD`。
 *
 * 其他写法（`2026年6月15日`、`06/15`）一律抛错 —— 它们说明实际格式与预期不同，
 * 顺手兼容一下只会掩盖「我没看到真实样本」这件事。
 */
export function parseExamDate(value: string, path: string, actual: string): string {
  const trimmed = value.trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new FudanParseError(
      `${path} 的考试日期写法无法识别：${JSON.stringify(trimmed)}。期望 \`YYYY-MM-DD\`。`,
      { expected: 'YYYY-MM-DD', actual, source: 'fudan_exam' },
    )
  }
  return trimmed
}

/**
 * 解析考试时间区间，如 `08:30-10:30`。
 *
 * ⚠️ **解析不出来就抛错，绝不硬编码默认时刻。**
 * 旧项目正是硬编码了 `08:00–10:00`（`fudan_service.py:1226-1231`），
 * 于是解析失败变成了「凭空造出一场考试」。
 *
 * 接受的分隔符：`-`、`~`、`–`（半角/全角减号）、`至`。
 */
export function parseExamTimeRange(
  value: string,
  path: string,
  actual: string,
): { startWallClock: string; endWallClock: string } {
  const trimmed = value.trim()
  const match = /^(\d{1,2}:\d{2})\s*(?:[-~–—]|至|到)\s*(\d{1,2}:\d{2})$/.exec(trimmed)
  if (match === null) {
    throw new FudanParseError(
      `${path} 的考试时间区间写法无法识别：${JSON.stringify(trimmed)}。` +
        `期望 \`HH:MM-HH:MM\`（如 \`08:30-10:30\`）。` +
        `**这里绝不能兜底一个默认时刻** —— 那会造出一场时间错误的考试。`,
      { expected: 'HH:MM-HH:MM', actual, source: 'fudan_exam' },
    )
  }

  const startWallClock = normalizeWallClock(match[1], path, actual)
  const endWallClock = normalizeWallClock(match[2], path, actual)
  return { startWallClock, endWallClock }
}

/** `8:30` → `08:30`，并校验范围 */
function normalizeWallClock(value: string | undefined, path: string, actual: string): string {
  if (value === undefined) {
    throw new FudanParseError(`${path} 的时刻解析出现内部错误`, {
      expected: 'HH:MM',
      actual,
      source: 'fudan_exam',
    })
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec(value)
  if (match === null) {
    throw new FudanParseError(`${path} 的时刻无法识别：${JSON.stringify(value)}`, {
      expected: 'HH:MM',
      actual,
      source: 'fudan_exam',
    })
  }
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) {
    throw new FudanValidationError(`${path} 的时刻超出范围：${value}`, {
      expected: '00:00 – 23:59',
      actual,
      source: 'fudan_exam',
    })
  }
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}
