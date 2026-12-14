import { execFile } from 'node:child_process'
import { SaxesParser } from 'saxes'
import { fromBufferPromise } from 'yauzl'
import { feishuAttachmentExtension, type FeishuMessage, type FeishuReadClient } from './api.js'

const textLimit = 160_000
const documentLink = /https:\/\/(?:[a-z0-9-]+\.)*feishu\.cn\/(wiki|docx|doc)\/([a-z0-9]+)(?=$|[^a-z0-9_/-])/gi

function checkedText(text: string) {
  const content = text.trim()
  if (!content) throw new Error('未读取到可提取的文字')
  if (content.length > textLimit) throw new Error('通知的正文过长，未交给助手提取')
  return content
}

export function feishuDocumentLinks(text: string) {
  return [...new Set(Array.from(text.matchAll(documentLink), ([url]) => url))]
}

export async function readFeishuContent(
  getClient: () => Promise<FeishuReadClient>,
  message: Pick<FeishuMessage, 'id' | 'text' | 'file'>,
) {
  if (message.file) {
    const { key, name } = message.file
    // 旧版本可能已受理这类不参与提取的附件，直接结束其处理。
    const extension = feishuAttachmentExtension(name)
    if (!extension) return null
    const bytes = await (await getClient()).downloadFile(message.id, key)
    const text =
      extension === '.pdf'
        ? await readPdf(bytes)
        : extension === '.docx'
          ? await readWord(bytes)
          : extension === '.xlsx'
            ? await readSpreadsheet(bytes)
            : new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    // 空文件和没有文字层的 PDF 无需提取。解码或解析实际失败时仍保留错误。
    if (!/[^\s\p{Cf}]/u.test(text)) return null
    return checkedText(`附件：${name}\n${checkedText(text)}`)
  }

  const documents = new Map<string, ['wiki' | 'docx' | 'doc', string]>()
  for (const [, type, token] of message.text.matchAll(documentLink)) {
    const kind = type!.toLowerCase() as 'wiki' | 'docx' | 'doc'
    documents.set(`${kind}/${token!}`, [kind, token!])
  }
  if (documents.size > 10) throw new Error('一条通知包含超过 10 个飞书云文档，未交给助手提取')
  if (!documents.size) return message.text

  const client = await getClient()
  let text = message.text
  for (const [type, token] of documents.values()) {
    text = checkedText(`${text}\n\n云文档正文：\n${checkedText(await client.readDocument(type, token))}`)
  }
  return text
}

function readPdf(bytes: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'pdftotext',
      ['-layout', '-enc', 'UTF-8', '-', '-'],
      { timeout: 45_000, maxBuffer: textLimit * 4, windowsHide: true },
      (error, stdout) => {
        if (error?.code === 'ENOENT') reject(new Error('服务端需要安装 pdftotext 才能读取 PDF'))
        else if (error) reject(new Error('PDF 文字提取失败'))
        else resolve(stdout)
      },
    )
    // PDF 损坏时进程可能提前关闭 stdin，提取失败由进程退出结果报告。
    child.stdin?.on('error', () => {})
    child.stdin?.end(bytes)
  })
}

async function readWord(bytes: Buffer) {
  const archive = await fromBufferPromise(bytes)
  try {
    for await (const entry of archive.eachEntry()) {
      if (entry.fileName !== 'word/document.xml') continue
      if (entry.uncompressedSize > 8 * 1024 * 1024) {
        throw new Error('Word 正文 XML 超过可读取大小')
      }
      const stream = await archive.openReadStreamPromise(entry)
      const parser = new SaxesParser({ xmlns: true })
      const chunks: string[] = []
      const wordNamespace = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
      let inText = false
      parser.on('doctype', () => { throw new Error('Word 正文包含不支持的 DTD') })
      parser.on('opentag', (tag) => {
        if (tag.uri !== wordNamespace) return
        if (tag.local === 't') inText = true
        if (tag.local === 'tab') chunks.push('\t')
        if (tag.local === 'br') chunks.push('\n')
      })
      parser.on('text', (text) => { if (inText) chunks.push(text) })
      parser.on('closetag', (tag) => {
        if (tag.uri !== wordNamespace) return
        if (tag.local === 't') inText = false
        if (tag.local === 'p') chunks.push('\n')
      })
      const decoder = new TextDecoder('utf-8', { fatal: true })
      for await (const chunk of stream) parser.write(decoder.decode(chunk, { stream: true }))
      parser.write(decoder.decode()).close()
      return chunks.join('')
    }
    throw new Error('Word 文件缺少正文 XML')
  } finally {
    archive.close()
  }
}

async function readSpreadsheet(bytes: Buffer) {
  const archive = await fromBufferPromise(bytes)
  try {
    // 表格解析库会读取整个工作簿，先限制解包大小再交给它。
    let size = 0
    for await (const entry of archive.eachEntry()) {
      size += entry.uncompressedSize
      if (size > 16 * 1024 * 1024) throw new Error('Excel 解包后超过可读取大小')
    }
  } finally {
    archive.close()
  }
  // 保留单元格显示的日期、钟点和时长，避免把空缺的日期或时刻补成 Excel 纪元和午夜。
  const { read: readXlsx } = await import('xlsx')
  const book = readXlsx(bytes, { dense: true, cellFormula: false, cellHTML: false, dateNF: 'yyyy-mm-dd' })
  const lines: string[] = []
  let length = 0
  for (const name of book.SheetNames) {
    let title = `${name}\n`
    book.Sheets[name]?.['!data']?.forEach((row) => {
      const line = row.map((cell) => {
        if (cell.v !== undefined && cell.w === undefined) throw new Error('Excel 单元格显示值无法读取')
        return cell.w ?? ''
      }).join('\t')
      if (!line.trim()) return
      length += title.length + line.length + 1
      if (length > textLimit) throw new Error('通知的正文过长，未交给助手提取')
      lines.push(title + line)
      title = ''
    })
    if (!title) {
      lines.push('')
      length++
    }
  }
  return lines.join('\n')
}
