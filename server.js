'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const express = require('express');
const QRCode = require('qrcode');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const SESSION_HOURS = 12;

if (!process.env.ADMIN_PASSWORD) {
  console.warn('[CẢNH BÁO] Chưa đặt ADMIN_PASSWORD, đang dùng mật khẩu mặc định "admin123". Hãy tạo file .env.');
}
if (!process.env.SESSION_SECRET) {
  console.warn('[CẢNH BÁO] Chưa đặt SESSION_SECRET: mỗi lần khởi động lại server, admin sẽ phải đăng nhập lại.'
    + (process.env.VERCEL ? ' Trên Vercel BẮT BUỘC đặt biến này, nếu không admin sẽ bị đăng xuất liên tục.' : ''));
}

// ---------------------------------------------------------------------------
// Database (Supabase Postgres)
// ---------------------------------------------------------------------------
if (!process.env.DATABASE_URL) {
  console.error('[LỖI] Thiếu DATABASE_URL (connection string Postgres của Supabase).');
}
// Trên Vercel (serverless) mỗi instance chỉ giữ 1 kết nối; nên dùng transaction pooler cổng 6543
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: process.env.VERCEL ? 1 : 5,
  idleTimeoutMillis: process.env.VERCEL ? 5000 : 30000,
  connectionTimeoutMillis: 10000,
});
pool.on('error', (err) => console.error('[DB]', err.message));
const q = (text, params) => pool.query(text, params);

// Tạo bảng 1 lần cho mỗi instance (lần request đầu tiên), lỗi thì lần sau thử lại
let dbReady = null;
function ensureDb() {
  if (!dbReady) dbReady = initDb().catch((err) => { dbReady = null; throw err; });
  return dbReady;
}

async function initDb() {
  await q(`
    CREATE TABLE IF NOT EXISTS koc_settings (
      key   text PRIMARY KEY,
      value jsonb NOT NULL
    );
    CREATE TABLE IF NOT EXISTS koc_submissions (
      id           bigserial PRIMARY KEY,
      code         text NOT NULL UNIQUE,
      unique_value text,
      data         jsonb NOT NULL,
      discount     text NOT NULL,
      discount_percent numeric(5,2),
      discount_type text,
      discount_amount bigint,
      discount_max bigint,
      created_at   timestamptz NOT NULL DEFAULT now(),
      expires_at   timestamptz,
      used_at      timestamptz,
      used_note    text,
      ip           text
    );
    CREATE UNIQUE INDEX IF NOT EXISTS koc_submissions_unique_value ON koc_submissions (unique_value) WHERE unique_value IS NOT NULL;
    CREATE INDEX IF NOT EXISTS koc_submissions_code_nodash ON koc_submissions ((replace(code, '-', '')));
    -- Bật RLS, không tạo policy: API public của Supabase (anon key) không đọc/ghi được 2 bảng này.
    -- Server kết nối bằng user postgres nên không bị ảnh hưởng.
    -- % giảm được chụp lại tại thời điểm tạo mã: đổi % về sau không ảnh hưởng mã cũ
    ALTER TABLE koc_submissions ADD COLUMN IF NOT EXISTS discount_percent numeric(5,2);
    UPDATE koc_submissions
       SET discount_percent = replace(substring(discount from '([0-9]+([.,][0-9]+)?)[[:space:]]*%'), ',', '.')::numeric
     WHERE discount_percent IS NULL AND discount ~ '[0-9]+([.,][0-9]+)?[[:space:]]*%';
    -- Kiểu giảm (percent = theo %, amount = số tiền VNĐ) cũng được chụp lại theo từng mã
    ALTER TABLE koc_submissions ADD COLUMN IF NOT EXISTS discount_type text;
    ALTER TABLE koc_submissions ADD COLUMN IF NOT EXISTS discount_amount bigint;
    ALTER TABLE koc_submissions ADD COLUMN IF NOT EXISTS discount_max bigint;
    UPDATE koc_submissions SET discount_type = 'percent' WHERE discount_type IS NULL AND discount_percent IS NOT NULL;
    -- Khi dùng mã: khóa học, học phí, số tiền đã giảm (lưu cố định, đổi giá khóa học sau này không ảnh hưởng)
    ALTER TABLE koc_submissions ADD COLUMN IF NOT EXISTS used_course text;
    ALTER TABLE koc_submissions ADD COLUMN IF NOT EXISTS used_tuition bigint;
    ALTER TABLE koc_submissions ADD COLUMN IF NOT EXISTS used_discount bigint;
    ALTER TABLE koc_settings ENABLE ROW LEVEL SECURITY;
    ALTER TABLE koc_submissions ENABLE ROW LEVEL SECURITY;
  `);
}

