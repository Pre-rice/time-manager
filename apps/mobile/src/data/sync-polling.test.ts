import { describe, expect, it } from 'vitest'
import {
  SYNC_POLL_FAST_MS,
  SYNC_POLL_SLOW_MS,
  syncPollDelayMs,
  waitForSyncFinish,
} from './sync-polling.js'

/**
 * 「同步中」必须是**会结束的状态**。
 *
 * 这一条错起来没有任何报错：界面永远停在「同步中」，而**抓取失败被这句话盖住**
 * （web 上就是这个 bug，2026-09-18 修过一次；移动端同日对齐）。
 */
describe('等同步跑完', () => {
  it('服务端说还在跑就一直问，说到不跑了就停', async () => {
    const waits: number[] = []
    let calls = 0

    await waitForSyncFinish(
      async () => {
        calls += 1
        return calls < 3
      },
      async (ms) => {
        waits.push(ms)
      },
    )

    expect(calls).toBe(3)
    expect(waits).toEqual([SYNC_POLL_FAST_MS, SYNC_POLL_FAST_MS, SYNC_POLL_FAST_MS])
  })

  it('第一次就说不跑了 → 只问一次，不多查', async () => {
    let calls = 0
    await waitForSyncFinish(
      async () => {
        calls += 1
        return false
      },
      async () => {},
    )
    expect(calls).toBe(1)
  })

  it('先等再问（触发刚返回时服务端可能还没写上 running）', async () => {
    const order: string[] = []
    await waitForSyncFinish(
      async () => {
        order.push('问')
        return false
      },
      async () => {
        order.push('等')
      },
    )
    expect(order).toEqual(['等', '问'])
  })

  it('前 30 次 2 秒，第 31 次起降到 10 秒（与 web 逐字一致）', () => {
    expect(syncPollDelayMs(0)).toBe(SYNC_POLL_FAST_MS)
    expect(syncPollDelayMs(29)).toBe(SYNC_POLL_FAST_MS)
    expect(syncPollDelayMs(30)).toBe(SYNC_POLL_SLOW_MS)
    expect(syncPollDelayMs(999)).toBe(SYNC_POLL_SLOW_MS)
  })

  it('没有放弃上限：一直说在跑就一直问（卡死交给服务端租约回收管）', async () => {
    let calls = 0
    const stop = new Error('够了')

    await expect(
      waitForSyncFinish(
        async () => {
          calls += 1
          if (calls >= 50) throw stop
          return true
        },
        async () => {},
      ),
    ).rejects.toBe(stop)

    expect(calls).toBe(50)
  })
})
