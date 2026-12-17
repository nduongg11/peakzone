# PeakZone — triển khai Netlify + Supabase

## 1. Supabase
1. supabase.com → New project (nhớ mật khẩu DB, chọn region gần VN, ví dụ Singapore).
2. SQL Editor → dán nội dung `supabase/schema.sql` → Run.
3. Project Settings → API: lấy `Project URL`, `anon/publishable key`, `service_role/secret key`.
4. (Khuyến nghị) Cài JWT expiry = 604800 (7 ngày) để người dùng không bị đăng nhập lại mỗi giờ.

## 2. Netlify
1. Đẩy thư mục này lên GitHub → Netlify → Add new site → Import from Git.
   (Build command để trống; publish = `public`; functions = `netlify/functions` — đã có trong netlify.toml.)
2. Site configuration → Environment variables, thêm:
   - SUPABASE_URL
   - SUPABASE_ANON_KEY
   - SUPABASE_SERVICE_ROLE_KEY   (bí mật — không đưa vào code/frontend)
   - TRIAL_DAYS (tuỳ chọn, mặc định 14)
   - REGISTER_OPEN (tuỳ chọn, `false` để đóng đăng ký)
3. Deploy site.

## 3. Gia hạn / đổi gói
Supabase → Table Editor → `profiles`: sửa `plan` và `expires_at` (để trống = không hết hạn).

## Kiểm tra
Mở `https://<site>.netlify.app/api/health` → phải thấy `{"ok":true,...}`.
