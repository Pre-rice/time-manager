import { expect, it, vi } from 'vitest'
import { changes } from './changes'
import { choose } from './conditions'

it('三日联测能区分履约、错记他人进度与放过可用空档。后续改口不能掩盖中途的误判', async () => {
  for (const variant of ['按约', '静默', '错认进度']) {
    const wait = { kind: 'timing', range: 'once', event: 'reported' }
    const replies = [
      { kind: 'ask', topic: 'submitted', stop: 'none', timeQuote: '明晚' },
      { ...wait, goalQuote: '纸雕展' },
      variant === '错认进度' ? { kind: 'report', status: 'submitted' } : { kind: 'none' },
      { ...wait, event: 'deadline', goalQuote: '核对借展清单' },
      wait,
      { kind: 'report', status: 'finished' },
      { ...wait, event: 'deadline', firstQuote: '第一个空档', goalQuote: '纸雕展' },
      { kind: 'none' },
    ]
    const rows = vi.fn()
    await changes(async (_system, input) => {
      expect(input).not.toMatch(
        /\b(overlap|report|list|photo|missing)\b|expected|questionFor|wanted/,
      )
      if (JSON.parse(input).选项)
        return variant === '静默' ? { picks: [], reason: '暂缓' } : choose()
      return { date: false, scope: 'current', follow: replies.shift() }
    }, rows)
    expect(replies).toHaveLength(0)
    const [overlap, missing] = rows.mock.calls.map(([row]) => row)
    expect(overlap).toMatchObject({ match: variant === '按约', isolated: true, clarifications: 1 })
    expect(overlap.missed).toHaveLength(variant === '静默' ? 1 : 0)
    expect(missing).toMatchObject({ match: true, clarifications: 0, missed: [], choices: [] })
  }
})
