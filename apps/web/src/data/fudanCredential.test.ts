import { describe, expect, it } from 'vitest'
import type { CredentialStatus, CredentialStatusResponse } from '@tm/shared/contracts'
import { createQueryClient } from './queryClient.js'
import { CREDENTIAL_ERROR_ID, type QueryClient } from './queryClient/types.js'
import { MemoryStorageAdapter } from './storage.js'
import { MockApiClient, createMockApiClient } from './mock/mockApiClient.js'
import { createClock, type Clock } from '../domain/time.js'
import type { CallOptions, DataSource } from './types.js'

/**
 * 复旦凭据（录入 / 更换 / 删除）的数据层测试。
 *
 * ## 这个文件盯的是哪几件事
 *
 * 1. **只进不出**：读接口**一个凭据字段都不回显** —— 连学号都不回。
 *    假数据源也必须这样（用户要求「假数据源与真服务端同源」），
 *    所以这里直接断言返回值的**键集合**，并把整个响应序列化后搜一遍
 *    提交上去的学号与密码。
 * 2. **失败不许落成「未录入」**：那是把服务端故障说成「你没配过」，
 *    与 `SessionGate` 那条硬规则是同一件事（失败绝不渲染成「空」）。
 * 3. 保存成功后 `updatedAt` 用的是**数据源返回的那个**，不是客户端现编的时间。
 * 4. 凭据状态是**账号级**的：登出要把它丢掉，不许留给下一个人看。
 */

const clock: Clock = createClock('Asia/Shanghai')

function makeSource(): DataSource {
  return createMockApiClient(clock)
}

function makeClient(source: DataSource = makeSource()): QueryClient {
  return createQueryClient({ source, storage: new MemoryStorageAdapter(), clock })
}

/** 从快照里取凭据状态（写成判别式，避免 `?.` 让断言在「还没数据」时静默通过） */
function credentialOf(client: QueryClient): CredentialStatus {
  const state = client.getSnapshot().credential
  if (state.kind !== 'ready') throw new Error(`credential 状态不是 ready：${state.kind}`)
  return state.data
}

/** 数据层记下的凭据操作失败原因（界面就是从这里读的） */
function credentialError(client: QueryClient): string | null {
  return client.getSnapshot().writeErrors.find((e) => e.id === CREDENTIAL_ERROR_ID)?.message ?? null
}

const USERNAME = '20302010xxx'
const PASSWORD = 'jwc-password-1'

describe('假数据源：只进不出（与真服务端同源）', () => {
  it('开局是「没配过」：configured=false 且 updatedAt=null', async () => {
    const source = makeSource()
    await expect(source.fudanCredentialStatus()).resolves.toEqual({
      credential: { kind: 'fudan', configured: false, updatedAt: null },
    })
  })

  it('写入之后只回「配了没有 + 什么时候更新的」，**一个凭据字段都不回显**', async () => {
    const source = makeSource()
    await source.putFudanCredential({ username: USERNAME, password: PASSWORD })

    const response = await source.fudanCredentialStatus()
    const status = response.credential

    expect(status.configured).toBe(true)
    expect(status.updatedAt).not.toBeNull()
    // ① 键集合是死的：多一个字段（比如 username）这条就红
    expect(Object.keys(status).sort()).toEqual(['configured', 'kind', 'updatedAt'])
    // ② 整个响应序列化之后也搜不到提交上去的那两个值 —— 「只进不出」不是靠自觉
    const serialized = JSON.stringify(response)
    expect(serialized).not.toContain(USERNAME)
    expect(serialized).not.toContain(PASSWORD)
  })

  it('写入是**覆盖**而不是插入第二条：两次 PUT 之后仍是「配了」，updatedAt 前进', async () => {
    const source = makeSource()
    const first = await source.putFudanCredential({ username: USERNAME, password: PASSWORD })
    const second = await source.putFudanCredential({ username: USERNAME, password: 'another-pw' })

    expect(second.credential.configured).toBe(true)
    expect(first.credential.updatedAt).not.toBe(second.credential.updatedAt)
    // 库里只有一份（假数据源也照真服务端那条唯一索引的语义做）
    await expect(source.fudanCredentialStatus()).resolves.toEqual(second)
  })

  it('删除之后回到「没配过」；**再删一遍也不报错**', async () => {
    const source = makeSource()
    await source.putFudanCredential({ username: USERNAME, password: PASSWORD })
    await source.deleteFudanCredential()

    await expect(source.fudanCredentialStatus()).resolves.toEqual({
      credential: { kind: 'fudan', configured: false, updatedAt: null },
    })
    // DELETE 的语义是「让最终状态变成没有」，不是「必须删掉了一行」
    await expect(source.deleteFudanCredential()).resolves.toBeUndefined()
  })

  it('空学号 / 空密码被**契约 schema** 拦下（报错文案与真服务端同一句）', async () => {
    const source = makeSource()
    await expect(source.putFudanCredential({ username: '', password: PASSWORD })).rejects.toThrow(
      '学号不能为空',
    )
    await expect(source.putFudanCredential({ username: USERNAME, password: '' })).rejects.toThrow(
      '密码不能为空',
    )
  })
})

