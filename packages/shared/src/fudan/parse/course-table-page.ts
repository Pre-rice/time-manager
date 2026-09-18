import { FudanParseError } from '../errors.js'
import type { FudanSemester } from '../types.js'

/**
 * 课表页（`GET /student/for-std/course-table`）里内嵌的那几个变量。
 *
 * ⚠️ **为什么这里要解析 HTML**：这几个值只有页面里有，没有对应的 JSON 接口。
 * 但需要抠的只有四处，且它们都是**结构规整的字面量**（一段 JSON、几个 `var`），
 * 所以不引 HTML 解析库，用「定点正则 + 真正的 JSON.parse」。
 *
 * ⛔ **绝不 `eval`**：这是远端返回的文本，`eval` 等于把执行权交出去。
 * 只按字段名抠，抠不到就抛错（`FudanParseError`，附带原文片段）。
 *
 * 实测样本见 `__fixtures__/course-table-page.html`。
 */
export interface FudanCourseTablePage {
  /**
   * 全部学期。教务在页面里塞的是一段真正的 JSON 数组（转义在 JS 字符串里）。
   *
   * `weekCount` 这里恒为 `null` —— 周次表要通过 `get-data` 单独取，
   * 由 `fetch.ts` 补上（见 `types.ts` 的 `FudanSemester.weekCount`）。
   */
  semesters: FudanSemester[]
  /** 页面当前选中的学期 id（`<option selected>` 上写着） */
  currentSemesterId: string
  /** `var personId = …` —— `get-data` 的 `dataId` 参数要它 */
  personId: string
  /** `var studentIds = [ … ]` —— `getLesson` 的 `studentId` 参数要它 */
  studentIds: string[]
  /** 页面里的 `weekStartOnSunday`。**只作为证据留档**，逻辑一律以 `types.ts` 的周日起算为准 */
  weekStartOnSunday: boolean | null
}

