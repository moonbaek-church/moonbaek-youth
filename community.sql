-- 청소년부 공개 참여 공간: 익명 제출함과 주일 설교 요약
-- 기존 자료를 변경하거나 삭제하지 않고 두 테이블과 접근 정책만 추가합니다.

create table if not exists public.student_submissions (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('prayer', 'song', 'snack', 'activity')),
  content text not null check (length(trim(content)) between 1 and 160),
  status text not null default 'pending' check (status in ('pending', 'approved', 'hidden')),
  created_at timestamptz not null default now()
);

create index if not exists student_submissions_review_idx
  on public.student_submissions (status, created_at desc);

create table if not exists public.sermon_resources (
  id uuid primary key default gen_random_uuid(),
  service_date date not null unique,
  title text not null default '',
  scripture text not null check (length(trim(scripture)) between 1 and 160),
  summary_1 text not null check (length(trim(summary_1)) between 1 and 300),
  summary_2 text not null check (length(trim(summary_2)) between 1 and 300),
  summary_3 text not null check (length(trim(summary_3)) between 1 and 300),
  quiz_question text not null check (length(trim(quiz_question)) between 1 and 500),
  quiz_answer text not null check (length(trim(quiz_answer)) between 1 and 300),
  created_by uuid references public.profiles(user_id) on delete set null,
  created_at timestamptz not null default now()
);

alter table public.student_submissions enable row level security;
alter table public.sermon_resources enable row level security;

drop policy if exists "student_submissions_read_approved" on public.student_submissions;
create policy "student_submissions_read_approved" on public.student_submissions
  for select to anon, authenticated using (status = 'approved');

drop policy if exists "student_submissions_admin_read" on public.student_submissions;
create policy "student_submissions_admin_read" on public.student_submissions
  for select to authenticated using ((select public.is_admin()));

drop policy if exists "student_submissions_public_insert" on public.student_submissions;
create policy "student_submissions_public_insert" on public.student_submissions
  for insert to anon, authenticated with check (
    (kind = 'prayer' and status = 'pending')
    or (kind in ('song', 'snack', 'activity') and status = 'approved')
  );

drop policy if exists "student_submissions_admin_update" on public.student_submissions;
create policy "student_submissions_admin_update" on public.student_submissions
  for update to authenticated using ((select public.is_admin()))
  with check ((select public.is_admin()));

drop policy if exists "student_submissions_admin_delete" on public.student_submissions;
create policy "student_submissions_admin_delete" on public.student_submissions
  for delete to authenticated using ((select public.is_admin()));

drop policy if exists "sermon_resources_read_public" on public.sermon_resources;
create policy "sermon_resources_read_public" on public.sermon_resources
  for select to anon, authenticated using (true);

drop policy if exists "sermon_resources_admin_insert" on public.sermon_resources;
create policy "sermon_resources_admin_insert" on public.sermon_resources
  for insert to authenticated with check ((select public.is_admin()));

drop policy if exists "sermon_resources_admin_update" on public.sermon_resources;
create policy "sermon_resources_admin_update" on public.sermon_resources
  for update to authenticated using ((select public.is_admin()))
  with check ((select public.is_admin()));

drop policy if exists "sermon_resources_admin_delete" on public.sermon_resources;
create policy "sermon_resources_admin_delete" on public.sermon_resources
  for delete to authenticated using ((select public.is_admin()));

grant select, insert on public.student_submissions to anon;
grant select, insert, update, delete on public.student_submissions to authenticated;
grant select on public.sermon_resources to anon;
grant select, insert, update, delete on public.sermon_resources to authenticated;
