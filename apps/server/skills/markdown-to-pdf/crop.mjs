import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'

const [source, ...regions] = process.argv.slice(2)
if (!source || regions.length === 0)
  throw new Error('用法：node crop.mjs <页图路径> <左,上,右,下> […]，坐标为百分比')

const image = sharp(await readFile(source))
const { width, height } = await image.metadata()
const rectangles = regions.map((region) => {
  if (!/^\d{1,3}(\.\d{1,3})?(,\d{1,3}(\.\d{1,3})?){3}$/.test(region))
    throw new Error(`无效裁切区域：${region}`)
  const [left, top, right, bottom] = region.split(',').map(Number)
  if (left >= right || top >= bottom || right > 100 || bottom > 100)
    throw new Error(`裁切区域超出页面或为空：${region}`)
  const x = Math.floor((left * width) / 100)
  const y = Math.floor((top * height) / 100)
  return {
    left: x,
    top: y,
    width: Math.ceil((right * width) / 100) - x,
    height: Math.ceil((bottom * height) / 100) - y,
  }
})

const directory = await mkdtemp(join(tmpdir(), 'tm-pdf-crop-'))
const images = []
for (const [index, rectangle] of rectangles.entries()) {
  const path = join(directory, `region-${index + 1}.webp`)
  await image.clone().extract(rectangle).webp({ lossless: true, effort: 1 }).toFile(path)
  images.push({ region: regions[index], path })
}
console.log(JSON.stringify({ images }))
