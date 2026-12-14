import { open, readFile, unlink } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import sharp from 'sharp'

async function main() {
  const [source, output, ...images] = process.argv.slice(2)
  const isMarkdown = (path) => path && /^\.(md|markdown)$/i.test(extname(path))
  if (!isMarkdown(source) || !isMarkdown(output) || !images.length || images.length % 2)
    throw new Error('用法：node embed.mjs <草稿.md> <新源稿.md> <引用名> <图片路径> […]')

  const markdown = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(source))
  if (!markdown.trim()) throw new Error('Markdown 草稿为空')
  const existing = new Set(
    Array.from(markdown.matchAll(/^ {0,3}\[([a-z\d_-]+)\]:/gim), ([, label]) =>
      label.toLowerCase(),
    ),
  )
  const definitions = []
  for (let index = 0; index < images.length; index += 2) {
    const [label, path] = images.slice(index, index + 2)
    if (!/^[a-z][a-z\d_-]*$/i.test(label)) throw new Error(`无效插图引用名：${label}`)
    if (existing.has(label.toLowerCase())) throw new Error(`插图引用已存在：${label}`)
    existing.add(label.toLowerCase())
    let bytes = await readFile(path)
    const image = sharp(bytes)
    let { format } = await image.metadata()
    if (format === 'svg') {
      bytes = await image.png().toBuffer()
      format = 'png'
    }
    if (!['png', 'jpeg', 'gif', 'webp'].includes(format))
      throw new Error(`不支持的图片格式：${path}`)
    definitions.push(`[${label}]: data:image/${format};base64,${bytes.toString('base64')}`)
  }

  const path = resolve(output)
  const file = await open(path, 'wx')
  try {
    try {
      await file.writeFile(`${markdown}\n\n${definitions.join('\n')}\n`, 'utf8')
    } finally {
      await file.close()
    }
  } catch (error) {
    await unlink(path)
    throw error
  }
  console.log(JSON.stringify({ path, images: definitions.length }))
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
