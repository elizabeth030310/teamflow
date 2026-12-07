import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { compare } from 'bcryptjs'
import type { PoolClient } from 'pg'
import { first, projectAccess, requireProject, requireThat, rows, shape } from './collaboration-data.ts'
import { reserve, SignupThrottle } from './signup.ts'

export async function readMyPage(db: PoolClient, user: string) {
  const profile = await first(db, `SELECT name, email, created_at::date::text AS joined_on, task_notifications_enabled
    FROM public.users WHERE id = $1`, [user])
  const projects = await rows(db, `SELECT p.id, p.name, p.owner_id = $1 AS owned,
    CASE WHEN p.owner_id = $1 THEN (
      SELECT jsonb_agg(jsonb_build_object('id', account.id::text, 'name', account.name) ORDER BY account.name, account.id)
      FROM public.project_members member JOIN public.users account ON account.id = member.user_id
      WHERE member.project_id = p.id AND member.status = 'ACCEPTED' AND account.id <> $1 AND account.account_status = 'ACTIVE'
    ) END AS successors FROM public.projects p
    WHERE ${projectAccess('p', '$1')} ORDER BY p.id`, [user])
  const tasks = await rows(db, `SELECT task.id, task.project_id, COALESCE(task.title, '제목 없는 업무') AS title,
    COALESCE(task.status, 'TODO') AS status,
    task.due_date::text AS due_date, p.name AS project_name
    FROM public.tasks task JOIN public.projects p ON p.id = task.project_id
    WHERE task.assignee_id = $1 AND ${projectAccess('p', '$1')}
    ORDER BY (task.status = 'DONE'), task.due_date NULLS LAST, task.id`, [user])
  const activities = await rows(db, `SELECT activity.id, activity.project_id, activity.task_title,
    activity.type, activity.created_at, p.name AS project_name
    FROM public.task_activities activity JOIN public.projects p ON p.id = activity.project_id
    WHERE activity.actor_id = $1 AND ${projectAccess('p', '$1')}
    ORDER BY activity.created_at DESC, activity.id DESC LIMIT 20`, [user])
  return {
    profile: shape(profile!),
    projects: projects.map(project => shape(project, 'id')),
    tasks: tasks.map(task => shape(task, 'id', 'project_id')),
    completed: tasks.filter(task => task.status === 'DONE').length,
    activities: activities.map(activity => shape(activity, 'id', 'project_id')),
  }
}

export async function reauthenticate(db: PoolClient, actor: { id: string; password: string }, password: unknown) {
  if (typeof password !== 'string' || !password.trim() || Buffer.byteLength(password) > 72) return false
  await reserve(db, 'my-page:password:' + actor.id, 15)
  return actor.password.startsWith('$2') && await compare(password, actor.password)
}

function mac(key: Buffer, user: string, email: string, salt: string, code: string) {
  return createHmac('sha256', key).update(JSON.stringify(['email-change', user, email, salt, code])).digest()
}

export async function issueEmailChange(db: PoolClient, key: Buffer, user: string, revision: string, email: string) {
  const previous = await first(db, `SELECT CEIL(EXTRACT(EPOCH FROM resend_at - clock_timestamp()))::int AS seconds
    FROM public.teamflow_email_changes WHERE user_id = $1`, [user])
  if (previous && previous.seconds > 0) throw new SignupThrottle(previous.seconds)
  const emailBucket = createHmac('sha256', key).update(email).digest('hex')
  await reserve(db, 'my-page:send:user:' + user, 5)
  await reserve(db, 'change:' + emailBucket, 5)
  await reserve(db, 'my-page:send:global', 100)
  const code = String(randomInt(1_000_000)).padStart(6, '0')
  const salt = randomUUID()
  await db.query(`INSERT INTO public.teamflow_email_changes
    (user_id, access_revision, salt, code_mac, expires_at, resend_at)
    VALUES ($1, $2, $3, $4, clock_timestamp() + interval '5 minutes', clock_timestamp() + interval '1 minute')
    ON CONFLICT (user_id) DO UPDATE SET access_revision = EXCLUDED.access_revision,
      salt = EXCLUDED.salt, code_mac = EXCLUDED.code_mac, expires_at = EXCLUDED.expires_at,
      resend_at = EXCLUDED.resend_at, failed_attempts = 0`, [user, revision, salt, mac(key, user, email, salt, code)])
  return code
}

export async function confirmEmailChange(db: PoolClient, key: Buffer, user: string, revision: string, email: string, code: string) {
  const challenge = await first(db, `SELECT salt, code_mac FROM public.teamflow_email_changes
    WHERE user_id = $1 AND access_revision = $2 AND failed_attempts < 5
      AND expires_at > clock_timestamp()`, [user, revision])
  if (!challenge) return false
  if (!timingSafeEqual(challenge.code_mac, mac(key, user, email, challenge.salt, code))) {
    await db.query('UPDATE public.teamflow_email_changes SET failed_attempts = failed_attempts + 1 WHERE user_id = $1', [user])
    return false
  }
  await db.query('UPDATE public.users SET email = $2, access_revision = access_revision + 1 WHERE id = $1', [user, email])
  await clearAccountCredentials(db, user)
  return true
}

async function clearAccountCredentials(db: PoolClient, user: string) {
  await db.query('DELETE FROM public.teamflow_sessions WHERE user_id = $1', [user])
  await db.query('DELETE FROM public.teamflow_email_changes WHERE user_id = $1', [user])
}

export async function transferProject(db: PoolClient, user: string, project: number, successor: number) {
  requireThat(String(successor) !== user, 400)
  const active = await first(db, `SELECT id FROM public.users WHERE id = $1 AND account_status = 'ACTIVE' FOR SHARE`, [successor])
  requireThat(active, 409)
  await requireProject(db, project, Number(user), true, true)
  const member = await first(db, `SELECT 1 FROM public.project_members
    WHERE project_id = $1 AND user_id = $2 AND status = 'ACCEPTED'`, [project, successor])
  requireThat(member, 409)
  await db.query('UPDATE public.projects SET owner_id = $2 WHERE id = $1', [project, successor])
  await db.query(`INSERT INTO public.project_members (project_id, user_id, status) VALUES ($1, $2, 'ACCEPTED')
    ON CONFLICT (project_id, user_id) DO UPDATE SET status = 'ACCEPTED'`, [project, user])
}

export async function withdrawAccount(db: PoolClient, user: string) {
  requireThat(!await first(db, 'SELECT 1 FROM public.projects WHERE owner_id = $1 LIMIT 1', [user]), 409)
  await db.query(`UPDATE public.users SET name = '탈퇴한 사용자', email = $2, password = $3,
    account_status = 'WITHDRAWN', access_revision = access_revision + 1 WHERE id = $1`,
  [user, `withdrawn-${randomUUID()}@account.invalid`, randomUUID()])
  await db.query(`UPDATE public.task_activities SET actor_name = '탈퇴한 사용자' WHERE actor_id = $1`, [user])
  await db.query('UPDATE public.tasks SET assignee_id = NULL WHERE assignee_id = $1', [user])
  await clearAccountCredentials(db, user)
}
