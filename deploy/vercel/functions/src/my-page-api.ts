import type { Pool } from 'pg'
import { lockActor } from './account-management.ts'
import { authSettings, expiredCookie, json, sessionFrom, writeAllowed } from './auth.ts'
import { sessionLifetimeSeconds, transaction } from './auth-store.ts'
import { brevoMailer } from './brevo.ts'
import { ApiError, id, requireThat, string } from './collaboration-data.ts'
import { databasePool } from './database.ts'
import { confirmEmailChange, issueEmailChange, readMyPage, reauthenticate, transferProject, withdrawAccount } from './my-page.ts'
import { signupEmail, signupKey, SignupThrottle } from './signup.ts'

export function myPageHandler(
  getPool: () => Pool = databasePool,
  getSettings = () => authSettings(process.env),
  getKey = () => signupKey(process.env.TEAMFLOW_SIGNUP_HMAC_KEY),
  getMailer = () => brevoMailer(process.env),
) {
  return async (request: Request): Promise<Response> => {
    const allow = { Allow: 'GET, HEAD, POST, OPTIONS', 'Cache-Control': 'private, no-store' }
    const head = request.method === 'HEAD'
    const write = request.method === 'POST'
    const error = (status: number, message: string, headers?: HeadersInit) =>
      head ? new Response(null, { status, headers: allow }) : json(status, { message }, headers)
    if (request.method === 'OPTIONS') return new Response(null, { headers: allow })
    if (!write && !head && request.method !== 'GET') return error(405, '지원하지 않는 요청입니다.', allow)
    if (write && !writeAllowed(request, getSettings())) return error(403, '허용되지 않은 요청입니다.')
    const session = sessionFrom(request)
    if (!session) return error(401, '다시 로그인해 주세요.')
    if (write && !/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) {
      return error(415, 'JSON 요청이 필요합니다.')
    }

    const input = write ? await request.json().catch(() => null) : null
    const action = input?.action
    const mail = action === 'email-code' ? getMailer() : null
    const key = action === 'email-code' || action === 'email-confirm' ? getKey() : null
    let delivery: { email: string; code: string } | undefined
    try {
      const response = await transaction(getPool(), async db => {
        const actor = await lockActor(db, session)
        if (!actor) return error(401, '다시 로그인해 주세요.')
        await db.query(`UPDATE public.teamflow_sessions
          SET expires_at = GREATEST(expires_at, clock_timestamp() + $2::int * interval '1 second')
          WHERE token_hash = $1`, [session, sessionLifetimeSeconds])
        if (!write) return head ? new Response(null, { headers: allow }) : json(200, await readMyPage(db, actor.id))
        if (action === 'profile') {
          const name = string(input.name, 50)!.trim()
          await db.query('UPDATE public.users SET name = $2 WHERE id = $1', [actor.id, name])
          return json(200, { name })
        }
        if (action === 'notifications') {
          requireThat(typeof input.enabled === 'boolean', 400)
          await db.query(`UPDATE public.users SET task_notifications_enabled = $2,
            task_notifications_since = CASE WHEN $2 THEN clock_timestamp() ELSE task_notifications_since END
            WHERE id = $1 AND task_notifications_enabled <> $2`, [actor.id, input.enabled])
          return json(200, { enabled: input.enabled })
        }

        if (action === 'email-code' || action === 'email-confirm') {
          const email = signupEmail(input.email)
          requireThat(email && email !== actor.email.toLowerCase(), 400)
          if (!key || (action === 'email-code' && !mail)) return error(503, '이메일 인증을 사용할 수 없습니다.')
          if (action === 'email-confirm') requireThat(typeof input.code === 'string' && /^\d{6}$/.test(input.code), 400)
          if (!await reauthenticate(db, actor, input.currentPassword)) return error(400, '현재 비밀번호를 확인해 주세요.')
          if (action === 'email-code') {
            delivery = { email, code: await issueEmailChange(db, key, actor.id, actor.access_revision, email) }
            return json(202, { resendAfterSeconds: 60 })
          }
          if (!await confirmEmailChange(db, key, actor.id, actor.access_revision, email, input.code)) {
            return error(422, '인증번호가 올바르지 않거나 만료되었습니다.')
          }
          return json(200, { message: '새 이메일로 다시 로그인해 주세요.' }, { 'Set-Cookie': expiredCookie })
        }

        if (action === 'transfer') {
          const project = id(input.projectId)
          const successor = id(input.successorId)
          if (!await reauthenticate(db, actor, input.currentPassword)) return error(400, '현재 비밀번호를 확인해 주세요.')
          await transferProject(db, actor.id, project, successor)
          return json(200, { message: '프로젝트 소유권을 이전했습니다.' })
        }
        if (action === 'withdraw') {
          if (actor.role === 'ADMIN') return error(403, '관리자 계정은 이 화면에서 탈퇴할 수 없습니다.')
          requireThat(input.confirmation === '회원 탈퇴', 400)
          if (!await reauthenticate(db, actor, input.currentPassword)) return error(400, '현재 비밀번호를 확인해 주세요.')
          await withdrawAccount(db, actor.id)
          return json(200, { message: '회원 탈퇴가 완료되었습니다.' }, { 'Set-Cookie': expiredCookie })
        }
        return error(400, '요청을 확인해 주세요.')
      })
      if (delivery && mail) {
        await mail(delivery.email, delivery.code, 'email-change')
      }
      return response
    } catch (exception) {
      if (exception instanceof SignupThrottle) return error(429, '잠시 뒤 다시 시도해 주세요.', { 'Retry-After': String(exception.seconds) })
      if (exception instanceof ApiError) {
        return error(exception.status, exception.status === 409
          ? action === 'withdraw' ? '소유한 프로젝트를 모두 이전한 후 탈퇴할 수 있습니다.' : '활성 상태의 참여 멤버를 선택해 주세요.'
          : exception.status === 404 ? '소유한 프로젝트를 찾을 수 없습니다.' : '입력한 정보를 확인해 주세요.')
      }
      const code = exception && typeof exception === 'object' && 'code' in exception ? exception.code : undefined
      if (code === '23505' && action === 'email-confirm') {
        return error(409, '이 이메일은 사용할 수 없습니다.')
      }
      console.error('TeamFlow: my page request failed', typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code) ? code : '')
      return error(503, '요청을 처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.')
    }
  }
}
