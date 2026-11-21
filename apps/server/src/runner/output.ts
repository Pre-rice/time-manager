import { open, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { agentExecutionResultSchema } from '@tm/shared/contracts'
import { readRunnerState, saveRunnerState } from './storage.js'

const streams = ['stdout', 'stderr'] as const
const journalSchema = z.strictObject({
  executionId: z.uuid(),
  attemptId: z.uuid(),
  result: agentExecutionResultSchema.nullable(),
  acknowledged: z.boolean(),
  output: z
    .object({
      stdout: z.number().int().nonnegative(),
      stderr: z.number().int().nonnegative(),
      pending: z
        .object({
          stream: z.enum(streams),
          offset: z.number().int().nonnegative(),
          data: z.string(),
        })
        .nullable(),
    })
    .default({ stdout: 0, stderr: 0, pending: null }),
})
type Journal = z.infer<typeof journalSchema>
type Output = NonNullable<Journal['output']['pending']> & { attemptId: string }

/** 发送前保存原始日志块，响应丢失或宿主重启后仍以完全相同的字节重传。 */
export class RunnerJournal {
  constructor(
    readonly path: string,
    readonly value: Journal,
  ) {}

  static async read(path: string) {
    const saved = await readRunnerState(path)
    return saved === null ? null : new RunnerJournal(path, journalSchema.parse(saved))
  }

  get directory() {
    return join(dirname(this.path), 'executions', this.value.executionId)
  }
  save() {
    return saveRunnerState(this.path, this.value)
  }

  async logBytes() {
    const totals = { stdout: 0, stderr: 0 }
    for (const stream of streams) {
      try {
        totals[stream] = (await stat(join(this.directory, stream))).size
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
      }
    }
    return totals
  }

  async upload(send: (input: Output) => Promise<unknown>) {
    let sent = false
    for (const stream of streams) {
      if (!this.value.output.pending) {
        let file
        try {
          file = await open(join(this.directory, stream), 'r')
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw cause
        }
        try {
          const offset = this.value.output[stream]
          const buffer = Buffer.alloc(32_768)
          const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
          if (!bytesRead) continue
          this.value.output.pending = {
            stream,
            offset,
            data: buffer.subarray(0, bytesRead).toString('base64'),
          }
          await this.save()
        } finally {
          await file.close()
        }
      }
      const pending = this.value.output.pending
      await send({ attemptId: this.value.attemptId, ...pending })
      this.value.output[pending.stream] = pending.offset + Buffer.byteLength(pending.data, 'base64')
      this.value.output.pending = null
      await this.save()
      sent = true
    }
    return sent
  }
}