const DEFAULT_SETTINGS = {
  campaign: {
    title: 'Đăng ký KOC - Nhận mã giảm giá',
    description: 'Điền thông tin bên dưới để tham gia chương trình KOC và nhận ngay mã giảm giá.',
    successMessage: 'Cảm ơn bạn đã đăng ký! Gửi mã này cho tư vấn viên V-HUB khi đăng ký khóa học. Bấm "Tải ảnh mã về máy" để lưu lại, tránh bị mất mã.',
    active: true,
  },
  discount: {
    prefix: 'VHUB',
    codeLength: 6,
    type: 'percent', // 'percent' = giảm theo %, 'amount' = giảm số tiền cố định (VNĐ)
    percent: 10,
    amount: 0,
    maxAmount: 0, // giảm tối đa (VNĐ) khi giảm theo %; 0 = không giới hạn
    label: 'Giảm 10%',
    validDays: 7,
    uniqueField: 'phone',
  },
  fields: [
    { key: 'full_name', label: 'Họ và tên', type: 'text', required: true, placeholder: 'Nguyễn Văn A' },
    { key: 'phone', label: 'Số điện thoại', type: 'tel', required: true, placeholder: '09xx xxx xxx' },
    { key: 'email', label: 'Email', type: 'email', required: false, placeholder: 'ban@email.com' },
    { key: 'platform', label: 'Nền tảng chính', type: 'select', required: true,
      options: ['TikTok', 'Facebook', 'Instagram', 'YouTube', 'Threads', 'Khác'] },
    { key: 'profile_url', label: 'Link kênh / trang cá nhân', type: 'url', required: true, placeholder: 'https://www.tiktok.com/@...' },
    { key: 'followers', label: 'Số người theo dõi', type: 'select', required: true,
      options: ['Dưới 1.000', '1.000 - 10.000', '10.000 - 50.000', '50.000 - 100.000', 'Trên 100.000'] },
    { key: 'niche', label: 'Lĩnh vực nội dung', type: 'select', required: false,
      options: ['Ẩm thực', 'Làm đẹp', 'Thời trang', 'Lifestyle', 'Công nghệ', 'Du lịch', 'Mẹ & bé', 'Khác'] },
    { key: 'city', label: 'Tỉnh / Thành phố', type: 'text', required: false, placeholder: 'TP. Hồ Chí Minh' },
    { key: 'source', label: 'Bạn biết chương trình qua đâu?', type: 'select', required: false,
      options: ['Tại V-HUB', 'Facebook', 'TikTok', 'Bạn bè giới thiệu', 'Khác'] },
    { key: 'consent', label: 'Tôi đồng ý để V-HUB liên hệ và sử dụng thông tin trên cho chương trình KOC', type: 'checkbox', required: true },
  ],
  // Danh sách khóa học để nhân viên chọn khi dùng mã (học phí VNĐ, 0 = nhập tay)
  courses: [],
};

const FIELD_TYPES = ['text', 'tel', 'email', 'number', 'url', 'select', 'radio', 'checkboxes', 'textarea', 'checkbox', 'date'];
// Các loại có danh sách lựa chọn: select = thả xuống, radio = chọn 1 (nút), checkboxes = chọn nhiều
const CHOICE_TYPES = ['select', 'radio', 'checkboxes'];

async function getSettings() {
  const { rows } = await q('SELECT key, value FROM koc_settings');
  const s = structuredClone(DEFAULT_SETTINGS);
  for (const r of rows) if (r.value != null) s[r.key] = r.value;
  // Cấu hình cũ chưa có % riêng: lấy từ nội dung ưu đãi (VD "Giảm 10%")
  if (!(Number(s.discount.percent) > 0)) s.discount.percent = parsePercent(s.discount.label);
  s.discount = { ...DEFAULT_SETTINGS.discount, ...s.discount };
  if (!Array.isArray(s.courses)) s.courses = [];
  return s;
}

