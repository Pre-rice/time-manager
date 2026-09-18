import type { ReactNode } from 'react'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { LoginPage } from '../pages/LoginPage.js'
import { DataState } from './DataState.js'

/**
 * 会话门控 —— **「没登录」与「服务端坏了」必须显示成两件事**。
 *
 * ## 它盯的是哪一条
 *
 * `docs/drafts/客户端主干与鉴权设计.md` 那条硬规则：失败绝不渲染成「空」。
 * 在会话这一个场景里，「空」表现为**登录页** —— 顺手把 500 也画成登录页，
 * 是最容易写出来、也最难查的一种糊弄：
 *
 *   用户前几天一直好好登录着 → 今天服务端 500 → 他看到的却是登录页
 *   → 以为自己的登录被清了 → 重新输一遍用户名密码 → 还是进不去
 *   → 而真正的问题（服务端）从头到尾没在界面上出现过。
 *
 * 所以四种状态各有各的出路，映射关系写死在这里，**不合并**：
 *
 * | `snapshot.session` | 显示什么 | 为什么 |
 * |---|---|---|
 * | `loading` | 载入态（复用 `DataState`） | 首次进入还不知道，**不能先闪一下登录页** |
 * | `ready` + `null` | **登录界面** | 未登录是正常状态，这是唯一该出现登录页的分支 |
 * | `ready` + 用户 | 原来的 `AppShell`（`children`） | 有会话，界面照旧 |
 * | `failed` | **服务端出错的提示 + 重试** | 取会话这个请求本身失败了。**不是**没登录 |
 * | `contract-violation` | 同「契约不符」的既有措辞 + 重载 | 响应形状不对，多半是客户端版本旧 |
 *
 * ## 为什么复用 `DataState` 而不是自己写这三块
 *
 * 同一个语义在本仓库已经有**一份定稿的实现**（`components/DataState`），
 * 它的三点在会话上同样成立：`failed` 时明说「这里没有显示成暂无数据」、
 * 给出错误原文（可展开）、给一个重试按钮；`contract-violation` 时说明
 * 「你的前端可能比服务端旧」。自己再写一份，等于同一件事有两种界面，
 * 而且后写的那份不会有前一份的那些细节（旧项目正是这么烂掉的）。
 *
 * 复用的代价如实说明：错误文案里那句提示是按「数据」写的
 * （「取不到数据和真的没有数据是两件事」），落在会话上读起来略绕 ——
 * 换来的是不必维护第二份失败界面。`label` 传「登录状态」让整句读顺。
 *
 * ## 重试按钮为什么直接调 `refreshSession()`
 *
 * 它是「重新取一次当前会话」的**唯一**执行者（`queryClient` 里写死了这一点）。
 * 重试期间状态本来就停在 `failed`，按钮不会闪成别的东西 —— 不需要额外的
 * 忙碌态，也不该在这里自己编一个「正在重试」的假状态。
 */
export function SessionGate({ children }: { children: ReactNode }) {
  const snapshot = useAppSnapshot()
  const { client } = useRuntime()
  const session = snapshot.session

  if (session.kind === 'ready' && session.data !== null) {
    return <>{children}</>
  }

  if (session.kind === 'ready') {
    return <LoginPage />
  }

  /**
   * `loading` / `failed` / `contract-violation` 三态交给 `DataState`。
   *
   * `emptyText` 在这条路上**永远不会被用到**（会话是个对象或 `null`，
   * 不是数组，`DataState` 对非数组数据不走「空」那一条），
   * 但它是必填参数，所以给一句实话而不是留一个空串。
   */
  return (
    <DataState
      state={session}
      label="登录状态"
      onRetry={() => void client.refreshSession()}
      emptyText="没有会话可显示。"
    >
      {() => null}
    </DataState>
  )
}
