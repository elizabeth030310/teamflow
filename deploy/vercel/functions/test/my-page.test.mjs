import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import test from 'node:test'
import { hash } from 'bcryptjs'
import pg from 'pg'
import { authSettings } from '../src/auth.ts'
import { myPageHandler } from '../src/my-page-api.ts'
import { notificationsApi } from '../src/notifications.ts'

const origin = 'https://teamflow.test'
const settings = () => authSettings({ TEAMFLOW_AUTH_ORIGINS: origin })
const cookieFor = token => '__Host-teamflow-session=' + token
const makeRequest = (token, body, overrides = {}) => {
  const headers = {
    ...(token && { Cookie: cookieFor(token) }),
    ...(body && { 'Content-Type': 'application/json', 'X-TeamFlow-Request': '1', Origin: origin }),
    ...overrides.headers,
  }
  return new Request(origin + '/api/auth/my-page', {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), ...overrides, headers,
  })
}

test('my page rejects unauthenticated, cross-origin and unsupported requests before connecting', async () => {
  const handler = myPageHandler(() => assert.fail('Unexpected DB call'), settings)
  const token = randomBytes(32).toString('base64url')
  assert.equal((await handler(makeRequest(null))).status, 401)
  assert.equal((await handler(makeRequest(token, { action: 'withdraw' }, { headers: { Origin: 'https://other.test' } }))).status, 403)
  assert.equal((await handler(makeRequest(token, { action: 'profile' }, { headers: { 'Content-Type': 'text/plain' } }))).status, 415)
  assert.equal((await handler(makeRequest(token, undefined, { method: 'DELETE' }))).status, 405)
})

const port = Number(process.env.TEAMFLOW_MY_PAGE_TEST_PORT || 0)

