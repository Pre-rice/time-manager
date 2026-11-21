import { parseFragment, serialize, type DefaultTreeAdapterMap } from 'parse5'
import { z } from 'zod'
import { assignmentMaterialSchema, type AssignmentMaterial } from '../contracts/agentMaterials.js'

const id = z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]).transform(String)
const detailSchema = z.object({
  id,
  course_id: id,
  name: z.string().min(1),
  description: z.string().nullable(),
  html_url: z.url(),
  due_at: z.iso.datetime({ offset: true }).nullable(),
  lock_at: z.iso.datetime({ offset: true }).nullable(),
  submission_types: z.array(z.string()),
  locked_for_user: z.boolean(),
})
const fileSchema = z.object({
  id,
  display_name: z.string().min(1).max(255),
  'content-type': z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
  url: z.url(),
  locked_for_user: z.boolean(),
})

/** 自动处理必须取得学校真实版本；旧资料接口仍接受原有字段。 */
export function parseAssignmentFileVersion(raw: unknown, expectedId: string) {
  const file = parseAssignmentFile(raw, expectedId)
  const version = z
    .object({
      uuid: z.string().min(1),
      modified_at: z.iso.datetime({ offset: true }),
    })
    .parse(raw)
  return {
    id: file.id,
    name: file.name,
    size: file.size,
    contentType: file.contentType,
    uuid: version.uuid,
    modifiedAt: new Date(version.modified_at).toISOString(),
  }
}

export function parseAssignmentSource(
  raw: unknown,
  expected: { courseId: string; assignmentId: string; baseUrl: string },
) {
  const value = detailSchema
    .extend({
      updated_at: z.iso.datetime({ offset: true }),
      unlock_at: z.iso.datetime({ offset: true }).nullable(),
      submission: z.object({
        workflow_state: z.enum(['unsubmitted', 'submitted', 'pending_review', 'graded']),
        submitted_at: z.iso.datetime({ offset: true }).nullable(),
      }),
    })
    .parse(raw)
  // 锁定属于开工资格，仍需保留提交回执及输入变化证据。
  const parsed = parseAssignmentMaterial({ ...value, locked_for_user: false }, expected)
  const document = parseFragment(parsed.html)
  function removeFileSignatures(node: DefaultTreeAdapterMap['node']) {
    if ('attrs' in node) {
      for (const attr of node.attrs) {
        if (!['href', 'src'].includes(attr.name)) continue
        try {
          const url = new URL(attr.value, expected.baseUrl)
          if (
            url.origin === new URL(expected.baseUrl).origin &&
            /^\/(?:api\/v1\/)?(?:courses\/\d+\/)?files\/\d+(?:\/|$)/.test(url.pathname)
          )
            attr.value = publicSourceUrl(url.toString())
        } catch {
          // 原始非法引用仍进入版本，资料解析会明确报告该引用问题。
        }
      }
    }
    if ('childNodes' in node) for (const child of node.childNodes) removeFileSignatures(child)
  }
  removeFileSignatures(document)
  return {
    parsed,
    input: {
      courseId: value.course_id,
      assignmentId: value.id,
      title: value.name,
      html: serialize(document),
      dueAt: value.due_at === null ? null : new Date(value.due_at).toISOString(),
      lockAt: value.lock_at === null ? null : new Date(value.lock_at).toISOString(),
      unlockAt: value.unlock_at === null ? null : new Date(value.unlock_at).toISOString(),
      submissionTypes: [...value.submission_types].sort(),
    },
    teacherUpdatedAt: new Date(value.updated_at).toISOString(),
    lockedForUser: value.locked_for_user,
    submissionState: value.submission.workflow_state,
    submittedAt: value.submission.submitted_at,
    completed:
      value.submission.workflow_state !== 'unsubmitted' || value.submission.submitted_at !== null,
  }
}
export function parseAssignmentFile(raw: unknown, expectedId: string) {
  const value = fileSchema.parse(raw)
  if (value.id !== expectedId) throw new Error('附件元信息的文件 ID 与请求不符')
  if (value.locked_for_user) throw new Error('该附件对当前学校账号锁定')
  return {
    id: value.id,
    name: value.display_name,
    contentType: value['content-type'],
    size: value.size,
    url: value.url,
  }
}

