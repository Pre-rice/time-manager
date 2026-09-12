import { Hono } from 'hono'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth.js'
import { currentUserId, handleServiceError, ok } from './_shared.js'
import type { AppVariables } from '../types.js'

/**
 * P1 **只定形状、不实现**的两个端点：AI 提取（P3）与待确认区（P3）。
 *
 * ## 为什么给它们 200 + 占位内容，而不是 501
 *
 * 与 `auth.ts` 里同样的理由（P0 已实测踩到）：Hono RPC 只在端点**确实返回过**
 * 某状态码时才推导该状态码的形状。若这里只返回 501，客户端
 * `InferResponseType<..., 200>` 推导不出任何东西，C/D 线就没法写确认界面 ——
 * 而 P1 的验收标准里明确要求「AI 提取确认界面（可先用假数据）」。
 *
 * ## 占位内容的设计
 *
 * `items` **是空数组**，不是编出来的假提取结果。
 * 空数组在这里是**真话**：现在确实没有任何待确认条目，因为提取还没接入。
 * 编几条假日程出来才是「假装成功」—— 铁律禁止。
 *
 * 客户端拿到的是「接口通了、现在有 0 条」，这与
 * 「接口没实现」在界面上应该是两种不同的显示，所以 `notImplemented: true`
 * 必须显式带上，让界面能说清楚。
 */
const pendingItemSchema = z.object({
  id: z.uuid(),
  itemType: z.enum(['event', 'task']),
  /** AI 提取出的原始结构，等用户确认后才写入 events / tasks */
  payload: z.unknown(),
  rawText: z.string().nullable(),
  status: z.enum(['pending', 'confirmed', 'rejected']),
  createdAt: z.iso.datetime(),
})
export type PendingItem = z.infer<typeof pendingItemSchema>

const aiExtractResponseSchema = z.object({
  items: z.array(pendingItemSchema),
  /** ⚠️ 恒为 `true` 直到 P3 —— 界面据此显示「尚未接入」而不是「没有可提取项」 */
  notImplemented: z.boolean(),
})
export type AiExtractResponse = z.infer<typeof aiExtractResponseSchema>

const pendingItemsResponseSchema = z.object({
  items: z.array(pendingItemSchema),
  /** ⚠️ 恒为 `true` 直到 P3 */
  notImplemented: z.boolean(),
  cachedAt: z.iso.datetime(),
})
export type PendingItemsResponse = z.infer<typeof pendingItemsResponseSchema>

const NOT_IMPLEMENTED_MESSAGE =
  'AI 提取尚未接入（P3 实现）。这个响应是形状占位：items 为空是真的，' +
  '因为现在没有任何待确认条目。'

export const p3StubRoutes = new Hono<{ Variables: AppVariables }>()
  .post('/ai/extract', requireAuth, (c) => {
    try {
      // 显式取一次当前用户：这个端点必须挂 requireAuth，将来实现时也要用，
      // 现在就把它接上，免得 P3 时忘掉（那会变成「谁的都能读」）
      currentUserId(c)
      return ok(
        c,
        aiExtractResponseSchema.parse({
          items: [],
          notImplemented: true,
        }),
      )
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })

  .get('/pending-items', requireAuth, (c) => {
    try {
      currentUserId(c)
      return ok(
        c,
        pendingItemsResponseSchema.parse({
          items: [],
          notImplemented: true,
          cachedAt: new Date().toISOString(),
        }),
      )
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })

/** 供测试引用：这两个端点对外承诺的「未接入」文案 */
export const P3_STUB_MESSAGE = NOT_IMPLEMENTED_MESSAGE
