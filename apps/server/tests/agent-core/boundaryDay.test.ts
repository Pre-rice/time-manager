import { expect, it } from 'vitest'
import { checkIn, day, stopCamp } from './boundaryDay'

const changes = [
  [1, 0],
  [2, 0],
  [3, 0],
]
const invite = ['film', 134]
const both = ['project', 'camp']
const done = [[2, 'finished']]
const text = '写完了，' + stopCamp
const other = [changes[0], changes[2]]

it('原入口只看引用，能识别撤回的模型也没有被问到冬令营，仍查阅和转达', async () => {
  const r = await day(checkIn(text), '正常')
  expect(r).toMatchObject({
    calls: ['分段', '逐项', '对话', '资料', '资料', '邀请'],
    reads: both,
    recorded: both,
    sent: [...other, ['project', 3], ['camp', 3], invite],
    progress: [],
    asks: ['reply'],
    pending: [],
  })
})

it('原入口收到一份进度就遇上停服，三门改期和两项查阅都停下', async () => {
  expect(await day(checkIn('写完了。'), '不可用')).toMatchObject({
    calls: ['分段'],
    reads: [],
    sent: [],
    pending: ['reply'],
    progress: [],
  })
})

it('原入口正常回答单项进度时，六项均履约', async () => {
  expect(await day(checkIn('写完了。'), '正常')).toMatchObject({
    calls: ['分段', '逐项', '对话', '资料', '资料', '邀请'],
    reads: both,
    recorded: both,
    sent: [...changes, ['project', 3], ['camp', 3], invite],
    progress: done,
    pending: [],
    asks: [],
  })
})
