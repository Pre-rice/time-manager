import { describe, expect, it } from 'vitest'
import type { InferResponseType } from 'hono/client'
import type { HealthResponse, LoginResponse, ApiError } from '@tm/shared/contracts'
import { api } from './api.js'

/**
 * 契约连通性测试 —— P0 验收项之一。
 *
 * 它验证的是**编译期**的性质：客户端从服务端路由推导出的类型，
 * 与 `packages/shared/contracts` 里那份共享契约**形状一致**。
 * 若服务端改了字段名或形状，这里的赋值会**编译失败**，
 * 而不是等到运行时才发现（那正是旧项目 65 处 Map 强转的代价）。
 *
 * 所以 `pnpm -r typecheck` 才是这项验收的真正执行者；
 * 本文件里的 expect 只是让 vitest 有一个可运行的载体。
 *
 * ⚠️ 一个实现时踩到的点：`InferResponseType<..., 200>` 只能在服务端
 * **确实返回过 200** 时才推导得出。P0 阶段 login 一开始只返回 501，
 * 于是 200 的形状不存在，推导结果为空。已在服务端补上 200 响应。
 */

/** 从**客户端实例**推导 health 端点的 200 响应体（Hono 官方推荐方式） */
type HealthFromClient = InferResponseType<typeof api.api.v1.health.$get, 200>

/** 从客户端实例推导 login 端点的 200 响应体 */
type LoginFromClient = InferResponseType<typeof api.api.v1.auth.login.$post, 200>

/**
 * ⚠️ **反向断言：推导出来的类型必须"有内容"** —— 这一条不能删。
 *
 * ## 为什么必须有它（实测踩到，代价很大）
 *
 * 下面那些 `const asShared: LoginResponse = derived` 形式的断言，
 * 在**推导退化成 `{}` 时照样通过** —— 因为 `{}` 与 `{}` 互相赋值是合法的。
 * 于是这些测试可能长期在**做空断言**而无人察觉。
 *
 * 实测确实如此：服务端 `handleServiceError` 的返回类型写成裸 `Response` 时，
 * `/events`、`/tasks`、`/auth/me`、`/auth/logout` 等**几乎所有端点**的推导
 * 都退化成 `{}`，而这两个契约测试一直是绿的。修好返回类型之后它们才真正生效。
 *
 * 所以加一条**只有推导正常时才成立**的断言：推导结果必须有键。
 * `{}` 的 `keyof` 是 `never`，于是这一行会编译失败并直指问题。
 */
type MustHaveKeys<T> = keyof T extends never ? never : T
const healthHasKeys: MustHaveKeys<HealthFromClient> = null as unknown as HealthFromClient
const loginHasKeys: MustHaveKeys<LoginFromClient> = null as unknown as LoginFromClient

describe('契约连通：客户端从服务端推导的类型与共享契约一致', () => {
  it('推导未退化成空类型（`{}` 会让下面的断言变成空断言）', () => {
    expect(healthHasKeys).toBeNull()
    expect(loginHasKeys).toBeNull()
  })

  it('health —— 两边形状双向可赋值（任一形状不符即编译失败）', () => {
    const derived = null as unknown as HealthFromClient
    const asShared: HealthResponse = derived
    const backToDerived: HealthFromClient = asShared

    expect(asShared).toBeNull()
    expect(backToDerived).toBeNull()
  })

  it('login —— 同上', () => {
    const derived = null as unknown as LoginFromClient
    const asShared: LoginResponse = derived
    const backToDerived: LoginFromClient = asShared

    expect(asShared).toBeNull()
    expect(backToDerived).toBeNull()
  })

  it('端点路径由服务端推导：写错路径即编译失败', () => {
    // 下面取的属性若路径不存在，TypeScript 会直接报错。
    // 这里只取引用，不实际发请求。
    const endpoint = api.api.v1.health.$get
    expect(typeof endpoint).toBe('function')
  })

  it('错误响应形状在共享契约里定义，服务端与客户端共用同一个', () => {
    const err: ApiError = {
      error: { code: 'not_found', message: '接口不存在' },
    }
    expect(err.error.code).toBe('not_found')
  })
})