// "1.500.000" / "1,500,000" / 1500000 -> 1500000 (số nguyên VNĐ, không âm)
const toVnd = (v) => Math.max(0, Math.round(Number(String(v ?? '').replace(/[^\d]/g, '')) || 0));
const fmtVnd = (n) => Number(n || 0).toLocaleString('vi-VN') + 'đ';
const discountLabelOf = (d) => (d.type === 'amount' ? `Giảm ${fmtVnd(d.amount)}` : `Giảm ${fmtPercent(d.percent)}%`);

// Số tiền giảm thực tế cho 1 khoản học phí, theo mức giảm đã lưu cùng mã
function discountFor(row, tuition) {
  if (!tuition) return 0;
  if (row.discount_type === 'amount') return Math.min(Number(row.discount_amount) || 0, tuition);
  const pct = Number(row.discount_percent) || 0;
  let off = Math.round(tuition * pct / 100);
  const max = Number(row.discount_max) || 0;
  if (max > 0) off = Math.min(off, max);
  return Math.min(off, tuition);
}

function parsePercent(text) {
  const m = String(text || '').match(/(\d+(?:[.,]\d+)?)\s*%/);
  return m ? Number(m[1].replace(',', '.')) : null;
}
const fmtPercent = (p) => Number(p).toLocaleString('vi-VN', { maximumFractionDigits: 2 });

