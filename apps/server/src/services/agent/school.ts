import { authenticate, ELEARNING_TARGET, type FudanSession } from '@tm/shared/elearning/fetch'
import { publicSourceUrl } from '@tm/shared/elearning/materials'
import { CredentialsService } from '../credentials.js'
import { createRedactor, failureOf } from '../fudanSync/redact.js'
import { StateConflictError, ValidationError } from '../../lib/errors.js'
import type { AppDeps } from '../../types.js'

export function schoolRedactor(
  deps: AppDeps,
  payload: { username: string; password: string },
  session?: FudanSession,
) {
  const secrets = [
    payload.username,
    payload.password,
    deps.env.CREDENTIAL_MASTER_KEY,
    deps.env.SESSION_SECRET,
    deps.env.DATABASE_URL,
  ]
  return (text: string) => {
    const cookies = session?.cookieHeader() ?? ''
    const values = [
      cookies,
      ...cookies.split(';').map((cookie) => cookie.slice(cookie.indexOf('=') + 1).trim()),
      ...secrets,
    ]
    return createRedactor(
      values.flatMap((value) => [
        value,
        encodeURIComponent(value),
        JSON.stringify(value).slice(1, -1),
      ]),
    )(text)!.replace(/https?:\/\/[^\s"'<>\\]+/g, (address) => {
      try {
        return publicSourceUrl(address)
      } catch {
        return '[已隐藏下载地址]'
      }
    })
  }
}

/** 学校受控调用共用认证和脱敏，不把下载签名或账号凭据写入普通错误。 */
export async function withSchoolSession<T>(
  deps: AppDeps,
  userId: string,
  signal: AbortSignal,
  assertActive: () => void,
  work: (session: FudanSession, scrub: (text: string) => string) => Promise<T>,
) {
  const payload = await new CredentialsService(deps).getFudanPayload(userId)
  if (!payload) throw new StateConflictError('请先配置复旦凭据', { credential: 'fudan' })
  let session: FudanSession | undefined
  try {
    session = await (deps.elearningAuthenticate ?? authenticate)({
      ...payload,
      target: ELEARNING_TARGET,
      signal: signal,
    })
    return await work(session, schoolRedactor(deps, payload, session))
  } catch (cause) {
    assertActive()
    const scrub = schoolRedactor(deps, payload, session)
    const detail = failureOf(cause, { source: 'fudan_elearning', itemRef: null })
    const details = cause instanceof ValidationError ? { ...detail, actual: cause.details } : detail
    const scrubValues = (value: unknown): unknown =>
      typeof value === 'string'
        ? scrub(value)
        : Array.isArray(value)
          ? value.map(scrubValues)
          : value && typeof value === 'object'
            ? Object.fromEntries(
                Object.entries(value).map(([key, item]) => [key, scrubValues(item)]),
              )
            : value
    if (cause instanceof StateConflictError)
      throw new StateConflictError(scrub(cause.message), scrubValues(cause.details))
    throw new ValidationError(`学校作业操作失败：${scrub(detail.message)}`, scrubValues(details))
  }
}
