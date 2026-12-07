BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.users
    ADD COLUMN task_notifications_enabled boolean NOT NULL DEFAULT true,
    ADD COLUMN task_notifications_since timestamptz NOT NULL DEFAULT '-infinity';

CREATE TABLE public.teamflow_email_changes (
    user_id bigint PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
    access_revision bigint NOT NULL,
    salt uuid NOT NULL,
    code_mac bytea NOT NULL CHECK (octet_length(code_mac) = 32),
    expires_at timestamptz NOT NULL,
    resend_at timestamptz NOT NULL,
    failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5)
);

CREATE INDEX teamflow_my_tasks_idx ON public.tasks (assignee_id) WHERE assignee_id IS NOT NULL;
CREATE INDEX teamflow_my_activities_idx ON public.task_activities (actor_id, created_at DESC, id DESC);
CREATE INDEX teamflow_my_owned_projects_idx ON public.projects (owner_id);

COMMIT;
