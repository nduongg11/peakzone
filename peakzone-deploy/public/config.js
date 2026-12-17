// Cấu hình đăng nhập cho PeakZone. mode:'remote' = bắt buộc xác thực qua máy chủ (Netlify + Supabase).
window.PZ_AUTH_CONFIG = {
  mode: 'remote',
  apiBase: '/api',
  trialDays: 14,
  publicBypass: true,
  contact: { text: 'Liên hệ để gia hạn tài khoản.', phone: '', url: '' }
};