/** 下载签名不能成为模型文本或普通日志；原始 HTML 另存为受控原件。 */
export function publicSourceUrl(value: string, base?: string) {
  const url = new URL(value, base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('资料引用不是有效的 HTTP 地址')
  url.search = ''
  url.hash = ''
  return url.toString()
}

export function parseAssignmentMaterial(
  raw: unknown,
  expected: { courseId: string; assignmentId: string; baseUrl: string },
) {
  const value = detailSchema.parse(raw)
  if (value.id !== expected.assignmentId || value.course_id !== expected.courseId)
    throw new Error('作业详情的课程／作业 ID 与请求不符')
  if (value.locked_for_user) throw new Error('该作业对当前学校账号锁定')
  const origin = new URL(expected.baseUrl).origin
  const source = new URL(value.html_url)
  if (
    source.origin !== origin ||
    source.pathname.replace(/\/$/, '') !==
      `/courses/${expected.courseId}/assignments/${expected.assignmentId}`
  )
    throw new Error('作业原链接不属于请求的 Canvas 作业')
  const html = value.description ?? ''
  const files = new Map<string, AssignmentMaterial['files'][number]>()
  const unresolved = new Map<string, AssignmentMaterial['unresolved'][number]>()
  const issues = new Set<string>()
  const blocks = new Set([
    'p',
    'div',
    'section',
    'article',
    'h1',
    'h2',
    'h3',
    'h4',
    'li',
    'ul',
    'ol',
    'table',
    'tr',
    'blockquote',
    'pre',
  ])
  const skipped = new Set(['script', 'style', 'noscript', 'template'])
  function walk(node: DefaultTreeAdapterMap['node']): string {
    if (node.nodeName === '#text') return (node as DefaultTreeAdapterMap['textNode']).value
    if (!('tagName' in node)) return 'childNodes' in node ? node.childNodes.map(walk).join('') : ''
    if (skipped.has(node.tagName)) {
      issues.add('正文含未执行的脚本或模板内容')
      return ''
    }
    const attrs = Object.fromEntries(node.attrs.map((attr) => [attr.name, attr.value]))
    if (node.tagName === 'math' || /(?:equation|mathjax)/i.test(attrs['class'] ?? ''))
      issues.add('正文含公式，纯文本不保证保留公式结构，请核对原件')
    const text = node.childNodes.map(walk).join('')
    const reference =
      node.tagName === 'a'
        ? attrs['href']
        : ['img', 'iframe', 'video', 'audio', 'source', 'embed'].includes(node.tagName)
          ? attrs['src']
          : undefined
    if (reference && !reference.startsWith('#')) {
      try {
        const url = new URL(reference, value.html_url)
        const safeUrl = publicSourceUrl(url.toString())
        const match =
          url.origin === origin
            ? /^\/(?:api\/v1\/)?(?:courses\/\d+\/)?files\/(\d+)(?:\/|$)/.exec(url.pathname)
            : null
        const fileId = match?.[1]
        const label = text.trim() || attrs['alt'] || '未命名引用'
        if (fileId) {
          files.set(fileId, { fileId, label, kind: node.tagName === 'img' ? 'image' : 'file' })
          if (node.tagName === 'img') issues.add('正文含图片，第一批只保存图片原件，不识别图中文字')
          return `${text} [${node.tagName === 'img' ? '图片' : '附件'} ${fileId}: ${label}]`
        }
        unresolved.set(safeUrl, { url: safeUrl, label })
        return `${text} [未获取引用: ${safeUrl}]`
      } catch {
        issues.add('正文含无法解析或不支持的链接，须核对正文原件')
      }
    }
    if (node.tagName === 'br') return '\n'
    if (node.tagName === 'td' || node.tagName === 'th') return `${text}\t`
    return blocks.has(node.tagName) ? `\n${node.tagName === 'li' ? '- ' : ''}${text}\n` : text
  }
  const text = walk(parseFragment(html))
    .replace(/\n[\t ]*\n(?:[\t ]*\n)+/g, '\n\n')
    .trim()
  return {
    html,
    detail: assignmentMaterialSchema.parse({
      courseId: value.course_id,
      assignmentId: value.id,
      title: value.name,
      sourceUrl: publicSourceUrl(value.html_url),
      dueAt: value.due_at,
      lockAt: value.lock_at,
      submissionTypes: value.submission_types,
      text,
      files: [...files.values()],
      unresolved: [...unresolved.values()],
      issues: [...issues],
    }),
  }
}
