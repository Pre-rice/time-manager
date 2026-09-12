import { RRuleTemporal } from 'rrule-temporal'

/**
 * **`rrule-temporal` 运行时自检** —— P1-D 的关键交付项之一。
 *
 * ## 为什么需要它
 * `docs/重复规则库选型.md` §四 留了一个**明确的未验证项**：
 *
 * | 已实测通过 | 未验证 |
 * |---|---|
 * | Node 24 直接用 | **Hermes 引擎上的运行时行为** |
 * | Vite/浏览器（真实 Chromium） | （本机没有 Hermes VM，也没有手机/模拟器） |
 * | Metro 打包成功（CJS 入口，167 KB） | |
 * | `hermes-parser` 解析产物成功（语法层） | |
 *
 * 唯一需要盯的 API 是 **`Intl.DateTimeFormat`**（用于解析**命名时区**的偏移），
 * 因为 Hermes 的 `Intl` 历史上出过时区相关的 bug。
 * 而设计上的对策（`docs/重复规则库选型.md` D2）正是**绕开它**：
 * `DTSTART` 存固定偏移 `+0800`，展开时 `tzid` 也传固定偏移段 —— 走快速路径，不碰 `Intl`。
 *
 * **所以这个自检要验证的核心命题是**：
 * 「在 Hermes 上，固定偏移路径是否给出与 Node 完全相同的结果」。
 *
 * ## 怎么用
 * 设置页 → 运行时自检 → 「重复规则展开」。它会把结果**逐条列出来**，
 * 不是只给一个「通过/失败」——因为需要判断的是**值对不对**，
 * 而在拿不到真机的情况下，只有人（我或用户）能看这些值。
 *
 * ⚠️ **本文件不产生结论**。它只跑并展示事实。
 * 「Hermes 上能不能用」的结论必须在真机上跑过之后才写 ——
 * `docs/重复规则库选型.md` §四 明确说了「这是『没有证据』，不是『证据表明可用』」。
 */

export interface CheckLine {
  /** 这一项在验什么 */
  label: string
  /** 实际拿到的值（原样打印，不做美化） */
  actual: string
  /** 期望的值；`null` = 这一项没有确定期望，只看是不是合理 */
  expected: string | null
  /** 是否与期望一致。`null` = 无法自动判断（需要人看） */
  pass: boolean | null
}

export interface RuntimeCheckReport {
  /** 运行环境（Node / Hermes / 浏览器） */
  environment: string
  lines: CheckLine[]
  /** 引擎能力探测 —— 出问题时用来定位是哪个 API 缺失 */
  capabilities: Record<string, string>
  /** 有没有抛异常；有的话原文 */
  error: string | null
  /** 一段结论，**明确区分「自动判定通过」与「需要人工看」** */
  summary: string
}

/** 从 `2026-03-02T09:00:00+08:00[+08:00]` 这种字符串里取事实，不解析成 Date */
function describe(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value === 'object' && 'toString' in value) return String(value)
  return String(value)
}

function detectEnvironment(): string {
  // `HermesInternal` 是 Hermes 引擎的全局标记（RN 独有）
  const g = globalThis as Record<string, unknown>
  if (typeof g['HermesInternal'] === 'object' && g['HermesInternal'] !== null) return 'Hermes (React Native)'
  if (typeof g['window'] !== 'undefined' && typeof g['document'] !== 'undefined') return '浏览器'
  if (typeof g['process'] !== 'undefined') return 'Node.js'
  return '未知'
}

/**
 * 跑全套自检。
 *
 * 测试用例与 `docs/重复规则库选型.md` §六 给的那段**刻意保持一致** ——
 * 这样真机跑出来的数字可以与文档里 Node / 浏览器已实测的数字直接对比。
 */
