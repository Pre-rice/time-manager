import type { ModelMessage } from 'ai'
import type { AppDeps } from '../../types.js'
import { AgentDeliveriesService } from './deliveries.js'

type ToolPart = Extract<ModelMessage, { role: 'tool' }>['content'][number]

function imageReceipt(part: ToolPart) {
  if (part.type !== 'tool-result' || part.toolName !== 'local_tool' || part.output.type !== 'json')
    return null
  const value = part.output.value as {
    executionId?: string
    outcome?: string
    result?: { type?: string }
  } | null
  if (value?.outcome !== 'succeeded' || value.result?.type !== 'read_image' || !value.executionId)
    return null
  return { id: value.executionId, value, part }
}

/** 参考 DSH imageReadContent：文字与图片并列，仅在发给模型时展开固定附件。 */
export async function resolveModelImages(deps: AppDeps, userId: string, messages: ModelMessage[]) {
  const ids = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'tool') continue
    for (const part of message.content) {
      const receipt = imageReceipt(part)
      if (receipt) ids.add(receipt.id)
    }
  }
  if (!ids.size) return messages
  const images = await new AgentDeliveriesService(deps).modelImages(userId, [...ids])
  const firstReceipts = new Map<string, string>()
  return messages.map((message): ModelMessage => {
    if (message.role !== 'tool') return message
    return {
      ...message,
      content: message.content.map((part): ToolPart => {
        const receipt = imageReceipt(part)
        if (!receipt) return part
        const image = images.get(receipt.id)!
        const firstReceipt = firstReceipts.get(image.sha256)
        if (firstReceipt)
          return {
            ...receipt.part,
            output: {
              type: 'content',
              value: [
                {
                  type: 'text',
                  text: JSON.stringify({ ...receipt.value, sameImageAs: firstReceipt }),
                },
              ],
            },
          }
        firstReceipts.set(image.sha256, receipt.id)
        return {
          ...receipt.part,
          output: {
            type: 'content',
            value: [
              { type: 'text', text: JSON.stringify(receipt.value) },
              {
                type: 'file',
                mediaType: image.contentType,
                data: { type: 'data', data: image.data },
              },
            ],
          },
        }
      }),
    }
  })
}