async function saveSettings(s) {
  for (const key of ['campaign', 'discount', 'fields', 'courses']) {
    await q(`INSERT INTO koc_settings (key, value) VALUES ($1, $2)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [key, JSON.stringify(s[key])]);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // bỏ I, L, O, 0, 1 cho dễ đọc

function randomCode(prefix, length) {
  const n = Math.min(Math.max(Number(length) || 6, 4), 12);
  let body = '';
  for (let i = 0; i < n; i++) body += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return prefix ? `${prefix}-${body}` : body;
}

function normalizePhone(v) {
  let d = String(v || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+84')) d = '0' + d.slice(3);
  else if (d.startsWith('84') && d.length === 11) d = '0' + d.slice(2);
  return d.replace(/\D/g, '');
}

// Bỏ khoảng trắng và dấu gạch: nhân viên gõ "vhub abc123" hay "VHUB-ABC123" đều khớp
function normalizeCode(v) {
  return String(v || '').trim().toUpperCase().replace(/[\s-]+/g, '');
}
const BY_CODE = "replace(code, '-', '') = $1";

function slugKey(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd')
    .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
}

function statusOf(row) {
  if (row.used_at) return 'used';
  if (row.expires_at && new Date(row.expires_at) < new Date()) return 'expired';
  return 'valid';
}

const iso = (d) => (d ? new Date(d).toISOString() : null);
function rowToJson(row) {
  return {
    id: Number(row.id),
    code: row.code,
    data: row.data || {},
    discount: row.discount,
    discountType: row.discount_type || (row.discount_percent != null ? 'percent' : null),
    discountPercent: row.discount_percent != null ? Number(row.discount_percent) : null,
    discountAmount: row.discount_amount != null ? Number(row.discount_amount) : null,
    discountMax: row.discount_max != null ? Number(row.discount_max) : null,
    usedCourse: row.used_course,
    usedTuition: row.used_tuition != null ? Number(row.used_tuition) : null,
    usedDiscount: row.used_discount != null ? Number(row.used_discount) : null,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    usedAt: iso(row.used_at),
    usedNote: row.used_note,
    status: statusOf(row),
  };
}

// Bọc handler async để lỗi DB trả về 500 thay vì làm treo request
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((err) => {
  console.error('[API]', req.method, req.path, err.message);
  if (!res.headersSent) res.status(500).json({ error: 'Lỗi máy chủ, vui lòng thử lại.' });
});

function publicBaseUrl(req) {
  return PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
}

// Very small in-memory rate limiter for the public form
const hits = new Map();
function rateLimited(ip, max = 10, windowMs = 10 * 60 * 1000) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  list.push(now);
  hits.set(ip, list);
  return list.length > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of hits) if (list.every((t) => now - t > 10 * 60 * 1000)) hits.delete(ip);
}, 60 * 1000).unref();

// ---------------------------------------------------------------------------
// Admin session (signed cookie, no extra dependency)
// ---------------------------------------------------------------------------
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verify(token) {
  if (!token || !token.includes('.')) return null;
  const [body, mac] = token.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
}

function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function requireAdmin(req, res, next) {
  if (verify(getCookie(req, 'admin_session'))) return next();
  res.status(401).json({ error: 'Chưa đăng nhập' });
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------
const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.use('/api', h(async (req, res, next) => { await ensureDb(); next(); }));

// ----- Public -----
app.get('/api/form', h(async (req, res) => {
  const s = await getSettings();
  res.json({ campaign: s.campaign, fields: s.fields, discountLabel: s.discount.label });
}));

app.post('/api/submit', h(async (req, res) => {
  const s = await getSettings();
  if (!s.campaign.active) return res.status(403).json({ error: 'Chương trình đã kết thúc.' });
  if (rateLimited(req.ip)) return res.status(429).json({ error: 'Bạn gửi quá nhiều lần, vui lòng thử lại sau ít phút.' });

  const input = req.body && typeof req.body === 'object' ? req.body : {};
  const data = {};
  const errors = [];

  for (const f of s.fields) {
    let v = input[f.key];
    if (f.type === 'checkbox') {
      v = v === true || v === 'true' || v === 'on';
      if (f.required && !v) errors.push(`Vui lòng tích chọn: ${f.label}`);
      data[f.key] = v;
      continue;
    }
    if (f.type === 'checkboxes') {
      const opts = Array.isArray(f.options) ? f.options : [];
      const picked = (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map(String).filter((o) => opts.includes(o));
      if (f.required && !picked.length) errors.push(`Vui lòng chọn ít nhất 1: ${f.label}`);
      data[f.key] = [...new Set(picked)];
      continue;
    }
    v = typeof v === 'string' ? v.trim().slice(0, 1000) : (v == null ? '' : String(v).slice(0, 1000));
    if (!v) {
      if (f.required) errors.push(`${CHOICE_TYPES.includes(f.type) ? 'Vui lòng chọn' : 'Vui lòng nhập'}: ${f.label}`);
      data[f.key] = '';
      continue;
    }
    if (f.type === 'tel') {
      v = normalizePhone(v);
      if (!/^0\d{9,10}$/.test(v)) errors.push(`${f.label} không hợp lệ`);
    } else if (f.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) {
      errors.push(`${f.label} không hợp lệ`);
    } else if (f.type === 'url' && !/^(https?:\/\/)?[^\s.]+\.[^\s]+$/i.test(v)) {
      errors.push(`${f.label} không hợp lệ`);
    } else if (f.type === 'number' && !/^-?\d+([.,]\d+)?$/.test(v)) {
      errors.push(`${f.label} phải là số`);
    } else if (CHOICE_TYPES.includes(f.type) && Array.isArray(f.options) && f.options.length && !f.options.includes(v)) {
      errors.push(`${f.label} không hợp lệ`);
    }
    data[f.key] = v;
  }
  if (errors.length) return res.status(400).json({ error: errors.join('\n') });

  // Mỗi giá trị của trường "duy nhất" (mặc định: SĐT) chỉ nhận 1 mã
  const uniqueKey = s.discount.uniqueField;
  const uniqueValue = uniqueKey && data[uniqueKey] ? String(data[uniqueKey]).toLowerCase() : null;
  const duplicate = () => {
    const label = (s.fields.find((f) => f.key === uniqueKey) || {}).label || uniqueKey;
    return res.status(409).json({ error: `${label} này đã nhận mã rồi. Nếu bạn làm mất mã, vui lòng liên hệ V-HUB.` });
  };
  if (uniqueValue) {
    const { rowCount } = await q('SELECT 1 FROM koc_submissions WHERE unique_value = $1', [uniqueValue]);
    if (rowCount) return duplicate();
  }

  const now = new Date();
  const days = Number(s.discount.validDays) || 0;
  const expiresAt = days > 0 ? new Date(now.getTime() + days * 86400000).toISOString() : null;

  // Thử lại nếu trùng mã (rất hiếm). Index unique trên unique_value chặn trường hợp 2 người gửi cùng lúc.
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = randomCode(s.discount.prefix, s.discount.codeLength);
    try {
      const d = s.discount;
      const isAmount = d.type === 'amount';
      await q(`INSERT INTO koc_submissions (code, unique_value, data, discount, discount_type, discount_percent, discount_amount, discount_max, created_at, expires_at, ip)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [code, uniqueValue, JSON.stringify(data), d.label, isAmount ? 'amount' : 'percent',
          isAmount ? null : d.percent, isAmount ? d.amount : null, !isAmount && d.maxAmount > 0 ? d.maxAmount : null,
          now.toISOString(), expiresAt, req.ip]);
      return res.json({ code, discount: d.label, expiresAt, message: s.campaign.successMessage });
    } catch (err) {
      if (err.code !== '23505') throw err;
      if (String(err.constraint).includes('unique_value')) return duplicate();
    }
  }
  throw new Error('Không tạo được mã duy nhất');
}));

