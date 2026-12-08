-- Publish song, snack, and activity suggestions as soon as they are submitted.
-- Prayer requests continue to wait for administrator review.

begin;

drop policy if exists "student_submissions_public_insert" on public.student_submissions;
create policy "student_submissions_public_insert" on public.student_submissions
  for insert to anon, authenticated with check (
    (kind = 'prayer' and status = 'pending')
    or (kind in ('song', 'snack', 'activity') and status = 'approved')
  );

update public.student_submissions
set status = 'approved'
where kind in ('song', 'snack', 'activity') and status = 'pending';

commit;
