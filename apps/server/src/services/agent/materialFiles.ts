import { createHash, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { Agent } from 'undici'
import ipaddr from 'ipaddr.js'
import type { FudanSession } from '@tm/shared/elearning/fetch'
import { ValidationError } from '../../lib/errors.js'

export const ACCOUNT_LIMIT = 1_073_741_824

export function materialStorageRoot(configured?: string) {
  const base =
    process.platform === 'win32'
      ? (process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'))
      : join(homedir(), '.local', 'share')
  return configured ?? join(base, 'TimeManager', 'artifacts')
}

/** 同时检查字面 IP 与实际连接时的 DNS，防止外域签名跳转进入内网。 */
export function validateDownloadUrl(value: string) {
  const url = new URL(value)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (url.port && url.port !== '443') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local')
  )
    throw new ValidationError('附件下载目标不是允许的公网 HTTPS 地址', null)
  if (isIP(host) && ipaddr.process(host).range() !== 'unicast')
    throw new ValidationError('附件下载目标属于保留或内网地址', null)
  return url
}

export async function publicAddresses(
  hostname: string,
  resolveAddresses: (
    hostname: string,
    options: { all: true; verbatim: true },
  ) => Promise<{ address: string; family: number }[]> = lookup,
  schoolOrigin?: string,
) {
  const records = await resolveAddresses(hostname, { all: true, verbatim: true })
  // 学校域名可能同时返回校内 IPv4 与公网 IPv6；连接器只获得核验过的公网地址。
  const allowed = records.filter(
    (record) =>
      ipaddr.process(record.address).range() === 'unicast' ||
      (schoolOrigin === 'https://elearning.fudan.edu.cn' &&
        hostname === 'elearning.obs.fudan.edu.cn' &&
        record.family === 4 &&
        ipaddr.process(record.address).range() === 'private'),
  )
  if (allowed.length === 0)
    throw new Error(
      `附件域名没有可用的公网地址，拒绝连接保留或内网地址；DNS 返回：${
        records
          .map((record) => `${record.address} (${ipaddr.process(record.address).range()})`)
          .join(', ') || '无记录'
      }`,
    )
  return allowed
}

export function publicDispatcher(schoolOrigin: string) {
  return new Agent({
    connect: {
      lookup: (hostname, options, callback) => {
        void publicAddresses(hostname, lookup, schoolOrigin)
          .then((records) => {
            // 把核验过的地址直接交给连接器，不再二次解析。
            if (options.all) callback(null, records)
            else callback(null, records[0]!.address, records[0]!.family)
          })
          .catch((error) =>
            callback(error instanceof Error ? error : new Error(String(error)), '', 4),
          )
      },
    },
  })
}

export async function withFileResponse<T>(
  session: FudanSession,
  address: string,
  signal: AbortSignal,
  consume: (response: Response) => Promise<T>,
  externalFetch?: typeof fetch,
): Promise<T> {
  const origin = new URL(session.target.baseUrl).origin
  let url = validateDownloadUrl(address)
  for (let hops = 0; hops <= 5; hops++) {
    signal.throwIfAborted()
    const dispatcher = url.origin === origin || externalFetch ? undefined : publicDispatcher(origin)
    let response: Response | undefined
    try {
      response =
        url.origin === origin
          ? await session.fetchBinary(url.toString(), signal)
          : await (externalFetch ?? fetch)(url, {
              redirect: 'manual',
              signal,
              ...(dispatcher ? { dispatcher } : {}),
              // Node、undici 与客户端 RPC 的 RequestInit 声明不同，仅在此网络边界适配。
            } as unknown as NonNullable<Parameters<typeof fetch>[1]>)
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        if (!location)
          throw new ValidationError('附件跳转缺少 Location', { status: response.status })
        const next = validateDownloadUrl(new URL(location, url).toString())
        if (/\/(?:login|authserver|idp)(?:\/|$)/i.test(next.pathname))
          throw new ValidationError('附件下载跳回登录页，会话或权限失效', {
            status: response.status,
          })
        url = next
      } else {
        if (!response.ok) {
          const reader = response.body?.getReader()
          let actual = ''
          if (reader) {
            try {
              const sample = await reader.read()
              actual = sample.value ? new TextDecoder().decode(sample.value).slice(0, 2000) : ''
            } finally {
              await reader.cancel().catch(() => undefined)
              reader.releaseLock()
            }
          }
          throw new ValidationError(`附件下载 HTTP ${response.status}`, {
            actual,
          })
        }
        return await consume(response)
      }
    } catch (cause) {
      if (cause instanceof TypeError && cause.message === 'fetch failed') {
        const chain: { name: string; message: string; code?: unknown }[] = []
        let current: unknown = cause
        while (current instanceof Error && chain.length < 5) {
          chain.push({
            name: current.name,
            message: current.message,
            ...('code' in current ? { code: current.code } : {}),
          })
          current = current.cause
        }
        throw new ValidationError('附件下载连接失败', { host: url.hostname, causes: chain })
      }
      throw cause
    } finally {
      try {
        if (response?.body && !response.body.locked)
          await response.body.cancel().catch(() => undefined)
      } finally {
        if (dispatcher) await dispatcher.close()
      }
    }
  }
  throw new ValidationError('附件下载跳转超过5次', null)
}

export class MaterialFileStore {
  constructor(private readonly root: string) {}

  private path(userId: string, id: string) {
    if (![userId, id].every((value) => /^[a-f0-9-]{36}$/i.test(value)))
      throw new Error('资料存储标识非法')
    return join(this.root, userId, id)
  }

