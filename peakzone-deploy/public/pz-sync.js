/* ===== PeakZone Realtime Sync (Supabase) v2 =====
 * Thêm vào index.html, SAU các script khác, ngay trước </body>:
 *   <script src="/pz-sync.js"></script>
 * Cần: window.supabase (đã có), window.PZ_AUTH_CONFIG.supabaseUrl/supabaseKey, và đã chạy supabase_sync.sql.
 * v2: thêm màn hình chào (Chủ sân đăng nhập / Vận động viên / Khán giả nhập mã giải).
 */
(function () {
  'use strict';

  /*CORE-START*/
  const isObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
  const clone = x => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

  // So sánh sâu, không phụ thuộc thứ tự khóa (jsonb của Postgres đổi thứ tự khóa)
  function eq(a, b) {
    if (a === b) return true;
    if (typeof a !== typeof b || a === null || b === null) return false;
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!eq(a[i], b[i])) return false;
      return true;
    }
    if (typeof a === 'object') {
      if (Array.isArray(b)) return false;
      const ka = Object.keys(a).filter(k => a[k] !== undefined);
      const kb = Object.keys(b).filter(k => b[k] !== undefined);
      if (ka.length !== kb.length) return false;
      for (const k of ka) if (!eq(a[k], b[k])) return false;
      return true;
    }
    return typeof a === 'number' && a !== a && b !== b;
  }

  const idOf = x => (isObj(x) ? (x.id !== undefined ? x.id : x.eventId) : undefined);
  const isIdArr = a => Array.isArray(a) && a.every(x => idOf(x) !== undefined);

  // Gộp 3 chiều: base = lần đồng bộ trước, l = máy này, r = cloud.
  // Mỗi trận/đội/sự kiện gộp theo id; xung đột cùng một trường thì máy này thắng.
  function merge3(b, l, r) {
    if (eq(l, r)) return l;
    if (eq(l, b)) return r;
    if (eq(r, b)) return l;
    if (isObj(l) && isObj(r)) {
      const bb = isObj(b) ? b : {};
      const out = {};
      new Set(Object.keys(l).concat(Object.keys(r))).forEach(k => {
        const v = merge3(bb[k], l[k], r[k]);
        if (v !== undefined) out[k] = v;
      });
      return out;
    }
    if (isIdArr(l) && isIdArr(r)) {
      const toMap = a => { const m = new Map(); a.forEach(x => m.set(idOf(x), x)); return m; };
      const B = isIdArr(b) ? toMap(b) : new Map(), L = toMap(l), R = toMap(r);
      const ids = Array.from(L.keys()).concat(Array.from(R.keys()).filter(k => !L.has(k)));
      const out = [];
      ids.forEach(id => {
        const bi = B.get(id), li = L.get(id), ri = R.get(id);
        if (li === undefined) { if (bi !== undefined && eq(ri, bi)) return; out.push(ri); }
        else if (ri === undefined) { if (bi !== undefined && eq(li, bi)) return; out.push(li); }
        else out.push(merge3(bi, li, ri));
      });
      return out;
    }
    return l;
  }

  // Bỏ các trường đổi theo từng máy/từng lần lưu (nếu không sẽ đồng bộ qua lại vô hạn)
  function stripEnv(env) {
    const e = clone(env) || {};
    return {
      events: (e.events || []).map(ev => {
        delete ev.updatedAt;
        if (ev.data && ev.data.tournament) ev.data.tournament.logoDataUrl = '';
        return ev;
      }),
      globalCourts: e.globalCourts || []
    };
  }

  // Bản công khai cho khán giả/TV: bỏ SĐT (chỉ giữ 4 số cuối để VĐV đăng nhập), ghi chú, nhật ký, VĐV lẻ
  function publicEnv(env) {
    const e = stripEnv(env);
    e.events.forEach(ev => {
      const d = ev.data || {};
      d.auditLogs = []; d.drawHistory = []; d.singles = []; d.partnerPairs = []; d.drawPreview = null;
      (d.teams || []).forEach(t => {
        t.phone = String(t.phone || '').replace(/\D/g, '').slice(-4);
        t.notes = ''; t.paymentNote = '';
      });
      const cut = m => { if (m) m.history = []; };
      (d.matches || []).forEach(cut);
      if (d.knockout) {
        [].concat(d.knockout.qf || [], d.knockout.sf || [], [d.knockout.third, d.knockout.f]).forEach(cut);
      }
    });
    return e;
  }

  const validEnv = env => !!env && Array.isArray(env.events) && env.events.length > 0 &&
    env.events.every(e => e && e.eventId && e.data && Array.isArray(e.data.teams) && Array.isArray(e.data.matches));

  const summarize = env => {
    const s = { events: 0, teams: 0, matches: 0 };
    ((env && env.events) || []).forEach(e => {
      s.events++; s.teams += ((e.data && e.data.teams) || []).length; s.matches += ((e.data && e.data.matches) || []).length;
    });
    return s;
  };

  function createEngine(D) {
    const sb = D.sb, App = D.App, PZV10 = D.PZV10, ls = D.ls;
    const E = {
      mode: D.mode, uid: D.uid || null, code: D.code || null, shareCode: D.code || null,
      rev: 0, base: null, dirty: false, applying: false, ready: false,
      status: 'init', detail: '', lastOk: 0, channel: null
    };
    const K = k => 'pz_sync_' + (E.uid || 'pub') + '_' + k;
    const debounceMs = D.debounceMs == null ? 600 : D.debounceMs;
    let pushTimer = null, pullTimer = null, pollTimer = null, retryTimer = null, startTimer = null;
    let pushing = false, pullBusy = false, pullAgain = false, pullFull = false, nextLight = true;

    const say = (st, detail) => {
      E.status = st; E.detail = detail || '';
      if (st === 'ok') E.lastOk = Date.now();
      if (D.onStatus) D.onStatus(E);
    };
    const errMsg = e => (e && (e.message || e.error_description)) || String(e);
    const target = () => E.mode === 'owner'
      ? { table: 'pz_sync', col: 'owner_id', val: E.uid }
      : { table: 'pz_public', col: 'share_code', val: E.code };
    const localEnv = () => stripEnv(PZV10.pack());
    const setDirty = v => { E.dirty = !!v; ls.setItem(K('dirty'), v ? '1' : '0'); };

    function markDirty() {
      if (E.mode !== 'owner' || E.applying) return;
      setDirty(true); say('pending');
      clearTimeout(pushTimer);
      pushTimer = setTimeout(() => { push(); }, debounceMs);
    }

    function retryLater() {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => { if (E.dirty && E.ready) push(); else pull(true); }, D.retryMs || 5000);
    }

    // Ghi dữ liệu cloud vào máy này (giữ nguyên nội dung đang xem và logo cục bộ)
    async function applyEnvelope(env) {
      if (!validEnv(env)) throw new Error('Dữ liệu không hợp lệ');
      E.applying = true;
      try {
        const logos = {};
        (PZV10.events || []).forEach(e => {
          const l = e.data && e.data.tournament && e.data.tournament.logoDataUrl;
          if (l) logos[e.eventId] = l;
        });
        const keep = PZV10.activeEventId;
        const events = clone(env.events);
        events.forEach(e => {
          const l = logos[e.eventId];
          if (l && e.data) { e.data.tournament = e.data.tournament || {}; if (!e.data.tournament.logoDataUrl) e.data.tournament.logoDataUrl = l; }
        });
        PZV10.events = events;
        PZV10.globalCourts = clone(env.globalCourts || []);
        const ids = events.map(e => e.eventId);
        PZV10.activeEventId = ids.indexOf(keep) >= 0 ? keep : ids[0];
        App.state = D.normalizeState(clone(PZV10.current().data));
        await App.persist(false);
        if (D.refresh) D.refresh();
      } finally { E.applying = false; }
    }

    async function integrate(row) {
      const remote = row.payload;
      if (!validEnv(remote)) throw new Error('Dữ liệu cloud không hợp lệ');
      if (E.mode === 'public') { await applyEnvelope(remote); E.rev = row.rev; return; }
      const local = localEnv();
      const merged = merge3(E.base || undefined, local, remote);
      if (!eq(merged, local)) await applyEnvelope(merged);
      E.rev = row.rev; E.base = clone(remote);
      if (eq(localEnv(), remote)) setDirty(false); else markDirty();
    }

    async function push() {
      if (E.mode !== 'owner' || !E.ready || pushing) return;
      pushing = true;
      try {
        for (let i = 0; i < 8; i++) {
          const local = localEnv();
          if (E.base && eq(local, E.base)) { setDirty(false); say('ok'); return; }
          say('sending');
          const res = await sb.rpc('pz_push', { p_payload: local, p_public: publicEnv(local), p_base_rev: E.rev, p_device: D.device });
          if (res.error) throw res.error;
          const out = res.data || {};
          if (out.ok) {
            E.rev = out.rev; E.base = local; E.shareCode = out.share_code || E.shareCode;
            ls.setItem(K('linked'), '1');
            if (eq(localEnv(), local)) { setDirty(false); say('ok'); return; }
            continue; // có thay đổi mới trong lúc gửi → gửi tiếp
          }
          // Xung đột: thiết bị khác đã ghi bản mới hơn → gộp rồi gửi lại
          const r = await sb.from('pz_sync').select('rev,payload').eq('owner_id', E.uid).maybeSingle();
          if (r.error) throw r.error;
          if (!r.data) { E.rev = 0; E.base = null; continue; }
          if (!validEnv(r.data.payload)) throw new Error('Dữ liệu cloud không hợp lệ');
          const merged = merge3(E.base || undefined, localEnv(), r.data.payload);
          await applyEnvelope(merged);
          E.rev = r.data.rev; E.base = clone(r.data.payload);
        }
        say('offline', 'Xung đột kéo dài, sẽ thử lại');
        retryLater();
      } catch (e) {
        setDirty(true); say('offline', errMsg(e)); retryLater();
      } finally { pushing = false; }
    }

    async function pullOnce(light) {
      const T = target();
      if (light) {
        const h = await sb.from(T.table).select('rev').eq(T.col, T.val).maybeSingle();
        if (h.error) throw h.error;
        if (!h.data) { if (E.mode === 'public') say('notfound'); return; }
        if (h.data.rev <= E.rev) { if (E.status === 'offline' || E.status === 'connecting') say('ok'); return; }
      }
      const r = await sb.from(T.table).select('rev,payload,share_code').eq(T.col, T.val).maybeSingle();
      if (r.error) throw r.error;
      if (!r.data) { if (E.mode === 'public') say('notfound'); return; }
      if (r.data.rev <= E.rev) { if (E.status === 'offline' || E.status === 'connecting') say('ok'); return; }
      await integrate(r.data);
      E.shareCode = r.data.share_code || E.shareCode;
      if (E.status !== 'pending' && E.status !== 'sending') say('ok');
    }

    async function pull(light) {
      if (pullBusy) { pullAgain = true; if (!light) pullFull = true; return; }
      pullBusy = true;
      try {
        let l = !!light;
        do {
          pullAgain = false;
          if (pullFull) { l = false; pullFull = false; }
          await pullOnce(l); l = false;
        } while (pullAgain);
      } catch (e) { say('offline', errMsg(e)); retryLater(); }
      finally { pullBusy = false; }
    }

    function schedulePull(light) {
      if (!light) nextLight = false;
      clearTimeout(pullTimer);
      pullTimer = setTimeout(() => { const l = nextLight; nextLight = true; pull(l); }, D.pullDelayMs == null ? 120 : D.pullDelayMs);
    }

    function subscribe() {
      if (E.channel) return;
      const T = target();
      E.channel = sb.channel('pz-' + (E.uid || E.code) + '-' + D.device)
        .on('postgres_changes', { event: '*', schema: 'public', table: T.table, filter: T.col + '=eq.' + T.val }, p => {
          const n = p && p.new;
          if (n && n.updated_by === D.device) return;
          if (n && typeof n.rev === 'number' && n.rev <= E.rev) return;
          schedulePull(false);
        })
        .subscribe(st => {
          E.rt = st;
          if (st === 'SUBSCRIBED') schedulePull(true);
          else if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT' || st === 'CLOSED') say('offline', 'Mất kết nối realtime');
        });
    }

    function startPoll() {
      if (pollTimer || D.pollMs === 0) return;
      pollTimer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        pull(true);
      }, D.pollMs || 20000);
    }

    async function start() {
      say('connecting');
      try {
        if (E.mode === 'public') {
          await pullOnce(false);
          E.ready = true;
        } else {
          const r = await sb.from('pz_sync').select('rev,payload,share_code').eq('owner_id', E.uid).maybeSingle();
          if (r.error) throw r.error;
          const row = r.data;
          const linked = ls.getItem(K('linked')) === '1', wasDirty = ls.getItem(K('dirty')) === '1';
          if (!row) {
            E.rev = 0; E.base = null; E.ready = true;
            await push();
          } else {
            if (!validEnv(row.payload)) throw new Error('Dữ liệu cloud không hợp lệ');
            E.shareCode = row.share_code;
            if (!linked) {
              say('choose');
              const pick = await D.askSource({ local: summarize(localEnv()), remote: summarize(row.payload) });
              if (pick === 'cloud') {
                if (D.backupLocal) await D.backupLocal();
                await applyEnvelope(row.payload);
                E.rev = row.rev; E.base = clone(row.payload);
                ls.setItem(K('linked'), '1'); setDirty(false); E.ready = true;
              } else {
                E.rev = row.rev; E.base = null; ls.setItem(K('linked'), '1'); E.ready = true;
                await push();
              }
            } else if (wasDirty) {
              // Còn thay đổi chưa gửi từ phiên trước: gộp, máy này ưu tiên
              const merged = merge3(undefined, localEnv(), row.payload);
              await applyEnvelope(merged);
              E.rev = row.rev; E.base = clone(row.payload); E.ready = true; markDirty();
            } else {
              await applyEnvelope(row.payload);
              E.rev = row.rev; E.base = clone(row.payload); E.ready = true; setDirty(false);
            }
          }
        }
        subscribe(); startPoll();
        if (E.status === 'connecting' || E.status === 'choose') say('ok');
      } catch (e) {
        say('offline', errMsg(e));
        clearTimeout(startTimer);
        startTimer = setTimeout(() => { start(); }, D.retryMs || 8000);
      }
    }

    function stop() {
      [pushTimer, pullTimer, retryTimer, startTimer].forEach(clearTimeout);
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
      if (E.channel && sb.removeChannel) { try { sb.removeChannel(E.channel); } catch (e) { /* ignore */ } }
      E.channel = null;
    }

    async function syncNow() { await pull(false); if (E.dirty) await push(); }

    return { E, start, stop, markDirty, syncNow, push, pull, localEnv, applyEnvelope };
  }
  /*CORE-END*/

  /* ================= Phần chạy trên trình duyệt ================= */
  if (typeof window === 'undefined' || typeof App === 'undefined') return;

  const cfg = window.PZ_AUTH_CONFIG || {};
  const q = new URLSearchParams(location.search);
  let PUBLIC = q.get('mode') === 'public' || q.get('role') === 'fan';
  try {
    if (PUBLIC) sessionStorage.setItem('pz_roles_public', '1');
    else PUBLIC = sessionStorage.getItem('pz_roles_public') === '1';
  } catch (e) { /* ignore */ }

  const LS = {
    getItem: k => { try { return localStorage.getItem(k); } catch (e) { return null; } },
    setItem: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  };
  const DEVICE = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2);
  const CODE_RE = /^[a-z0-9]{6,32}$/i;
  const esc = s => (typeof Utils !== 'undefined' ? Utils.esc(s) : String(s == null ? '' : s));

  // Giữ các trường thu phí (QR, số tiền, đã thu) khi app chuẩn hóa dữ liệu
  const PAY_KEYS = ['payQr', 'payFee', 'payInfo', 'payPaid'];
  try {
    if (typeof normalizeState === 'function' && !normalizeState.__pz) {
      const ns0 = normalizeState;
      const ns1 = function (s) {
        const out = ns0.apply(this, arguments);
        const src = s && s.tournament;
        if (out && src) {
          out.tournament = out.tournament || {};
          PAY_KEYS.forEach(k => { if (src[k] !== undefined) out.tournament[k] = src[k]; });
        }
        return out;
      };
      ns1.__pz = true;
      window.normalizeState = ns1;
    }
  } catch (e) { /* ignore */ }

  let engine = null, choice = null, pendingRender = false, loadingEl = null;

  // Mỗi lần lưu cục bộ (sau khi engine sẵn sàng) → đánh dấu cần gửi lên cloud
  const save0 = Storage.saveState.bind(Storage);
  Storage.saveState = async function (s, b) {
    const r = await save0(s, b);
    if (engine && engine.E.mode === 'owner' && engine.E.ready && !engine.E.applying) engine.markDirty();
    return r;
  };

  // Mã giải chỉ lấy từ link (?t=...). Link chung không có mã sẽ hiện màn hình chào.
  function getCode() {
    const c = q.get('t');
    if (c && CODE_RE.test(c)) { LS.setItem('pz_sync_code', c); return c; }
    return null;
  }

  /* ---- Chỉ báo trạng thái ---- */
  function ensurePill() {
    let p = document.getElementById('pz-sync-pill');
    if (p) return p;
    const st = document.createElement('style');
    st.textContent = '#pz-sync-pill{position:fixed;left:12px;bottom:12px;z-index:9999;display:flex;align-items:center;gap:6px;padding:6px 11px;border-radius:999px;border:1px solid #334155;background:#0d1526;color:#e2e8f0;font:700 11px Inter,system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.4)}#pz-sync-pill i{width:8px;height:8px;border-radius:50%;display:inline-block}@media(max-width:1023px){#pz-sync-pill{bottom:68px}}';
    document.head.appendChild(st);
    p = document.createElement('button');
    p.id = 'pz-sync-pill'; p.type = 'button';
    p.onclick = () => onPill();
    document.body.appendChild(p);
    return p;
  }
  function paint(E) {
    const live = E.mode === 'public';
    const map = {
      init: ['#64748b', 'Đang khởi tạo'], connecting: ['#f59e0b', 'Đang kết nối…'],
      ok: ['#22c55e', live ? 'Trực tiếp' : 'Đã đồng bộ'], pending: ['#f59e0b', 'Chờ gửi…'],
      sending: ['#38bdf8', 'Đang gửi…'], offline: ['#ef4444', 'Mất kết nối'],
      choose: ['#f59e0b', 'Chọn nguồn dữ liệu'], notfound: ['#ef4444', 'Sai mã giải']
    };
    const m = map[E.status] || map.init, p = ensurePill();
    p.innerHTML = '<i style="background:' + m[0] + '"></i>' + m[1];
    p.title = E.detail || '';
    if (E.status === 'ok' || E.status === 'notfound') hideLoading();
  }
  function showLoading() {
    if (loadingEl) return;
    loadingEl = document.createElement('div');
    loadingEl.style.cssText = 'position:fixed;inset:0;z-index:1500;background:#060b14;color:#a3e635;display:flex;align-items:center;justify-content:center;font:700 14px Inter,system-ui,sans-serif';
    loadingEl.textContent = 'Đang tải dữ liệu trực tiếp…';
    document.body.appendChild(loadingEl);
    setTimeout(hideLoading, 10000);
  }
  function hideLoading() { if (loadingEl) { loadingEl.remove(); loadingEl = null; } }

  /* ---- Vẽ lại giao diện sau khi nhận dữ liệu (không làm gián đoạn ô đang gõ) ---- */
  function refresh() {
    const render = () => {
      try {
        App.updateShellChrome(); App.renderCurrentView();
        if (window.PZV10) PZV10.render();
        if (App.tvScoreboardOpen) App.renderTvScoreboard();
        if (App.tvDrawOpen) App.renderTvDraw();
      } catch (e) { console.warn('[PZSync] render', e); }
    };
    const a = document.activeElement;
    const editing = a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.closest && a.closest('#main-content');
    if (editing) {
      pendingRender = true;
      a.addEventListener('blur', () => { if (pendingRender) { pendingRender = false; setTimeout(render, 150); } }, { once: true });
    } else render();
  }

  /* ---- Hộp thoại chọn nguồn dữ liệu lần đầu ---- */
  function askSource(info) {
    return new Promise(resolve => { choice = { info, resolve }; showChoice(); });
  }
  function showChoice() {
    if (!choice) return;
    const c = choice.info;
    const line = x => x.events + ' nội dung · ' + x.teams + ' đội · ' + x.matches + ' trận';
    const btn = 'px-4 py-2 rounded-xl text-xs font-black ';
    App.openModal({
      title: 'Đồng bộ lần đầu trên thiết bị này',
      bodyHtml: '<div class="space-y-3 text-xs text-slate-300"><p>Tài khoản của bạn đã có dữ liệu giải trên cloud. Chọn nguồn dữ liệu sẽ dùng:</p>' +
        '<div class="p-3 rounded-xl bg-slate-900 border border-slate-700"><b class="text-white">Cloud</b><br>' + line(c.remote) + '</div>' +
        '<div class="p-3 rounded-xl bg-slate-900 border border-slate-700"><b class="text-white">Máy này</b><br>' + line(c.local) + '</div>' +
        '<p class="text-amber-300">Nếu chọn Cloud, dữ liệu máy này vẫn được lưu thành điểm sao lưu (Thiết lập → Sao lưu).</p></div>',
      footerHtml: '<button onclick="PZSync.choose(\'local\')" class="' + btn + 'bg-slate-800 text-white">Dùng dữ liệu máy này (ghi đè cloud)</button>' +
        '<button onclick="PZSync.choose(\'cloud\')" class="' + btn + 'bg-lime-400 text-slate-950">Lấy dữ liệu từ cloud</button>'
    });
  }
  async function backupLocal() {
    for (const e of (PZV10.events || [])) {
      const d = e.data || {};
      if ((d.teams || []).length || (d.matches || []).length) {
        await Storage.createSafetyBackup('Trước khi đồng bộ lần đầu – ' + (e.name || 'Nội dung'), d);
      }
    }
  }

  /* ---- Hộp thoại chia sẻ (Chủ sân) ---- */
  function links() {
    const code = engine && engine.E.shareCode;
    if (!code) return null;
    const base = location.origin + location.pathname;
    const pub = base + '?mode=public&t=' + code;
    return { pub, tv: pub + '&tv=1' };
  }
  function onPill() {
    if (!engine) return;
    if (engine.E.status === 'choose') return showChoice();
    if (engine.E.mode !== 'owner') return;
    if (window.PZRoles && !PZRoles.isOwner()) return App.toast('Chỉ Chủ sân xem được liên kết chia sẻ.', 'warning');
    const L = links(), E = engine.E;
    App.openModal({
      title: 'Đồng bộ thời gian thực',
      bodyHtml: '<div class="space-y-3 text-xs text-slate-300">' +
        '<div>Trạng thái: <b class="text-white">' + esc(E.status) + '</b>' + (E.detail ? ' · <span class="text-amber-300">' + esc(E.detail) + '</span>' : '') + ' · phiên bản #' + E.rev + '</div>' +
        (L ? '<div><div class="text-slate-400 mb-1">Link cho khán giả / VĐV (chỉ xem)</div><input readonly value="' + esc(L.pub) + '" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-white font-mono text-[11px]" onclick="this.select()"></div>' +
          '<div><div class="text-slate-400 mb-1">Link màn hình TV (tự mở bảng điểm)</div><input readonly value="' + esc(L.tv) + '" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-white font-mono text-[11px]" onclick="this.select()"></div>' +
          '<div><div class="text-slate-400 mb-1">Mã giải (khán giả / VĐV nhập ở màn hình chào)</div><input readonly value="' + esc(E.shareCode) + '" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-white font-mono text-[11px]" onclick="this.select()"></div>' +
          '<div class="flex items-center gap-3"><canvas id="pz-sync-qr" class="rounded-lg bg-white p-1"></canvas><span class="text-slate-400">Quét QR để mở link khán giả.</span></div>'
          : '<div class="text-amber-300">Chưa có mã chia sẻ. Hãy đồng bộ ít nhất một lần.</div>') +
        '<div class="text-slate-500">Nhiều điện thoại trọng tài cùng đăng nhập tài khoản này đều ghi được; thay đổi được gộp theo từng trận.</div></div>',
      footerHtml: '<button onclick="App.closeModal()" class="px-4 py-2 rounded-xl bg-slate-800 text-white text-xs">Đóng</button>' +
        '<button onclick="PZSync.now()" class="px-4 py-2 rounded-xl bg-lime-400 text-slate-950 text-xs font-black">Đồng bộ ngay</button>'
    });
    const c = document.getElementById('pz-sync-qr');
    if (c && L && typeof QR !== 'undefined') QR.renderToCanvas(c, L.pub, 160);
  }

  window.PZSync = {
    choose(v) { if (!choice) return; const c = choice; choice = null; App.closeModal(); c.resolve(v); },
    now() { if (engine) engine.syncNow().then(() => App.toast('Đã đồng bộ.', 'success')); },
    get engine() { return engine; }
  };

  /* ---- Màn hình chào: chọn vai trò ---- */
  function landing(sb) {
    return new Promise(resolve => {
      const inp = 'width:100%;box-sizing:border-box;background:#020617;border:1px solid #334155;border-radius:12px;padding:12px;color:#fff;font:700 15px monospace;text-align:center;margin-bottom:8px';
      const btn = 'width:100%;padding:12px;border-radius:12px;font-weight:900;font-size:14px;cursor:pointer;margin-top:8px;';
      const box = document.createElement('div');
      box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#060b14;display:flex;align-items:center;justify-content:center;padding:16px;overflow:auto;font-family:Inter,system-ui,sans-serif';
      box.innerHTML =
        '<div style="width:100%;max-width:380px;background:#0d1526;border:1px solid #334155;border-radius:20px;padding:24px;color:#e2e8f0">' +
        '<img src="/og-image.png" alt="PeakZone by Thùy Dương" style="width:48px;height:48px;border-radius:12px;object-fit:cover;margin-bottom:10px;display:block">' +
'<img src="/icons/icon-192.svg" alt="PeakZone by Thùy Dương" style="width:48px;height:48px;border-radius:12px;object-fit:cover;margin-bottom:10px;display:block">' +
        '<h1 style="margin:0;font-weight:900;font-size:24px;line-height:1.15;color:#a3e635">PeakZone</h1>' +
        '<div style="font-size:12px;font-weight:700;color:#38bdf8;margin-top:4px">Nền tảng Quản lý Giải đấu &amp; Sân Pickleball</div>' +
        '<div style="font-size:13px;color:#94a3b8;margin:4px 0 16px">Chọn cách truy cập</div>' +
        '<button id="pz-l-owner" style="' + btn + 'border:0;background:#a3e635;color:#020617;margin-top:0">Chủ sân / Trọng tài – Đăng nhập</button>' +
        '<div style="display:flex;gap:8px;margin:14px 0 6px">' +
        '<button id="pz-l-tab-ath" style="flex:1;padding:8px;border-radius:10px;border:1px solid #a3e635;background:#1a2e05;color:#a3e635;font-weight:800;font-size:12px;cursor:pointer">Vận động viên</button>' +
        '<button id="pz-l-tab-fan" style="flex:1;padding:8px;border-radius:10px;border:1px solid #475569;background:transparent;color:#cbd5e1;font-weight:800;font-size:12px;cursor:pointer">Khán giả</button></div>' +
        '<input id="pz-l-code" placeholder="Mã giải" autocomplete="off" autocapitalize="off" style="' + inp + '">' +
        '<input id="pz-l-ph" placeholder="4 số cuối SĐT của bạn" inputmode="numeric" maxlength="4" style="' + inp + '">' +
        '<div id="pz-l-err" style="color:#f87171;font-size:12px;min-height:18px"></div>' +
        '<button id="pz-l-go" style="' + btn + 'border:0;background:#38bdf8;color:#020617;margin-top:0">Vào giải</button>' +
        '</div>';
      document.body.appendChild(box);
      ['visibility:visible', 'opacity:1', 'pointer-events:auto', 'display:flex'].forEach(p => {
        const kv = p.split(':'); box.style.setProperty(kv[0], kv[1], 'important');
      });
      const $ = id => box.querySelector(id);
      let role = 'ath';
      const setRole = r => {
        role = r;
        $('#pz-l-ph').style.display = r === 'ath' ? '' : 'none';
        $('#pz-l-tab-ath').style.background = r === 'ath' ? '#1a2e05' : 'transparent';
        $('#pz-l-tab-fan').style.background = r === 'fan' ? '#1a2e05' : 'transparent';
        $('#pz-l-tab-ath').style.borderColor = r === 'ath' ? '#a3e635' : '#475569';
        $('#pz-l-tab-fan').style.borderColor = r === 'fan' ? '#a3e635' : '#475569';
        $('#pz-l-go').textContent = r === 'ath' ? 'Vào với tư cách VĐV' : 'Xem giải (khán giả)';
      };
      setRole('ath');
      $('#pz-l-tab-ath').onclick = () => setRole('ath');
      $('#pz-l-tab-fan').onclick = () => setRole('fan');
      $('#pz-l-owner').onclick = () => {
        try { sessionStorage.setItem('pz_role_chosen', 'owner'); sessionStorage.removeItem('pz_roles_public'); } catch (e) { /* ignore */ }
        box.remove(); resolve();
      };
      const go = $('#pz-l-go'), err = $('#pz-l-err');
      const submit = async () => {
        const c = $('#pz-l-code').value.trim(), p4 = $('#pz-l-ph').value.trim();
        err.textContent = '';
        if (!CODE_RE.test(c)) { err.textContent = 'Mã giải không hợp lệ.'; return; }
        if (role === 'ath' && !/^\d{4}$/.test(p4)) { err.textContent = 'Nhập đúng 4 số cuối SĐT.'; return; }
        go.disabled = true; const old = go.textContent; go.textContent = 'Đang kiểm tra…';
        try {
          const r = await sb.from('pz_public').select('payload').eq('share_code', c).maybeSingle();
          if (r.error) throw r.error;
          if (!r.data) throw new Error('Sai mã giải. Hãy hỏi ban tổ chức.');
          if (role === 'ath') {
            const found = ((r.data.payload && r.data.payload.events) || []).some(ev =>
              ((ev.data && ev.data.teams) || []).some(t => String(t.phone || '') === p4));
            if (!found) throw new Error('Không tìm thấy VĐV có 4 số cuối này trong giải.');
          }
          location.href = location.origin + location.pathname + '?mode=public&t=' + c + (role === 'ath' ? '&ath=' + p4 : '');
        } catch (e) {
          err.textContent = (e && e.message) || String(e);
          go.disabled = false; go.textContent = old;
        }
      };
      go.onclick = submit;
      box.addEventListener('keydown', ev => { if (ev.key === 'Enter') submit(); });
    });
  }

  // Hiện màn hình chào khi: không phải link khán giả, link không có mã, chưa đăng nhập Supabase
  async function gateLanding() {
    try {
      if (PUBLIC || q.get('t') || q.get('reset') === '1') return;
      if (sessionStorage.getItem('pz_role_chosen') === 'owner') return;
      if (!cfg.supabaseUrl || !cfg.supabaseKey || !window.supabase) return;
      const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey);
      const s = await sb.auth.getSession();
      if (s && s.data && s.data.session) return;
      await landing(sb);
    } catch (e) { /* ignore */ }
  }

  /* ---- Quay lại / Quên mật khẩu / Đặt lại mật khẩu ---- */
  const getSb = () => window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey);
  const emsg = e => (e && (e.message || e.error_description)) || String(e);
  const FIELD = 'width:100%;box-sizing:border-box;background:#020617;border:1px solid #334155;border-radius:12px;padding:12px;color:#fff;font:600 14px Inter,system-ui,sans-serif;margin-bottom:8px';
  const BTN = 'width:100%;padding:12px;border-radius:12px;font-weight:900;font-size:14px;cursor:pointer;margin-top:6px;border:0;';

  function goHome(asOwner) {
    try {
      sessionStorage.removeItem('pz_roles_public');
      if (asOwner) sessionStorage.setItem('pz_role_chosen', 'owner'); else sessionStorage.removeItem('pz_role_chosen');
    } catch (e) { /* ignore */ }
    location.href = location.pathname;
  }

  function overlay(html, maxW) {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(6,11,20,.96);display:flex;align-items:center;justify-content:center;padding:16px;overflow:auto;font-family:Inter,system-ui,sans-serif';
    ['visibility:visible', 'opacity:1', 'pointer-events:auto', 'display:flex'].forEach(p => {
      const kv = p.split(':'); box.style.setProperty(kv[0], kv[1], 'important');
    });
    box.innerHTML = '<div style="width:100%;max-width:' + (maxW || 380) + 'px;background:#0d1526;border:1px solid #334155;border-radius:20px;padding:24px;color:#e2e8f0;max-height:92vh;overflow:auto">' + html + '</div>';
    document.body.appendChild(box);
    return box;
  }

  function showForgot(prefill) {
    const box = overlay(
      '<div style="font-weight:900;font-size:20px;color:#a3e635">Quên mật khẩu</div>' +
      '<div style="font-size:13px;color:#94a3b8;margin:4px 0 14px">Nhập email đã đăng ký, hệ thống sẽ gửi liên kết đặt lại mật khẩu.</div>' +
      '<input id="pz-f-mail" type="email" placeholder="Email" autocomplete="email" data-pzx="1" style="' + FIELD + '">' +
      '<div id="pz-f-msg" style="font-size:12px;min-height:18px;margin-bottom:4px"></div>' +
      '<button id="pz-f-send" style="' + BTN + 'background:#a3e635;color:#020617">Gửi liên kết</button>' +
      '<button id="pz-f-close" style="' + BTN + 'background:transparent;border:1px solid #475569;color:#cbd5e1;font-weight:700">Đóng</button>');
    const mail = box.querySelector('#pz-f-mail'), msg = box.querySelector('#pz-f-msg'), send = box.querySelector('#pz-f-send');
    mail.value = prefill || '';
    box.querySelector('#pz-f-close').onclick = () => box.remove();
    const submit = async () => {
      const email = mail.value.trim();
      if (!/^\S+@\S+\.\S+$/.test(email)) { msg.style.color = '#f87171'; msg.textContent = 'Email không hợp lệ.'; return; }
      send.disabled = true; send.textContent = 'Đang gửi…'; msg.textContent = '';
      try {
        const r = await getSb().auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname + '?reset=1' });
        if (r.error) throw r.error;
        msg.style.color = '#4ade80';
        msg.textContent = 'Nếu email đã đăng ký, bạn sẽ nhận được thư trong vài phút. Kiểm tra cả mục Spam.';
        send.textContent = 'Gửi lại';
      } catch (e) {
        msg.style.color = '#f87171'; msg.textContent = emsg(e); send.textContent = 'Gửi liên kết';
      }
      send.disabled = false;
    };
    send.onclick = submit;
    mail.onkeydown = e => { if (e.key === 'Enter') submit(); };
    setTimeout(() => mail.focus(), 50);
  }

  // Người dùng bấm liên kết trong email (?reset=1) → đặt mật khẩu mới
  async function showReset() {
    const box = overlay(
      '<div style="font-weight:900;font-size:20px;color:#a3e635">Đặt mật khẩu mới</div>' +
      '<div id="pz-r-msg" style="font-size:13px;color:#94a3b8;margin:6px 0 12px">Đang xác thực liên kết…</div>' +
      '<input id="pz-r-p1" type="password" placeholder="Mật khẩu mới (tối thiểu 6 ký tự)" autocomplete="new-password" data-pzx="1" style="' + FIELD + '" disabled>' +
      '<input id="pz-r-p2" type="password" placeholder="Nhập lại mật khẩu mới" autocomplete="new-password" data-pzx="1" style="' + FIELD + '" disabled>' +
      '<button id="pz-r-go" style="' + BTN + 'background:#a3e635;color:#020617" disabled>Lưu mật khẩu</button>' +
      '<button id="pz-r-back" style="' + BTN + 'background:transparent;border:1px solid #475569;color:#cbd5e1;font-weight:700">Về trang đăng nhập</button>');
    const msg = box.querySelector('#pz-r-msg'), p1 = box.querySelector('#pz-r-p1'), p2 = box.querySelector('#pz-r-p2'), go = box.querySelector('#pz-r-go');
    box.querySelector('#pz-r-back').onclick = () => goHome(true);
    let sb = null, session = null;
    try {
      sb = getSb();
      for (let i = 0; i < 8 && !session; i++) {
        const s = await sb.auth.getSession();
        session = s && s.data && s.data.session;
        if (!session) await new Promise(r => setTimeout(r, 500));
      }
    } catch (e) { /* ignore */ }
    if (!session) {
      msg.style.color = '#f87171';
      msg.textContent = 'Liên kết đã hết hạn hoặc không hợp lệ. Hãy yêu cầu gửi lại từ màn hình đăng nhập.';
      return;
    }
    msg.textContent = 'Nhập mật khẩu mới cho tài khoản của bạn.';
    p1.disabled = p2.disabled = go.disabled = false;
    const submit = async () => {
      if (p1.value.length < 6) { msg.style.color = '#f87171'; msg.textContent = 'Mật khẩu tối thiểu 6 ký tự.'; return; }
      if (p1.value !== p2.value) { msg.style.color = '#f87171'; msg.textContent = 'Hai mật khẩu không khớp.'; return; }
      go.disabled = true; go.textContent = 'Đang lưu…';
      try {
        const r = await sb.auth.updateUser({ password: p1.value });
        if (r.error) throw r.error;
        msg.style.color = '#4ade80'; msg.textContent = 'Đã đổi mật khẩu. Đang chuyển về trang đăng nhập…';
        try { await sb.auth.signOut(); } catch (e) { /* ignore */ }
        setTimeout(() => goHome(true), 1500);
      } catch (e) {
        msg.style.color = '#f87171'; msg.textContent = emsg(e); go.disabled = false; go.textContent = 'Lưu mật khẩu';
      }
    };
    go.onclick = submit;
    p2.onkeydown = e => { if (e.key === 'Enter') submit(); };
    setTimeout(() => p1.focus(), 50);
  }

  // Tự chèn 2 nút dưới ô mật khẩu của form đăng nhập hiện có
  function enhanceLogin() {
    const pw = Array.from(document.querySelectorAll('input[type="password"]')).find(x => !x.dataset.pzx);
    if (!pw) return;
    pw.dataset.pzx = '1';
    const host = pw.closest('form') || (pw.parentElement && pw.parentElement.parentElement) || pw.parentElement;
    if (!host || host.querySelector('.pz-login-extra')) return;
    const row = document.createElement('div');
    row.className = 'pz-login-extra';
    row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:10px';
    row.innerHTML =
      '<button type="button" data-a="back" style="background:transparent;border:1px solid #475569;color:#cbd5e1;border-radius:10px;padding:7px 12px;font:700 12px Inter,system-ui,sans-serif;cursor:pointer">← Quay lại</button>' +
      '<button type="button" data-a="forgot" style="background:transparent;border:0;color:#a3e635;padding:7px 4px;font:700 12px Inter,system-ui,sans-serif;cursor:pointer;text-decoration:underline">Quên mật khẩu?</button>';
    row.querySelector('[data-a="back"]').onclick = () => goHome(false);
    row.querySelector('[data-a="forgot"]').onclick = () => {
      const m = document.querySelector('input[type="email"]');
      showForgot(m ? m.value : '');
    };
    host.appendChild(row);
  }
  function watchLogin() {
    if (PUBLIC || q.get('reset') === '1') return;
    try { new MutationObserver(enhanceLogin).observe(document.body, { childList: true, subtree: true }); } catch (e) { /* ignore */ }
    enhanceLogin();
  }

  /* ---- Thu phí VĐV: chủ sân up QR + đánh dấu đã thu; VĐV xem QR và trạng thái ---- */
  const moneyVN = n => (Number(n) || 0).toLocaleString('vi-VN') + ' đ';
  const teamName = tm => {
    try { if (window.V9Suite && V9Suite.getTeamName) { const n = V9Suite.getTeamName(tm.id); if (n) return n; } } catch (e) { /* ignore */ }
    return tm.name || tm.id || 'Đội';
  };
  const safeImg = s => (typeof s === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s)) ? s : '';

  // Nén ảnh QR để nhẹ (tối đa ~90KB) vì dữ liệu được đồng bộ qua cloud
  function fileToJpeg(file, maxSide, maxBytes) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(file), img = new Image();
      img.onload = () => {
        let side = maxSide, qual = 0.92, out = '';
        for (let i = 0; i < 8; i++) {
          const k = Math.min(1, side / Math.max(img.width, img.height));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
          const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
          out = c.toDataURL('image/jpeg', qual);
          if (out.length * 0.75 <= maxBytes) break;
          qual = Math.max(0.5, qual - 0.1); side = Math.round(side * 0.85);
        }
        URL.revokeObjectURL(url); res(out);
      };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Không đọc được ảnh.')); };
      img.src = url;
    });
  }

  function showPayOwner() {
    if (window.PZRoles && !PZRoles.isOwner()) return App.toast('Chỉ Chủ sân quản lý thu phí.', 'warning');
    const d = PZV10.current().data, t = d.tournament || {}, teams = d.teams || [];
    const paid = Object.assign({}, t.payPaid || {});
    let qr = safeImg(t.payQr);
    const rows = teams.map(tm =>
      '<label style="display:flex;align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid #1e293b;font-size:13px">' +
      '<input type="checkbox" data-id="' + esc(tm.id) + '"' + (paid[tm.id] ? ' checked' : '') + '>' +
      '<span style="flex:1">' + esc(teamName(tm)) + '</span>' +
      '<span style="color:#64748b;font-size:11px">' + esc(String(tm.phone || '').slice(-4)) + '</span></label>').join('');
    const box = overlay(
      '<div style="font-weight:900;font-size:20px;color:#a3e635">Thu phí vận động viên</div>' +
      '<div style="font-size:12px;color:#94a3b8;margin:4px 0 12px">Tải mã QR ngân hàng. VĐV đăng nhập bằng tài khoản VĐV sẽ thấy QR, số tiền và nội dung chuyển khoản.</div>' +
      '<div style="display:flex;gap:12px;align-items:center;margin-bottom:10px">' +
      '<img id="pz-p-img" alt="QR" style="width:110px;height:110px;object-fit:contain;background:#fff;border-radius:10px;display:none">' +
      '<div style="flex:1"><input id="pz-p-file" type="file" accept="image/*" style="font-size:12px;color:#cbd5e1;width:100%">' +
      '<button id="pz-p-del" type="button" style="margin-top:6px;background:transparent;border:1px solid #475569;color:#cbd5e1;border-radius:8px;padding:5px 10px;font-size:11px;cursor:pointer">Xóa QR</button></div></div>' +
      '<input id="pz-p-fee" inputmode="numeric" placeholder="Phí mỗi đội/VĐV (VNĐ), ví dụ 200000" style="' + FIELD + '">' +
      '<textarea id="pz-p-info" rows="2" placeholder="Ngân hàng - Số tài khoản - Chủ tài khoản (hiển thị cho VĐV)" style="' + FIELD + ';resize:vertical"></textarea>' +
      '<div style="font-weight:800;font-size:13px;margin:6px 0 2px">Đánh dấu đã thu</div>' +
      '<div id="pz-p-list" style="max-height:30vh;overflow:auto">' + (rows || '<div style="color:#94a3b8;font-size:12px;padding:8px 0">Chưa có đội nào.</div>') + '</div>' +
      '<div id="pz-p-total" style="font-size:12px;color:#a3e635;margin:8px 0 2px"></div>' +
      '<div id="pz-p-msg" style="font-size:12px;min-height:16px;color:#f87171"></div>' +
      '<button id="pz-p-save" style="' + BTN + 'background:#a3e635;color:#020617">Lưu</button>' +
      '<button id="pz-p-close" style="' + BTN + 'background:transparent;border:1px solid #475569;color:#cbd5e1;font-weight:700">Đóng</button>', 460);
    const $ = id => box.querySelector(id);
    const img = $('#pz-p-img'), fee = $('#pz-p-fee'), info = $('#pz-p-info'), msg = $('#pz-p-msg');
    fee.value = t.payFee || ''; info.value = t.payInfo || '';
    const showImg = () => { if (qr) { img.src = qr; img.style.display = ''; } else { img.removeAttribute('src'); img.style.display = 'none'; } };
    const totals = () => {
      const f = parseInt(String(fee.value).replace(/\D/g, ''), 10) || 0;
      const n = teams.filter(tm => paid[tm.id]).length;
      $('#pz-p-total').textContent = 'Đã thu ' + n + '/' + teams.length + ' đội · ' + moneyVN(n * f);
    };
    showImg(); totals();
    fee.oninput = totals;
    $('#pz-p-list').onchange = e => {
      const id = e.target && e.target.getAttribute && e.target.getAttribute('data-id');
      if (id == null) return;
      if (e.target.checked) paid[id] = 1; else delete paid[id];
      totals();
    };
    $('#pz-p-file').onchange = async e => {
      const f = e.target.files && e.target.files[0]; if (!f) return;
      msg.style.color = '#94a3b8'; msg.textContent = 'Đang xử lý ảnh…';
      try { qr = await fileToJpeg(f, 720, 90000); showImg(); msg.textContent = ''; }
      catch (er) { msg.style.color = '#f87171'; msg.textContent = emsg(er); }
    };
    $('#pz-p-del').onclick = () => { qr = ''; showImg(); };
    $('#pz-p-close').onclick = () => box.remove();
    $('#pz-p-save').onclick = async () => {
      const apply = tt => {
        tt.payQr = qr;
        tt.payFee = parseInt(String(fee.value).replace(/\D/g, ''), 10) || 0;
        tt.payInfo = info.value.trim().slice(0, 300);
        tt.payPaid = paid;
      };
      try {
        const cur = PZV10.current().data; cur.tournament = cur.tournament || {}; apply(cur.tournament);
        App.state.tournament = App.state.tournament || {}; apply(App.state.tournament);
        await App.persist(false);
        if (engine) engine.markDirty();
        App.toast('Đã lưu thông tin thu phí.', 'success');
        box.remove();
      } catch (er) { msg.style.color = '#f87171'; msg.textContent = emsg(er); }
    };
  }

  function showPayAth() {
    const d = PZV10.current().data || {}, t = d.tournament || {}, ath = q.get('ath') || '';
    const mine = (d.teams || []).filter(x => String(x.phone || '') === ath);
    const paid = t.payPaid || {}, fee = Number(t.payFee) || 0, qr = safeImg(t.payQr);
    let html = '<div style="font-weight:900;font-size:20px;color:#a3e635">Nộp phí tham gia giải</div>';
    if (!qr && !fee && !t.payInfo) {
      html += '<div style="font-size:13px;color:#94a3b8;margin:10px 0">Ban tổ chức chưa cập nhật thông tin thu phí.</div>';
    } else {
      if (qr) html += '<div style="text-align:center;margin:12px 0"><img src="' + qr + '" alt="QR thanh toán" style="max-width:100%;max-height:300px;background:#fff;border-radius:12px"></div>';
      if (fee) html += '<div style="font-size:15px;font-weight:800;margin:6px 0">Số tiền: <span style="color:#a3e635">' + moneyVN(fee) + '</span></div>';
      if (t.payInfo) html += '<div style="font-size:13px;color:#cbd5e1;white-space:pre-wrap;margin-bottom:8px">' + esc(t.payInfo) + '</div>';
    }
    mine.forEach(tm => {
      const ok = !!paid[tm.id];
      html += '<div style="border:1px solid #334155;border-radius:12px;padding:10px;margin-top:8px;font-size:13px">' +
        '<div style="font-weight:800">' + esc(teamName(tm)) + '</div>' +
        '<div style="color:' + (ok ? '#4ade80' : '#fbbf24') + ';font-weight:800;margin:2px 0">' + (ok ? '✓ Đã thu phí' : 'Chưa thu phí') + '</div>' +
        (ok ? '' : '<div style="color:#94a3b8">Nội dung chuyển khoản: <b style="color:#fff">' + esc(teamName(tm) + ' ' + ath) + '</b></div>') + '</div>';
    });
    html += '<button id="pz-pa-close" style="' + BTN + 'background:transparent;border:1px solid #475569;color:#cbd5e1;font-weight:700;margin-top:12px">Đóng</button>';
    const box = overlay(html, 420);
    box.querySelector('#pz-pa-close').onclick = () => box.remove();
  }

  function ensurePayBtn() {
    const isAth = PUBLIC && /^\d{4}$/.test(q.get('ath') || '');
    if (PUBLIC && !isAth) return;
    if (document.getElementById('pz-pay-btn')) return;
    const st = document.createElement('style');
    st.textContent = '#pz-pay-btn{position:fixed;left:12px;bottom:52px;z-index:9999;padding:6px 11px;border-radius:999px;border:1px solid #365314;background:#1a2e05;color:#a3e635;font:700 11px Inter,system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.4)}@media(max-width:1023px){#pz-pay-btn{bottom:108px}}';
    document.head.appendChild(st);
    const b = document.createElement('button');
    b.id = 'pz-pay-btn'; b.type = 'button';
    b.textContent = isAth ? '💳 Nộp phí' : '💰 Thu phí';
    b.onclick = () => (isAth ? showPayAth() : showPayOwner());
    document.body.appendChild(b);
  }

  /* ---- Khởi động sau khi App.init (và đăng nhập) xong ---- */
  async function boot() {
    if (!cfg.supabaseUrl || !cfg.supabaseKey || !window.supabase) {
      console.info('[PZSync] Thiếu cấu hình Supabase, bỏ qua đồng bộ.'); return;
    }
    const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey);
    const common = {
      sb, App, PZV10: window.PZV10, ls: LS, device: DEVICE, normalizeState,
      onStatus: paint, refresh, askSource, backupLocal
    };
    if (PUBLIC) {
      const code = getCode();
      if (!code) {
        // Link khán giả thiếu mã → quay về màn hình chào
        try { sessionStorage.removeItem('pz_roles_public'); sessionStorage.removeItem('pz_role_chosen'); } catch (e) { /* ignore */ }
        location.href = location.pathname; return;
      }
      showLoading();
      engine = createEngine(Object.assign({ mode: 'public', code }, common));
    } else {
      const s = await sb.auth.getSession();
      const session = s && s.data && s.data.session;
      if (!session) { console.info('[PZSync] Chưa đăng nhập Supabase, không đồng bộ.'); return; }
      try { sb.realtime.setAuth(session.access_token); } catch (e) { /* ignore */ }
      sb.auth.onAuthStateChange((ev, ss) => { if (ss && ss.access_token) { try { sb.realtime.setAuth(ss.access_token); } catch (e) { /* ignore */ } } });
      engine = createEngine(Object.assign({ mode: 'owner', uid: session.user.id }, common));
    }
    ensurePill();
    ensurePayBtn();
    await engine.start();
    window.addEventListener('online', () => { engine.pull(true); if (engine.E.dirty) engine.push(); });

    // Lời chào cho VĐV (vào từ màn hình chào bằng 4 số cuối SĐT)
    const ath = q.get('ath');
    if (PUBLIC && ath && /^\d{4}$/.test(ath)) {
      LS.setItem('pz_athlete_phone4', ath);
      setTimeout(() => {
        const t = ((PZV10.current().data || {}).teams || []).find(x => String(x.phone) === ath);
        if (t) App.toast('Xin chào ' + (t.name || 'vận động viên'), 'success');
      }, 1500);
    }

    if (PUBLIC && q.get('tv') === '1') {
      App.openTvScoreboardMode();
      App.toggleTvAutoCycle();
    }
  }

  const init0 = App.init.bind(App);
  App.init = async function () {
    await gateLanding();
    if (q.get('reset') === '1') { showReset(); }
    else watchLogin();
    const r = await init0();
    try { await boot(); } catch (e) { console.warn('[PZSync]', e); hideLoading(); }
    return r;
  };
})();
