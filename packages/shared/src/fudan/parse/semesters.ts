import { FudanParseError, FudanValidationError } from '../errors.js'
import type { FudanSemester } from '../types.js'
import { assertNotLogonPage } from './logon.js'

/**
 * 课表页内嵌 `var semesters = JSON.parse('…')` 的解析器 —— **纯函数**。
 *
 * ⚠️ **本文件的写法尚未经真实样本确认。**
 * 现在依据的是 `__fixtures__/course-table.html`（**占位结构**）与旧项目的做法。
 * 真实样本取法见 `docs/数据一致性与任务可靠性设计.md` §2.5 末表。
 *
 * 为什么要从页面里抠学期日期：**它是「第几周」的唯一依据**。
 * 教务课表给的是「第 7 周周二 3-4 节」，要变成具体日期就必须知道第 1 周从哪天开始。
 * 旧项目在这里用过 `compute_semester_start()` **估算**学期起始日
 * （`fudan_service.py`，已确认是事故源头），于是所有课都可能整体错位一周。
 *
 * 失败语义（铁律）：
 *   - 找不到 `var semesters` → `FudanParseError`，**绝不估一个日期**
 *   - JSON 解析失败 → `FudanParseError`，带上原始片段
 *   - 起始日晚于结束日 / 周数为 0 → `FudanValidationError`
 */

/**
 * 取出 `var semesters = JSON.parse('…')` 里的 JSON 文本。
 *
 * 兼容两种写法：
 *   1. `var semesters = JSON.parse('…')`（fixture 里的形态）
 *   2. `var semesters = […]`（直接字面量）
 *
 * 也容忍 JSON 里的**尾随逗号**（`[{"a":1},]`）—— 见 `stripTrailingCommas` 的说明。
 */
export function extractSemestersJson(html: string): string {
  // ⚠️ 搜索必须**跳过注释**。
  //
  // 踩过的坑：课表页的 HTML 注释里也写着「关键是保留 `var semesters = JSON.parse(...)`
  // 这一段的结构」这类说明文字，不跳注释的正则会先命中注释里那句话，
  // 于是把一个 HTML 注释当成 semesters 的取值去解析，报出的错还完全对不上原因。
  const from = indexOfAssignment(html)
  if (from === -1) {
    throw new FudanParseError(
      '课表页里找不到 `var semesters = …` 这一段。' +
        '**学期起始日是「第几周」的唯一依据，绝不估算一个日期顶替。** ' +
        '若教务改了这段的写法，需要提供新的真实样本。',
      {
        expected: "`var semesters = JSON.parse('…')` 或 `var semesters = […]`",
        actual: html.slice(0, 4_000),
        source: 'fudan_course',
      },
    )
  }

  const assignment = readJsValue(html, from)
  if (assignment.length === 0) {
    throw new FudanParseError('`var semesters =` 后面没有取值', {
      expected: '数组或 JSON.parse(…)',
      actual: html.slice(0, 2_000),
      source: 'fudan_course',
    })
  }

  // 取值可能是 `JSON.parse('…')`，中间还可能带一个尾随逗号与换行：
  //   `JSON.parse(\n  '[…]',\n)`
  // 所以不要求括号内「只有一个字符串」，只要第一个字符串字面量。
  // 字符串里可能出现转义引号（`\"`），用带转义处理的模式而不是 `[^']*`。
  const jsonParseMatch = /^JSON\.parse\s*\(\s*'((?:[^'\\]|\\.)*)'/.exec(assignment)
  if (jsonParseMatch !== null) {
    const literal = jsonParseMatch[1]
    if (literal === undefined) {
      throw new FudanParseError('`JSON.parse(...)` 里的字符串字面量读取失败', {
        expected: 'JSON 字符串',
        actual: assignment.slice(0, 2_000),
        source: 'fudan_course',
      })
    }
    // JSON.parse('…') 里的内容是被转义过的 JS 字符串，需要先还原成真正的 JSON 文本
    return unescapeJsStringLiteral(literal)
  }

  if (assignment.startsWith('[') || assignment.startsWith('{')) {
    return assignment
  }

  throw new FudanParseError(
    '`var semesters = …` 的取值既不是 `JSON.parse(…)` 也不是字面量数组/对象。' +
      `实际内容：${JSON.stringify(assignment.slice(0, 500))}`,
    {
      expected: "`JSON.parse('…')` 或 `[…]`",
      actual: assignment.slice(0, 2_000),
      source: 'fudan_course',
    },
  )
}

/**
 * 找到 `var semesters =` 后**取值起点**的下标；找不到返回 `-1`。
 *
 * 跳过 HTML 注释（`<!-- … -->`）与块注释（`/* … *​/`）里的同名文本。
 */
function indexOfAssignment(html: string): number {
  const pattern = /var\s+semesters\s*=\s*/g
  let match: RegExpExecArray | null

  while ((match = pattern.exec(html)) !== null) {
    if (!isInsideComment(html, match.index)) {
      return match.index + match[0].length
    }
  }
  return -1
}

