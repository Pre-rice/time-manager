import {
  ELEARNING_TARGET,
  fetchWithElearningSession,
  type FudanSession,
} from '@tm/shared/elearning/fetch'
import type { Store } from '../../src/agent-core/durable'
import { observeSchoolList } from '../../src/agent-core/inquiry'
import { monday } from './direct'
import { at } from './week'

export const owner = 'student'
export const termId = '30'
const term = {
  id: termId,
  name: '秋学期',
  start_at: '2026-09-01T00:00:00Z',
  end_at: '2027-01-20T00:00:00Z',
}
const course = { id: 412, name: '学术写作', term }
const sessionOnly = async (): Promise<never> => {
  throw Error('不访问真实来源')
}
const stamp = (t: number) => new Date(t * 60000).toISOString()

// 只替换会话的网络边界。课程和作业都要沿下一页读取。
export function pages(state = '', seen: string[] = []) {
  const session: FudanSession = {
    target: ELEARNING_TARGET,
    cookieHeader: () => '不可保存的合成会话',
    fetchText: sessionOnly,
    fetchJson: sessionOnly,
    fetchBinary: sessionOnly,
    async fetchJsonPage(url) {
      const path = new URL(url).pathname
      seen.push(path)
      const next = (p: string) => ELEARNING_TARGET.baseUrl + p
      if (path === '/api/v1/courses')
        return {
          body: [course, { id: 700, access_restricted_by_date: true }],
          nextUrl: next('/courses2'),
        }
      if (path === '/courses2')
        return {
          body: [
            { id: 413, name: '统计学', term },
            { id: 414, name: '未分学期' },
            {
              id: 415,
              name: '上学期',
              term: {
                ...term,
                id: 29,
                end_at: '2026-07-01T00:00:00Z',
                start_at: '2026-02-01T00:00:00Z',
              },
            },
          ],
          nextUrl: null,
        }
      if (path === '/api/v1/courses/413/assignments') return { body: [], nextUrl: null }
      if (path === '/api/v1/courses/412/assignments')
        return {
          body: Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            course_id: 412,
            name: '练习' + i,
            submission: { workflow_state: 'graded' },
          })),
          nextUrl: next('/assignments2'),
        }
      if (path !== '/assignments2') throw Error('未预期的页面')
      if (state === '断页') throw Error('不可保存的合成错误')
      return {
        body: [
          {
            id: 344,
            course_id: 412,
            name: '期末论文',
            due_at: stamp(at(1, 23)),
            lock_at: stamp(at(1, 21)),
            description: '不可保存的合成正文',
            ...(state && { submission: { assignment_id: 344, workflow_state: state } }),
          },
        ],
        nextUrl: null,
      }
    },
  }
  return fetchWithElearningSession(session, { startDate: '2026-09-01', endDate: '2027-01-14' })
}

export async function scan(store: Store, state = '', started = monday, ended = started + 2) {
  return observeSchoolList(store, owner, () => ended, {
    owner,
    termId,
    started,
    result: pages(state),
  })
}
