/**
 * 「同步中」必须是**会结束的状态** —— 等一次同步真的跑完。
 *
 * ## 为什么必须有它（2026-09-18）
 *
 * `POST /sync/fudan` 的语义是「**已接受**」，不是「已完成」：真实抓取在服务端后台跑
 * （30–60 秒）。移动端原来是「触发 → **查一次**状态 → 结束」，那一次正好看到
 * `running: true`，之后没有任何人再查，于是界面一直停在「同步中」。
 *
 * 这不只是难看：**抓取失败会被这句话盖住**，而 `SyncBar` 正是文档里说的
 * 「连续失败一周而无人察觉」的唯一防线。
 *
 * 这与 web 上修掉的是**同一个 bug**，规格见 `docs/代码地图.md` §三 第 6 条
 * （两端必须一致的八条语义）。这里的常量与节奏与 web 逐字一致：
 * 前 30 次每 2 秒、之后每 10 秒，且不设放弃上限。
 *
 * ⚠️ 这个文件**刻意不 import 任何 RN / API 模块**（读状态那一下由调用方注入），
 * 于是它能在 node 测试环境里直接单测，与 `task-status.ts` 同一路数。
 */

/** 前 30 次每 2 秒问一次（抓取通常几秒到几十秒），与 web 的 `SYNC_POLL_FAST_MS` 一致 */
export const SYNC_POLL_FAST_MS = 2_000
/** 第 31 次起降到每 10 秒，与 web 的 `SYNC_POLL_SLOW_MS` 一致 */
export const SYNC_POLL_SLOW_MS = 10_000
export const SYNC_POLL_FAST_ATTEMPTS = 30

/** 第 `attempt` 次（从 0 数）该等多久 */
export function syncPollDelayMs(attempt: number): number {
  return attempt < SYNC_POLL_FAST_ATTEMPTS ? SYNC_POLL_FAST_MS : SYNC_POLL_SLOW_MS
}

const defaultWait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 反复读同步状态，直到服务端说**不在跑了**为止。
 *
 * ⚠️ **不设放弃上限**：服务端说还在跑，界面就该如实显示还在跑；真正的卡死由服务端的
 * 租约回收负责（`JobsService.reapExpired`），这里自作主张停下反而会让界面骗人。
 *
 * @param readRunning 读一次「服务端说还在跑吗」
 * @param wait 注入点（测试里换成不真的等）
 */
export async function waitForSyncFinish(
  readRunning: () => Promise<boolean>,
  wait: (ms: number) => Promise<void> = defaultWait,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    // **先等再问**（与 web 一致）：触发刚返回时，服务端可能还没把 running 写上去
    await wait(syncPollDelayMs(attempt))
    if (!(await readRunning())) return
  }
}