  async save(
    userId: string,
    id: string,
    response: Response,
    expected: { size: number; contentType: string },
    assertActive: () => void,
    schoolSource = true,
  ) {
    if (!Number.isSafeInteger(expected.size) || expected.size < 0)
      throw new ValidationError('附件元信息长度无效', { size: expected.size })
    if (!response.body) throw new ValidationError('附件响应没有文件内容', null)
    const declared = response.headers.get('content-length')
    if (
      declared !== null &&
      !response.headers.get('content-encoding') &&
      Number(declared) !== expected.size
    )
      throw new ValidationError('附件响应声明长度与元信息不符', {
        declared,
        expected: expected.size,
      })
    const target = this.path(userId, id)
    await mkdir(join(this.root, userId), { recursive: true, mode: 0o700 })
    const temporary = `${target}.${randomUUID()}.partial`
    const handle = await open(temporary, 'wx', 0o600)
    const reader = response.body.getReader()
    const hash = createHash('sha256')
    let size = 0
    let head = Buffer.alloc(0)
    let closed = false
    try {
      while (true) {
        assertActive()
        const part = await reader.read()
        if (part.done) break
        assertActive()
        size += part.value.byteLength
        if (size > expected.size)
          throw new ValidationError('附件实际长度超过文件元信息', {
            size,
            expected: expected.size,
          })
        if (head.length < 4096)
          head = Buffer.concat([head, Buffer.from(part.value)]).subarray(0, 4096)
        hash.update(part.value)
        await handle.writeFile(part.value)
      }
      if (size !== expected.size)
        throw new ValidationError('附件下载不完整，实际长度与元信息不符', {
          size,
          expected: expected.size,
        })
      const text = head.toString('utf8').trimStart()
      const contentType = expected.contentType.split(';')[0]!.toLowerCase()
      if (
        schoolSource &&
        /^(?:<!doctype html|<(?:html|head|body|form|title)\b)/i.test(text) &&
        (contentType !== 'text/html' ||
          /<input\b[^>]*\btype\s*=\s*["']?password\b|<form\b[^>]*\baction\s*=\s*["'][^"']*\/(?:login|authserver)\b/i.test(
            text,
          ))
      )
        throw new ValidationError('附件返回了登录页或错误 HTML，未保存为文件', {
          actual: text.slice(0, 1000),
        })
      const magic: Record<string, boolean> = {
        'application/pdf': head.subarray(0, 5).toString() === '%PDF-',
        'image/png': head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
        'image/jpeg': head[0] === 255 && head[1] === 216 && head[2] === 255,
        'application/zip': head[0] === 80 && head[1] === 75,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
          head[0] === 80 && head[1] === 75,
      }
      if (magic[contentType] === false)
        throw new ValidationError('附件文件头与声明格式不符', { contentType })
      assertActive()
      await handle.close()
      closed = true
      await rename(temporary, target)
      return { size, sha256: hash.digest('hex') }
    } finally {
      try {
        if (!closed) await handle.close()
      } finally {
        // 流可能已经抛错；清理不覆盖原本的读取错误。
        await reader.cancel().catch(() => undefined)
        reader.releaseLock()
        await rm(temporary, { force: true })
      }
    }
  }

  private async checkedFile(
    userId: string,
    id: string,
    expected: { size: number; sha256: string },
    destination?: Buffer,
  ) {
    let file
    try {
      file = await open(this.path(userId, id), 'r')
    } catch (cause) {
      throw new ValidationError('资料原件无法读取', {
        id,
        code:
          cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
            ? cause.code
            : 'UNKNOWN',
      })
    }
    try {
      const before = await file.stat()
      const hash = createHash('sha256')
      const buffer = Buffer.alloc(64 * 1024)
      let size = 0
      while (true) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, size)
        if (!bytesRead) break
        const nextSize = size + bytesRead
        if (nextSize > expected.size) {
          size = nextSize
          break
        }
        const chunk = buffer.subarray(0, bytesRead)
        hash.update(chunk)
        destination?.set(chunk, size)
        size = nextSize
      }
      const after = await file.stat()
      if (
        !before.isFile() ||
        size !== expected.size ||
        hash.digest('hex') !== expected.sha256 ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs
      )
        throw new ValidationError('资料原件大小或摘要与记录不符', { id })
      return file
    } catch (cause) {
      await file.close()
      throw cause
    }
  }

  async verify(userId: string, id: string, expected: { size: number; sha256: string }) {
    await (await this.checkedFile(userId, id, expected)).close()
  }

  /** 返回本次实际参与校验的字节，供需要固定快照的调用方直接使用。 */
  async readBytes(userId: string, id: string, expected: { size: number; sha256: string }) {
    const bytes = Buffer.allocUnsafe(expected.size)
    await (await this.checkedFile(userId, id, expected, bytes)).close()
    return bytes
  }

  async read(userId: string, id: string, expected: { size: number; sha256: string }) {
    const file = await this.checkedFile(userId, id, expected)
    return Readable.toWeb(
      file.createReadStream({ start: 0, autoClose: true }),
    ) as ReadableStream<Uint8Array>
  }

  async remove(userId: string, id: string) {
    await rm(this.path(userId, id), { force: true })
  }

  /** 只清理这一未完成尝试的残片，不扫描或删除其他资料。 */
  async discard(userId: string, id: string) {
    const directory = join(this.root, userId)
    await this.remove(userId, id)
    let entries: string[]
    try {
      entries = await readdir(directory)
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return
      throw cause
    }
    for (const entry of entries)
      if (entry.startsWith(`${id}.`) && /^[a-f0-9-]{36}\.[a-f0-9-]{36}\.partial$/i.test(entry))
        await rm(join(directory, entry), { force: true })
  }
}
