import { createClient } from '@supabase/supabase-js';

const { SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY } = process.env;
const TRIAL_DAYS = Number(process.env.TRIAL_DAYS || 14);
const REGISTER_OPEN = process.env.REGISTER_OPEN !== 'false';
const opts = { auth: { persistSession: false, autoRefreshToken: false } };

// admin: bỏ qua RLS, CHỈ dùng trong function. anon: dùng để đăng nhập bằng mật khẩu.
const admin = () => createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, opts);
const anon = () => createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opts);

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
const validEmail = (e) => e.length <= 120 && /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(e);

function toUser(p) {
  return {
    id: p.id,
    email: p.email,
    name: p.name,
    venue: p.venue,
    plan: p.plan,
    expiresAt: p.expires_at ? Date.parse(p.expires_at) : null,
  };
}

async function getProfile(id) {
  const { data, error } = await admin().from('profiles').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  return data;
}

async function userFromToken(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.get('authorization') || '');
  if (!m) return null;
  const { data, error } = await admin().auth.getUser(m[1]);
  if (error || !data?.user) return null;
  return getProfile(data.user.id);
}

async function register(body) {
  if (!REGISTER_OPEN) return json({ error: 'Đăng ký tạm đóng.' }, 403);
  const email = clean(body.email, 120).toLowerCase();
  const password = String(body.password ?? '');
  const name = clean(body.name, 80);
  const venue = clean(body.venue, 80);
  if (!validEmail(email)) return json({ error: 'Email không hợp lệ.' }, 400);
  if (password.length < 8 || password.length > 128) return json({ error: 'Mật khẩu cần từ 8 đến 128 ký tự.' }, 400);
  if (!name || !venue) return json({ error: 'Vui lòng nhập họ tên và tên sân.' }, 400);

  const a = admin();
  const { data: created, error } = await a.auth.admin.createUser({
    email, password, email_confirm: true, user_metadata: { name, venue },
  });
  if (error) {
    const taken = /already|registered|exists/i.test(error.message);
    return json({ error: taken ? 'Email này đã được đăng ký.' : 'Không tạo được tài khoản.' }, taken ? 409 : 400);
  }
  const expires = TRIAL_DAYS > 0 ? new Date(Date.now() + TRIAL_DAYS * 86400000).toISOString() : null;
  const { error: pErr } = await a.from('profiles').insert({
    id: created.user.id, email, name, venue, plan: 'trial', expires_at: expires,
  });
  if (pErr) {
    await a.auth.admin.deleteUser(created.user.id); // hoàn tác để không bị "tài khoản mồ côi"
    return json({ error: 'Không tạo được hồ sơ tài khoản.' }, 500);
  }
  return login({ email, password });
}

async function login(body) {
  const email = clean(body.email, 120).toLowerCase();
  const password = String(body.password ?? '');
  const { data, error } = await anon().auth.signInWithPassword({ email, password });
  if (error || !data?.session) return json({ error: 'Email hoặc mật khẩu không đúng.' }, 401);
  const profile = await getProfile(data.user.id);
  if (!profile) return json({ error: 'Tài khoản chưa có hồ sơ. Liên hệ quản trị.' }, 403);
  return json({ token: data.session.access_token, user: toUser(profile) });
}

export default async (req) => {
  try {
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
      return json({ error: 'Máy chủ chưa cấu hình Supabase.' }, 500);
    }
    const path = new URL(req.url).pathname.replace(/^\/api/, '').replace(/\/$/, '');
    const method = req.method;
    const body = method === 'POST' ? await req.json().catch(() => ({})) : {};

    if (path === '/health' && method === 'GET') return json({ ok: true, register: REGISTER_OPEN });
    if (path === '/auth/register' && method === 'POST') return await register(body);
    if (path === '/auth/login' && method === 'POST') return await login(body);
    if (path === '/auth/me' && method === 'GET') {
      const p = await userFromToken(req);
      return p ? json({ user: toUser(p) }) : json({ error: 'Phiên không hợp lệ.' }, 401);
    }
    if (path === '/auth/logout' && method === 'POST') return json({ ok: true });
    return json({ error: 'Không tìm thấy.' }, 404);
  } catch (e) {
    console.error(e);
    return json({ error: 'Lỗi máy chủ.' }, 500);
  }
};

export const config = { path: '/api/*' };
