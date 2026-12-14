import { extname } from 'node:path'
import { z } from 'zod'

const origin = 'https://open.feishu.cn'
const nonempty = z.string().min(1)
const envelopeSchema = z.object({ code: z.number(), msg: z.string(), data: z.unknown().optional() })
const groupSchema = z.object({
  chat_id: nonempty,
  name: z.string(),
  external: z.boolean(),
})
const messageSchema = z.object({
  message_id: nonempty,
  chat_id: nonempty,
  create_time: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative()),
  msg_type: nonempty,
  deleted: z.boolean(),
  body: z.unknown().optional(),
})
const messageBodySchema = z.object({ content: z.string() })
const textBodySchema = z.object({ text: z.string() })
export const feishuFileSchema = z.object({ key: nonempty, name: nonempty })
const fileBodySchema = z.object({ file_key: nonempty, file_name: nonempty })
const postBodySchema = z.object({
  title: z.string(),
  content: z.array(
    z.array(
      z.object({ tag: z.string(), text: z.string().optional(), href: z.string().optional() }),
    ),
  ),
})
const fileLimit = 50 * 1024 * 1024
const attachmentExtensions = ['.pdf', '.docx', '.xlsx', '.txt', '.md', '.csv'] as const

export function feishuAttachmentExtension(name: string) {
  const extension = extname(name).toLowerCase()
  return attachmentExtensions.find((supported) => supported === extension)
}

function pageSchema<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item),
    has_more: z.boolean(),
    page_token: z.string().optional(),
  })
}

export type FeishuGroup = { id: string; name: string; external: boolean }
export type FeishuMessage = {
  id: string
  createdAtMs: number
  text: string
  file?: z.infer<typeof feishuFileSchema>
}
export type FeishuPage<T> = { items: T[]; nextPageToken: string | null }

export class FeishuApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: number | null,
    readonly logId: string | null,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'FeishuApiError'
  }
}

class FeishuAttachmentInterruptedError extends FeishuApiError {}

export async function requestFeishu(
  request: typeof fetch,
  url: URL | string,
  options: RequestInit,
) {
  try {
    return await request(url, options)
  } catch (cause) {
    throw new FeishuApiError('无法连接飞书服务', null, null, null, { cause })
  }
}

export async function readFeishuJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch (cause) {
    const message = cause instanceof SyntaxError
      ? '飞书返回了无法识别的响应'
      : cause instanceof Error && cause.name === 'TimeoutError'
        ? '读取飞书响应正文超时'
        : '飞书响应正文传输中断'
    throw new FeishuApiError(message, response.status, null, response.headers.get('x-tt-logid'), { cause })
  }
}

export class FeishuReadClient {
  constructor(
    private userAccessToken: string,
    private readonly request: typeof fetch = fetch,
    private readonly renew?: (rejectedToken: string) => Promise<string>,
  ) {}

  async getIdentity() {
    const data = await this.getData(new URL('/open-apis/authen/v1/user_info', origin))
    const identity = z.object({ open_id: nonempty }).safeParse(data.value)
    if (!identity.success) {
      throw new FeishuApiError('飞书返回的个人身份信息不完整', data.status, null, data.logId)
    }
    return { openId: identity.data.open_id }
  }

  async listGroups(pageToken?: string): Promise<FeishuPage<FeishuGroup>> {
    const page = await this.getPage('/open-apis/im/v1/chats', groupSchema, pageToken)
    return {
      items: page.items.map(({ chat_id, name, external }) => ({ id: chat_id, name, external })),
      nextPageToken: page.nextPageToken,
    }
  }

  async listMessages(input: {
    groupId: string
    startMs: number
    endMs: number
    pageToken?: string
  }): Promise<FeishuPage<FeishuMessage>> {
    const { groupId, startMs, endMs, pageToken } = input
    if (
      !Number.isSafeInteger(startMs) ||
      !Number.isSafeInteger(endMs) ||
      startMs < 0 ||
      startMs >= endMs
    ) {
      throw new RangeError('飞书消息查询需要有效的起止 Unix 毫秒数')
    }
    const page = await this.getPage('/open-apis/im/v1/messages', messageSchema, pageToken, {
      container_id_type: 'chat',
      container_id: groupId,
      start_time: String(Math.max(0, Math.floor(startMs / 1000) - 1)),
      end_time: String(Math.ceil(endMs / 1000)),
      sort_type: 'ByCreateTimeAsc',
    })
    const items: FeishuMessage[] = []
    for (const message of page.items) {
      if (message.chat_id !== groupId) throw new Error('飞书返回的群与查询的群不一致')
      // 飞书按秒查询，先按本地毫秒窗口筛选，再校验参与查新的正文。
      if (message.create_time < startMs || message.create_time >= endMs) continue
      const type = message.msg_type
      if (message.deleted || !['text', 'post', 'file'].includes(type)) continue
      if (message.body == null) throw new Error('飞书消息缺少正文')
      const body = messageBodySchema.parse(message.body)
      let content: unknown
      try {
        content = JSON.parse(body.content)
      } catch {
        throw new Error('飞书消息正文不是有效 JSON')
      }
      const identity = { id: message.message_id, createdAtMs: message.create_time }
      if (type === 'file') {
        const { file_key, file_name } = fileBodySchema.parse(content)
        if (!feishuAttachmentExtension(file_name)) continue
        items.push({ ...identity, text: '', file: { key: file_key, name: file_name } })
      } else if (type === 'post') {
        const post = postBodySchema.parse(content)
        const lines = post.content.map((line) =>
          line
            .map(({ text, href }) =>
              href && text !== href ? `${text ?? ''} ${href} ` : (text ?? ''),
            )
            .join(''),
        )
        items.push({ ...identity, text: [post.title, ...lines].filter(Boolean).join('\n') })
      } else {
        items.push({ ...identity, ...textBodySchema.parse(content) })
      }
    }
    return { items, nextPageToken: page.nextPageToken }
  }