// ----- Admin auth -----
app.post('/api/admin/login', (req, res) => {
  if (rateLimited('login:' + req.ip, 20)) return res.status(429).json({ error: 'Thử quá nhiều lần, đợi ít phút.' });
  if (!safeEqual((req.body || {}).password || '', ADMIN_PASSWORD)) {
    return res.status(401).json({ error: 'Sai mật khẩu' });
  }
  const token = sign({ exp: Date.now() + SESSION_HOURS * 3600000 });
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `admin_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}${secure}`);
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'admin_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/admin/me', requireAdmin, (req, res) => res.json({ ok: true }));

// ----- Admin: check / redeem -----
app.get('/api/admin/lookup', requireAdmin, h(async (req, res) => {
  const term = String(req.query.q || '').trim();
  if (!term) return res.json({ results: [] });
  const code = normalizeCode(term);
  const phone = normalizePhone(term);
  const uniqueValue = phone.length >= 9 ? phone : term.toLowerCase();
  const { rows } = await q(`SELECT * FROM koc_submissions WHERE ${BY_CODE} OR unique_value = $2 ORDER BY id DESC LIMIT 20`,
    [code, uniqueValue]);
  res.json({ results: rows.map(rowToJson) });
}));

app.post('/api/admin/redeem', requireAdmin, h(async (req, res) => {
  const body = req.body || {};
  const code = normalizeCode(body.code);
  const note = String(body.note || '').trim().slice(0, 300);
  const course = String(body.course || '').trim().slice(0, 200);
  const tuition = toVnd(body.tuition);
  const { rows: [row] } = await q(`SELECT * FROM koc_submissions WHERE ${BY_CODE}`, [code]);
  if (!row) return res.status(404).json({ error: 'Không tìm thấy mã' });
  const st = statusOf(row);
  if (st === 'used') return res.status(409).json({ error: `Mã đã được dùng lúc ${new Date(row.used_at).toLocaleString('vi-VN')}` });
  if (st === 'expired') return res.status(409).json({ error: 'Mã đã hết hạn' });
  const { courses } = await getSettings();
  if (courses.length && !course) return res.status(400).json({ error: 'Vui lòng chọn khóa học áp dụng mã' });
  const off = discountFor(row, tuition);
  // "used_at IS NULL" trong WHERE: 2 nhân viên bấm cùng lúc thì chỉ 1 người thành công
  const { rows: [updated] } = await q(
    `UPDATE koc_submissions SET used_at = now(), used_note = $2, used_course = $3, used_tuition = $4, used_discount = $5
      WHERE id = $1 AND used_at IS NULL RETURNING *`,
    [row.id, note || null, course || null, tuition || null, tuition ? off : null]);
  if (!updated) return res.status(409).json({ error: 'Mã vừa được dùng bởi người khác' });
  res.json({ result: rowToJson(updated) });
}));

