import { randomUUID } from 'node:crypto'
import { tool } from 'ai'
import { z } from 'zod'
import {
  schoolIntakeCardSchema,
  schoolIntakeKindSchema,
  schoolIntakeModeSchema,
  type SchoolIntakeCard,
  type SchoolIntakeKind,
  type SchoolIntakeRule,
} from '@tm/shared/contracts'
import type { AppDeps } from '../../types.js'
import { schoolIntakeRules } from '../fudanSync/approvals.js'

const toolName = 'prepare_school_intake'

export function createSchoolIntakeTool(deps: AppDeps, userId: string, assertActive: () => void) {
  return {
    [toolName]: tool({
      description:
        '仅按用户明确要求，为教务录入规则准备一份确认。一次提交所有要调整的类别，每类可用不同方式。course 是课表，exam 是定时考试，paper 是教务论文待办，均和 eLearning 作业规则独立。automatic 直接录入并汇报，confirm 先在主对话确认。此工具不立刻修改规则，也不改历史记录。',
      inputSchema: z.strictObject({
        changes: z
          .array(
            z.strictObject({
              kind: schoolIntakeKindSchema,
              mode: schoolIntakeModeSchema,
            }),
          )
          .min(1)
          .max(3)
          .refine(
            (changes) => new Set(changes.map(({ kind }) => kind)).size === changes.length,
            '每个类别只能指定一种录入方式',
          ),
      }),
      execute: async ({ changes }) => {
        assertActive()
        const rules = await schoolIntakeRules(deps.db, userId)
        const requested = new Map(changes.map(({ kind, mode }) => [kind, mode]))
        const target = Object.fromEntries(
          rules.map(({ kind, mode }) => [kind, requested.get(kind) ?? mode]),
        ) as Record<SchoolIntakeKind, SchoolIntakeRule['mode']>
        const before = rules.filter(({ kind, mode }) => target[kind] !== mode)
        const [first] = before
        assertActive()
        if (!first) return { message: '所选类别已使用该录入方式' }
        const mode = target[first.kind]
        return {
          type: 'policy',
          id: randomUUID(),
          mode: before.every(({ kind }) => target[kind] === mode) ? mode : target,
          before,
          appliedAt: null,
        } satisfies SchoolIntakeCard
      },
    }),
  }
}

export function schoolIntakeDraft(tools: { name: string; output: unknown }[]) {
  const result = schoolIntakeCardSchema.safeParse(
    tools.findLast(({ name }) => name === toolName)?.output,
  )
  return result.success && result.data.type === 'policy' ? result.data : null
}
