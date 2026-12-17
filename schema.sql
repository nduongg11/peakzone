-- Chạy trong Supabase: SQL Editor -> New query -> Run
create table if not exists public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text not null,
  name        text not null default '',
  venue       text not null default '',
  plan        text not null default 'trial' check (plan in ('trial','basic','pro','lifetime')),
  expires_at  timestamptz,               -- NULL = không hết hạn (dùng cho gói lifetime)
  created_at  timestamptz not null default now()
);

-- Bật RLS và KHÔNG tạo policy nào: trình duyệt không thể đọc/ghi bảng này.
-- Chỉ Netlify Function (dùng service role key) truy cập được.
alter table public.profiles enable row level security;