app.post('/api/admin/unredeem', requireAdmin, h(async (req, res) => {
  const code = normalizeCode((req.body || {}).code);
  const { rows: [row] } = await q(
    `UPDATE koc_submissions SET used_at = NULL, used_note = NULL, used_course = NULL, used_tuition = NULL, used_discount = NULL
      WHERE ${BY_CODE} RETURNING *`, [code]);
  if (!row) return res.status(404).json({ error: 'Không tìm thấy mã' });
  res.json({ result: rowToJson(row) });
}));

app.delete('/api/admin/submissions/:id', requireAdmin, h(async (req, res) => {
  await q('DELETE FROM koc_submissions WHERE id = $1', [Number(req.params.id)]);
  res.json({ ok: true });
}));

// ----- Admin: list / stats / export -----
app.get('/api/admin/submissions', requireAdmin, h(async (req, res) => {
  const rows = (await q('SELECT * FROM koc_submissions ORDER BY id DESC')).rows.map(rowToJson);
  const stats = { total: rows.length, valid: 0, used: 0, expired: 0 };
  for (const r of rows) stats[r.status]++;
  const s = await getSettings();
  res.json({ stats, results: rows, fields: s.fields, courses: s.courses });
}));

app.get('/api/admin/export.csv', requireAdmin, h(async (req, res) => {
  const s = await getSettings();
  const rows = (await q('SELECT * FROM koc_submissions ORDER BY id')).rows.map(rowToJson);
  // Cột = trường hiện tại + các trường cũ đã bị xóa nhưng vẫn còn dữ liệu
  const keys = s.fields.map((f) => f.key);
  for (const r of rows) for (const k of Object.keys(r.data)) if (!keys.includes(k)) keys.push(k);
  const labelOf = (k) => (s.fields.find((f) => f.key === k) || {}).label || k;
  const esc = (v) => {
    let t = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; // chống CSV injection khi mở bằng Excel
    return `"${t.replace(/"/g, '""')}"`;
  };
  const STATUS = { valid: 'Còn hiệu lực', used: 'Đã dùng', expired: 'Hết hạn' };
  const fmt = (d) => (d ? new Date(d).toLocaleString('vi-VN') : '');
  const header = ['Mã', 'Ưu đãi', 'Kiểu giảm', 'Mức giảm', 'Giảm tối đa (đ)', 'Trạng thái', 'Ngày đăng ký', 'Hết hạn', 'Ngày dùng',
    'Khóa học', 'Học phí (đ)', 'Tiền giảm (đ)', 'Học viên trả (đ)', 'Ghi chú khi dùng', ...keys.map(labelOf)];
  const lines = [header.map(esc).join(',')];
  for (const r of rows) {
    lines.push([
      r.code, r.discount,
      r.discountType === 'amount' ? 'Số tiền' : r.discountType === 'percent' ? 'Phần trăm' : '',
      r.discountType === 'amount' ? r.discountAmount : r.discountPercent != null ? fmtPercent(r.discountPercent) + '%' : '',
      r.discountMax ?? '',
      STATUS[r.status], fmt(r.createdAt), fmt(r.expiresAt), fmt(r.usedAt),
      r.usedCourse, r.usedTuition ?? '', r.usedDiscount ?? '',
      r.usedTuition != null ? r.usedTuition - (r.usedDiscount || 0) : '', r.usedNote,
      ...keys.map((k) => {
        const v = r.data[k];
        if (typeof v === 'boolean') return v ? 'Có' : 'Không';
        return Array.isArray(v) ? v.join(', ') : v;
      }),
    ].map(esc).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="koc-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('﻿' + lines.join('\r\n')); // BOM để Excel đọc đúng tiếng Việt
}));

// ----- Admin: settings -----
app.get('/api/admin/settings', requireAdmin, h(async (req, res) => {
  res.json({ settings: await getSettings(), fieldTypes: FIELD_TYPES, publicUrl: publicBaseUrl(req) + '/' });
}));

app.put('/api/admin/settings', requireAdmin, h(async (req, res) => {
  const body = req.body || {};
  const cur = await getSettings();
  const str = (v, max = 500) => String(v == null ? '' : v).trim().slice(0, max);

  const campaign = {
    title: str(body.campaign?.title, 200) || cur.campaign.title,
    description: str(body.campaign?.description, 2000),
    successMessage: str(body.campaign?.successMessage, 1000),
    active: body.campaign?.active !== false,
  };

  const prefix = str(body.discount?.prefix, 12).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const type = body.discount?.type === 'amount' ? 'amount' : 'percent';
  const percent = Math.round(Number(String(body.discount?.percent ?? '').replace(',', '.')) * 100) / 100;
  const amount = toVnd(body.discount?.amount);
  const maxAmount = toVnd(body.discount?.maxAmount);
  if (type === 'percent' && !(percent > 0 && percent <= 100)) return res.status(400).json({ error: 'Mức giảm phải từ 0,01% đến 100%' });
  if (type === 'amount' && !(amount >= 1000)) return res.status(400).json({ error: 'Số tiền giảm phải từ 1.000đ trở lên' });
  const discount = {
    type,
    percent: type === 'percent' ? percent : (cur.discount.percent || 10),
    amount: type === 'amount' ? amount : (cur.discount.amount || 0),
    maxAmount: type === 'percent' ? maxAmount : 0,
    prefix,
    codeLength: Math.min(Math.max(parseInt(body.discount?.codeLength, 10) || 6, 4), 12),
    label: str(body.discount?.label, 100) || discountLabelOf({ type, percent, amount }),
    validDays: Math.max(parseInt(body.discount?.validDays, 10) || 0, 0),
    uniqueField: str(body.discount?.uniqueField, 40),
  };

  if (!Array.isArray(body.fields) || body.fields.length === 0) {
    return res.status(400).json({ error: 'Form cần ít nhất 1 trường' });
  }
  const seen = new Set();
  const fields = [];
  for (const f of body.fields.slice(0, 50)) {
    const label = str(f.label, 300);
    if (!label) return res.status(400).json({ error: 'Có trường chưa đặt tên' });
    let key = slugKey(f.key) || slugKey(label) || `field_${fields.length + 1}`;
    while (seen.has(key)) key += '_2';
    seen.add(key);
    const type = FIELD_TYPES.includes(f.type) ? f.type : 'text';
    const field = { key, label, type, required: !!f.required };
    if (f.placeholder) field.placeholder = str(f.placeholder, 200);
    if (CHOICE_TYPES.includes(type)) {
      const opts = (Array.isArray(f.options) ? f.options : String(f.options || '').split('\n'))
        .map((o) => str(o, 200)).filter(Boolean);
      if (!opts.length) return res.status(400).json({ error: `Trường "${label}" cần ít nhất 1 lựa chọn` });
      field.options = [...new Set(opts)];
    }
    fields.push(field);
  }
  if (discount.uniqueField && !fields.some((f) => f.key === discount.uniqueField)) discount.uniqueField = '';

  // Khóa học: tên + học phí (VNĐ). Bỏ dòng trống, trùng tên.
  const courses = [];
  const seenCourse = new Set();
  for (const c of (Array.isArray(body.courses) ? body.courses : []).slice(0, 200)) {
    const name = str(c?.name, 200);
    if (!name || seenCourse.has(name.toLowerCase())) continue;
    seenCourse.add(name.toLowerCase());
    courses.push({ name, price: toVnd(c?.price) });
  }

  await saveSettings({ campaign, discount, fields, courses });
  res.json({ settings: await getSettings() });
}));

// ----- Admin: QR -----
app.get('/api/admin/qr.png', requireAdmin, h(async (req, res) => {
  const url = publicBaseUrl(req) + '/';
  const png = await QRCode.toBuffer(url, { width: 1024, margin: 2, errorCorrectionLevel: 'M' });
  res.setHeader('Content-Type', 'image/png');
  if (req.query.download) res.setHeader('Content-Disposition', 'attachment; filename="qr-dang-ky-koc.png"');
  res.send(png);
}));

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

module.exports = app;

// Chạy trực tiếp (npm start / npm run dev). Trên Vercel file này được import bởi api/index.js.
if (require.main === module) {
  ensureDb()
    .then(() => {
      app.listen(PORT, () => {
        console.log('Đã kết nối Supabase.');
        console.log(`Form khách:  http://localhost:${PORT}/`);
        console.log(`Trang admin: http://localhost:${PORT}/admin`);
      });
    })
    .catch((err) => {
      console.error('[LỖI] Không kết nối được Supabase:', err.message);
      process.exit(1);
    });
}
