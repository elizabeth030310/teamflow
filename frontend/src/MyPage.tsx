import { useEffect, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { apiFetch } from './apiFetch'
import type { User } from './authUser'
import ThemeSelect from './ThemeSelect'
import { projectHref, projectTabHref } from './workspaceRoute'
import './MyPage.css'

type Project = { id: number; name: string | null; owned: boolean; successors: { id: string; name: string }[] | null }
type Overview = {
  profile: { name: string; email: string; joinedOn: string | null; taskNotificationsEnabled: boolean }
  projects: Project[]
  tasks: { id: number; projectId: number; projectName: string | null; title: string; status: string; dueDate: string | null }[]
  completed: number
  activities: { id: number; projectId: number; projectName: string | null; taskTitle: string; type: string; createdAt: string }[]
}
type Props = {
  user: User
  passwordForm: ReactNode
  onNameChange: (name: string) => void
  onSessionExpired: () => void
  onAccountClosed: (message: string) => void
}

const endpoint = '/api/auth/my-page'
const dateTime = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium', timeStyle: 'short' })
const taskStatus: Record<string, string> = { TODO: '할 일', IN_PROGRESS: '진행 중', DONE: '완료' }
const activityLabels: Record<string, string> = {
  TASK_CREATED: '업무 생성', TASK_DELETED: '업무 삭제', TASK_STATUS_CHANGED: '상태 변경',
  TASK_ASSIGNEE_CHANGED: '담당자 변경', COMMENT_CREATED: '댓글 작성', COMMENT_DELETED: '댓글 삭제',
}
const isEmailCodeButton = (event: Event) => event instanceof SubmitEvent && event.submitter?.getAttribute('value') === 'email-code'

export default function MyPage({ user, passwordForm, onNameChange, onSessionExpired, onAccountClosed }: Props) {
  const [overview, setOverview] = useState<Overview>()
  const [loadError, setLoadError] = useState(false)
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ section: string; text: string; error: boolean }>()
  const [codeSent, setCodeSent] = useState(false)
  const [transferProjectId, setTransferProjectId] = useState<number>()

  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)])
    async function load() {
      try {
        const response = await apiFetch(endpoint, { credentials: 'include', signal })
        if (controller.signal.aborted) return
        if (response.status === 401) return onSessionExpired()
        if (!response.ok) throw new Error()
        const data = await response.json() as Overview
        if (!controller.signal.aborted) {
          setOverview(data)
          setLoadError(false)
        }
      } catch {
        if (!controller.signal.aborted) setLoadError(true)
      }
    }
    void load()
    return () => controller.abort()
  }, [revision, onSessionExpired])

  async function submit(event: FormEvent<HTMLFormElement>, section: string, action: string, extra = {}) {
    event.preventDefault()
    if (busy) return
    const form = event.currentTarget
    const fields = Object.fromEntries(new FormData(form))
    setFeedback(undefined)
    setBusy(true)
    try {
      const response = await apiFetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...fields, ...extra, action }),
        signal: AbortSignal.timeout(18_000),
      })
      const result = await response.json()
      if (response.status === 401) return onSessionExpired()
      if (!response.ok) {
        setFeedback({ section, error: true, text: result.message ?? '요청을 처리하지 못했습니다.' })
        return
      }
      if (action === 'withdraw' || action === 'email-confirm') return onAccountClosed(result.message)
      if (action === 'email-code') {
        setCodeSent(true)
        setFeedback({ section, error: false, text: '인증번호를 보냈습니다. 5분 안에 입력해 주세요.' })
        return
      }
      if (action === 'profile') onNameChange(result.name)
      if (action === 'transfer') {
        form.reset()
        setTransferProjectId(undefined)
      }
      setFeedback({ section: action === 'transfer' ? 'page' : section, error: false, text: result.message ?? '저장했습니다.' })
      setRevision(previous => previous + 1)
    } catch {
      setFeedback({ section, error: true, text: '서버에 연결하지 못했습니다. 다시 시도해 주세요.' })
    } finally {
      setBusy(false)
    }
  }

  const message = (section: string) => feedback?.section === section &&
    <p className={feedback.error ? 'tf-error' : 'tf-status'} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>
  const profile = overview?.profile
  const owned = overview?.projects.filter(project => project.owned) ?? []
  const transfer = owned.find(project => project.id === transferProjectId)
  const percent = overview?.tasks.length ? Math.round(overview.completed * 100 / overview.tasks.length) : 0

  return (
    <main className="tf-app tf-my-page">
      <h1>마이페이지</h1>
      {message('page')}
      {loadError && <p className="tf-error" role="alert">마이페이지를 불러오지 못했습니다. <button type="button"
        onClick={() => setRevision(previous => previous + 1)}>다시 불러오기</button></p>}
      {!overview && !loadError && <p role="status">계정과 업무를 불러오는 중입니다.</p>}
      {overview && profile && <>
        <div className="tf-my-grid">
          <section aria-labelledby="my-profile">
            <h2 id="my-profile">프로필</h2>
            <dl>
              <dt>이메일</dt><dd>{profile.email}</dd>
              <dt>가입일</dt><dd>{profile.joinedOn ? <time dateTime={profile.joinedOn}>{profile.joinedOn}</time> : '기록 없음'}</dd>
            </dl>
            <form method="post" onSubmit={event => void submit(event, 'profile', 'profile')}>
              <label>닉네임<input name="name" defaultValue={profile.name} maxLength={50} required /></label>
              <button type="submit" disabled={busy}>닉네임 저장</button>
              {message('profile')}
            </form>
          </section>
          <section aria-labelledby="my-progress">
            <h2 id="my-progress">업무 완료율</h2>
            <strong className="tf-my-percent">{percent}%</strong>
            <progress max={100} value={percent} aria-labelledby="my-progress" />
            <p>완료 {overview.completed}건 / 담당 업무 {overview.tasks.length}건</p>
          </section>
          <section aria-labelledby="my-projects">
            <h2 id="my-projects">참여 프로젝트</h2>
            {overview.projects.length ? <ul>{overview.projects.map(project => <li key={project.id}>
              <a href={projectHref(project.id)}>{project.name || '제목 없는 프로젝트'}</a>
              <small>{project.owned ? '소유자' : '멤버'}</small>
            </li>)}</ul> : <p>참여 중인 프로젝트가 없습니다.</p>}
          </section>
          <section aria-labelledby="my-tasks">
            <h2 id="my-tasks">담당 업무</h2>
            {overview.tasks.length ? <ul>{overview.tasks.map(task => <li key={task.id}>
              <a href={projectHref(task.projectId, task.id)}>{task.title}</a>
              <small>{[task.projectName, taskStatus[task.status] ?? task.status, task.dueDate].filter(Boolean).join(' · ')}</small>
            </li>)}</ul> : <p>담당 업무가 없습니다.</p>}
          </section>
        </div>
        <section aria-labelledby="my-activity">
          <h2 id="my-activity">최근 활동 기록</h2>
          {overview.activities.length ? <ul>{overview.activities.map(activity => <li key={activity.id}>
            <span>{activityLabels[activity.type] ?? '업무 활동'} · {activity.taskTitle}</span>
            <small><a href={projectHref(activity.projectId)}>{activity.projectName || '프로젝트'}</a>
              {' · '}<time dateTime={activity.createdAt}>{dateTime.format(new Date(activity.createdAt))}</time></small>
          </li>)}</ul> : <p>기록된 업무 활동이 없습니다.</p>}
        </section>
        <div className="tf-my-grid">
          <section aria-labelledby="my-preferences">
            <h2 id="my-preferences">환경 설정</h2>
            <ThemeSelect />
            <form method="post" onSubmit={event => {
              const enabled = new FormData(event.currentTarget).has('notifications')
              void submit(event, 'notifications', 'notifications', { enabled })
            }}>
              <label className="tf-my-check"><input type="checkbox" name="notifications"
                defaultChecked={profile.taskNotificationsEnabled} /> 업무 알림 받기</label>
              <small>마감일, 담당자 지정, 댓글 알림에 적용됩니다. 프로젝트 초대는 계속 표시됩니다.</small>
              <button type="submit" disabled={busy}>알림 설정 저장</button>
              {message('notifications')}
            </form>
          </section>
          <section aria-labelledby="password-form-title">
            <h2 id="password-form-title">비밀번호 변경</h2>
            {passwordForm}
          </section>
          <section aria-labelledby="my-email">
            <h2 id="my-email">이메일 변경</h2>
            <form method="post" onSubmit={event => void submit(event, 'email',
              !codeSent || isEmailCodeButton(event.nativeEvent) ? 'email-code' : 'email-confirm')}>
              <label>새 이메일<input type="email" name="email" autoComplete="email" maxLength={255} required
                onChange={() => setCodeSent(false)} /></label>
              <label>현재 비밀번호<input name="currentPassword" type="password" autoComplete="current-password" required /></label>
              {codeSent && <label>인증번호<input name="code" inputMode="numeric" autoComplete="one-time-code"
                pattern="[0-9]{6}" maxLength={6} required /></label>}
              <div className="tf-actions">
                <button type="submit" disabled={busy}>{codeSent ? '새 이메일 확인' : '인증번호 보내기'}</button>
                {codeSent && <button type="submit" value="email-code" formNoValidate disabled={busy}>재전송</button>}
              </div>
              {message('email')}
            </form>
          </section>
          {owned.length > 0 && <section aria-labelledby="my-transfer">
            <h2 id="my-transfer">프로젝트 소유권 이전</h2>
            <form method="post" onSubmit={event => void submit(event, 'transfer', 'transfer')}>
              <label>프로젝트<select name="projectId" value={transferProjectId ?? ''}
                onChange={event => setTransferProjectId(Number(event.target.value) || undefined)} required>
                <option value="">프로젝트 선택</option>
                {owned.map(project => <option key={project.id} value={project.id}>{project.name || '제목 없는 프로젝트'}</option>)}
              </select></label>
              {transfer && !transfer.successors?.length && <p>이전 가능한 멤버가 없습니다. <a href={projectTabHref(transfer.id, 'members')}>멤버 초대</a></p>}
              {Boolean(transfer?.successors?.length) && <>
                <label>새 소유자<select key={transfer?.id} name="successorId" required>
                  <option value="">멤버 선택</option>
                  {transfer?.successors?.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
                </select></label>
                <label>현재 비밀번호<input name="currentPassword" type="password" autoComplete="current-password" required /></label>
                <button type="submit" disabled={busy}>소유권 이전</button>
              </>}
              {message('transfer')}
            </form>
          </section>}
        </div>
        {user.role !== 'ADMIN' && <section aria-labelledby="my-withdraw">
          <h2 id="my-withdraw">회원 탈퇴</h2>
          {owned.length ? <p>소유한 프로젝트 {owned.length}개의 소유권을 먼저 이전해 주세요.</p> : <>
            <p>계정과 로그인 정보가 비활성화됩니다. 협업 기록은 프로젝트에 남습니다.</p>
            <form method="post" onSubmit={event => void submit(event, 'withdraw', 'withdraw')}>
              <label>현재 비밀번호<input name="currentPassword" type="password" autoComplete="current-password" required /></label>
              <label>확인을 위해 ‘회원 탈퇴’ 입력<input name="confirmation" required /></label>
              <button className="tf-my-danger" type="submit" disabled={busy}>회원 탈퇴</button>
              {message('withdraw')}
            </form>
          </>}
        </section>}
      </>}
    </main>
  )
}
