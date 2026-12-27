import type { Book, Store } from './durable'
import { type ListReading, saveList } from './schoolList'
import {
  authorize,
  fromPlatform,
  ingest,
  nextCheck,
  project,
  type Answer,
  type Evidence,
  type Coverage,
  type Query,
} from './evidence'

export type Lookup = (query: Query) => Promise<Answer>

// 只重试本地条件写入。新的消息、授权和来源事件始终从最新版本合并。
async function change(store: Store, owner: string, update: (book: Book) => boolean) {
  for (let i = 0; i < 3; i++) {
    const { revision, book } = await store.load(owner)
    if (book.facts.owner !== owner || book.state.owner !== owner) throw new Error('账号不符')
    if (!update(book)) return false
    if (await store.save(owner, revision, book)) return true
  }
  throw new Error('记录持续变化，尚未保存查证结果')
}

// 适配器送达的记录与主动读取走同一条更新路径。授权变更只来自可信设置入口。
export async function observe(
  store: Store,
  owner: string,
  now: number,
  source: { owner: string; event: Evidence },
) {
  if (source.owner !== owner) throw new Error('来源账号不符')
  const event = structuredClone(source.event)
  return change(store, owner, (book) => ingest(book, event, now))
}

export function configure(store: Store, owner: string, now: number, input: Coverage) {
  const policy = structuredClone(input)
  return change(store, owner, (book) => authorize(book, policy, now))
}

// 旁听来源端已获准、已启动的同步。原请求的错误仍由发起方处理，存档只记录是否读完。
export async function observeSchoolList(
  store: Store,
  owner: string,
  clock: () => number,
  input: ListReading,
) {
  const { owner: source, termId, started } = input
  const result = await input.result.catch(() => null)
  if (source !== owner) throw new Error('来源账号不符')
  const update = saveList(termId, { started, ended: clock() }, result)
  if (!(await change(store, owner, update))) return '未采用'
  return result?.term ? '已读完' : '未读完'
}

export async function investigate(
  store: Store,
  revision: number,
  book: Book,
  now: number,
  clock: () => number,
  lookup?: Lookup,
) {
  const {
    school,
    facts: { owner },
  } = book
  if (!school) return false
  const next = nextCheck(book, now)
  if (next?.running) {
    if (next.at > now) return false
    next.running.result = now >= next.running.expires ? 'interrupted' : 'superseded'
    next.running.ended = now
  } else if (next?.query) {
    const { read, query } = next
    if (!lookup) throw new Error('未配置查证适配器，尚未读取')
    const expires = Math.min(now + 5, read.until)
    const index = school.attempts.push({ ...query, grant: read.grant, started: now, expires }) - 1
    // 先落下本次尝试和最迟恢复时刻。进程中断也不能再花同一份预算。
    project(book, now)
    if (!(await store.save(owner, revision, book))) return false
    const attempt = school.attempts[index]!
    // 落账与真正读取之间可能收到本人新交代或撤权。中断后仍按一次尝试计。
    const { book: latest } = await store.load(owner)
    const start = clock()
    if (!Number.isSafeInteger(start) || start < now) throw new Error('无效的查证时间')
    const allowed = nextCheck(latest, start)
    const valid =
      latest.facts.owner === owner &&
      !latest.inbox.length &&
      allowed?.running === latest.school?.attempts[index] &&
      allowed &&
      allowed.at > start
    let response: Answer | undefined
    try {
      if (valid) response = await lookup({ ...query })
    } catch {
      // 可能含私人资料的异常与响应不进入回执。
    }
    const at = clock()
    if (!Number.isSafeInteger(at) || at < start) throw new Error('无效的查证时间')
    return change(store, owner, (current) => {
      const saved = current.school?.attempts[index]
      if (!saved || saved.result || saved.grant !== attempt.grant || saved.started !== now)
        return false
      const check = nextCheck(current, at)
      saved.ended = at
      if (at >= expires) saved.result = 'interrupted'
      else if (!valid || check?.running !== saved || check.at <= at) saved.result = 'superseded'
      else {
        let sample
        if (response) {
          try {
            sample = fromPlatform(query, response, start, at)
          } catch {
            /* 不完整或越界的材料不能证明提交状态。 */
          }
        }
        saved.result = 'unavailable'
        if (sample && ingest(current, sample, at)) {
          saved.result = 'verified'
          return true
        }
      }
      project(current, at)
      return true
    })
  }
  // 读取前已过期，或上次尝试中断。让共同回顾看到仍未核实的缺口。
  project(book, now)
  return store.save(owner, revision, book)
}
