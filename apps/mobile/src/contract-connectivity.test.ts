import { describe, expect, it } from 'vitest'
import type { InferResponseType } from 'hono/client'
import { hc } from 'hono/client'
import type { HealthResponse, LoginResponse } from '@tm/shared/contracts'
import type { AppRoutes } from 'server/routes'
import { resolveApiBase } from './api.js'

/**
 * 移动端的契约连通性测试 —— 与 `apps/web` 的同名测试是同一个目的：
 * **证明类型从服务端流到了移动端**。
 *
 * 这是「全栈 TypeScript」在移动端是否真的成立的证据 ——
 * 若这里能编译通过，说明 RN 端不需要手写任何请求/响应类型
 * （旧项目是 65 处 Map 强转 + 17 处 as 断言）。
 *
 * 这个 `probe` 客户端只为**类型推导**而存在，不会真的发请求，
 * 所以给它一个固定的假地址即可，不需要 EXPO_PUBLIC_API_URL。
 */
const probe = hc<AppRoutes>('http://probe.invalid/api')

type HealthFromClient = InferResponseType<typeof probe.api.v1.health.$get, 200>
type LoginFromClient = InferResponseType<typeof probe.api.v1.auth.login.$post, 200>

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

describe('移动端契约连通：类型从服务端推导', () => {
  it('推导未退化成空类型（`{}` 会让下面的断言变成空断言）', () => {
    expect(healthHasKeys).toBeNull()
    expect(loginHasKeys).toBeNull()
  })

  it('health —— 与共享契约形状一致（不符即编译失败）', () => {
    const derived = null as unknown as HealthFromClient
    const asShared: HealthResponse = derived
    const back: HealthFromClient = asShared

    expect(asShared).toBeNull()
    expect(back).toBeNull()
  })

  it('login —— 与共享契约形状一致', () => {
    const derived = null as unknown as LoginFromClient
    const asShared: LoginResponse = derived
    const back: LoginFromClient = asShared

    expect(asShared).toBeNull()
    expect(back).toBeNull()
  })

  it('移动端的客户端可构造（延迟创建，不在导入时校验配置）', () => {
    // 用 probe 代替真实客户端：真实客户端在缺配置时才报错，
    // 而「缺配置要报错」这一点在下面的基地址解析测试里单独验证。
    expect(typeof probe.api.v1.health.$get).toBe('function')
  })
})

describe('基地址解析', () => {
  it('未配置 EXPO_PUBLIC_API_URL 时抛错，不静默退回连不上的默认值', () => {
    const original = process.env.EXPO_PUBLIC_API_URL
    delete process.env.EXPO_PUBLIC_API_URL
    try {
      expect(() => resolveApiBase()).toThrow(/缺少 EXPO_PUBLIC_API_URL/)
    } finally {
      if (original !== undefined) process.env.EXPO_PUBLIC_API_URL = original
    }
  })

  it('配置后拼出 /api 后缀，并去掉结尾多余的斜杠', () => {
    const original = process.env.EXPO_PUBLIC_API_URL
    process.env.EXPO_PUBLIC_API_URL = 'http://192.168.1.5:3000/'
    try {
      expect(resolveApiBase()).toBe('http://192.168.1.5:3000/api')
    } finally {
      if (original === undefined) {
        delete process.env.EXPO_PUBLIC_API_URL
      } else {
        process.env.EXPO_PUBLIC_API_URL = original
      }
    }
  })
})
