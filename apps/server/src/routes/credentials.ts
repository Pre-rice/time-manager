import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import {
  credentialStatusResponseSchema,
  aiCredentialStatusResponseSchema,
  putAiCredentialRequestSchema,
  deleteCredentialResponseSchema,
  putFudanCredentialRequestSchema,
  type CredentialStatusResponse,
  type DeleteCredentialResponse,
} from '@tm/shared/contracts'
import { requireAuth } from '../middleware/auth.js'
import { CredentialsService } from '../services/credentials.js'
import { checkValidation, currentUserId, handleServiceError, ok } from './_shared.js'
import type { AppVariables } from '../types.js'

/**
 * 凭据路由 —— 复旦教务凭据的写入 / 状态 / 删除。
 *
 * ## 三个端点，**没有一个是「读凭据」**
 *
 * | 方法 | 路径 | 干什么 |
 * |---|---|---|
 * | `PUT` | `/credentials/fudan` | 写入或覆盖（upsert） |
 * | `GET` | `/credentials/fudan` | 只回答「配了没有、什么时候更新的」 |
 * | `DELETE` | `/credentials/fudan` | 删掉 |
 *
 * `GET` 返回的是**状态**而不是值：`kind` / `configured` / `updatedAt` 三个字段，
 * 连学号都不返回。理由写在 `contracts` 那组契约的注释里 ——
 * 「回显凭据的任何一个字段」会让「只进不出」退化成「除了密码都出」，
 * 而那种边界迟早会被越过。
 *
 * DELETE 返回 `{ ok: true }`（`deleteCredentialResponseSchema`），
 * 就是任务表里定的那个形状。**刻意不返回一份「删除后的状态」**：那是
 * 客户端自己再 GET 一次就能拿到的东西，而 DELETE 的响应越简单，
 * 越没有机会把不该出的东西塞进去。
 *
 * ## 三条实测出来的「不许改」的写法（照 `auth.ts` 抄）
 *
 * 1. `ok(c, body)` 必须显式传 200 —— 见 `_shared.ts` 的 `ok()` 注释。
 * 2. `zValidator` 的成功回调传 `checkValidation` **本身**，不包成箭头函数。
 * 3. `ok(...)` 直接 `return`，不要先存变量再返回。
 *
 * 这三条都是为了 Hono RPC 的推导链 —— 破了它们服务端照样跑得过、
 * 客户端却只能拿到 `{}`，而症状是静默的。
 *
 * ## 密码绝不出现在任何地方
 *
 * handler 里**不打印 body**、不把 body 塞进错误信息。校验失败时
 * `checkValidation` 回的是 zod 的 issue 列表（含字段路径与「不能为空」这类
 * 规则描述，但**不含字段值**），也符合这条纪律。
 */
export const credentialsRoutes = new Hono<{ Variables: AppVariables }>()
  .put(
    '/credentials/ai',
    requireAuth,
    zValidator('json', putAiCredentialRequestSchema, checkValidation),
    async (c) => {
      try {
        const credential = await new CredentialsService(c.get('deps')).putAi(
          currentUserId(c),
          c.req.valid('json'),
        )
        return ok(c, aiCredentialStatusResponseSchema.parse({ credential }))
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )
  .get('/credentials/ai', requireAuth, async (c) => {
    try {
      const credential = await new CredentialsService(c.get('deps')).statusAi(currentUserId(c))
      return ok(c, aiCredentialStatusResponseSchema.parse({ credential }))
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })
  .delete('/credentials/ai', requireAuth, async (c) => {
    try {
      await new CredentialsService(c.get('deps')).deleteAi(currentUserId(c))
      return ok(c, deleteCredentialResponseSchema.parse({ ok: true }))
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })
  // ── 写入（首次配置与改密码是同一个动作）────────────────────────────────
  .put(
    '/credentials/fudan',
    requireAuth,
    zValidator('json', putFudanCredentialRequestSchema, checkValidation),
    async (c) => {
      try {
        // 直接取校验后的对象并把**整个对象**交给 service。
        // 刻意不在这里 `const { username, password } = body` 再拼一个新对象：
        // 那样每加一个字段都要改两处，且拼出来的中间变量更容易被顺手打进日志。
        const body = c.req.valid('json')
        const service = new CredentialsService(c.get('deps'))
        const status = await service.putFudan(currentUserId(c), body)

        const response: CredentialStatusResponse = credentialStatusResponseSchema.parse({
          credential: status,
        })
        return ok(c, response)
      } catch (cause) {
        return handleServiceError(c, cause)
      }
    },
  )

  // ── 状态（**没有值**）───────────────────────────────────────────────────
  .get('/credentials/fudan', requireAuth, async (c) => {
    try {
      const service = new CredentialsService(c.get('deps'))
      const status = await service.statusFudan(currentUserId(c))

      const response: CredentialStatusResponse = credentialStatusResponseSchema.parse({
        credential: status,
      })
      return ok(c, response)
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })

  // ── 删除 ────────────────────────────────────────────────────────────────
  .delete('/credentials/fudan', requireAuth, async (c) => {
    try {
      const service = new CredentialsService(c.get('deps'))
      await service.deleteFudan(currentUserId(c))

      const response: DeleteCredentialResponse = deleteCredentialResponseSchema.parse({
        ok: true as const,
      })
      return ok(c, response)
    } catch (cause) {
      return handleServiceError(c, cause)
    }
  })
