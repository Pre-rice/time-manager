/**
 * 移动端的运行时配置。
 *
 * ⚠️ **业务时区只允许在 `src/data/time.ts` 一处做换算**（`ARCHITECTURE.md` 数据节）。
 * 全应用通过那里的 `tz` 单例走「UTC ↔ 业务日期」，任何地方都不许自己拼日期。
 * 实现来自 `@tm/shared/time`，与 web / server 是**同一份代码** ——
 * 这正是「换算逻辑写一遍」的落点（旧项目在 4 个地方各解析一次截止时间）。
 */

/**
 * 业务时区。
 *
 * 目前恒为 `Asia/Shanghai`。**没有做成环境变量**，理由：
 *   - `EXPO_PUBLIC_*` 变量是**构建期**注入的，改它要重新打包，运行时改不了；
 *   - 而健康检查接口（`/api/v1/health`）会返回服务端的业务时区，
 *     真正的「权威值」在服务端（见 `docs/契约基线.md` §2.2）。
 * 所以这里的值是**默认值/离线兜底**，拿到服务端响应后以服务端为准。
 * 服务端给的值与这里不同时，界面必须跟着服务端走 —— 见 `src/data/session.tsx`。
 */
export const DEFAULT_TZID = 'Asia/Shanghai'

/**
 * 是否使用假数据（见 `src/dev/fixtures.ts`）。
 *
 * **默认 `true`**：P1 期间服务端接口由 B 线并行实现，移动端先把界面与数据层搭出来。
 * 接上真接口后把这里改成 `false`（或读一个 `EXPO_PUBLIC_USE_FIXTURES`），
 * 然后**删掉 `src/dev/fixtures.ts`**。
 *
 * 界面**不需要**知道这件事：数据层会把来源标成 `fixture`，顶部显示「示例数据」。
 */
export const USE_FIXTURES = true

/** 日程块每小时高度档位（B3：手机固定一档，但保留可调） */
export type HourHeightPreference = 'compact' | 'standard' | 'loose'
export const DEFAULT_HOUR_HEIGHT_PREFERENCE: HourHeightPreference = 'standard'
