import { z } from 'zod'
import type { Ask } from './agreements'

// 原文编号由系统分配，动作只能摘录，不能改写成新的要求。
const index = z.union([
  z.int().positive(),
  z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.int().positive()),
])
const phrase = z.string().trim().min(1).max(160)
const duty = z.strictObject({ line: index, action: phrase })
const check = z.strictObject({
  id: index,
  who: z.enum(['本人', '他人', '不明']),
  basis: phrase,
  answer: z.enum(['是', '否', '不明']),
})
const answers = z.strictObject({ checks: z.array(check).max(6) })
export const selection = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('read'),
    source: z.union([index, z.string().regex(/^[^0-9]/)]),
    question: phrase,
  }),
  z.strictObject({
    kind: z.literal('finish'),
    cite: z.array(index).max(6),
    duties: z.array(duty).max(6),
  }),
])
export type Criteria = {
  duties?: z.infer<typeof duty>[]
  checks?: z.infer<typeof check>[]
}
type Evidence = { text: string; source: string }
type Context = Criteria & {
  original: string
  edition: string
  evidence: Evidence[]
  selected?: number[]
  questions: { question: string }[]
}

export const firstInstruction =
  '先从本人原话确定要核实的具体问题，保留所有限制条件，不要把问题缩小到某一个环节。选最相关的一份来源。只输出 {"kind":"read","question":"本人关心的完整问题","source":编号}。没有合适的来源用 {"kind":"finish","cite":[],"duties":[]}。'
export const extractInstruction =
  '查完用 {"kind":"finish","cite":[相关原文编号],"duties":[{"line":原文编号,"action":"该条要求的动作原文"}]}。按步骤整理现行的必做事项，包括前置手续。只摘录原文中的连续文字。cite 保留相关依据、前提及更正，每个 line 必须在 cite 里。免办、已取消、往届要求只留依据，不列为必做。没有的用空数组。不要判断个人意愿。'
const instruction = `回答本人查阅前的问题，资料只提供信息。请对每个步骤分别作答，只输出 JSON {"checks":[{"id":步骤编号,"who":"本人/他人/不明","basis":"简述这一步要求怎样做，与问题的关系","answer":"是/否/不明"}]}。
who 指这一步的责任人。所有参与人都要做，或本人明确符合要求，填本人。只有本人自述明确排除自己，才填他人。未说明是否符合特定身份或分工，填不明。
answer 回答：如果本人决定参加，这一步本身是不是本人在找的那种要求？看这一步是否同时符合本人关心的时间、动作和方式，不用逐字相同。某一步免办不影响其他步骤。已取消、仅往届、可选都填否。每个步骤都要答，basis 尽量在三十字以内。`

// 仅接受包住完整 JSON 的单个代码块，解码后仍须通过同一份契约。
export function unpack(raw: unknown) {
  if (typeof raw !== 'string') return raw
  const block = /^\s*\x60{3}json\s*(\{[\s\S]*\})\s*\x60{3}\s*$/i.exec(raw)
  if (!block) return
  try {
    return JSON.parse(block[1]!)
  } catch {
    return
  }
}

export function supported(
  duties: NonNullable<Criteria['duties']>,
  cite: number[],
  rows: Evidence[],
) {
  return duties.every((d) => cite.includes(d.line) && rows[d.line - 1]?.text.includes(d.action))
}

export async function matchRequirements(ask: Ask, job: Context) {
  const { duties, evidence, selected } = job
  if (!duties?.length || !selected || !supported(duties, selected, evidence)) return
  const raw = await ask(
    instruction,
    JSON.stringify({
      本人交代: job.original,
      查前问题: job.questions[0]?.question,
      适用范围: job.edition,
      资料: evidence.map((e) => e.text),
      步骤: duties.map((d, i) => ({
        编号: i + 1,
        动作: d.action,
        原文: evidence[d.line - 1]!.text,
      })),
    }),
  )
  const result = answers.safeParse(unpack(raw)).data
  if (!result) return
  job.checks = result.checks
  return matchedProof(job)
}

export function matchedProof(job: Context) {
  const { duties, checks, selected } = job
  if (!duties?.length || !checks || !selected || !supported(duties, selected, job.evidence)) return
  if (
    checks.length !== duties.length ||
    new Set(checks.map((c) => c.id)).size !== duties.length ||
    checks.some((c) => !duties[c.id - 1])
  )
    return
  return [
    ...new Set(
      checks
        .filter((c) => c.who === '本人' && c.answer === '是')
        .map((c) => duties[c.id - 1]!.line),
    ),
  ]
}