/**
 * 一个「可以指定某一步失败」的数据源。
 *
 * 用**继承**而不是 `{ ...base, putFudanCredential: … }`：`MockApiClient` 的方法
 * 依赖实例上的私有字段（`this.events` / `this.stamp()`），展开成普通对象之后
 * `this` 就丢了 —— 那种对象看起来能调用、一调就崩（`auth.test.ts` 里记过这一条）。
 */
class FlakySource extends MockApiClient {
  failPut = false
  failDelete = false

  override async putFudanCredential(
    body: { username: string; password: string },
    options?: CallOptions,
  ): Promise<CredentialStatusResponse> {
    if (this.failPut) throw new Error('模拟服务端 500（写入）')
    return super.putFudanCredential(body, options)
  }

  override async deleteFudanCredential(options?: CallOptions): Promise<void> {
    if (this.failDelete) throw new Error('模拟服务端 500（删除）')
    return super.deleteFudanCredential(options)
  }
}

describe('查询层：三态分明，失败绝不落成「未录入」', () => {
  it('start() 之后是 ready + 未录入（既不是 loading，也不是 failed）', async () => {
    const client = makeClient()
    await client.start()

    expect(credentialOf(client)).toEqual({ kind: 'fudan', configured: false, updatedAt: null })
  })

  it('保存成功后快照变「已录入」，updatedAt 用**数据源返回的那个**', async () => {
    const source = makeSource()
    const client = makeClient(source)
    await client.start()
    const before = credentialOf(client)

    expect(await client.saveFudanCredential({ username: USERNAME, password: PASSWORD })).toBe(true)

    const fromSource = (await source.fudanCredentialStatus()).credential
    // 逐字段等于数据源自己说的那一份 —— 客户端**没有**拿本地时间凑一个 updatedAt
    expect(credentialOf(client)).toEqual(fromSource)
    expect(credentialOf(client).updatedAt).not.toBe(before.updatedAt)
  })

  it('保存失败：返回 false、状态**原封不动**（绝不落成「未录入」）、原因进 writeErrors', async () => {
    const source = new FlakySource(clock)
    const client = makeClient(source)
    await client.start()

    expect(await client.saveFudanCredential({ username: USERNAME, password: PASSWORD })).toBe(true)
    const ok = credentialOf(client)

    source.failPut = true
    expect(await client.saveFudanCredential({ username: USERNAME, password: 'another-pw' })).toBe(
      false,
    )

    // ① 状态没被动过：仍说得出「已录入」与它原来的 updatedAt
    expect(credentialOf(client)).toEqual(ok)
    expect(credentialOf(client).configured).toBe(true)
    // ② 原因逐字带过来了（服务端原文 + 这一步在干什么）
    expect(credentialError(client)).toContain('保存凭据失败')
    expect(credentialError(client)).toContain('模拟服务端 500（写入）')
  })

  it('删除失败：同样返回 false 且状态原封不动（删除不可逆，不许假装删掉了）', async () => {
    const source = new FlakySource(clock)
    const client = makeClient(source)
    await client.start()
    await client.saveFudanCredential({ username: USERNAME, password: PASSWORD })
    const ok = credentialOf(client)

    source.failDelete = true
    expect(await client.deleteFudanCredential()).toBe(false)

    expect(credentialOf(client)).toEqual(ok)
    expect(credentialError(client)).toContain('删除凭据失败')
    expect(credentialError(client)).toContain('模拟服务端 500（删除）')
  })

  it('删除成功后那一行回到「未录入」（推论，不是编造：契约里「没配过」就是这个形状）', async () => {
    const client = makeClient()
    await client.start()
    await client.saveFudanCredential({ username: USERNAME, password: PASSWORD })

    expect(await client.deleteFudanCredential()).toBe(true)
    expect(credentialOf(client)).toEqual({ kind: 'fudan', configured: false, updatedAt: null })
  })

  it('凭据查询本身失败时是 failed —— 界面据此说「没取到」，而不是「没录入」', async () => {
    class StatusFailsSource extends MockApiClient {
      override async fudanCredentialStatus(): Promise<CredentialStatusResponse> {
        throw new Error('模拟服务端 500（读状态）')
      }
    }
    const client = makeClient(new StatusFailsSource(clock))
    await client.start()

    const state = client.getSnapshot().credential
    expect(state.kind).toBe('failed')
    if (state.kind === 'failed') expect(state.error.raw).toContain('模拟服务端 500（读状态）')
  })

  it('登出丢掉凭据状态（它是**账号级**的，不许留给下一个人看）', async () => {
    const client = makeClient()
    await client.start()
    await client.saveFudanCredential({ username: USERNAME, password: PASSWORD })
    expect(credentialOf(client).configured).toBe(true)

    expect(await client.logout()).toBe(true)

    // 回到 loading（丢掉那份「已录入」），而不是拿着上一个账号的状态往下渲染
    expect(client.getSnapshot().credential.kind).toBe('loading')
  })
})
