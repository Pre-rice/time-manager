import { describe, expect, it } from 'vitest'
import { assess, type Calendar } from '../../src/agent-core/availability'
import { at, examples, period, week } from './week'

describe('多件事共同使用时间', () => {
  it('两段来自同一件事也不能共占周四，区间重叠不能增加容量', () => {
    const facts = week()
    facts.windows.push(period(4), period(4, 19, 20))
    facts.matters[0]!.remaining!.push(...facts.matters.pop()!.remaining!)
    const now = at(1, 9)
    expect(assess(facts, now).plan).toMatchObject({ latestStart: at(1, 19, 30) })
    expect(assess(facts, at(1, 19, 30)).plan.kind).toBe('feasible')
    expect(assess(facts, at(1, 19, 31)).plan.kind).toBe('infeasible')
  })

  it('不同截止时间下不能把更早要交的事放到截止之后', () => {
    const facts = week()
    facts.matters[0]!.due = at(1, 20, 40)
    const plan = assess(facts, at(1, 10)).plan
    expect(plan).toMatchObject({
      latestStart: at(1, 19, 10),
      example: [
        { matterId: 'report', end: at(1, 20, 40) },
        { matterId: 'talk', end: at(4, 21) },
      ],
    })
  })

  it('被占用的已排时段不能抵扣。过去的时段要核实进度', () => {
    const facts = examples().两件事都已安排
    expect(assess(facts, at(1, 9)).reserved).toEqual(['r', 't'])
    facts.bookings.push(period(4, 20, 21))
    const view = assess(facts, at(2, 9))
    expect(view.unverified).toEqual(['r'])
    expect(view.reserved).toEqual([])
    expect(view.unplaceable.map((block) => block.id)).toEqual(['t'])
    expect(facts.matters[0]!.done).toBe(false)
  })

  it('未知用时和计算超限有各自的证据', () => {
    const facts = examples().用时未知
    facts.matters[0]!.remaining = Array.from({ length: 13 }, (_, i) => ({
      id: String(i),
      minutes: 1,
    }))
    expect(assess(facts, at(1, 9))).toMatchObject({ unknown: ['talk'], plan: { kind: 'limited' } })
  })

  it('用独立的逐分钟穷举核对全部 64 种空闲组合和不同用时、截止', () => {
    // 六分钟的小日历，直接枚举每项工作的所有起点，不借用试排算法。
    for (let mask = 0; mask < 64; mask++) {
      const windows = Array.from({ length: 6 }, (_, start) => ({ start, end: start + 1 })).filter(
        (w) => mask & (1 << w.start),
      )
      for (const a of [1, 2, 3])
        for (const b of [1, 2, 3])
          for (const due of [2, 4, 6]) {
            const facts: Calendar = {
              windows,
              bookings: [],
              matters: [a, b].map((minutes, i) => ({
                id: String(i),
                title: String(i),
                done: false,
                due: i ? 6 : due,
                remaining: [{ id: String(i), minutes }],
              })),
            }
            let latest = -1
            for (let x = 0; x + a <= due; x++)
              for (let y = 0; y + b <= 6; y++) {
                if (x + a > y && y + b > x) continue
                const occupied = (((1 << a) - 1) << x) | (((1 << b) - 1) << y)
                if ((occupied & mask) === occupied) latest = Math.max(latest, Math.min(x, y))
              }
            const { plan, unplaceable } = assess(facts, 0)
            const alone = [a, b].map((length, i) => {
              const slots = Array.from({ length: 6 }, (_, start) => start)
              return slots.filter(
                (start) =>
                  start + length <= (i ? 6 : due) &&
                  windows.filter((w) => w.start >= start && w.end <= start + length).length ===
                    length,
              )
            })
            expect(unplaceable.map((job) => job.id)).toEqual(
              alone.flatMap((starts, i) => (starts.length ? [] : [String(i)])),
            )
            if (unplaceable.length) {
              expect(latest).toBe(-1)
              expect(plan.kind === 'feasible' ? plan.latestStart : plan.kind).toBe(
                alone.flat().at(-1) ?? 'empty',
              )
            } else {
              expect(plan.kind === 'feasible' ? plan.latestStart : plan.kind).toBe(
                latest < 0 ? 'infeasible' : latest,
              )
            }
          }
    }
  })
})