/** 判断某个下标是否落在 HTML 注释或块注释内部 */
function isInsideComment(source: string, index: number): boolean {
  const htmlCommentOpen = source.lastIndexOf('<!--', index)
  const htmlCommentClose = source.lastIndexOf('-->', index)
  if (htmlCommentOpen !== -1 && htmlCommentOpen > htmlCommentClose) return true

  const blockOpen = source.lastIndexOf('/*', index)
  const blockClose = source.lastIndexOf('*/', index)
  return blockOpen !== -1 && blockOpen > blockClose
}

/**
 * 从 `from` 开始读一段 JS 取值文本。
 *
 * 结束条件（先满足哪个算哪个）：
 *   - 遇到**顶层**分号（括号/方括号/花括号都回到零层之后）
 *   - 括号已经开过、又回到了零层（写成 `var x = […]\nvar y = …` 这种没分号的形态）
 *   - 文本结束
 *
 * 为什么要这么麻烦：fixture（也就是教务页面的真实形态）里是
 * `JSON.parse(\n  '[…]',\n)` —— 取值里有括号、有逗号、还有换行，
 * 用「取到第一个分号」或正则都会截错。字符串状态与转义必须一起跟踪，
 * 否则 `'…}'` 里的引号会让扫描错位。
 */
function readJsValue(source: string, from: number): string {
  let depth = 0
  let inString: string | null = null
  let escaped = false
  let opened = false

  for (let i = from; i < source.length; i++) {
    const char = source[i]
    if (char === undefined) break

    if (inString !== null) {
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === inString) {
        inString = null
      }
      continue
    }

    if (char === '"' || char === "'" || char === '`') {
      inString = char
      continue
    }

    if (char === '(' || char === '[' || char === '{') {
      depth += 1
      opened = true
      continue
    }

    if (char === ')' || char === ']' || char === '}') {
      depth -= 1
      if (opened && depth === 0) {
        return source.slice(from, i + 1).trim()
      }
      continue
    }

    if (char === ';' && depth === 0) {
      return source.slice(from, i).trim()
    }
  }

  return source.slice(from).trim()
}

/**
 * 还原 JS 字符串字面量里的转义。
 *
 * 页面里写的是 `JSON.parse('[{"id":"X"}]')`，其中 `\"` 之类需要还原成 `"`。
 * 只处理 JSON 里可能出现的转义，**不做 `eval`**（页面内容不可信）。
 */
function unescapeJsStringLiteral(literal: string): string {
  let result = ''
  for (let i = 0; i < literal.length; i++) {
    const char = literal[i]
    if (char !== '\\') {
      result += char
      continue
    }
    const next = literal[i + 1]
    i += 1
    switch (next) {
      case 'n':
        result += '\n'
        break
      case 'r':
        result += '\r'
        break
      case 't':
        result += '\t'
        break
      case 'b':
        result += '\b'
        break
      case 'f':
        result += '\f'
        break
      case 'u': {
        const hex = literal.slice(i + 1, i + 5)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          result += String.fromCharCode(Number.parseInt(hex, 16))
          i += 4
        } else {
          result += 'u'
        }
        break
      }
      default:
        // \" \\ \/ \' 以及未知转义：原样保留后一个字符
        result += next ?? ''
        break
    }
  }
  return result
}

/**
 * 去掉 JSON 里的尾随逗号。
 *
 * ⚠️ 这一步是**必要的**，而且我确认过它不是「顺手兼容」：
 * fixture 里的 `…"weekCount":17},]` 就是教务页面真实可能出现的形态
 * （页面是**手写 JS 字面量**，不是 `JSON.stringify` 的输出，所以允许尾随逗号）。
 * 不做这一步会直接 `JSON.parse` 失败，而失败原因是「多了一个逗号」——
 * 那属于格式噪音，不是数据问题。
 *
 * 实现是**扫描字符串状态**，不是正则替换 —— 正则会把字符串内部的 `,]` 也改掉，
 * 那是**改数据**，不是去噪音。
 */
export function stripTrailingCommas(json: string): string {
  let result = ''
  let inString = false
  let escaped = false

  for (let i = 0; i < json.length; i++) {
    const char = json[i]

    if (inString) {
      result += char
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }

    if (char === '"') {
      inString = true
      result += char
      continue
    }

    if (char === ',' || char === ']' || char === '}') {
      // 向前看：这个逗号后面（跳过空白）是不是 ] 或 }
      if (char === ',') {
        let j = i + 1
        while (j < json.length && /\s/.test(json[j] ?? '')) j++
        const next = json[j]
        if (next === ']' || next === '}') {
          // 丢掉这个逗号
          continue
        }
      }
    }

    result += char
  }

  return result
}

/**
 * 解析课表页里内嵌的学期列表。
 *
 * @param html 课表页原文
 * @throws {FudanAuthError} 页面是登录跳转页
 * @throws {FudanParseError} 找不到 `var semesters` 或 JSON 不合法
 * @throws {FudanValidationError} 学期起止日期或周数不合理
 */
