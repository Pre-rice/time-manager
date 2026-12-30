import { onTestFinished, it, expect, vi, describe } from 'vitest'
import { experiment, local } from './experiment'
import { confirmPreparation } from '../../src/agent-core/preparation'
import { startWorker } from '../../src/agent-core/continuous'
import {
  changeReminders,
  inboxStatus,
  retrySignal,
  reviewSubmissions,
} from '../../src/agent-core/handoff'
import { scan as scanSchool } from './schoolList'
import {
  receiveLegacy as receive,
  receiveByResponsibility,
  receiveConsideringRepeat,
  receiveByScope,
  wake,
} from '../../src/agent-core/durable'
import { ambiguous, ids, threeCourses } from './reminderClarification'
import { serviceReady, work } from '../../src/agent-core/worker'
import { ModelUnavailable, recoveriesPerMinute } from '../../src/agent-core/responsibilities'
import { accept, message, fresh, monday, evening } from './direct'
import { courses, morning } from './dialogue'
import { advance, late, project, tomorrow, twoProjects } from './conditions'
import { sameNight } from './invitationContext'
import {
  editInitiative,
  reviewInitiative,
  reviewInvitationContact,
} from '../../src/agent-core/timingReview'
import { ordinary } from './overview'
import { cameraChoice, equipment, release, reservation, readGuide, office } from './preparation'
import { goal, left, researched, tonight } from './projectReturn'
import {
  answerProjectStep,
  finishProjectStep,
  resumeProjectInvitation,
  reviewProjectReturn,
  reviseProjectBasis,
  openReturnMaterial,
  reviewPreparedMaterials,
  reviewProjectOffer,
} from '../../src/agent-core/projectDiscussion'
import { suggestProjectStep } from '../../src/agent-core/projectSuggestion'
import { confirmProjectProgress, reviewProjectProgress } from '../../src/agent-core/projectProgress'
import {
  editProjectMemory,
  expandProjectMemory,
  reviewProjectMemory,
  projectMemory,
} from '../../src/agent-core/projectMemory'
import { interrupt, keep, now as interruptedAt } from './interruption'
import { lab } from './campus'
import { earlier, initial, later, twoCourses } from './recovery'
import { pair } from './openConversation'
import { checkpoint } from './checkpoint'
import { auditContacts } from '../../src/agent-core/contactAudit'
import { confirmContact, openContacts } from '../../src/agent-core/contactInbox'
import { move, setup } from './sharedDays'
import { arrange, night, warning } from './night'
import { outstanding } from '../../src/agent-core/commitments'
import { paper } from './priorities'
import { at, period } from './week'
import { blank, assessment, task, coverage, feed, sample } from './evidence'
import { first as bulletin, updated, listening, prepare, literature } from './attribution'
import { matterId } from '../../src/agent-core/evidence'
import { scene, stalled, tape, stopped, stop } from './independent'