export function parseCourseTablePage(html: string): FudanCourseTablePage {
  /*
   * 先把 HTML 注释剔掉再匹配。
   *
   * 为什么必须做：注释里也可能出现 `var semesters = JSON.parse(…)` 这样的文本
   * （实测就踩到了 —— fixture 的说明注释把正则抢走了，于是把注释当代码解析）。
   * 浏览器也不把注释当代码，所以按浏览器的做法来。
   * 报错时给人看的片段仍用原 HTML（`html`），免得把「注释里也有」这条线索删掉。
   */
  const code = html.replace(/<!--[\s\S]*?-->/g, '')

  const semesters = parseSemesters(code, html)
  const currentSemesterId = parseCurrentSemesterId(code, semesters, html)

  // 当前学期必须能在学期列表里找到 —— 找不到说明两处数据不一致，不挑一个用
  if (!semesters.some((semester) => semester.id === currentSemesterId)) {
    throw new FudanParseError(
      `课表页当前选中的学期 id（${currentSemesterId}）不在页面的学期列表里` +
        `（列表里是 ${semesters.map((s) => s.id).join('、')}）—— 两处对不上，不替它挑一个。`,
      {
        expected: `学期列表含 ${currentSemesterId}`,
        actual: semesters.map((s) => `${s.id}=${s.name}`).join('、'),
      },
    )
  }

  const personId = matchOrThrow(code, html, /\bvar\s+personId\s*=\s*['"]?(\d+)['"]?\s*;/)
  const studentIds = parseStudentIds(code, html)
  const weekStartOnSunday = parseWeekStartOnSunday(code)

  return { semesters, currentSemesterId, personId, studentIds, weekStartOnSunday }
}

/**
 * 取出 `var semesters = JSON.parse('…')` 里那段 JSON。
 *
 * 页面上它是**装在 JS 单引号字符串里的 JSON**（内部的 `"` 被写成 `\"`），
 * 所以要先按 JS 字符串字面量解一层，再 `JSON.parse`。
 */
function parseSemesters(code: string, html: string): FudanSemester[] {
  const match = /\bvar\s+semesters\s*=\s*JSON\.parse\(\s*([\s\S]*?)\s*\)\s*;/.exec(code)
  if (match === null) {
    throw new FudanParseError(
      '课表页里找不到 `var semesters = JSON.parse(…)` —— 教务改版了，' +
        '不靠猜字段名继续。',
      { expected: 'var semesters = JSON.parse(\'[…]\')', actual: snippet(html, 'semesters') },
    )
  }

  const jsonText = decodeJsStringLiteral(match[1] ?? '', 'semesters')

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (cause) {
    throw new FudanParseError('课表页里的 `semesters` 不是合法 JSON', {
      expected: 'JSON 数组',
      actual: jsonText.slice(0, 1_000),
      cause,
    })
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new FudanParseError('课表页的 `semesters` 不是非空数组', {
      expected: '至少一个学期',
      actual: jsonText.slice(0, 1_000),
    })
  }

  return parsed.map((item, index) => {
    const record = asRecord(item, `semesters[${index}]`)
    const id = requireString(record['id'], `semesters[${index}].id`)
    const name = requireString(record['name'], `semesters[${index}].name`)
    const startDate = requireString(record['startDate'], `semesters[${index}].startDate`)
    const endDate = requireString(record['endDate'], `semesters[${index}].endDate`)
    return { id, name, startDate, endDate, weekCount: null }
  })
}

/**
 * 当前学期 id。
 *
 * ⚠️ **真实页面上 `<option>` 是一个都不带 `selected` 的**（2026-09-18 实测）：
 * 服务端把三个学期全渲染出来，当前学期是页面 JS 用
 * `var semesterId = currentSemester.id;` 设进去的。
 * 只看 `<option selected>` 的写法在真实页面上**必然失败**（我用开发工具看到的
 * 「只剩一个选项、带 selected」是被 JS 改过之后的运行态）。
 *
 * 所以两条路，都不猜：
 *   1. 从 `var currentSemester = { … }` 里找 `'id':数字`，**且该 id 必须在学期列表里**
 *      （嵌套的 `calendarAssoc:{'id':1}` 会被这一条筛掉）；命中多于一个 → 报错。
 *   2. 退回 `<option selected>`。
 * 两条都不成立 → 报错，不替它挑一个。
 */
function parseCurrentSemesterId(
  code: string,
  semesters: readonly FudanSemester[],
  html: string,
): string {
  const fromObject = currentSemesterIdFromObject(code, semesters)
  if (fromObject !== null) return fromObject

  const select = /<select\b[^>]*\bid\s*=\s*["']allSemesters["'][^>]*>([\s\S]*?)<\/select>/i.exec(code)
  if (select === null) {
    throw new FudanParseError('课表页里找不到 `#allSemesters` 这个学期下拉框', {
      expected: '<select id="allSemesters">',
      actual: snippet(html, 'allSemesters'),
    })
  }

  const options = [...(select[1] ?? '').matchAll(/<option\b([^>]*)>/gi)].map((m) => m[1] ?? '')
  if (options.length === 0) {
    throw new FudanParseError('`#allSemesters` 里一个 `<option>` 都没有', {
      expected: '至少一个学期选项',
      actual: (select[1] ?? '').slice(0, 500),
    })
  }

  const selected = options.filter((attrs) => /\bselected\b/i.test(attrs))
  const picked = selected[0]
  if (picked === undefined) {
    throw new FudanParseError(
      `判断不出当前是哪个学期：\`currentSemester\` 里没有能对上学期列表的 \`'id'\`，` +
        `\`#allSemesters\` 的 ${options.length} 个选项里也没有一个标了 \`selected\` —— 不替它挑一个。`,
      {
        expected: 'currentSemester 的 id 命中学期列表，或某个 option 带 selected',
        actual: `学期列表：${semesters.map((s) => s.id).join('、')}；options：${options.join(' | ').slice(0, 400)}`,
      },
    )
  }

  const value = /\bvalue\s*=\s*["']([^"']+)["']/i.exec(picked)?.[1]
  if (value === undefined) {
    throw new FudanParseError('`#allSemesters` 选中项没有 `value`', {
      expected: '<option value="…" selected>',
      actual: picked.slice(0, 300),
    })
  }
  return value
}

/**
 * 从 `var currentSemester = { … }` 里取当前学期 id。
 *
 * 该对象是 Joda-Time 序列化出来的巨大字面量，里面**混着别的 `id`**
 * （实测有 `'calendarAssoc':{'id':1}`）。做法：收集全部候选 id，
 * **只保留出现在学期列表里的**；恰好剩一个才算数。
 */
function currentSemesterIdFromObject(
  code: string,
  semesters: readonly FudanSemester[],
): string | null {
  const marker = /\bvar\s+currentSemester\s*=/.exec(code)
  if (marker === null) return null

  const from = marker.index + marker[0].length
  const end = code.indexOf(';', from)
  const objectText = code.slice(from, end < 0 ? undefined : end)

  const candidates = [
    ...new Set([...objectText.matchAll(/['"]id['"]\s*:\s*(\d+)/g)].map((match) => match[1]!)),
  ]
  const matched = candidates.filter((id) => semesters.some((semester) => semester.id === id))

  if (matched.length > 1) {
    throw new FudanParseError(
      `\`currentSemester\` 里有 ${matched.length} 个 id 都能对上学期列表（${matched.join('、')}）—— ` +
        `无法判断哪一个是当前学期，不替它挑一个。`,
      { expected: '恰好一个 id 落在学期列表里', actual: objectText.slice(0, 600) },
    )
  }
  return matched[0] ?? null
}

/** `var studentIds = [900002];`（页面里就是一个数字数组） */
function parseStudentIds(code: string, html: string): string[] {
  const match = /\bvar\s+studentIds\s*=\s*\[([^\]]*)\]/.exec(code)
  if (match === null) {
    throw new FudanParseError('课表页里找不到 `var studentIds = […]`', {
      expected: 'var studentIds = [数字]',
      actual: snippet(html, 'studentIds'),
    })
  }
  const ids = (match[1] ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (ids.length === 0) {
    throw new FudanParseError('`studentIds` 是空的 —— 拿不到学生 id 就取不了考试数据', {
      expected: '至少一个学生 id',
      actual: match[0],
    })
  }
  return ids
}

/** `'weekStartOnSunday':true` —— 只有留档用，逻辑不依赖它 */
function parseWeekStartOnSunday(html: string): boolean | null {
  const match = /["']weekStartOnSunday["']\s*:\s*(true|false)/.exec(html)
  if (match === null) return null
  return match[1] === 'true'
}

/**
 * 把 JS 字符串字面量解一层。
 *
 * 只解**会破坏 JSON.parse 的那几种转义**：`\"` `\'` `\\` `\/`。
 * `\uXXXX` 原样留着 —— JSON 自己认得，解了反而多一份可能出错的手工逻辑。
 */
function decodeJsStringLiteral(raw: string, context: string): string {
  const text = raw.trim()
  const quote = text[0]
  if ((quote !== "'" && quote !== '"') || text[text.length - 1] !== quote) {
    throw new FudanParseError(`课表页里 \`${context}\` 不是带引号的 JS 字符串`, {
      expected: `'…' 或 "…"`,
      actual: text.slice(0, 300),
    })
  }

  const body = text.slice(1, -1)
  let out = ''
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i]
    if (char !== '\\') {
      out += char
      continue
    }
    const next = body[i + 1]
    if (next === "'" || next === '"' || next === '\\' || next === '/') {
      out += next
      i += 1
      continue
    }
    // 其它转义（\uXXXX 等）留给 JSON.parse
    out += char
  }
  return out
}

/** 抠一个正则捕获组，抠不到就抛错 */
function matchOrThrow(code: string, html: string, pattern: RegExp): string {
  const match = pattern.exec(code)
  const value = match?.[1]
  if (value === undefined) {
    throw new FudanParseError(`课表页里找不到 ${String(pattern)}`, {
      expected: String(pattern),
      actual: snippet(html, 'var'),
    })
  }
  return value
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new FudanParseError(`${context} 不是对象`, {
      expected: '对象',
      actual: JSON.stringify(value)?.slice(0, 300) ?? '（无法序列化）',
    })
  }
  return value as Record<string, unknown>
}

function requireString(value: unknown, context: string): string {
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  throw new FudanParseError(`${context} 不是非空字符串`, {
    expected: '非空字符串',
    actual: JSON.stringify(value)?.slice(0, 200) ?? '（缺字段）',
  })
}

/**
 * 取一段能给人看的原文。
 *
 * 课表页有上百 KB，把整页塞进失败条目没有意义；脚本块在页面**末尾**，
 * 所以「找不到」时给尾巴，找得到时给上下文。
 */
function snippet(html: string, needle: string): string {
  const at = html.indexOf(needle)
  if (at < 0) return html.slice(-1_200)
  return html.slice(Math.max(0, at - 300), at + 600)
}