test('my page applies account changes transactionally with the restricted application role', { skip: !port }, async context => {
  const config = { host: '127.0.0.1', port, database: 'neondb', connectionTimeoutMillis: 4000 }
  const owner = new pg.Pool({ ...config, user: 'teamflow_mypage_test' })
  const app = new pg.Pool({ ...config, user: 'teamflow_preview_app' })
  context.after(async () => { await Promise.all([owner.end(), app.end()]) })
  const { rows: [fixture] } = await owner.query(`SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper
  ) AND NOT EXISTS (SELECT 1 FROM public.users) AS ready`)
  assert.equal(fixture.ready, true, 'Use a fresh disposable test cluster')

  const password = 'integration-test-password'
  const encrypted = await hash(password, 4)
  await owner.query(`INSERT INTO public.users (id, name, email, password, created_at) VALUES
    (101, '내 이름', 'owner@example.test', $1, '2024-02-29 04:00:00'),
    (102, '팀원', 'member@example.test', $1, LOCALTIMESTAMP),
    (103, '외부인', 'outsider@example.test', $1, LOCALTIMESTAMP),
    (104, '관리자', 'admin@example.test', $1, LOCALTIMESTAMP)`, [encrypted])
  await owner.query(`UPDATE public.users SET role = 'ADMIN' WHERE id = 104;
    INSERT INTO public.projects (id, name, owner_id) VALUES (201, '공개 프로젝트', 101), (202, '다른 프로젝트', 103);
    INSERT INTO public.project_members (project_id, user_id, status) VALUES (201, 102, 'ACCEPTED'), (202, 101, 'PENDING');
    INSERT INTO public.tasks (id, project_id, title, status, assignee_id) VALUES
      (301, 201, '완료된 일', 'DONE', 101), (302, 201, '진행 중인 일', 'IN_PROGRESS', 101),
      (303, 202, '숨겨진 일', 'DONE', 101);
    INSERT INTO public.task_activities (project_id, task_id, task_title, type, actor_id, actor_name, created_at)
      VALUES (201, 301, '완료된 일', 'TASK_CREATED', 101, '내 이름', now());
    INSERT INTO public.notifications (recipient_id, task_id, kind) VALUES (101, 301, 'ASSIGNMENT');
    INSERT INTO public.notifications (recipient_id, invitation_id, kind)
      SELECT 101, id, 'PROJECT_INVITATION' FROM public.project_members WHERE project_id = 202;`)

  async function session(user) {
    const token = randomBytes(32).toString('base64url')
    await owner.query(`INSERT INTO public.teamflow_sessions (token_hash, user_id, access_revision, expires_at)
      SELECT $1, id, access_revision, now() + interval '30 minutes' FROM public.users WHERE id = $2`,
    [createHash('sha256').update(token).digest(), user])
    return token
  }
  let token = await session(101)
  const otherToken = await session(101)
  const memberToken = await session(102)
  const adminToken = await session(104)
  const deliveries = []
  const handler = myPageHandler(() => app, settings, () => Buffer.alloc(32, 1), () => async (...args) => deliveries.push(args))
  const request = (body, as = token) => handler(makeRequest(as, body))
  const check = async (status, body, as = token) => {
    const response = await request(body, as)
    assert.equal(response.status, status, await response.clone().text())
    return response
  }
  const overview = await (await check(200)).json()
  assert.equal(overview.profile.joinedOn, '2024-02-29')
  assert.deepEqual(overview.projects.map(project => project.id), [201])
  assert.deepEqual(overview.tasks.map(task => task.id), [302, 301])
  assert.equal(overview.completed, 1)
  assert.equal(overview.activities.length, 1)
  assert.equal((await (await check(200, undefined, memberToken)).json()).tasks.length, 0)
  await check(200, { action: 'profile', name: ' 새 이름 ', userId: 102 })
  assert.equal((await (await check(200)).json()).profile.name, '새 이름')
  await check(200, { action: 'notifications', enabled: false })
  let [, inbox] = await notificationsApi(app, 'GET', [], 101, new URL(origin))
  assert.deepEqual(inbox.items.map(item => item.kind), ['PROJECT_INVITATION'])
  await check(200, { action: 'notifications', enabled: true })
  await owner.query("INSERT INTO public.notifications (recipient_id, task_id, kind) VALUES (101, 302, 'ASSIGNMENT')")
  ;[, inbox] = await notificationsApi(app, 'GET', [], 101, new URL(origin))
  assert.equal(inbox.items.length, 2)

  const email = { email: 'replacement@example.test', currentPassword: password }
  await check(400, { ...email, action: 'email-code', currentPassword: 'wrong' })
  await check(202, { ...email, action: 'email-code' })
  await check(429, { ...email, action: 'email-code' })
  const [[recipient, code, purpose]] = deliveries
  assert.equal(recipient, email.email)
  assert.equal(purpose, 'email-change')
  await check(422, { ...email, action: 'email-confirm', code }, memberToken)
  await check(422, { ...email, action: 'email-confirm', code: code === '000000' ? '000001' : '000000' })
  const confirmation = await check(200, { ...email, action: 'email-confirm', code })
  assert.match(confirmation.headers.get('set-cookie'), /Max-Age=0/)
  await check(401)
  await check(401, undefined, otherToken)
  token = await session(101)
  assert.equal((await (await check(200)).json()).profile.email, email.email)
  await check(422, { ...email, email: 'replay@example.test', action: 'email-confirm', code })

  const withdrawal = { action: 'withdraw', confirmation: '회원 탈퇴', currentPassword: password }
  const transfer = { action: 'transfer', projectId: 201, successorId: 102, currentPassword: password }
  await check(403, withdrawal, adminToken)
  await check(409, withdrawal)
  await check(400, { ...withdrawal, currentPassword: 'wrong' })
  await check(409, { ...transfer, successorId: 103 })
  await check(200, transfer)
  assert.equal((await (await check(200, undefined, memberToken)).json()).projects[0].owned, true)
  await check(200, withdrawal)
  await check(401)
  const result = await owner.query(`SELECT owner_id,
    (SELECT account_status FROM public.users WHERE id = 101) AS status,
    (SELECT count(*) FROM public.tasks WHERE assignee_id = 101) AS assigned
    FROM public.projects WHERE id = 201`)
  assert.deepEqual(result.rows[0], { owner_id: '102', status: 'WITHDRAWN', assigned: '0' })
})
