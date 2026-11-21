import sharp from 'sharp'

/** 与 DSH 相同，真实解码验证格式；不根据文件名或只有文件头判断可读。 */
export async function inspectImage(input: string | Buffer) {
  const image = sharp(input, { failOn: 'warning', limitInputPixels: false })
  const metadata = await image.metadata()
  const formats: Record<string, string> = {
    png: 'image/png',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
  }
  const contentType = formats[metadata.format ?? '']
  if (!contentType || !metadata.width || !metadata.height)
    throw new Error('图片必须是可解码的 PNG、JPEG、WebP 或 GIF')
  // metadata 只读头部；stats 会真实解码，截断或损坏图片必须报告失败。
  await image.stats()
  return { contentType, width: metadata.width, height: metadata.height }
}
