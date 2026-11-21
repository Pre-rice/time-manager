import type { ModelMessage } from 'ai'
import type { AppDeps } from '../../types.js'
import { AgentDeliveriesService } from './deliveries.js'

/** 参考 DSH imageReadContent：文字与图片并列，仅在发给模型时展开固定附件。 */
export async function resolveModelImages(deps: AppDeps, userId: string, messages: ModelMessage[]) {
  const deliveries = new AgentDeliveriesService(deps)
  return Promise.all(
    messages.map(async (message): Promise<ModelMessage> => {
      if (message.role !== 'tool') return message
      return {
        ...message,
        content: await Promise.all(
          message.content.map(async (part) => {
            if (
              part.type !== 'tool-result' ||
              part.toolName !== 'local_tool' ||
              part.output.type !== 'json'
            )
              return part
            const value = part.output.value as {
              executionId?: string
              outcome?: string
              result?: { type?: string }
            } | null
            if (
              !value ||
              value.outcome !== 'succeeded' ||
              value.result?.type !== 'read_image' ||
              !value.executionId
            )
              return part
            const image = await deliveries.modelImage(userId, value.executionId)
            return {
              ...part,
              output: {
                type: 'content' as const,
                value: [
                  { type: 'text' as const, text: JSON.stringify(value) },
                  {
                    type: 'file' as const,
                    mediaType: image.contentType,
                    data: { type: 'data' as const, data: image.data },
                  },
                ],
              },
            }
          }),
        ),
      }
    }),
  )
}