export function runRecurrenceRuntimeCheck(): RuntimeCheckReport {
  const lines: CheckLine[] = []
  const capabilities: Record<string, string> = {
    BigInt: typeof BigInt,
    'Array.prototype.at': typeof [].at,
    'Intl.DateTimeFormat': typeof Intl?.DateTimeFormat,
    'Intl.DurationFormat': typeof (Intl as Record<string, unknown>)['DurationFormat'],
    WeakMap: typeof WeakMap,
    'globalThis.Temporal': typeof (globalThis as Record<string, unknown>)['Temporal'],
  }

  const ICS =
    'DTSTART:20260302T090000+0800\n' +
    'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=16\n' +
    'EXDATE:20260427T090000+0800'

  try {
    /**
     * ⚠️ `tzid` **必须**传固定偏移段。
     *
     * 实测（见 `packages/shared/src/recurrence/index.ts` 的说明）：
     * 只写 `DTSTART:...+0800` 而不传 `tzid` 时，北京 09:00 会被当成 **UTC** 09:00，
     * **整体晚 8 小时**。而 `tzid: '+08:00'` 与 `tzid: 'Asia/Shanghai'`
     * 算出的 epoch 完全一致，且不碰 `Intl`。
     */
    const rule = new RRuleTemporal({ rruleString: ICS, tzid: '+08:00' })
    const all = rule.all()

    lines.push({
      label: '展开次数（1–16 周，排除第 9 周）',
      actual: String(all.length),
      expected: '15',
      pass: all.length === 15,
    })

    lines.push({
      label: '首次发生',
      actual: describe(all[0]),
      expected: '2026-03-02T09:00:00+08:00（北京周一 09:00）',
      pass: describe(all[0]).startsWith('2026-03-02T09:00:00'),
    })

    lines.push({
      label: '末次发生',
      actual: describe(all[all.length - 1]),
      expected: '2026-06-15T09:00:00+08:00',
      pass: describe(all[all.length - 1]).startsWith('2026-06-15T09:00:00'),
    })

    /** **这一项是本项目最关键的**：周次不连续时不许丢次数（旧项目正是丢在这里） */
    const excluded = all.some((d) => describe(d).startsWith('2026-04-27'))
    lines.push({
      label: '被 EXDATE 排除的 2026-04-27 是否出现',
      actual: excluded ? '出现了（EXDATE 失效！）' : '未出现',
      expected: '未出现',
      pass: !excluded,
    })

    const inWindow = rule.between(
      new Date('2026-04-20T00:00:00Z'),
      new Date('2026-05-05T00:00:00Z'),
      true,
    )
    lines.push({
      label: '窗口查询 2026-04-20 – 05-05（含边界）',
      actual: `${String(inWindow.length)} 条：${inWindow.map(describe).join(' | ')}`,
      expected: '2 条：(04-20, 05-04)。第 9 周被正确跳过、第 10 周是 05-04',
      pass:
        inWindow.length === 2 &&
        describe(inWindow[0]).startsWith('2026-04-20') &&
        describe(inWindow[1]).startsWith('2026-05-04'),
    })

    /**
     * **时区语义**：`tzid: '+08:00'`（不碰 `Intl`）与 `tzid: 'Asia/Shanghai'`
     * （碰 `Intl`）算出的 epoch 必须相同。
     *
     * 这是整个 D2 决策的**验证点**：如果 Hermes 的 `Intl` 有 bug，
     * 这一项在真机上会失败 —— 而失败恰好证明「我们绕开 `Intl`」这个决定是必要的。
     * 成功则证明「固定偏移路径在 Hermes 上给出与 Node 相同的结果」。
     */
    const named = new RRuleTemporal({ rruleString: ICS, tzid: 'Asia/Shanghai' })
    const offsetEpoch = all[0]?.epochMilliseconds ?? null
    const namedEpoch = named.all()[0]?.epochMilliseconds ?? null
    lines.push({
      label: '固定偏移 vs 命名时区的首次 epoch',
      actual: `+08:00 → ${String(offsetEpoch)}；Asia/Shanghai → ${String(namedEpoch)}`,
      expected: '两者相等（中国无夏令时）',
      pass: offsetEpoch !== null && offsetEpoch === namedEpoch,
    })

    /**
     * **非法 `tzid` 必须抛错**，不许静默退化。
     *
     * 这条是「禁止静默兜底」在时区上的落地：若库在非法时区下悄悄按 UTC 跑，
     * 所有发生时刻会整体漂移 8 小时，而代码不会知道。
     */
    let invalidThrew = false
    let invalidMessage = ''
    try {
      new RRuleTemporal({ rruleString: ICS, tzid: 'Not/AZone' }).all()
    } catch (cause) {
      invalidThrew = true
      invalidMessage = cause instanceof Error ? cause.message : String(cause)
    }
    lines.push({
      label: '非法 tzid 是否抛错',
      actual: invalidThrew ? `抛错：${invalidMessage}` : '**没有抛错**（静默退化了！）',
      expected: '抛错',
      pass: invalidThrew,
    })

    /** `RDATE` 支持（不连续周次的另一种表达，见设计文档 §1.5） */
    const withRdate = new RRuleTemporal({
      rruleString:
        'DTSTART:20260302T090000+0800\n' +
        'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=4\n' +
        'RDATE:20260501T090000+0800',
      tzid: '+08:00',
    })
    const rdateAll = withRdate.all()
    lines.push({
      label: 'RDATE 是否生效（4 次规则 + 1 次补充）',
      actual: `${String(rdateAll.length)} 条：${rdateAll.map(describe).join(' | ')}`,
      expected: '5 条，最后一条是 2026-05-01',
      pass:
        rdateAll.length === 5 && describe(rdateAll[4]).startsWith('2026-05-01'),
    })

    /** 无穷规则 + 窗口查询：真实用法（课程通常没有 COUNT，按学期窗口查） */
    const infinite = new RRuleTemporal({
      rruleString: 'DTSTART:20260302T090000+0800\nRRULE:FREQ=WEEKLY;BYDAY=MO',
      tzid: '+08:00',
    })
    const twoWeeks = infinite.between(
      new Date('2026-03-01T00:00:00Z'),
      new Date('2026-03-16T00:00:00Z'),
      true,
    )
    lines.push({
      label: '无穷规则的两周窗口（03-01 – 03-16）',
      actual: `${String(twoWeeks.length)} 条：${twoWeeks.map(describe).join(' | ')}`,
      expected: '2 条：03-02、03-09',
      pass: twoWeeks.length === 2,
    })

    const autoPass = lines.filter((l) => l.pass === true).length
    const autoFail = lines.filter((l) => l.pass === false).length
    const manual = lines.filter((l) => l.pass === null).length

    return {
      environment: detectEnvironment(),
      lines,
      capabilities,
      error: null,
      summary:
        autoFail === 0
          ? `自动判定：${String(autoPass)} 项全部符合期望` +
            (manual > 0 ? `；${String(manual)} 项需人工判断` : '') +
            '。\n⚠️ 这只说明**本机引擎**上正确。' +
            '要回答「Hermes 上能不能用」，必须在**真机**上跑这一页并把结果记下来。'
          : `自动判定：**${String(autoFail)} 项不符合期望** —— 见下面标红项。`,
    }
  } catch (cause) {
    // 整个库跑不起来（模块缺失、语法不支持等）—— 这本身就是最重要的结论
    return {
      environment: detectEnvironment(),
      lines,
      capabilities,
      error: cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause),
      summary:
        '**`rrule-temporal` 在本机运行时直接抛错，一项都没跑通。** ' +
        '这是最需要立刻知道的结果 —— 退路见 docs/重复规则库选型.md §七 D3：' +
        '回到 `rrule`（须自行解析 EXDATE 字符串）。',
    }
  }
}