describe.skipIf(!local)('隔离库的约定、唤醒与回执', () => {
  it('两端同时恢复邀请和确认一步，重启后只执行胜出的一种选择', async () => {
    const { db, store, name, restart } = await experiment()
    const other = checkpoint(name)
    onTestFinished(() => other.pool.end())
    const owner = '甲'
    await db.seed(await project(owner))
    await receiveConsideringRepeat(
      store,
      { owner, id: 'p', focus: 'film', text: '开头的镜头选好了。' },
      monday + 1,
      async () => ({
        scope: 'current',
        date: false,
        follow: { kind: 'project', unit: 'step', status: 'finished', repeat: 'redundant' },
      }),
    )
    expect(await restart(evening, 'overview')).toEqual([])
    const now = evening + 35
    const view = (await reviewProjectReturn(other.store, owner, 'film', now))!
    expect(view.progressReview?.id).toBe('p')
    const [resumed, finished] = await Promise.all([
      resumeProjectInvitation(store, owner, view, now),
      finishProjectStep(other.store, owner, view, now),
    ])
    expect(resumed).not.toBe(finished)
    expect(await restart(late, 'overview')).toEqual(
      resumed ? ['模拟回顾 ' + owner, expect.stringContaining('毕业短片')] : [],
    )
    const { book } = await other.store.load(owner)
    expect(book.facts.invitations![0]!.progressReview).toBeUndefined()
    expect(!!book.facts.invitations![0]!.completed).toBe(finished)
    expect(book.state.contacts).toHaveLength(Number(resumed))
    expect(await resumeProjectInvitation(other.store, owner, view, late)).toBe(false)
  }, 20000)

  it('另一门课同步后两端同时按同一句纠正进度，只能选中一种。新进程不会再邀', async () => {
    const { db, store, name, restart } = await experiment()
    const other = checkpoint(name)
    onTestFinished(() => other.pool.end())
    const owner = '甲'
    await db.seed(await project(owner))
    await receiveByResponsibility(
      store,
      { owner, id: 'p', focus: 'film', text: '弄好了。' },
      monday + 1,
      async () => ({
        scope: 'current',
        date: false,
        follow: { kind: 'project', unit: 'unclear', status: 'finished' },
      }),
    )
    const view = (await reviewProjectProgress(other.store, owner, 'p', monday + 2))!
    await feed(store, task, monday + 2, owner)
    await feed(store, { ...sample, submitted: true, checked: monday + 2 }, monday + 2, owner)
    expect(await reviewProjectProgress(other.store, owner, 'p', monday + 3)).toEqual(view)
    const [step, goal] = await Promise.all([
      confirmProjectProgress(store, owner, view, 'step', monday + 3),
      confirmProjectProgress(other.store, owner, view, 'finished', monday + 3),
    ])
    expect(step).not.toBe(goal)
    expect(await restart(evening, 'overview')).toEqual([])
    const { book } = await other.store.load(owner)
    expect(book.receipts.at(-1)?.projectChoice?.choice).toBe(step ? 'step' : 'finished')
    expect(!!book.facts.invitations?.[0]?.completed).toBe(step)
    expect(book.facts.progress?.length ?? 0).toBe(Number(goal))
    expect(book.state.contacts).toEqual([])
    expect(await confirmProjectProgress(store, owner, view, 'submitted', evening)).toBe(false)
  }, 20000)

  it('清单落库时另一连接先记下重开和提前，重试与重启不冲掉期限，也不安排联系', async () => {
    const { db, store, name, restart } = await experiment()
    const other = checkpoint(name)
    onTestFinished(() => other.pool.end())
    const owner = 'student'
    await db.seed(blank())
    await db.seed(blank('another'))
    await feed(store, task)
    await feed(store, { ...sample, submitted: true })
    const checked = monday + 2
    const due = at(1, 18)
    let attempts = 0
    const racing = {
      ...store,
      save: async (...args: Parameters<typeof store.save>) => {
        if (++attempts === 1)
          await feed(other.store, { ...sample, revision: 2, checked, due }, checked)
        return store.save(...args)
      },
    }
    const now = monday + 4
    expect(await scanSchool(racing, 'submitted', monday + 1, now)).toBe('已读完')
    expect(attempts).toBe(2)
    expect(await restart(now, 'scan')).toEqual([])
    const reopened = checkpoint(name)
    onTestFinished(() => reopened.pool.end())
    const view = await reviewSubmissions(reopened.store, owner, now)
    expect(view.rows).toHaveLength(101)
    expect(view.today).toMatchObject([{ due, platform: '未提交', evidence: { checked } }])
    const later = await reviewSubmissions(reopened.store, owner, due)
    expect(later.today).toEqual([])
    expect(later.betweenDeadlines).toMatchObject([
      { evidence: { due, lock: sample.lock, checked } },
    ])
    expect(later.text).not.toMatch(/21:00|23:00/)
    expect((await reviewSubmissions(reopened.store, 'another', now)).rows).toEqual([])
    expect((await reopened.store.load(owner)).book.state.contacts).toEqual([])
  })

  it('三门改期落库后进程退出，重启不补发。本人能找回并跨连接确认，仍缺原来的返回', async () => {
    const { db, store, name, restart } = await experiment()
    const owner = 'student'
    const initial = await setup()
    await db.seed((await initial.load(owner)).book)
    expect(await restart(evening)).toEqual(['「生态学 · 观鸟记录」做完了吗？'])
    await move(store, evening + 1, [0, 1, 2])
    expect(await restart(evening + 1, 'exitAfterSave')).toEqual([])
    expect(await restart(evening + 1, 'scan')).toEqual([])
    const { book } = await store.load(owner)
    expect(book.state.contacts.filter((c) => c.alert)).toHaveLength(3)
    expect(auditContacts(book.state, []).batches[1]).toMatchObject({
      at: evening + 1,
      matters: ids,
      results: [],
    })
    const status = await inboxStatus(store, owner, evening + 2)
    expect(status.summary.count).toBe(0)
    expect(status.submissions.map((s) => [s.matterId, s.due, s.lastAlertRecordedAt])).toEqual(
      ids.map((id) => [id, at(3, 22), evening + 1]),
    )
    const now = evening + 2
    const page = await openContacts(db.contacts, owner, now)
    expect(page.unconfirmed).toBe(2)
    const [alerts, question] = page.batches
    expect(alerts!.parts).toMatchObject(
      ids.map((matterId) => ({ kind: '提交时间变更', matterId, due: at(3, 22) })),
    )
    expect(question!.parts).toEqual([
      {
        delivery: { status: '未核实' },
        kind: '进度询问',
        text: '当时询问了「生态学 · 观鸟记录」是否完成。',
      },
    ])
    const other = checkpoint(name)
    onTestFinished(() => other.pool.end())
    expect(await openContacts(other.contacts, owner, now + 1)).toEqual(page)
    const before = await store.load(owner)
    const results = await Promise.all([
      confirmContact(other.contacts, owner, alerts!.reference, now + 1),
      confirmContact(db.contacts, owner, alerts!.reference, now + 1),
      confirmContact(db.contacts, owner, question!.reference, now + 1),
    ])
    expect(results).toEqual([now + 1, now + 1, now + 1])
    expect(await store.load(owner)).toEqual(before)
    expect(await store.save(owner, before.revision, before.book)).toBe(true)
    expect(await restart(now + 2, 'scan')).toEqual([])
    const reopened = checkpoint(name)
    onTestFinished(() => reopened.pool.end())
    expect(await confirmContact(reopened.contacts, owner, alerts!.reference, now + 3)).toBe(now + 1)
    const after = await openContacts(reopened.contacts, owner, now + 3)
    expect(after.unconfirmed).toBe(0)
    expect(after.batches.map((b) => b.seenAt)).toEqual([now + 1, now + 1])
    expect(auditContacts((await store.load(owner)).book.state, []).batches[1]!.results).toEqual([])
  })

  it('确认时另一连接先改期，旧页面不能把新内容标为已读，也不能串到同批次的其他账号', async () => {
    const { db, name } = await experiment()
    const other = checkpoint(name)
    onTestFinished(() => other.pool.end())
    const owner = 'student'
    const initial = await setup()
    await wake(initial, owner, evening)
    await move(initial, evening + 1, [0, 1, 2])
    await wake(initial, owner, evening + 1)
    const { book } = await initial.load(owner)
    await db.seed(book)
    const another = blank('another')
    another.state.contacts = book.state.contacts
    await db.seed(another)
    const now = evening + 2
    const { reference } = (await openContacts(db.contacts, owner, now)).batches[0]!
    expect(await confirmContact(db.contacts, 'another', reference, now)).toBeUndefined()
    const racing = {
      ...db.contacts,
      async mark(...args: Parameters<typeof db.contacts.mark>) {
        const s = book.school!.samples[0]!
        await feed(
          other.store,
          {
            ...sample,
            courseId: s.courseId,
            assignmentId: s.assignmentId,
            checked: now,
            revision: 3,
            due: at(3, 17),
          },
          now,
        )
        return db.contacts.mark(...args)
      },
    }
    expect(await confirmContact(racing, owner, reference, now)).toBeUndefined()
    const current = await openContacts(other.contacts, owner, now)
    expect(current.unconfirmed).toBe(2)
    expect(current.batches[0]!.parts).toContainEqual(expect.objectContaining({ due: at(3, 17) }))
    expect(await confirmContact(db.contacts, owner, current.batches[0]!.reference, now)).toBe(now)
    expect((await openContacts(other.contacts, 'another', now)).unconfirmed).toBe(2)
  })

  it('四周改口可一次核对，读完前不写入。另一连接补话后不能拿旧视图办结', async () => {
    const { db, store, name } = await experiment()
    const other = checkpoint(name)
    onTestFinished(() => other.pool.end())
    const owner = '甲'
    const focus = 'film'
    const conversation = '短片'
    const now = at(31, 16)
    await db.seed(await project(owner))
    const say = (i: number, text: string) =>
      receiveByResponsibility(
        store,
        { owner, focus, conversation, id: String(i), text },
        at(i + 1, 12),
        async () => ({ date: false, scope: 'current', follow: { kind: 'none' } }),
      )
    await say(0, '素材只用自己拍的。')
    const first = (await reviewProjectMemory(store, owner, focus, conversation, at(1, 13)))!
    expect(await editProjectMemory(store, owner, first, { selected: ['0'] }, at(1, 13))).toBe(true)
    for (let i = 1; i <= 28; i++)
      await say(i, i === 1 ? '上天台拍。' : i === 14 ? '不能去天台了。' : '记录' + i)
    const open = async () => {
      const view = (await reviewProjectMemory(other.store, owner, focus, conversation, now))!
      const next = (await expandProjectMemory(store, owner, view, 'later', now))!
      const all = (await expandProjectMemory(other.store, owner, next, 'later', now))!
      expect([view, next, all].map((v) => v.lines.length)).toEqual([13, 25, all.pending.length + 1])
      expect(all).toMatchObject({ more: false, resume: null, revision: view.revision })
      expect(all.lines[14]?.text).toBe('不能去天台了。')
      return all
    }
    const before = await open()
    expect(before.pending).toHaveLength(28)
    expect(projectMemory((await store.load(owner)).book, focus, now)).toBeUndefined()
    await say(29, '去公交站拍。')
    expect(
      await editProjectMemory(other.store, owner, before, { selected: ['0', '14'] }, now),
    ).toBe(false)
    const current = await open()
    expect(current.pending).toHaveLength(29)
    expect(await editProjectMemory(store, owner, current, { selected: current.pending }, now)).toBe(
      false,
    )
    expect(
      await editProjectMemory(store, owner, current, { selected: ['0', '14', '29'] }, now),
    ).toBe(true)
    const final = await other.store.load(owner)
    expect(final.revision).toBe(current.revision + 1)
    expect(projectMemory(final.book, focus, now)?.replies.map((r) => r.text)).toEqual([
      '素材只用自己拍的。',
      '不能去天台了。',
      '去公交站拍。',
    ])
  })

  it('两个数据库连接并发改选只有一份生效。相同项目编号不串号，清除重选不会复活旧提议', async () => {
    const { db, store, name } = await experiment()
    const other = checkpoint(name)
    onTestFinished(() => other.pool.end())
    const now = evening + 5
    const goal = 'film'
    const conversation = '项目'
    for (const owner of ['甲', '乙']) {
      await db.seed(await project(owner))
      await advance(store, owner, monday, evening)
      const invitation = (await store.load(owner)).book.state.contacts[0]!.invitation!
      await receiveByResponsibility(
        store,
        {
          owner,
          focus: goal,
          conversation,
          id: '1',
          text: owner + '的片头剪好了。',
          replyToInvitation: invitation,
        },
        evening + 1,
        async () => ({ date: false, scope: 'current', follow: { kind: 'none' } }),
      )
      const view = (await reviewProjectMemory(store, owner, goal, conversation, now))!
      const saves = await Promise.all(
        [store, other.store].map((s) =>
          editProjectMemory(s, owner, view, { selected: ['1'] }, now),
        ),
      )
      expect(saves.sort()).toEqual([false, true])
    }
    const view = (await reviewProjectMemory(other.store, '甲', goal, conversation, now))!
    const request = {
      owner: '甲',
      goal,
      resume: view.resume!,
      id: '接着做',
      text: '继续吧',
      until: tomorrow + 30,
    }
    const model = vi.fn(async () => ({
      kind: 'offer',
      step: '给片头加上标题',
      minutes: 10,
      cite: 1,
    }))
    expect((await suggestProjectStep(store, { ...request, owner: '乙' }, now, model)).kind).toBe(
      'stale',
    )
    expect((await suggestProjectStep(store, request, now, model)).kind).toBe('offer')
    expect((await reviewProjectOffer(other.store, '甲', now, goal))?.basis).toMatchObject({
      text: '甲的片头剪好了。',
    })
    const current = () => reviewProjectMemory(other.store, '甲', goal, conversation, now)
    expect(await editProjectMemory(store, '甲', (await current())!, null, now)).toBe(true)
    expect(await editProjectMemory(store, '甲', (await current())!, { selected: ['1'] }, now)).toBe(
      true,
    )
    expect((await current())!.resume).not.toBe(view.resume)
    expect(await reviewProjectOffer(other.store, '甲', now, goal)).toBeUndefined()
    expect(
      (await suggestProjectStep(other.store, { ...request, id: '重放' }, now, model)).kind,
    ).toBe('stale')
    expect(model).toHaveBeenCalledOnce()
  })

  it.each([null, '素材只用自己拍的。'])(
    '答应建议的判断还在途中，另一连接改选依据为 %s。旧判断不能建立邀请',
    async (keep) => {
      const { db, store, name } = await experiment()
      const other = checkpoint(name)
      onTestFinished(() => other.pool.end())
      const owner = '甲',
        goal = 'film',
        conversation = '剪片',
        now = evening + 5
      await db.seed(await project(owner))
      await advance(store, owner, monday, evening)
      const before = await store.load(owner)
      const invitation = before.book.state.contacts[0]!.invitation!
      await receiveByResponsibility(
        store,
        {
          owner,
          focus: goal,
          conversation,
          id: '1',
          text: '片尾想用夜景，素材只用自己拍的。',
          replyToInvitation: invitation,
        },
        evening + 1,
        async () => ({ date: false, scope: 'current', follow: { kind: 'none' } }),
      )
      const page = () => reviewProjectMemory(other.store, owner, goal, conversation, now)
      expect(await editProjectMemory(store, owner, (await page())!, { selected: ['1'] }, now)).toBe(
        true,
      )
      const result = await suggestProjectStep(
        store,
        {
          owner,
          goal,
          resume: (await page())!.resume!,
          id: '继续',
          text: '下一步呢？',
          until: tomorrow + 30,
        },
        now,
        async () => ({ kind: 'offer', step: '整理两段夜景', minutes: 10, cite: 1 }),
      )
      if (result.kind !== 'offer') throw Error('未取得提议')
      const { offer } = result
      const answer = vi.fn(async () => {
        expect(await reviseProjectBasis(other.store, owner, offer, keep, now)).toBe(true)
        return { answer: 'accept' }
      })
      expect(
        await answerProjectStep(
          store,
          offer,
          { owner, id: '同意', text: '好', replyTo: offer.discussion.terms.id },
          { matterId: goal, when: 'free' },
          null,
          now,
          answer,
        ),
      ).toBe('stale')
      expect(answer).toHaveBeenCalledOnce()
      const revised = (await reviewProjectMemory(store, owner, goal, conversation, now))!
      expect(revised.saved).toBe(keep !== null)
      expect((await store.load(owner)).book.facts.invitations).toEqual(
        before.book.facts.invitations,
      )
      expect(await reviewProjectOffer(store, owner, now, goal)).toBeUndefined()
      if (keep) {
        expect(revised.resume).toBeTruthy()
        const next = await suggestProjectStep(
          store,
          {
            owner,
            goal,
            resume: revised.resume!,
            id: '重议',
            text: '下一步呢？',
            until: tomorrow + 30,
          },
          now,
          async (_, input) => {
            expect(JSON.parse(input).本人原话).toEqual([keep, '下一步呢？'])
            return { kind: 'offer', step: '整理自己的素材', minutes: 10, cite: 1 }
          },
        )
        expect(next.kind).toBe('offer')
      }
    },
  )

  it('回复已发邀请后重启，不在同一空档追问另一个项目。下一段空档两个进程共用一次判断', async () => {
    const { db, store, restart } = await experiment()
    const owner = 'evening'
    const data = await sameNight(owner)
    data.state.next = evening
    await db.seed(data)
    expect(
      await wake(store, owner, evening, async () => ({ picks: [1], reason: '先剪片' })),
    ).toContain('毕业短片')
    const id = (await store.load(owner)).book.state.contacts[0]!.invitation!
    await receiveByResponsibility(
      store,
      { owner, id: 'thanks', focus: 'film', replyToInvitation: id, text: '谢谢' },
      evening + 1,
      async () => ({ date: false, scope: 'current', follow: { kind: 'none' } }),
    )
    expect(await store.due(evening + 1)).toEqual([owner])
    expect(await restart(evening + 1, 'overview')).toEqual([])
    const next = evening + 35
    expect(await store.due(next - 1)).toEqual([])
    const race = await Promise.all([restart(next, 'overview'), restart(next, 'overview')])
    expect(race.flat()).toEqual(['模拟回顾 ' + owner, expect.stringContaining('晨读')])
    const { book } = await store.load(owner)
    expect(book.state.contacts).toMatchObject([
      { at: evening, basis: { freeUntil: evening + 30 } },
      { at: next },
    ])
    expect(book.receipts[0]!.turn.replyToInvitation).toBe(id)
  }, 20000)
  it('今晚被误标成长期。新进程在午夜重看约定，次日晚只邀请一次', async () => {
    const owner = 'tonight'
    const { db, store, restart } = await experiment()
    await db.seed(await project(owner))
    await receive(
      store,
      { owner, id: 'pause', text: '今晚先别提毕业短片了。' },
      evening - 1,
      async () => ({
        scope: 'current',
        date: false,
        follow: { kind: 'timing', event: 'pause', range: 'ongoing', rangeQuote: '今晚' },
      }),
    )
    const midnight = at(3, 0)
    expect(await advance(store, owner, evening - 1, midnight - 1)).toEqual([])
    expect(await store.due(midnight)).toEqual([owner])
    expect(await restart(midnight, 'overview')).toEqual([])
    expect(await store.due(tomorrow - 1)).toEqual([])
    expect(await restart(tomorrow, 'overview')).toEqual([
      '模拟回顾 ' + owner,
      expect.stringContaining('毕业短片'),
    ])
    expect((await store.load(owner)).book.state.contacts).toMatchObject([{ at: tomorrow }])
  }, 20000)
  it('邀请判断开始后进程退出，重启不重问。同一晚的下一个空档仍可邀请一次', async () => {
    const { db, store, restart } = await experiment()
    const owner = 'invitation'
    const data = await project(owner)
    data.facts.cadence = 10
    data.state.next = evening
    await db.seed(data)
    expect(await store.due(evening)).toEqual([owner])
    await restart(evening, 'exitInvitation')
    expect(await store.due(evening)).toEqual([])
    expect(await restart(evening, 'overview')).toEqual([])
    expect(await store.due(evening + 10)).toEqual([owner])
    expect(await restart(evening + 10, 'overview')).toEqual([])
    expect((await store.load(owner)).book.state.contacts).toEqual([])
    await advance(store, owner, evening + 11, late - 1)
    const race = await Promise.all([restart(late, 'overview'), restart(late, 'overview')])
    expect(race.flat()).toEqual(['模拟回顾 ' + owner, expect.stringContaining('毕业短片')])
    expect((await store.load(owner)).book.state.contacts).toMatchObject([{ at: late }])
  }, 20000)
  it.each([false, true])(
    '另一进程通知服务恢复，重复通知不重办，丢失时定时兜底，丢弃通知 %s',
    async (drop) => {
      const owner = drop ? 'missed' : 'notified'
      const { db, store, restart, name } = await experiment()
      await db.seed(fresh(owner))
      const down = async () => {
        throw new ModelUnavailable('flash', 1)
      }
      await receive(store, { ...message, owner }, monday, down)
      for (const t of [1, 5]) await work(store, owner, monday + t, down)
      const at = monday + 9
      const listener = await db.pool.connect()
      await listener.query('LISTEN ' + name)
      vi.useFakeTimers({ now: at * 60000, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      let start!: () => void
      const waiting = new Promise<void>((resolve) => {
        start = resolve
      })
      let finish!: () => void
      const settled = new Promise<void>((resolve) => {
        finish = resolve
      })
      const calls: string[] = []
      const errors: unknown[] = []
      const results: string[] = []
      const worker = startWorker(
        {
          ...store,
          async due(now, scope) {
            const ids = await store.due(now, scope)
            if (scope === 'work') start()
            return ids
          },
        },
        {
          timeoutMs: 30000,
          concurrency: 1,
          services: (id) => ({
            ask: async () => {
              calls.push(id)
              return accept
            },
          }),
          result: (r) => {
            results.push(r.kind + ' ' + r.owner)
            finish()
          },
          scanFailed: (_, e) => {
            errors.push(e)
            finish()
          },
          failed: (_, e) => {
            errors.push(e)
            finish()
          },
        },
      )
      try {
        await waiting
        const noticed = new Promise<void>((resolve) =>
          listener.once('notification', () => {
            if (!drop) {
              worker.notify()
              worker.notify()
            }
            resolve()
          }),
        )
        await restart(at, 'ready')
        await noticed
        if (drop) {
          await vi.advanceTimersByTimeAsync(9999)
          expect(calls).toEqual([])
          await vi.advanceTimersByTimeAsync(1)
        }
        await settled
        await worker.stop()
        expect(Date.now() - at * 60000).toBe(drop ? 10000 : 0)
        expect(errors).toEqual([])
        expect(calls).toEqual([owner])
        expect(results).toEqual(['receipt ' + owner])
        const { book } = await store.load(owner)
        expect(book.receipts.map((r) => r.requests)).toEqual([4])
        expect(book.inbox).toEqual([])
        expect(await wake(store, owner, evening)).toContain('做完了吗')
      } finally {
        await worker.stop()
        vi.useRealTimers()
        listener.release(true)
      }
    },
    20000,
  )
  it('没有人重发消息，两个新进程仅凭到期索引恢复一次并按时询问', async () => {
    const owner = 'worker'
    const { db, store, restart } = await experiment()
    await db.seed(fresh(owner))
    const turn = { ...message, owner }
    const r = await receive(store, turn, monday, async () => null)
    expect(r.outcome.kind).toBe('invalid')
    expect(await restart(monday, 'work')).toEqual([])
    const race = async (at: number) =>
      (await Promise.all([restart(at, 'work'), restart(at, 'work')])).flat()
    expect(await race(monday + 1)).toEqual(['恢复询问 ' + owner])
    expect(await store.due(evening - 1)).toEqual([])
    expect(await race(evening)).toEqual(['「期末论文」做完了吗？'])
    const { book } = await store.load(owner)
    expect(book.inbox).toEqual([])
    expect(book.receipts).toHaveLength(1)
    expect(book.receipts[0]?.recovery?.attempts).toBe(1)
    expect(book.state.contacts).toHaveLength(1)
  })
  it('判断中进程退出，两个扫描进程先履行两人的约定，再接续中断的对话', async () => {
    const { db, store, restart } = await experiment()
    const owner = 'artist'
    for (const account of [owner, 'reader']) {
      const b = fresh(account)
      b.facts.matters.push({
        id: 'art',
        title: '插画练习',
        due: null,
        done: false,
        remaining: null,
      })
      await db.seed(b)
      await receive(store, { ...message, owner: account }, monday, async () => accept)
    }
    const down = async () => {
      throw new ModelUnavailable('flash', 1)
    }
    const art = { owner, id: 'art', focus: 'art', text: '插画练习先放一放。' }
    await receive(store, art, monday, down)
    for (const t of [monday + 1, monday + 5]) await work(store, owner, t, down)
    await serviceReady(store, owner, 'flash', 1, evening - 1)
    await restart(evening - 1, 'exit')
    expect((await store.load(owner)).book.inbox[0]).toMatchObject({
      requests: 4,
      recovery: { reclaimAt: evening + 4 },
    })
    const race = async (t: number) =>
      (await Promise.all([restart(t, 'scan'), restart(t, 'scan')])).flat().sort()
    expect(await race(evening)).toEqual(['contact artist', 'contact reader'])
    expect(await store.due(evening + 3, 'work')).toEqual([])
    expect(await race(evening + 4)).toEqual(['receipt artist', '判断 artist'])
    for (const account of [owner, 'reader']) {
      const { book } = await store.load(account)
      expect(book.state.contacts.map((c) => c.at)).toEqual([evening])
      expect(book.state.readings).toEqual([])
      expect(book.inbox).toEqual([])
      expect(book.receipts.map((r) => r.requests)).toEqual(account === owner ? [1, 5] : [1])
    }
  }, 20000)
  it('明确的停服期限跟随收件落库，重启不提前试探，到期两个进程只接续一次', async () => {
    const { db, store, restart } = await experiment()
    const owner = 'retry-after'
    const until = monday + 30
    await db.seed(fresh(owner))
    await receive(store, { ...message, owner }, monday, async () => {
      throw new ModelUnavailable('flash', 1, until)
    })
    expect(await restart(until - 1, 'work')).toEqual([])
    expect((await store.load(owner)).book.inbox[0]?.requests).toBe(1)
    const race = await Promise.all([restart(until, 'work'), restart(until, 'work')])
    expect(race.flat()).toEqual(['恢复询问 ' + owner])
    expect((await store.load(owner)).book.receipts[0]?.requests).toBe(2)
    expect(await restart(evening, 'work')).toEqual(['「期末论文」做完了吗？'])
  }, 20000)
  it('两次定时恢复已用完，服务恢复只唤醒对应账号，两个新进程合计重办一次', async () => {
    const { db, store, restart } = await experiment()
    const down = async () => {
      throw new ModelUnavailable('flash', 4)
    }
    const owner = 'restored'
    for (const id of [owner, 'offline']) {
      await db.seed(fresh(id))
      await receive(store, { ...message, owner: id }, monday, down)
      for (const at of [1, 5]) await work(store, id, monday + at, down)
    }
    const now = monday + 9
    expect(await store.due(now, 'work')).toEqual([])
    const ready = () => serviceReady(store, owner, 'flash', 4, now)
    expect((await Promise.all([ready(), ready()])).filter(Boolean)).toHaveLength(1)
    expect(await store.due(now, 'work')).toEqual([owner])
    const race = async (at: number) =>
      (await Promise.all([restart(at, 'work'), restart(at, 'work')])).flat()
    expect(await race(now)).toEqual(['恢复询问 ' + owner])
    expect(await ready()).toBe(false)
    expect(await race(evening)).toEqual(['「期末论文」做完了吗？'])
    expect((await store.load(owner)).book.receipts[0]?.requests).toBe(4)
    expect((await store.load('offline')).book.inbox[0]?.requests).toBe(3)
    // 本组共用隔离表，收尾后不让另一个账号进入后面的手动恢复实验。
    await receive(store, { ...message, owner: 'offline' }, evening + 100, async () => accept)
  }, 20000)
  it('监测记录已落库但未通知，两个新进程只登记一次，再重启只办理一次', async () => {
    const { db, store, restart } = await experiment()
    const owner = 'monitor'
    const service = 'flash'
    const down = async () => {
      throw new ModelUnavailable(service, 4)
    }
    await db.seed(fresh(owner))
    await receive(store, { ...message, owner }, monday, down)
    for (const offset of [1, 5]) await work(store, owner, monday + offset, down)
    const at = monday + 8
    const now = at + 10
    const before = await store.load(owner)
    await db.observe({ owner, service, epoch: 4, at })
    expect(await store.load(owner)).toEqual(before)
    expect(await store.due(now, 'work')).toEqual([])
    expect(await store.outages()).toEqual([{ owner, service }])
    const race = async (mode: string) =>
      (await Promise.all([restart(now, mode), restart(now, mode)])).flat()
    expect(await race('monitor')).toEqual(['登记'])
    const after = await store.load(owner)
    expect(after.revision).toBe(before.revision + 1)
    expect(after.book.modelReady).toEqual([{ service, epoch: 4, at }])
    expect(await store.outages()).toEqual([])
    expect(await store.due(now, 'work')).toEqual([owner])
    expect(await race('work')).toEqual(['恢复询问 ' + owner])
    expect((await store.load(owner)).book.receipts.map((r) => r.requests)).toEqual([4])
    expect(await restart(evening, 'work')).toEqual(['「期末论文」做完了吗？'])
  }, 20000)
  it('额度用尽时数据库索引只在下一分钟开放恢复，重启的两个进程不能重复消费', async () => {
    const owner = 'limited'
    const { db, store, restart } = await experiment()
    const at = monday + 1
    await db.seed(fresh(owner))
    await receive(store, { ...message, owner }, monday, async () => null)
    const { book: b, revision } = await store.load(owner)
    b.retryMinutes = Array(recoveriesPerMinute).fill(at)
    expect(await store.save(owner, revision, b)).toBe(true)
    expect(await store.due(at, 'work')).not.toContain(owner)
    expect(await store.due(at + 1, 'work')).toContain(owner)
    const race = await Promise.all([restart(at + 1, 'work'), restart(at + 1, 'work')])
    expect(race.flat()).toEqual(['恢复询问 ' + owner])
    expect((await store.load(owner)).book.retryMinutes).toEqual([...b.retryMinutes, at + 1])
    expect(await restart(evening, 'work')).toEqual(['「期末论文」做完了吗？'])
  }, 20000)
  it('恢复机会领取后退出，新进程只靠数据库在五分钟后接续一次', async () => {
    const owner = 'reclaim'
    const { db, store, restart } = await experiment()
    const down = async () => {
      throw new ModelUnavailable('flash', 1)
    }
    await db.seed(fresh(owner))
    await receive(store, { ...message, owner }, monday, down)
    for (const at of [1, 5]) await work(store, owner, monday + at, down)
    const at = monday + 9
    await serviceReady(store, owner, 'flash', 1, at)
    const interrupted = {
      ...store,
      save: async (...args: Parameters<typeof store.save>) => {
        const result = await store.save(...args)
        if (result && args[2].inbox[0]?.recovery?.reclaimAt) throw Error('模拟退出')
        return result
      },
    }
    await expect(work(interrupted, owner, at, down)).rejects.toThrow('模拟退出')
    expect(await store.due(at + 4, 'work')).not.toContain(owner)
    expect(await store.due(at + 5, 'work')).toContain(owner)
    const results = await Promise.all([restart(at + 5, 'work'), restart(at + 5, 'work')])
    expect(results.flat()).toEqual(['恢复询问 ' + owner])
    expect((await store.load(owner)).book.receipts[0]?.requests).toBe(4)
    expect(await restart(evening, 'work')).toEqual(['「期末论文」做完了吗？'])
  }, 20000)
  it('只有队尾服务恢复，两进程按到期索引合计补核一次，不处理普通对话', async () => {
    const owner = 'priority'
    const { db, store, restart } = await experiment()
    const seed = blank(owner)
    seed.facts.matters.push({
      id: 'art',
      title: '插画练习',
      due: null,
      done: false,
      remaining: null,
    })
    await db.seed(seed)
    for (const item of [task, lab]) {
      const { courseId, assignmentId } = item
      await feed(store, item, monday, owner)
      await feed(store, { ...sample, courseId, assignmentId }, monday, owner)
      await feed(store, { ...coverage, courseId, read: null }, monday, owner)
    }
    const first = { owner, id: 'head', focus: 'art', text: '插画练习先放一放。' }
    const last = { owner, id: 'tail', text: later }
    const fail = async () => null
    await receive(store, first, monday, fail)
    await receive(store, last, monday, async () => {
      throw new ModelUnavailable('flash', 1)
    })
    for (const t of [monday + 1, monday + 5]) {
      await wake(store, owner, t)
      await work(store, owner, t, fail)
    }
    const now = monday + 9
    expect(await store.due(now, 'work')).not.toContain(owner)
    await serviceReady(store, owner, 'flash', 1, now)
    expect(await store.due(now, 'work')).toEqual([owner])
    const runs = await Promise.all([restart(now, 'work'), restart(now, 'work')])
    expect(runs.flat()).toEqual(['恢复提醒核对 ' + owner])
    const { book } = await store.load(owner)
    expect(book.inbox.map((e) => e.requests)).toEqual([3, 2])
    expect(book.inbox[1]?.alerts?.map((a) => a.decision)).toEqual(['停止', '照旧'])
    expect(book.receipts).toEqual([])
    const answer = async () => ({ date: false, scope: 'other', follow: { kind: 'none' } })
    await receive(store, first, now, answer)
    await receive(store, last, now, answer)
    expect((await store.load(owner)).book.receipts.map((r) => r.turn.id)).toEqual(['head', 'tail'])
    await wake(store, owner, now)
  }, 20000)
  it('队首受阻，不同进程竞争恢复另一项交代。前文补齐后回执顺序不变', async () => {
    const owner = 'separate'
    const { db, store, restart } = await experiment()
    await db.seed(scene(owner))
    await stalled(store, stop.text, owner)
    for (const at of [monday + 2, monday + 6]) await work(store, owner, at, async () => null)
    const turn = { ...tape, owner, text: '明晚问我一次录像剪完没，我说交了就别问。' }
    await receive(store, turn, monday + 8, async () => null)
    const race = async (at: number) =>
      (await Promise.all([restart(at, 'work'), restart(at, 'work')])).flat()
    expect(await race(monday + 9)).toEqual(['恢复询问 ' + owner])
    expect((await store.load(owner)).book.ahead?.[0]?.receipt.turn).toEqual(turn)
    const replay = await receive(store, turn, monday + 10, async () => {
      throw Error('不应重问')
    })
    expect(replay.outcome.kind).toBe('add')
    await receive(store, { ...stop, owner }, monday + 11, async () => stopped)
    const { book } = await store.load(owner)
    expect(book.inbox).toEqual([])
    expect(book.ahead).toBeUndefined()
    expect(book.receipts.map((r) => r.turn.id)).toEqual(['art', 'stop', 'tape'])
    expect(book.preparations?.[0]?.step.kind).toBe('end')
    await wake(store, owner, evening)
    expect((await store.load(owner)).book.state.contacts.map((c) => c.checkIn)).toEqual([
      'art',
      'tape',
    ])
  }, 20000)
  it('写入后回复前中断，同一请求回读原回执。两个新进程只写一条模拟站内消息', async () => {
    const { db, store, restart } = await experiment()
    await db.seed(fresh())
    const ask = vi.fn(async () => accept)
    const interrupted = {
      ...store,
      save: async (...args: Parameters<typeof store.save>) => {
        const saved = await store.save(...args)
        if (saved && args[2].receipts.length) throw new Error('模拟提交后连接中断')
        return saved
      },
    }
    await expect(receive(interrupted, message, monday, ask)).rejects.toThrow('连接中断')
    const replay = await receive(store, message, monday + 5, ask)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(replay.at).toBe(monday)
    expect(replay.reply).toContain('19:00')
    expect(await store.due(evening - 1)).toEqual([])
    expect(await store.due(evening)).toEqual([message.owner])
    const results = await Promise.all([restart(evening), restart(evening)])
    expect(results.flat()).toEqual(['「期末论文」做完了吗？'])
    expect(await restart(evening + 1)).toEqual([])
    expect((await store.load(message.owner)).book.state.contacts).toHaveLength(1)
  })
  it('同一改约并发到达，跨进程保留一份回执，只在新时段问一次', async () => {
    const { db, store, restart } = await experiment()
    const owner = 'reschedule'
    await db.seed(courses(owner))
    const base = {
      owner,
      conversation: 'main',
      id: '1',
      text: '明晚问我期末论文写完没，交了就别问。',
    }
    await receive(store, base, monday, async () => accept)
    const move = { ...base, id: '2', text: '改到后天早上吧。' }
    const change = async () => ({
      date: false,
      scope: 'current',
      follow: { kind: 'time', timeQuote: '后天早上' },
    })
    const results = await Promise.all([
      receive(store, move, monday + 1, change),
      receive(store, move, monday + 1, change),
    ])
    expect(results[0]).toEqual(results[1])
    expect(results[0].outcome).toMatchObject({
      kind: 'move',
      question: { id: '1', start: morning },
    })
    expect(await restart(evening)).toEqual([])
    expect((await Promise.all([restart(morning), restart(morning)])).flat()).toEqual([
      '「期末论文」做完了吗？',
    ])
    const { book } = await store.load(owner)
    expect(book.receipts).toHaveLength(2)
    expect(book.state.contacts).toHaveLength(1)
  })
  it('本人消息已到，模型在理解时进程中断。新进程不能抢问，恢复后按原话处理', async () => {
    const { db, store, restart } = await experiment()
    const owner = 'interrupted'
    await db.seed(fresh(owner))
    await receive(store, { ...message, owner }, monday, async () => accept)
    const turn = { ...message, owner, id: 'reported', text: '刚交了' }
    await expect(
      receive(store, turn, evening - 1, async () => {
        throw new Error('模拟判断中断')
      }),
    ).rejects.toThrow('模拟判断中断')
    expect(await restart(evening)).toEqual([])
    const { book } = await store.load(owner)
    expect(book.inbox).toEqual([
      { turn, at: evening - 1, version: book.facts.version, requests: 1, legacyContext: true },
    ])
    expect(await restart(evening + 1, 'resume')).toEqual([])
    expect(await store.pending()).toEqual([])
    const receipt = (await store.load(owner)).book.receipts.at(-1)!
    expect(receipt.at).toBe(evening - 1)
    expect(receipt.outcome.kind).toBe('stop')
    expect(await restart(evening + 2)).toEqual([])
    expect((await store.load(owner)).book.state.contacts).toEqual([])
  })
  it('两个后台都已读到旧版本，期间本人报已交，旧写入均失败。同消息编号跨账号隔离', async () => {
    const { db, store } = await experiment()
    const owner = 'second'
    await db.seed(fresh(owner))
    await receive(store, { ...message, owner }, monday, async () => accept)
    let resolve!: () => void
    const release = new Promise<void>((done) => {
      resolve = done
    })
    let count = 0
    const slow = {
      ...store,
      save: async (...args: Parameters<typeof store.save>) => {
        count++
        await release
        return store.save(...args)
      },
    }
    const workers = [wake(slow, owner, evening), wake(slow, owner, evening)]
    try {
      await vi.waitFor(() => expect(count).toBe(2), { timeout: 5000 })
      const result = await receive(
        store,
        { ...message, owner, id: 'stop', text: '交过了' },
        evening,
        async () => ({
          date: false,
          scope: 'current',
          follow: { kind: 'report', status: 'submitted' },
        }),
      )
      expect(result.outcome.kind).toBe('stop')
    } finally {
      resolve()
    }
    expect(await Promise.all(workers)).toEqual([undefined, undefined])
    expect(await store.due(evening)).not.toContain(owner)
    const { book } = await store.load(owner)
    expect(book.state.contacts).toEqual([])
    expect(book.facts.matters[0]!.done).toBe(false)
  })
  it('同晚多项约定重启后合并，两个进程只记一次，另一个空档仍可接续目标', async () => {
    const { db, store, restart } = await experiment()
    const owner = 'evening'
    await db.seed(await night(owner))
    await arrange(store, owner)
    expect(await restart(warning - 1)).toEqual([])
    expect(await store.due(warning)).toEqual([owner])
    const messages = await Promise.all([restart(warning), restart(warning)])
    expect(messages.flat()).toEqual([expect.stringMatching(/演示[\s\S]*期末论文/)])
    expect(await restart(warning + 1)).toEqual([])
    const { book, revision } = await store.load(owner)
    expect(book.state.contacts).toMatchObject([{ startBy: warning + 65 }, { checkIn: 'essay' }])
    expect(outstanding(book.state, book.facts, warning)).toMatchObject([{ matterId: 'audio' }])
    expect(await store.due(warning + 34)).toEqual([])
    expect(await store.due(warning + 35)).toEqual([owner])
    book.facts.version++
    book.facts.quietUntil = warning + 45
    expect(await store.save(owner, revision, book)).toBe(true)
    expect(await store.due(warning + 2)).toEqual([owner])
    expect(await restart(warning + 2)).toEqual([])
    expect((await store.load(owner)).book.state.contacts).toHaveLength(2)
  }, 30000)
  it('同一份留存跨连接可用，另一个账号不能引用。答应时并发撤权不能建立邀请', async () => {
    const { db, store, name } = await experiment()
    const other = checkpoint(name)
    onTestFinished(() => other.pool.end())
    const now = monday + 7
    for (const owner of ['甲', '乙']) {
      const ready = await researched(owner, readGuide, false)
      await db.seed((await ready.load(owner)).book)
    }
    const file = (await reviewPreparedMaterials(store, '甲', goal, now))[0]!
    const request = {
      id: 'idea',
      goal,
      until: tonight + 30,
      retained: file.reference.retained,
      text: '接下来做什么？',
    }
    const ask = vi.fn(async () => ({
      kind: 'offer',
      preparation: '清单',
      minutes: 10,
      cite: 4,
    }))
    expect(
      (await suggestProjectStep(other.store, { ...request, owner: '乙' }, now, ask)).kind,
    ).toBe('stale')
    const owner = '甲'
    const result = await suggestProjectStep(other.store, { ...request, owner }, now, ask)
    if (result.kind !== 'offer') throw Error('没有取得留存材料')
    expect(ask).toHaveBeenCalledTimes(1)
    const { offer } = result
    expect(await reviewProjectOffer(store, owner, now, goal)).toEqual(offer)
    const reply = { owner, id: 'accept', text: '好', replyTo: offer.discussion.terms.id }
    const answer = vi.fn(async () => {
      const { book, revision } = await other.store.load(owner)
      book.facts.grants = []
      book.facts.version++
      expect(await other.store.save(owner, revision, book)).toBe(true)
      return { answer: 'accept' }
    })
    expect(
      await answerProjectStep(
        store,
        offer,
        reply,
        { matterId: goal, when: 'free' },
        null,
        now + 1,
        answer,
      ),
    ).toBe('stale')
    expect(answer).toHaveBeenCalledTimes(1)
    expect(await reviewPreparedMaterials(store, owner, goal, now + 2)).toEqual([])
    expect(await reviewProjectOffer(store, owner, now + 2, goal)).toBeUndefined()
    expect((await store.load(owner)).book.facts.invitations).toBeUndefined()
    expect(await reviewPreparedMaterials(store, '乙', goal, now + 2)).toHaveLength(1)
  })

  it('建议和追问可从数据库接续。两个进程只邀请明确答应的一人，不再重查', async () => {
    const { db, store, restart } = await experiment()
    const now = monday + 7
    const step = '写下还需要向对方确认的问题'
    for (const owner of ['接受', '未回复']) {
      await db.seed((await (await researched(owner)).load(owner)).book)
      const request = {
        owner,
        goal,
        until: at(18, 0),
        id: 'first-step',
        text: '下一步怎么准备？',
        position: 1,
      }
      const ask = vi.fn(async () => ({ kind: 'clarify', question: '资格证明办好了吗？' }))
      const start = () => suggestProjectStep(store, request, now, ask)
      expect((await Promise.all([start(), start()])).map((r) => r.kind).sort()).toEqual([
        'clarify',
        'stale',
      ])
      expect(ask).toHaveBeenCalledTimes(1)
      const reply = {
        owner,
        goal,
        until: request.until,
        id: 'more',
        text: '没办过。',
        replyTo: request.id,
      }
      expect(
        (
          await suggestProjectStep(store, reply, now + 1, async () => ({
            kind: 'offer',
            preparation: '问题',
            minutes: 10,
            cite: 1,
          }))
        ).kind,
      ).toBe('offer')
      const offer = await reviewProjectOffer(store, owner, now + 2)
      expect(offer?.basis).toMatchObject({ kind: '已转达', source: office })
      if (owner === '未回复') continue
      const agree = { owner, id: 'ok', text: '行', replyTo: offer!.discussion.terms.id }
      expect(
        await answerProjectStep(
          store,
          offer!,
          agree,
          { matterId: goal, when: 'free' },
          null,
          now + 2,
          async () => ({ answer: 'accept' }),
        ),
      ).toBe('accept')
    }
    const events = (
      await Promise.all([restart(tonight, 'overview'), restart(tonight, 'overview')])
    ).flat()
    expect(events.filter((s) => s.startsWith('模拟回顾'))).toEqual(['模拟回顾 接受'])
    expect((await store.load('未回复')).book.state.contacts).toHaveLength(1)
    const { book } = await store.load('接受')
    expect(book.state.contacts).toHaveLength(2)
    expect(book.state.contacts[1]!.text).toContain(step)
    expect(await openReturnMaterial(store, '接受', 2, tonight)).toBeUndefined()
  }, 30000)
  it('两人约了一样的步骤。跨连接确认甲提前做好，重启后只邀乙', async () => {
    const { db, store, name, restart } = await experiment()
    const other = checkpoint(name)
    onTestFinished(() => other.pool.end())
    for (const owner of ['甲', '乙']) await db.seed(await left(owner))
    const view = (await reviewProjectReturn(store, '甲', goal, monday + 10))!
    expect(await finishProjectStep(other.store, '乙', view, monday + 10)).toBe(false)
    expect(await finishProjectStep(other.store, '甲', view, monday + 10)).toBe(true)
    expect(await finishProjectStep(store, '甲', view, monday + 10)).toBe(false)
    await restart(tonight, 'overview')
    const contacts = async (owner: string) =>
      (await store.load(owner)).book.state.contacts.filter((c) => c.invitation)
    expect(await contacts('甲')).toHaveLength(0)
    expect(await contacts('乙')).toHaveLength(1)
  })
  it('两周后两个进程竞争接续，同名项目和相同联系序号只能打开各自的原文', async () => {
    const { db, store, restart } = await experiment()
    const cases = [
      ['甲', '证件需要原件吗？', '办理资格证明必须提前到东楼。'],
      ['乙', '要带哪一寸照片？', '办理资格证明必须提前到西楼。'],
    ] as const
    for (const [owner, note, text] of cases) {
      await db.seed(
        await left(owner, note, async (q) =>
          q.source === office
            ? { ...q, kind: 'published', paragraphs: ['旧版已撤销', text], validUntil: tonight + 5 }
            : readGuide(q),
        ),
      )
    }
    const race = (
      await Promise.all([restart(tonight, 'overview'), restart(tonight, 'overview')])
    ).flat()
    expect(race.filter((s) => s.startsWith('模拟回顾')).sort()).toEqual([
      '模拟回顾 乙',
      '模拟回顾 甲',
    ])
    for (const [owner, note, text] of cases) {
      const { book } = await store.load(owner)
      expect(book.state.contacts).toHaveLength(2)
      expect(book.state.contacts[1]!.text).toContain(note)
      expect(book.state.contacts[1]!.text).not.toContain(text)
      expect(await openReturnMaterial(store, owner, 2, tonight + 1)).toMatchObject({
        position: 1,
        text: expect.stringContaining(text),
      })
      expect(await openReturnMaterial(store, owner, 2, tonight + 5)).toBeUndefined()
    }
  })
  it('同库两人的限时设置分别生效，两个进程在到期时各项目只邀一次', async () => {
    const { db, store, restart } = await experiment()
    for (const [owner, goal] of [
      ['甲', 'film'],
      ['乙', 'reading'],
    ] as const) {
      await db.seed(await twoProjects(owner))
      const all = await reviewInitiative(store, owner, null, evening)
      expect(
        await editInitiative(store, owner, all!, { mode: 'quiet', until: null }, evening),
      ).toBe(true)
      const one = await reviewInitiative(store, owner, goal, evening)
      expect(
        await editInitiative(store, owner, one!, { mode: 'consider', until: null }, evening),
      ).toBe(true)
      const pause = await reviewInitiative(store, owner, null, evening)
      expect(
        await editInitiative(store, owner, pause!, { mode: 'quiet', until: evening + 5 }, evening),
      ).toBe(true)
    }
    expect(await restart(evening, 'overview')).toEqual([])
    expect(await store.due(evening + 4)).toEqual([])
    const at = evening + 5
    expect((await store.due(at)).sort()).toEqual(['乙', '甲'])
    const race = (await Promise.all([restart(at, 'overview'), restart(at, 'overview')])).flat()
    expect(race.filter((s) => s.startsWith('模拟回顾')).sort()).toEqual([
      '模拟回顾 乙',
      '模拟回顾 甲',
    ])
    for (const [owner, title] of [
      ['甲', '毕业短片'],
      ['乙', '晨读'],
    ] as const) {
      expect((await store.load(owner)).book.state.contacts).toMatchObject([
        { at, text: expect.stringContaining(title) },
      ])
      expect(await reviewInvitationContact(store, owner, 1, at)).toMatchObject({
        at,
        basis: {
          channel: 'optional',
          rule: { goal: owner === '甲' ? 'film' : 'reading', until: null },
        },
      })
    }
  })
  it('同库两人、同名同编号事项和相同进度，按各自约定选不同空档', async () => {
    const { db, store } = await experiment()
    for (const owner of ['deadline', 'reported']) {
      await db.seed(await project(owner))
      const text =
        owner === 'deadline'
          ? '毕业短片等期末论文截止后再叫我。'
          : '毕业短片等我说期末论文做完再提。'
      await receive(store, { owner, id: 'rule', text }, monday + 1, async () => ({
        scope: 'current',
        date: false,
        follow: { kind: 'timing', range: 'once', rangeQuote: null, event: owner },
      }))
      await receive(
        store,
        { owner, id: 'report', text: '期末论文写完了。' },
        monday + 2,
        async () => ({
          scope: 'current',
          date: false,
          follow: { kind: 'report', status: 'finished' },
        }),
      )
    }
    const times = await Promise.all(
      ['deadline', 'reported'].map(async (owner) => {
        expect(await store.due(monday + 3)).toContain(owner)
        const sent = await advance(store, owner, monday + 3)
        const { book } = await store.load(owner)
        expect(book.facts.timings).toMatchObject([{ wait: { event: owner, matterId: 'report' } }])
        expect(book.state.contacts).toHaveLength(1)
        return sent.map(([at]) => at)
      }),
    )
    expect(times).toEqual([[late], [evening]])
  })

  it('回答已收下但尚未解释时中断，重启只用原问题和本人短答接续', async () => {
    const { db, store, restart } = await experiment()
    const owner = 'pending'
    await db.seed(await project(owner))
    const base = { owner, conversation: 'main' }
    const text = '等期末论文截止再提醒我剪片子。'
    await receive(store, { ...base, id: 'when', text }, monday + 1, async () => ({
      date: false,
      scope: 'current',
      follow: {
        kind: 'timing',
        range: 'once',
        rangeQuote: null,
        event: 'deadline',
        goalQuote: '剪片子',
      },
    }))
    const interrupted = {
      ...store,
      save: async (...args: Parameters<typeof store.save>) => {
        if (await store.save(...args)) throw new Error('模拟收件后退出')
        return false
      },
    }
    await expect(
      receive(
        interrupted,
        { ...base, id: 'reply', text: '毕业短片' },
        monday + 2,
        async () => null,
      ),
    ).rejects.toThrow('收件后退出')
    await restart(monday + 3, 'resume')
    const { book } = await store.load(owner)
    expect(book.facts.pendingTimings).toEqual([])
    expect(book.facts.timings).toMatchObject([
      { goal: 'film', original: text, wait: { event: 'deadline', matterId: 'report' } },
    ])
    expect(book.receipts).toHaveLength(2)
    expect((await advance(store, owner, monday + 4)).map(([time]) => time)).toEqual([late])
  })

  it('两进程同时看到提前的应交时间，只解释一次冲突。补入空档后重新计算最晚起点', async () => {
    const owner = 'collision'
    const data = fresh(owner)
    data.facts.startWarning = {
      original: '排不下就说',
      timeZone: data.prefs.timeZone,
      onConflict: true,
    }
    data.facts.windows = [period(2), period(3)]
    data.facts.bookings = []
    data.facts.matters[1]!.due = at(2, 21)
    const { db, store, restart } = await experiment()
    await db.seed(data)
    await wake(store, owner, monday)
    const row = await store.load(owner)
    row.book.facts.matters[0] = paper({ due: at(2, 20, 40) })
    row.book.facts.version++
    expect(await store.save(owner, row.revision, row.book)).toBe(true)
    const messages = await Promise.all([restart(monday + 1), restart(monday + 1)])
    expect(messages.flat().filter((m) => m.includes('没法全排下'))).toHaveLength(1)
    const saved = await store.load(owner)
    expect(saved.book.state.contacts).toHaveLength(1)
    saved.book.facts.windows.push(period(1))
    saved.book.facts.version++
    expect(await store.save(owner, saved.revision, saved.book)).toBe(true)
    await restart(monday + 2)
    expect((await store.load(owner)).book.state.next).toBe(at(1, 18, 25))
    await restart(at(1, 18, 25))
    expect((await store.load(owner)).book.state.contacts).toMatchObject([
      { text: expect.stringContaining('没法全排下') },
      { startBy: at(1, 19, 30) },
    ])
  }, 30000)

  it('新进程发现待查要求，竞争者共用一次预算，结果和风险提醒只落一份', async () => {
    const owner = 'course-check'
    const { db, store, restart } = await experiment()
    await db.seed(blank(owner))
    for (const event of [assessment, coverage, task]) await feed(store, event, monday, owner)
    const messages = (await Promise.all([restart(monday), restart(monday)])).flat()
    expect(messages.filter((m) => m === '模拟读取 ' + owner)).toHaveLength(1)
    expect(messages.filter((m) => m.includes('按时提交要看应交时间'))).toHaveLength(1)
    const { book } = await store.load(owner)
    expect(book.school!.attempts).toMatchObject([{ result: 'verified' }])
    expect(book.school!.samples).toMatchObject([{ due: at(4, 18), checked: monday }])
    expect(book.state.contacts).toHaveLength(1)
    expect(await store.due(monday + 1)).not.toContain(owner)
  }, 30000)

  it('两进程争用同一材料只判断一次。更正在旧提醒到点时到达，重启后只按新时间提醒第二门', async () => {
    const owner = 'signal'
    const { db, store, restart } = await experiment()
    await db.seed(listening(owner))
    await prepare(store, owner)
    await feed(store, bulletin, monday, owner)
    const race = async (now: number) =>
      (await Promise.all([restart(now, 'signal'), restart(now, 'signal')])).flat()
    const first = await race(monday)
    expect(first.filter((m) => m === '模拟判断 ' + owner)).toHaveLength(1)
    expect(first.filter((m) => m.includes('哪门课'))).toHaveLength(1)
    const result = await receive(
      store,
      { owner, conversation: 'main', id: 'answer', text: '第二门' },
      monday + 1,
      async () => {
        throw new Error('短答不应调用模型')
      },
    )
    expect(result.outcome).toMatchObject({ kind: 'attribute', selected: matterId(literature) })
    await restart(monday + 1)
    expect(await store.due(at(1, 19, 59))).not.toContain(owner)
    expect(await store.due(at(1, 20))).toContain(owner)
    const now = at(1, 20)
    await feed(store, { ...updated, publishedAt: now }, now, owner)
    const changes = await race(now)
    expect(changes.filter((m) => m === '模拟判断 ' + owner)).toHaveLength(1)
    expect(changes.filter((m) => m.includes('年级群'))).toEqual([
      expect.stringMatching(/更正.*22:00.*近代文学/),
    ])
    expect(changes.some((m) => m.includes('快到'))).toBe(false)
    expect(await store.due(at(1, 20, 59))).not.toContain(owner)
    const later = await race(at(1, 21))
    expect(later.filter((m) => m.includes('年级群'))).toEqual([expect.stringContaining('近代文学')])
    expect(later).not.toContain('模拟判断 ' + owner)
    const { book } = await store.load(owner)
    expect(book.state.contacts.map((c) => c.signal?.phase)).toEqual([
      'question',
      'risk',
      'reminder',
    ])
    expect(book.state.contacts[2]?.subjects).toMatchObject([{ id: matterId(literature) }])
    expect(book.school!.attempts).toEqual([])
  }, 30000)
  it('来源判断中断，重启不再判断。本人确认后两个进程只重核一次', async () => {
    const owner = 'again'
    const { db, store, restart } = await experiment()
    await db.seed(listening(owner))
    await prepare(store, owner)
    await feed(store, bulletin, monday, owner)
    await expect(
      wake(store, owner, monday, async () => {
        throw Error('中断')
      }),
    ).rejects.toThrow('中断')
    const later = monday + 5
    expect(await restart(later, 'signal')).not.toContain('模拟判断 ' + owner)
    const retry = (await inboxStatus(store, owner, later)).signals[0]!.retry!
    expect(await retrySignal(store, owner, retry, later)).toBe(true)
    const results = (await Promise.all([restart(later, 'signal'), restart(later, 'signal')])).flat()
    expect(results.filter((m) => m === '模拟判断 ' + owner)).toHaveLength(1)
    expect((await store.load(owner)).book.state.contacts).toMatchObject([
      { signal: { phase: 'question' } },
    ])
    expect((await inboxStatus(store, owner, later)).signals).toEqual([])
  }, 20000)
  it('没有专项提醒，首次扫描找到账号，重启争用一次，数日后从记录接着核对进度', async () => {
    const owner = 'overview'
    const { db, store, restart } = await experiment()
    await db.seed(ordinary(owner))
    expect(await store.due(monday)).toContain(owner)
    const scan = (now: number) => restart(now, 'overview')
    expect(await scan(monday)).not.toContain('模拟回顾 ' + owner)
    const first = at(1, 18, 25)
    expect(await store.due(first - 1)).not.toContain(owner)
    expect(await store.due(first)).toContain(owner)
    const result = (await Promise.all([scan(first), scan(first)])).flat()
    expect(result.filter((t) => t === '模拟回顾 ' + owner)).toHaveLength(1)
    expect(result.filter((t) => t.includes('报告、演示'))).toHaveLength(1)
    expect(await scan(at(2, 9))).not.toContain('模拟回顾 ' + owner)
    const last = at(4, 18, 25)
    expect(await scan(last)).toContainEqual(expect.stringContaining('进展怎么样'))
    expect(await scan(last)).not.toContain('模拟回顾 ' + owner)
    const b = (await store.load(owner)).book
    expect(b.overview!.attempts.map((a) => a.at)).toEqual([first, last])
    expect(b.state.contacts).toHaveLength(2)
  }, 30000)
  it('提交提醒核对后进程退出，重启争用只留一条改期消息，其他交代仍待处理', async () => {
    const owner = 'interrupted-alert'
    const { db, store, restart } = await experiment()
    await db.seed(pair(owner))
    for (const event of [{ ...task, course: '中断实验课' }, sample, assessment, coverage])
      await feed(store, event, monday, owner)
    await interrupt(
      store,
      keep,
      async () => ({ alerts: [{ id: 1, decision: '照旧', quote: '论文照旧', name: '论文' }] }),
      owner,
    )
    await feed(
      store,
      { ...sample, revision: 2, checked: interruptedAt, due: at(2, 18) },
      interruptedAt,
      owner,
    )
    const runs = await Promise.all([restart(release, 'prepare'), restart(release, 'prepare')])
    expect(runs.flat().filter((t) => t.includes('中断实验课'))).toHaveLength(1)
    expect(runs.flat()).not.toContain('模拟查阅 ' + owner)
    const { book } = await store.load(owner)
    expect(book.inbox[0]?.alerts?.[0]?.decision).toBe('照旧')
    expect(book.state.contacts).toHaveLength(1)
    expect(book.state.readings).toEqual([])
  }, 30000)
  it('后到改口刚收下就退出，两个进程可单独恢复提醒，不越过尚未处理的委托', async () => {
    const owner = 'queued-contact'
    const { db, store, restart } = await experiment()
    const seed = await twoCourses()
    const { book } = await seed.load('student')
    book.facts.owner = book.state.owner = owner
    await db.seed(book)
    const turn = { owner, id: 'old', text: earlier }
    await receive(store, turn, monday, async (_, i) => (JSON.parse(i).提交提醒 ? initial : null))
    await expect(
      receive(store, { ...turn, id: 'later', text: later }, monday + 1, async () => {
        throw Error('模拟停机')
      }),
    ).rejects.toThrow('模拟停机')
    const now = monday + 2
    for (const { courseId, assignmentId } of [task, lab])
      await feed(
        store,
        { ...sample, courseId, assignmentId, revision: 2, checked: now, due: at(2, 18) },
        now,
        owner,
      )
    expect(await wake(store, owner, now)).toBeUndefined()
    const runs = await Promise.all([restart(now, 'contacts'), restart(now, 'contacts')])
    expect(runs.flat().filter((v) => v.includes('计算机网络 · 实验报告'))).toHaveLength(1)
    const { book: b } = await store.load(owner)
    expect(b.state.contacts).toHaveLength(1)
    expect(b.state.contacts[0]!.subjects.map((s) => s.id)).toEqual([matterId(lab)])
    expect(b.inbox.map((e) => e.turn.id)).toEqual(['old', 'later'])
    expect(b.inbox[1]!.alerts?.map((a) => a.decision)).toEqual(['停止', '照旧'])
    expect(b.receipts).toEqual([])
    expect(b.state.readings).toEqual([])
  }, 30000)
  it('重启后仍等待本人选定，改口只解除另一份委托的暂缓，竞争扫描只查一次', async () => {
    const owner = 'open-question'
    const { db, store, restart } = await experiment()
    await db.seed(pair(owner))
    const turn = { owner, conversation: 'main', id: 'unclear', text: '那个不用查了' }
    const ask = async () => ({
      items: [1, 2].map((id) => ({ id, change: '指向不明', quote: turn.text })),
    })
    const first = await receive(store, turn, release - 1, ask)
    expect(first.reply).toContain('冬令营')
    const tag = '模拟查阅 ' + owner
    expect(await restart(release, 'prepare')).not.toContain(tag)
    const selected = { ...turn, id: 'choice', text: '冬令营' }
    const choose = () =>
      receive(store, selected, release, async () => {
        throw Error('标题短答无需再次判断')
      })
    const [a, b] = await Promise.all([choose(), choose()])
    expect(a.reply).toContain('已停止')
    expect(b.reply).toBe(a.reply)
    const race = await Promise.all([restart(release, 'prepare'), restart(release, 'prepare')])
    expect(race.flat().filter((t) => t === tag)).toHaveLength(1)
    const { book } = await store.load(owner)
    expect(book.state.readings.map((r) => r.matterId)).toEqual(['project'])
    expect(book.preparations![1]!.step.kind).toBe('end')
    await wake(store, owner, release + 1, cameraChoice)
    expect(await wake(store, owner, release + 2)).toContain(reservation)
    expect(await store.due(release + 3)).not.toContain(owner)
  }, 30000)
  it('两进程争用公开资料，次日从库内接续，资料与模拟转达各存一份', async () => {
    const owner = 'prepare'
    const { db, store, restart } = await experiment()
    const b = equipment(owner)
    delete b.preparations
    b.facts.wishes = []
    await db.seed(b)
    const focus = 'project'
    const { outcome } = await receive(
      store,
      { id: 'start', owner, focus, text: '我是组长。查查借相机的规定，有要提前办的事就说。' },
      monday,
      async () => ({
        scope: 'current',
        date: false,
        follow: { kind: 'propose', notify: true },
      }),
    )
    if (outcome.kind !== 'propose') throw Error('未提出委托')
    expect(await store.due(monday)).not.toContain(owner)
    const confirm = () =>
      confirmPreparation(
        store,
        owner,
        { turn: 'start', proposal: outcome, edition: '春季学期', notify: true, limit: 3 },
        monday,
      )
    expect((await Promise.all([confirm(), confirm()])).sort()).toEqual([false, true])
    const scan = (now: number) => restart(now, 'prepare')
    const race = async (now: number) => (await Promise.all([scan(now), scan(now)])).flat()
    await scan(monday)
    const tag = '模拟查阅 ' + owner
    expect((await race(monday + 1)).filter((s) => s === tag)).toHaveLength(1)
    expect(await store.due(release - 1)).not.toContain(owner)
    const edit = await receive(
      store,
      { id: 'narrow', owner, focus, text: '还得是需要亲自到场的才找我。' },
      release - 1,
      async () => ({
        change: '追加限制',
        quote: '还得是需要亲自到场的才找我',
      }),
    )
    if (edit.outcome.kind !== 'propose' || !edit.outcome.previous) throw Error('缺修订提议')
    expect(await store.due(release)).not.toContain(owner)
    expect(
      await confirmPreparation(
        store,
        owner,
        { turn: 'narrow', proposal: edit.outcome, edition: '春季学期', notify: true, limit: 3 },
        release - 1,
      ),
    ).toBe(true)
    expect(await store.due(release - 1)).not.toContain(owner)
    expect(await store.due(release)).toContain(owner)
    expect(await scan(release)).toContain(tag)
    await scan(release + 1)
    // 材料已经核实，模拟另一个进程在转达前送来改期，再同时争用两个已到点的承诺。
    for (const event of [task, sample, coverage]) await feed(store, event, release + 1, owner)
    await feed(
      store,
      { ...sample, revision: 2, checked: release + 2, due: at(2, 18) },
      release + 2,
      owner,
    )
    const combined = (await race(release + 2)).filter(
      (t) => t.includes(reservation) || t.includes('12-15 18:00'),
    )
    expect(combined).toHaveLength(1)
    expect(combined[0]).toContain(reservation)
    expect(combined[0]).toMatch(/12-15 18:00[\s\S]*短片拍摄/)
    expect(await store.due(release + 4)).not.toContain(owner)
    const { book } = await store.load(owner)
    expect(book.state.readings.map((r) => r.at)).toEqual([monday + 1, release])
    expect(book.preparations![0]!.evidence).toHaveLength(2)
    expect(book.preparations![0]!.mandate).toEqual([
      '我是组长。查查借相机的规定，有要提前办的事就说。',
      '还得是需要亲自到场的才找我。',
    ])
    expect(book.state.contacts).toHaveLength(2)
    expect(book.state.contacts[0]?.alert).toBeTruthy()
    expect(book.preparations![0]!.step).toMatchObject({ reason: '已模拟联系' })
  }, 30000)

  it('同名作业追问跨连接，编号作答与本人更正持久化，两个新进程只发该发的一份', async () => {
    const owner = 'reminder-clarification'
    const { db, store, restart, name } = await experiment()
    const { book: seed } = await (await threeCourses()).load('student')
    seed.facts.owner = seed.state.owner = owner
    await db.seed(seed)
    const turn = { owner, conversation: 'main', id: 'ask', text: ambiguous }
    await receiveByScope(store, turn, monday, async (_, input) =>
      JSON.parse(input).约定
        ? {
            parts: [
              {
                quote: ambiguous,
                voice: '本人要求',
                action: '停止',
                scope: [2],
                except: [],
                duration: '持续',
              },
            ],
          }
        : { items: ['无变更', '停止', '无变更'].map((effect, i) => ({ id: i + 1, effect })) },
    )
    const next = checkpoint(name)
    try {
      const response = await receiveByScope(
        next.store,
        { ...turn, id: 'keep', text: '2' },
        monday + 1,
        async () => {
          throw Error('不应调用模型')
        },
      )
      expect(response.reply).toContain('动物学 · 观鸟记录')
      const status = await inboxStatus(next.store, owner, monday + 1)
      expect(status.reminders?.items.map((t) => t.status)).toEqual(['按约定', '待澄清', '按约定'])
      const view = await reviewSubmissions(next.store, owner, monday + 1)
      expect(view.heldReminders).toMatchObject([{ matterId: ids[1], hold: '待澄清' }])
      expect(view.text).toContain('生态学 · 观鸟记录')
      expect(view.text).not.toContain('动物学')
      const stop = ids.slice(0, 2).map((matterId) => ({ matterId, decision: '停止' as const }))
      const race = await Promise.all(
        [store, next.store].map((s) =>
          changeReminders(s, owner, status.reminders!, stop, monday + 1),
        ),
      )
      expect(race.filter(Boolean)).toHaveLength(1)
      expect((await reviewSubmissions(store, owner, monday + 1)).heldReminders).toEqual([])
    } finally {
      await next.pool.end()
    }
    const now = monday + 10
    const { book } = await store.load(owner)
    for (const { courseId, assignmentId } of book.school!.tasks)
      await feed(
        store,
        { ...sample, courseId, assignmentId, checked: now, due: at(2, 18), revision: 2 },
        now,
        owner,
      )
    const contacts = (await Promise.all([restart(now), restart(now)]))
      .flat()
      .filter((t) => t.includes('观鸟记录'))
    expect(contacts).toHaveLength(1)
    expect(contacts[0]).toContain('动物学')
    expect(
      (await store.load(owner)).book.state.contacts.flatMap((c) => c.subjects.map((s) => s.id)),
    ).toEqual([ids[2]])
  }, 30000)
})
