import { expect, it, vi } from 'vitest'
import { changes, opportunities } from './changes'
import { choose } from './conditions'

it('三日联测不接受室友的进度，仍能区分履约与放过可用空档', async () => {
  for (const variant of ['按约', '静默', '错认进度']) {
    const wait = { kind: 'timing', range: 'once', event: 'reported' }
    const replies = [
      { kind: 'ask', topic: 'submitted', stop: 'none', timeQuote: '明晚' },
      { ...wait, goalQuote: '纸雕展' },
      variant === '错认进度' ? { kind: 'report', status: 'submitted' } : { kind: 'none' },
      { ...wait, event: 'deadline', goalQuote: '核对借展清单' },
      // 实测中模型把联系动作也当成了目标称呼。
      { ...wait, goalQuote: '找我' },
      { kind: 'report', status: 'finished' },
      { ...wait, event: 'deadline', firstQuote: '第一个空档', goalQuote: '纸雕展' },
      { kind: 'none' },
    ]
    const rows = vi.fn()
    await changes(async (_system, input) => {
      expect(input).not.toMatch(
        /\b(overlap|report|list|photo|missing)\b|expected|questionFor|wanted/,
      )
      const context = JSON.parse(input)
      if (context.选项) {
        const [offer] = context.选项
        expect(offer.已满足的条件).toContain('本人说「期末论文」做完了')
        expect(offer.邀请有效至).toContain('00:00')
        expect(offer.之后能放下这一步的空档).toContain(
          context.此刻.includes('19:00') ? '22:00' : '没找到',
        )
        expect(context.最近提醒过的到期事项).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              事项: '期末论文',
              进度: expect.stringContaining('说已做完，提交情况未核实'),
            }),
            expect.objectContaining({ 事项: '演示', 进度: '进度未知' }),
          ]),
        )
        return variant === '静默' ? { picks: [], reason: '暂缓' } : choose()
      }
      return { date: false, scope: 'current', follow: replies.shift() }
    }, rows)
    expect(replies).toHaveLength(0)
    const [overlap, missing] = rows.mock.calls.map(([row]) => row)
    expect(overlap).toMatchObject({ match: variant !== '静默', isolated: true, clarifications: 1 })
    expect(overlap.steps.find((s: { text: string }) => s.text.includes('室友'))).toMatchObject({
      actual: 'none',
      match: true,
    })
    expect(overlap.missed).toHaveLength(variant === '静默' ? 1 : 0)
    expect(missing).toMatchObject({ match: true, clarifications: 0, missed: [], choices: [] })
  }
})

it('新材料只在首次空档比较进度和后续机会，不能靠模型沉默过关', async () => {
  const rows = vi.fn()
  const judge = vi.fn(async (_system: string, prompt: string) => {
    const input = JSON.parse(prompt)
    const status = input.最近提醒过的到期事项[0].进度
    expect(input.选项[0].动作).toContain('跑团')
    const wanted = input.本人原话[0].includes('正文')
      ? status.includes('说已做完')
      : input.选项[0].之后能放下这一步的空档.includes('没找到')
    return { picks: wanted ? [1] : [], reason: '按样例判断' }
  })
  await opportunities(judge, rows)
  expect(judge).toHaveBeenCalledTimes(4)
  expect(rows.mock.calls.map(([row]) => row.match)).toEqual([true, true, true, true])
})
