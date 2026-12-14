import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'

const [temporary, mode, pageList = ''] = process.argv.slice(2)
const expectedPages = pageList ? pageList.split(',').map(Number) : []
const pages = (await readFile(join(temporary, 'text.txt'), 'utf8')).split('\f')
if (pages.at(-1) === '') pages.pop()
if (pages.length === 0) throw new Error('无法从 PDF 读取任何页面')

const missingText = pages.flatMap((text, index) => (text.trim() ? [] : [index + 1]))
const rendered = (await readdir(temporary))
  .flatMap((name) => {
    const match = /^page-(\d+)\.png$/.exec(name)
    return match ? [{ page: Number(match[1]), path: join(temporary, name) }] : []
  })
  .sort((a, b) => a.page - b.page)
if (
  rendered.length !== expectedPages.length ||
  rendered.some(({ page }, index) => page !== expectedPages[index] || page > pages.length)
)
  throw new Error('PDF 渲染页与提取的页码不一致')

const images = []
const reviews = []
if (mode === 'review') {
  const width = 540
  const height = 760
  for (let offset = 0; offset < rendered.length; offset += 4) {
    const group = rendered.slice(offset, offset + 4)
    const columns = Math.min(2, group.length)
    const tiles = await Promise.all(
      group.map(async ({ path }, index) => ({
        input: await sharp(path)
          .resize(width, height, { fit: 'contain', background: 'white' })
          .png()
          .toBuffer(),
        left: (index % columns) * width,
        top: Math.floor(index / columns) * height,
      })),
    )
    const path = join(temporary, `review-${group[0].page}.webp`)
    await sharp({
      create: {
        width: width * columns,
        height: height * Math.ceil(group.length / columns),
        channels: 3,
        background: '#ececec',
      },
    })
      .composite(tiles)
      .webp({ lossless: true, effort: 1 })
      .toFile(path)
    reviews.push({ pages: group.map(({ page }) => page), path })
  }
}

for (const { page, path } of rendered) {
  const png = await readFile(path)
  const image = sharp(png)
  const webp = await image.clone().webp({ lossless: true, effort: 1 }).toBuffer()
  const entry = { page, path }
  if (webp.length < png.length) {
    const prefix = mode === 'review' ? 'page' : 'scan'
    const compressed = join(temporary, `${prefix}-${page}.webp`)
    await writeFile(compressed, webp)
    entry.path = compressed
  }
  if (mode === 'source') {
    const { width, height } = await image.metadata()
    // 保留完整页；仅为大片纯白留边提供等像素局部图。
    const { data, info } = await image
      .trim({ background: '#ffffff', threshold: 0, lineArt: true })
      .extend({ top: 24, bottom: 24, left: 24, right: 24, background: 'white' })
      .webp({ lossless: true, effort: 1 })
      .toBuffer({ resolveWithObject: true })
    if (info.width * info.height < width * height * 0.65) {
      entry.focusPath = join(temporary, `focus-${page}.webp`)
      await writeFile(entry.focusPath, data)
    }
  }
  images.push(entry)
}

console.log(JSON.stringify({ pages: pages.length, missingText, images, reviews }))
for (const [index, text] of pages.entries()) {
  if (text.trim()) console.log(`\n--- 第 ${index + 1} 页 ---\n${text.trimEnd()}`)
}