  async readDocument(type: 'wiki' | 'docx' | 'doc', token: string): Promise<string> {
    if (type === 'wiki') {
      const url = new URL('/open-apis/wiki/v2/spaces/get_node', origin)
      url.searchParams.set('token', token)
      const { value } = await this.getData(url)
      const { node } = z
        .object({ node: z.object({ obj_type: nonempty, obj_token: nonempty, title: z.string() }) })
        .parse(value)
      if (node.obj_type !== 'docx' && node.obj_type !== 'doc') {
        throw new Error(`暂不能读取这种飞书知识库文档（${node.obj_type}）`)
      }
      const text = await this.readDocument(node.obj_type, node.obj_token)
      return [node.title, text].filter(Boolean).join('\n')
    }
    const encoded = encodeURIComponent(token)
    const path =
      type === 'docx'
        ? `/open-apis/docx/v1/documents/${encoded}/raw_content`
        : `/open-apis/doc/v2/${encoded}/raw_content`
    const { value } = await this.getData(new URL(path, origin))
    return z.object({ content: z.string() }).parse(value).content
  }

  async downloadFile(messageId: string, key: string) {
    const read = () => this.withActiveToken(() => this.readFile(messageId, key))
    try {
      return await read()
    } catch (cause) {
      if (!(cause instanceof FeishuAttachmentInterruptedError)) throw cause
      return read()
    }
  }

  private async readFile(messageId: string, key: string) {
    const path = `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}`
    const url = new URL(path, origin)
    url.searchParams.set('type', 'file')
    const response = await this.get(url)
    if (!response.ok || response.headers.get('content-type')?.startsWith('application/json')) {
      await this.parseData(response)
      throw new Error('飞书没有返回附件内容')
    }
    if (!response.body) throw new Error('飞书没有返回附件内容')
    const incomplete = () => new FeishuAttachmentInterruptedError(
      '飞书附件返回的内容不完整', response.status, null, response.headers.get('x-tt-logid'),
    )
    if (response.status === 206 || response.headers.has('content-range')) {
      await response.body.cancel()
      throw incomplete()
    }
    const contentLength = response.headers.get('content-length')
    if (Number(contentLength) > fileLimit) {
      await response.body.cancel()
      throw new Error('飞书附件超过 50 MiB，无法在后台读取')
    }
    // fetch 会自动解压；压缩响应的 Content-Length 不能与解压后的字节数比较。
    const encoding = response.headers.get('content-encoding')?.trim().toLowerCase()
    const expectedLength = contentLength !== null && (!encoding || encoding === 'identity')
      ? Number(contentLength)
      : null
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let length = 0
    try {
      for (;;) {
        const { done, value } = await reader.read().catch((cause: unknown) => {
          throw new FeishuAttachmentInterruptedError(
            '飞书附件传输中断',
            response.status,
            null,
            response.headers.get('x-tt-logid'),
            { cause },
          )
        })
        if (done) {
          if (expectedLength !== null && length !== expectedLength) throw incomplete()
          return Buffer.concat(chunks, length)
        }
        length += value.byteLength
        if (length > fileLimit) {
          await reader.cancel()
          throw new Error('飞书附件超过 50 MiB，无法在后台读取')
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
  }

  private async getPage<T extends z.ZodType>(
    path: string,
    itemSchema: T,
    pageToken?: string,
    query: Record<string, string> = {},
  ): Promise<FeishuPage<z.output<T>>> {
    const url = new URL(path, origin)
    url.search = new URLSearchParams({ page_size: '50', ...query }).toString()
    if (pageToken) url.searchParams.set('page_token', pageToken)
    const { value, status, logId } = await this.getData(url)
    const page = pageSchema(itemSchema).parse(value)
    if (!page.has_more) return { items: page.items, nextPageToken: null }
    if (!page.page_token || page.page_token === pageToken) {
      throw new FeishuApiError('飞书分页位置缺失或未推进', status, 0, logId)
    }
    return { items: page.items, nextPageToken: page.page_token }
  }

  private get(url: URL) {
    return requestFeishu(this.request, url, {
      headers: { Authorization: `Bearer ${this.userAccessToken}` },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
  }

  private getData(url: URL) {
    return this.withActiveToken(async () => this.parseData(await this.get(url)))
  }

  private async withActiveToken<T>(read: () => Promise<T>) {
    const token = this.userAccessToken
    try {
      return await read()
    } catch (cause) {
      // 99991668 也可能表示接口不支持个人令牌，只有明确失效才续期。
      if (
        !this.renew ||
        !(cause instanceof FeishuApiError) ||
        (cause.code !== 99991677 &&
          !(cause.code === 99991668 && cause.message.trim().toLowerCase() === 'token invalid'))
      ) {
        throw cause
      }
      this.userAccessToken = await this.renew(token)
      return read()
    }
  }

  private async parseData(response: Response) {
    const logId = response.headers.get('x-tt-logid')
    const envelope = envelopeSchema.safeParse(await readFeishuJson(response))
    if (!envelope.success) {
      throw new FeishuApiError('飞书返回了无法识别的响应', response.status, null, logId)
    }
    const { code, msg, data } = envelope.data
    if (!response.ok || code !== 0) {
      throw new FeishuApiError(
        msg.replaceAll(this.userAccessToken, '[已脱敏]'),
        response.status,
        code,
        logId,
      )
    }
    return { value: data, status: response.status, logId }
  }
}
