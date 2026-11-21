import { createHash, randomUUID } from 'node:crypto'
import type { FudanSession } from '@tm/shared/elearning/fetch'
import {
  parseSchoolFile,
  parseSchoolSubmission,
  parseSchoolUploadPreparation,
  type SchoolSubmissionReceipt,
} from '@tm/shared/elearning/submissions'
import { ValidationError } from '../../lib/errors.js'
import { publicDispatcher, validateDownloadUrl, withFileResponse } from './materialFiles.js'

type FileVersion = { name: string; contentType: string; size: number; sha256: string }

/** DOM与Node的ReadableStream声明不同，显式reader同时保证中断时释放流。 */
async function* chunks(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      yield value
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export async function schoolJson(response: Response) {
  const actual = await response.text()
  if (!response.ok) throw new ValidationError(`学校提交接口 HTTP ${response.status}`, { actual })
  try {
    return JSON.parse(actual) as unknown
  } catch {
    throw new ValidationError('学校提交接口没有返回JSON', { actual })
  }
}

function schoolPost(session: FudanSession, url: string, init: RequestInit, signal: AbortSignal) {
  if (!session.schoolRequest)
    throw new ValidationError('当前学校会话不支持受控提交，未发送请求', null)
  return session.schoolRequest(url, { ...init, method: 'POST' }, signal)
}

/** 只有调用者落库发送阶段后才可调用；本模块绝不重试POST。 */
export async function prepareSchoolUpload(
  session: FudanSession,
  courseId: string,
  assignmentId: string,
  userId: string,
  version: FileVersion,
  signal: AbortSignal,
) {
  const response = await schoolPost(
    session,
    `${session.target.baseUrl}/api/v1/courses/${courseId}/assignments/${assignmentId}/submissions/${userId}/files`,
    {
      body: new URLSearchParams({
        name: version.name,
        size: String(version.size),
        content_type: version.contentType,
        on_duplicate: 'rename',
      }),
    },
    signal,
  )
  return parseSchoolUploadPreparation(await schoolJson(response))
}

function quoted(value: string) {
  if (/[\r\n\0]/.test(value)) throw new ValidationError('上传字段或文件名含非法换行', null)
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** 流式multipart，不把成果读成内存Blob；file严格放在所有预签名参数后。 */
export function schoolMultipart(
  params: Record<string, string>,
  file: FileVersion,
  stream: ReadableStream<Uint8Array>,
) {
  if ('file' in params) throw new ValidationError('学校上传参数不能包含保留的file字段', null)
  if (/[\r\n\0]/.test(file.contentType)) throw new ValidationError('上传文件类型含非法换行', null)
  const boundary = 'tm-' + randomUUID()
  const fields = Object.entries(params)
    .map(
      ([key, value]) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(key)}"\r\n\r\n${value}\r\n`,
    )
    .join('')
  const head = Buffer.from(
    `${fields}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${quoted(file.name)}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
  )
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
  async function* body() {
    yield head
    let size = 0
    const hash = createHash('sha256')
    for await (const part of chunks(stream)) {
      size += part.byteLength
      if (size > file.size) throw new ValidationError('上传文件长度超过批准版本', null)
      hash.update(part)
      yield part
    }
    if (size !== file.size || hash.digest('hex') !== file.sha256)
      throw new ValidationError('上传文件实际字节与批准版本不一致', null)
    yield tail
  }
  return { boundary, length: head.length + file.size + tail.length, body: body() }
}

export async function uploadSchoolFile(
  session: FudanSession,
  preparation: ReturnType<typeof parseSchoolUploadPreparation>,
  version: FileVersion,
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  externalFetch?: typeof fetch,
) {
  const url = validateDownloadUrl(preparation.upload_url)
  const origin = new URL(session.target.baseUrl).origin
  const multipart = schoolMultipart(preparation.upload_params, version, stream)
  const headers = {
    'content-type': `multipart/form-data; boundary=${multipart.boundary}`,
    'content-length': String(multipart.length),
  }
  const init = {
    method: 'POST',
    headers,
    body: multipart.body,
    duplex: 'half',
    redirect: 'manual',
    signal,
  } as unknown as RequestInit
  const dispatcher = url.origin === origin || externalFetch ? undefined : publicDispatcher(origin)
  let response: Response | undefined
  try {
    signal.throwIfAborted()
    response =
      url.origin === origin
        ? await schoolPost(session, url.href, init, signal)
        : await (externalFetch ?? fetch)(url, {
            ...init,
            ...(dispatcher ? { dispatcher } : {}),
          } as RequestInit)
    // 301/302/303只按官方协议GET确认，不把POST或学校凭据转发到下一个域。
    if ([301, 302, 303].includes(response.status)) {
      const location = response.headers.get('location')
      if (!location) throw new ValidationError('学校上传确认缺少Location', null)
      const next = validateDownloadUrl(new URL(location, url).href)
      if (next.origin !== origin || !/^\/api\/v1\/files\/\d+\/create_success$/.test(next.pathname))
        throw new ValidationError('学校上传确认目标不是受控create_success接口', null)
      await response.body?.cancel()
      response = await session.fetchBinary(next.href, signal)
    }
    return parseSchoolFile(await schoolJson(response))
  } finally {
    await response?.body?.cancel().catch(() => undefined)
    if (dispatcher) await dispatcher.close()
  }
}

/** 平台没有提供内容摘要时，鉴权重新读回全部字节校验。 */
export async function verifySchoolFile(
  session: FudanSession,
  fileId: string,
  version: FileVersion,
  signal: AbortSignal,
  externalFetch?: typeof fetch,
) {
  const file = parseSchoolFile(
    await session.fetchJson(
      `${session.target.baseUrl}/api/v1/files/${fileId}`,
      '回读学校上传文件元信息',
    ),
  )
  if (file.id !== fileId || file.size !== version.size)
    throw new ValidationError('学校上传文件身份或长度不符', null)
  await withFileResponse(
    session,
    file.url,
    signal,
    async (response) => {
      if (!response.body) throw new ValidationError('学校文件回读没有正文', null)
      const hash = createHash('sha256')
      let size = 0
      for await (const chunk of chunks(response.body)) {
        signal.throwIfAborted()
        size += chunk.byteLength
        if (size > version.size) throw new ValidationError('学校回读文件长度超过批准版本', null)
        hash.update(chunk)
      }
      if (size !== version.size || hash.digest('hex') !== version.sha256)
        throw new ValidationError('学校回读文件内容与批准SHA不一致', null)
    },
    externalFetch,
  )
  const { url: _signature, ...identity } = file
  return identity
}

export async function submitSchoolFiles(
  session: FudanSession,
  courseId: string,
  assignmentId: string,
  userId: string,
  fileIds: string[],
  signal: AbortSignal,
  received?: (raw: unknown) => Promise<void>,
) {
  const body = new URLSearchParams({ 'submission[submission_type]': 'online_upload' })
  for (const id of fileIds) body.append('submission[file_ids][]', id)
  const response = await schoolPost(
    session,
    `${session.target.baseUrl}/api/v1/courses/${courseId}/assignments/${assignmentId}/submissions`,
    { body },
    signal,
  )
  const raw = await schoolJson(response)
  await received?.(raw)
  return parseSchoolSubmission(raw, assignmentId, userId)
}

export function assertSchoolReceipt(
  actual: SchoolSubmissionReceipt,
  baseline: SchoolSubmissionReceipt,
  fileIds: string[],
) {
  if (
    actual.id !== baseline.id ||
    actual.userId !== baseline.userId ||
    actual.assignmentId !== baseline.assignmentId ||
    actual.type !== 'online_upload' ||
    actual.state === 'unsubmitted' ||
    actual.attempt !== (baseline.attempt ?? 0) + 1 ||
    !actual.submittedAt ||
    actual.files.length !== fileIds.length ||
    actual.files
      .map((file) => file.id)
      .sort()
      .join(',') !== [...fileIds].sort().join(',')
  )
    throw new ValidationError('学校回执未能对应本次精确提交，结果仍需核对', { actual })
}
