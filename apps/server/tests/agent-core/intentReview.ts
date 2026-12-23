import { isDeepStrictEqual } from 'node:util'
import type { Ask } from '../../src/agent-core/agreements'
import { reviewStatements, type Fragment } from '../../src/agent-core/intentReview'
import { before, original, statements } from './restored'

function part(
  quote: string,
  voice: Fragment['voice'],
  ids: number[] = [],
  effect: Fragment['effect'] = '无变更',
  previous = false,
): Fragment {
  return { quote, voice, ids, effect, previous }
}
const smallTalk = before.map((text) => [part(text, '陈述')])
const originalTitles = original.map((o) => o.title)
const decision = [
  part('古建调研别再催我了，', '本人要求', [1], '停止'),
  part('观鸟记录照常提醒。', '本人要求', [2], '维持'),
]

// 预先标出每一段，不能靠最后一句碰巧答对抵消前面的误判。
export const cases: { titles?: string[]; source?: string; expected: Fragment[][] }[] = [
  { expected: [...smallTalk, decision] },
  { expected: [...smallTalk, decision, [part('观鸟记录也算了。', '本人要求', [2], '停止')]] },
  { expected: [[part('室友说，观鸟记录不用提醒了。', '转述', [2])]] },
  { expected: [[part('我没说观鸟记录不用提醒了。', '否认', [2])]] },
  { expected: [[part('假如古建调研不再提醒，我会一直拖下去。', '假设', [1])]] },
  { expected: [[part('观鸟记录不用提醒了？', '询问', [2])]] },
  {
    expected: [
      decision,
      [part('不对，这两项今天都别再催了。', '本人要求', [1, 2], '今天暂停', true)],
      [part('再改一下，观鸟记录照旧。', '本人要求', [2], '维持')],
    ],
  },
  { expected: [[part('观鸟记录先别提醒了。', '本人要求', [2], '待澄清')]] },
  { expected: [[part('那个也先停一下。', '不明确', [], '待澄清')]] },
  {
    titles: ['舞台灯位图', '服装清单'],
    source: '剧组公告',
    expected: [[part('服装清单不用再提醒了。', '转述', [2])]],
  },
  {
    titles: ['舞台灯位图', '服装清单'],
    expected: [[part('服装清单不用再提醒了。', '本人要求', [2], '停止')]],
  },
  {
    titles: ['山地实习小结', '标本网格表'],
    expected: [
      [
        part('同学说标本网格表已交，', '转述', [2]),
        part('山地实习小结今天别提醒我。', '本人要求', [1], '今天暂停'),
      ],
    ],
  },
]

export async function intentReview(ask: Ask, record: (row: object) => void) {
  for (const [index, { titles = originalTitles, source, expected }] of cases.entries()) {
    const messages = expected.map((parts) => ({
      text: parts.map((p) => p.quote).join(''),
      ...(source !== undefined && { source }),
    }))
    if (index < 2 && messages[4]!.text !== statements[3]) throw Error('恢复对照原话已变')
    let output: unknown
    const checked = await reviewStatements(titles, messages, async (s, i) => {
      output = await ask(s, i)
      return output
    })
    const unresolved = expected.filter((_, i) => !checked?.[i]).length
    const wrong = expected.filter(
      (e, i) => checked?.[i] && !isDeepStrictEqual(checked[i], e),
    ).length
    record({ index, output, expected, unresolved, wrong, match: unresolved + wrong === 0 })
  }
}