export function parseSemesters(html: string): FudanSemester[] {
  assertNotLogonPage(html, '课表页')

  if (html.trim().length === 0) {
    throw new FudanParseError('课表页响应体为空，无法解析学期日期', {
      expected: '包含 `var semesters` 的 HTML',
      actual: html,
      source: 'fudan_course',
    })
  }

  const json = extractSemestersJson(html)

  let parsed: unknown
  try {
    parsed = JSON.parse(stripTrailingCommas(json)) as unknown
  } catch (cause) {
    throw new FudanParseError(
      `\`var semesters\` 的内容不是合法 JSON：${cause instanceof Error ? cause.message : String(cause)}`,
      {
        expected: '合法 JSON 数组',
        actual: json.slice(0, 4_000),
        source: 'fudan_course',
        cause,
      },
    )
  }

  if (!Array.isArray(parsed)) {
    throw new FudanParseError(
      `\`var semesters\` 解析出来不是数组，而是 ${parsed === null ? 'null' : typeof parsed}`,
      {
        expected: '数组',
        actual: json.slice(0, 4_000),
        source: 'fudan_course',
      },
    )
  }

  if (parsed.length === 0) {
    throw new FudanValidationError(
      '`var semesters` 是空数组 —— 一个学期都没有，说明页面状态不对（如未选择学期）。' +
        '这不等于「没有学期」，不能当成空数据放过去。',
      {
        expected: '至少一个学期',
        actual: json.slice(0, 2_000),
        source: 'fudan_course',
      },
    )
  }

  return parsed.map((entry, index) => parseSemester(entry, index, json))
}

function parseSemester(entry: unknown, index: number, rawJson: string): FudanSemester {
  const path = `semesters[${index}]`

  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new FudanParseError(`${path} 应当是对象`, {
      expected: '对象',
      actual: rawJson.slice(0, 2_000),
      source: 'fudan_course',
    })
  }

  const record = entry as Record<string, unknown>

  const id = requireField(record, ['id'], path, rawJson)
  const name = requireField(record, ['name', 'semesterName'], path, rawJson)
  const startDate = requireField(record, ['startDate', 'start_date', 'beginDate'], path, rawJson)
  const endDate = requireField(record, ['endDate', 'end_date', 'finishDate'], path, rawJson)

  assertIsoDate(startDate, `${path}.startDate`, rawJson)
  assertIsoDate(endDate, `${path}.endDate`, rawJson)

  if (endDate < startDate) {
    throw new FudanValidationError(
      `${path} 的结束日 ${endDate} 早于起始日 ${startDate}。` +
        `这两个日期决定「第几周」的换算，颠倒过来会让全学期的课都错位。`,
      {
        expected: 'startDate ≤ endDate',
        actual: `${startDate} – ${endDate}`,
        itemRef: name,
        source: 'fudan_course',
      },
    )
  }

  const weekCountRaw = record['weekCount'] ?? record['weeks'] ?? record['totalWeeks']
  const weekCount = weekCountRaw === undefined || weekCountRaw === null
    ? null
    : toPositiveInt(weekCountRaw, `${path}.weekCount`, rawJson, name)

  return { id, name, startDate, endDate, weekCount }
}

function requireField(
  record: Record<string, unknown>,
  keys: readonly string[],
  path: string,
  rawJson: string,
): string {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  throw new FudanParseError(
    `${path} 缺少必需字段 \`${keys.join(' 或 ')}\`。` +
      `该对象的实际键名：${Object.keys(record).join('、') || '（无）'}。`,
    {
      expected: keys.join(' 或 '),
      actual: rawJson.slice(0, 2_000),
      source: 'fudan_course',
    },
  )
}

function assertIsoDate(value: string, path: string, rawJson: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new FudanParseError(
      `${path} 不是 \`YYYY-MM-DD\` 形式：${JSON.stringify(value)}`,
      { expected: 'YYYY-MM-DD', actual: rawJson.slice(0, 2_000), source: 'fudan_course' },
    )
  }
  const [y, m, d] = value.split('-').map(Number)
  const probe = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 0))
  if (
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== (m ?? 1) - 1 ||
    probe.getUTCDate() !== d
  ) {
    throw new FudanValidationError(`${path} 是一个不存在的日期：${value}`, {
      expected: '真实存在的日期',
      actual: value,
      source: 'fudan_course',
    })
  }
}

function toPositiveInt(value: unknown, path: string, rawJson: string, itemRef: string): number {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : Number.NaN

  if (!Number.isInteger(num) || num <= 0) {
    throw new FudanValidationError(
      `${path} 不是正整数：${JSON.stringify(value)}。` +
        `总周数用来校验周次有没有越界，取不到就留 null，**不猜一个数**。`,
      {
        expected: '正整数',
        actual: rawJson.slice(0, 2_000),
        itemRef,
        source: 'fudan_course',
      },
    )
  }
  return num
}
