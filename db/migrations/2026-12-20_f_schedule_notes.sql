-- A coach's comment on a stretch of their hours ("Outdoor only").
--
-- 2026-09-23_schedule_entry_notes.sql, which never ran here: the editor took
-- the comment and dropped it. The note sits on the first slot of the stretch,
-- and is as public as the hours are.

alter table public.coach_availability add column if not exists note text;
alter table public.coach_availability drop constraint if exists coach_availability_note_len;
alter table public.coach_availability
  add constraint coach_availability_note_len check (note is null or char_length(note) <= 140);
