// ============================================================
// SOTKA backend — API для мини-аппа, админки и Telegram-бота
// ============================================================
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');

const BOT_TOKEN = process.env.BOT_TOKEN || '';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const PORT = process.env.PORT || 3000;
const DEFAULT_DATA_DIR = fs.existsSync('/data') ? '/data' : __dirname;
const DB_PATH = process.env.DB_PATH || path.join(DEFAULT_DATA_DIR, 'db.json');
if (DB_PATH !== path.join(__dirname, 'db.json') &&
    !fs.existsSync(DB_PATH) && fs.existsSync(path.join(__dirname, 'db.json'))) {
  try {
    fs.copyFileSync(path.join(__dirname, 'db.json'), DB_PATH);
    console.log('[DB] migrated existing database to', DB_PATH);
  } catch (e) {
    console.error('[DB] migration failed:', e.message);
  }
}
const MAX_NUMBERS = 2;

if (!BOT_TOKEN) console.warn('[WARN] BOT_TOKEN не задан — бот не сможет писать пользователям');
if (!ADMIN_TOKEN) console.warn('[WARN] ADMIN_TOKEN не задан — админка будет недоступна');

// ---------- простое файловое хранилище (без нативных зависимостей) ----------
function loadDB() {
  try {
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    return { users: {}, numbers: {}, nextNumberId: 1 };
  }
}
let db = loadDB();
let saveTimer = null;
function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
      fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
    } catch (e) {
      console.error('[DB] save failed:', e.message);
    }
  }, 50);
}

function now() { return Date.now(); }

function fmtPhone(d) {
  d = String(d || '');
  if (d.length <= 3) return d;
  let s = '(' + d.slice(0, 3) + ')';
  if (d.length > 3) s += ' ' + d.slice(3, 6);
  if (d.length > 6) s += '-' + d.slice(6, 8);
  if (d.length > 8) s += '-' + d.slice(8, 10);
  return s;
}

// ---------- проверка подлинности initData от Telegram Web App ----------
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
function checkInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const pairs = [];
    for (const [k, v] of params.entries()) pairs.push(k + '=' + v);
    pairs.sort();
    const dataCheckString = pairs.join('\n');
    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const computedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
    if (computedHash !== hash) return null;
    const userJson = params.get('user');
    const user = userJson ? JSON.parse(userJson) : null;
    if (!user || !user.id) return null;
    return user;
  } catch (e) {
    return null;
  }
}

function upsertUser(u) {
  db.users[u.id] = {
    id: u.id,
    username: u.username || '',
    first_name: u.first_name || '',
    last_name: u.last_name || '',
    created_at: (db.users[u.id] && db.users[u.id].created_at) || now(),
  };
  saveDB();
  return db.users[u.id];
}

function userNumbers(userId) {
  return Object.values(db.numbers)
    .filter(n => n.user_id === userId)
    .sort((a, b) => b.created_at - a.created_at);
}

function publicNumber(n) {
  return { id: n.id, phone: n.phone, status: ['code_requested', 'code_submitted'].includes(n.status) ? 'pending' : n.status, created_at: n.created_at };
}

// ---------- Telegram API ----------
async function tgCall(method, body) {
  if (!BOT_TOKEN) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return await r.json();
  } catch (e) {
    console.error('tgCall error', method, e.message);
    return null;
  }
}
function tgSend(chatId, text) {
  return tgCall('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML' });
}

// ============================================================
// Express app
// ============================================================
const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function requireAdmin(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!ADMIN_TOKEN || token !== ADMIN_TOKEN) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

// Register a Telegram Mini App user as soon as the app opens.
app.post('/api/session', (req, res) => {
  const u = checkInitData((req.body || {}).initData);
  if (!u) return res.status(401).json({ error: 'bad_init_data' });
  const user = upsertUser(u);
  res.json({ ok: true, user: { id: user.id, username: user.username, first_name: user.first_name, last_name: user.last_name } });
});

// ---------- API мини-аппа ----------

// добавить номер
app.post('/api/numbers', (req, res) => {
  const { phone, initData } = req.body || {};
  const u = checkInitData(initData);
  if (!u) return res.status(401).json({ error: 'bad_init_data' });
  const user = upsertUser(u);
  const digits = String(phone || '').replace(/\D/g, '').slice(-10);
  if (digits.length !== 10) return res.status(400).json({ error: 'bad_phone' });

  const existing = userNumbers(user.id);
  if (existing.some(n => n.phone === digits)) {
    return res.status(409).json({ error: 'duplicate' });
  }
  if (existing.length >= MAX_NUMBERS) {
    return res.status(409).json({ error: 'limit' });
  }
  const id = db.nextNumberId++;
  const n = {
    id, user_id: user.id, phone: digits, status: 'pending',
    code: null, created_at: now(), updated_at: now(),
  };
  db.numbers[id] = n;
  saveDB();
  res.json({ ok: true, number: publicNumber(n) });
});

// получить свои номера (опрос статусов)
app.get('/api/numbers', (req, res) => {
  const u = checkInitData(req.query.initData);
  if (!u) return res.status(401).json({ error: 'bad_init_data' });
  const user = upsertUser(u);
  res.json({ numbers: userNumbers(user.id).map(publicNumber) });
});

// удалить номер (если ошибся) — только если он ещё не принят
app.delete('/api/numbers', (req, res) => {
  const { phone, initData } = req.body || {};
  const u = checkInitData(initData);
  if (!u) return res.status(401).json({ error: 'bad_init_data' });
  const digits = String(phone || '').replace(/\D/g, '').slice(-10);
  const n = Object.values(db.numbers).find(x => x.user_id === u.id && x.phone === digits);
  if (!n) return res.status(404).json({ error: 'not_found' });
  if (n.status === 'accepted') return res.status(409).json({ error: 'already_accepted' });
  delete db.numbers[n.id];
  saveDB();
  res.json({ ok: true });
});

// Приём одноразовых SMS-кодов отключён: приложение не собирает и не хранит коды.
app.post('/api/numbers/code', (req, res) => res.status(410).json({ error: 'code_collection_disabled' }));

// ---------- Одноразовый email-код после одобрения номера ----------
const nodemailer = require('nodemailer');
let mailTransport = null;
function getMailTransport() {
  if (mailTransport) return mailTransport;
  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) return null;
  mailTransport = nodemailer.createTransport({
    host: SMTP_HOST, port: Number(SMTP_PORT || 587),
    secure: SMTP_SECURE === 'true',
    auth: { user: SMTP_USER, pass: SMTP_PASS }
  });
  return mailTransport;
}
function accessCodeHash(code, salt) {
  return crypto.createHash('sha256').update(String(salt) + ':' + String(code)).digest('hex');
}
function findAcceptedNumber(userId, phone) {
  const digits = String(phone || '').replace(/\\D/g, '').slice(-10);
  return Object.values(db.numbers).find(n => n.user_id === userId && n.phone === digits && n.status === 'accepted');
}
app.post('/api/access/send-code', async (req, res) => {
  const body = req.body || {};
  const u = checkInitData(body.initData);
  if (!u) return res.status(401).json({ error: 'bad_init_data' });
  const n = findAcceptedNumber(u.id, body.phone);
  if (!n) return res.status(403).json({ error: 'number_not_accepted' });
  const email = String(body.email || '').trim().toLowerCase();
  if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ error: 'bad_email' });
  const mailer = getMailTransport();
  if (!mailer) return res.status(503).json({ error: 'email_not_configured' });
  if (n.access_code_sent_at && now() - n.access_code_sent_at < 60000) return res.status(429).json({ error: 'try_later' });
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const salt = crypto.randomBytes(16).toString('hex');
  n.access_email = email;
  n.access_code_hash = accessCodeHash(code, salt);
  n.access_code_salt = salt;
  n.access_code_expires = now() + 10 * 60 * 1000;
  n.access_code_sent_at = now();
  n.access_verified = false;
  n.access_attempts = 0;
  saveDB();
  try {
    await mailer.sendMail({
      from: process.env.MAIL_FROM || process.env.SMTP_USER,
      to: email,
      subject: 'Код доступа SOTKA10MIN',
      text: 'Ваш одноразовый код: ' + code + '\\nКод действует 10 минут. Никому его не сообщайте.'
    });
    return res.json({ ok: true, expiresIn: 600 });
  } catch (e) {
    delete n.access_code_hash; delete n.access_code_salt; delete n.access_code_expires;
    saveDB();
    console.error('[MAIL] send failed:', e.message);
    return res.status(502).json({ error: 'email_send_failed' });
  }
});
app.post('/api/access/verify', (req, res) => {
  const body = req.body || {};
  const u = checkInitData(body.initData);
  if (!u) return res.status(401).json({ error: 'bad_init_data' });
  const n = findAcceptedNumber(u.id, body.phone);
  if (!n || !n.access_code_hash) return res.status(400).json({ error: 'code_not_requested' });
  if (n.access_code_expires < now()) return res.status(410).json({ error: 'code_expired' });
  if ((n.access_attempts || 0) >= 5) return res.status(429).json({ error: 'too_many_attempts' });
  const code = String(body.code || '').trim();
  if (!/^\\d{6}$/.test(code)) return res.status(400).json({ error: 'bad_code' });
  n.access_attempts = (n.access_attempts || 0) + 1;
  const expected = Buffer.from(n.access_code_hash, 'hex');
  const actual = Buffer.from(accessCodeHash(code, n.access_code_salt), 'hex');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    saveDB(); return res.status(400).json({ error: 'wrong_code' });
  }
  n.access_verified = true;
  n.access_verified_at = now();
  delete n.access_code_hash; delete n.access_code_salt; delete n.access_code_expires; delete n.access_attempts;
  saveDB();
  res.json({ ok: true, verified: true });
});

// ---------- API админки ----------

app.get('/api/admin/users', requireAdmin, (req, res) => {
  const users = Object.values(db.users)
    .map(u => ({
      ...u,
      numbers: userNumbers(u.id).map(n => ({
        id: n.id, phone: n.phone, status: ['code_requested', 'code_submitted'].includes(n.status) ? 'pending' : n.status,
        created_at: n.created_at, updated_at: n.updated_at,\n        access_email: n.access_email || '', access_verified: !!n.access_verified, access_verified_at: n.access_verified_at || null,
      })),
    }))
    .sort((a, b) => b.created_at - a.created_at);
  res.json({ users });
});

// Администратор может только принять или отклонить номер.
// Одноразовые коды подтверждения через приложение не запрашиваются.

// принять / отклонить номер
app.post('/api/admin/set-status', requireAdmin, async (req, res) => {
  const { numberId, status } = req.body || {};
  if (!['accepted', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'bad_status' });
  }
  const n = db.numbers[numberId];
  if (!n) return res.status(404).json({ error: 'not_found' });
  n.status = status;
  n.updated_at = now();
  saveDB();
  const text = status === 'accepted'
    ? `Номер <b>+7 ${fmtPhone(n.phone)}</b> подтверждён, выплата отправлена. Спасибо!`
    : `Номер <b>+7 ${fmtPhone(n.phone)}</b> отклонён. Пожалуйста, добавьте другой номер в приложении.`;
  await tgSend(n.user_id, text);
  res.json({ ok: true });
});

app.get('/', (req, res) => res.redirect('/app.html'));

app.listen(PORT, () => console.log('SOTKA backend running on port', PORT));

// ============================================================
// Бот: отвечает на /start кнопкой для открытия мини-аппа
// (простой long polling, без вебхуков — работает сразу после деплоя)
// ============================================================
let botOffset = 0;
function getAppUrl() {
  if (process.env.APP_URL) return process.env.APP_URL;
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/app.html`;
  return null;
}
async function initBot() {
  if (!BOT_TOKEN) return;
  const me = await tgCall('getMe', {});
  if (!me || !me.ok) {
    console.error('[BOT] getMe failed — проверьте BOT_TOKEN:', JSON.stringify(me));
    return;
  }
  console.log('[BOT] запущен как @' + me.result.username);
  // long polling не работает, пока установлен вебхук — снимаем его
  const wh = await tgCall('deleteWebhook', { drop_pending_updates: false });
  console.log('[BOT] deleteWebhook:', JSON.stringify(wh));
  const appUrl = getAppUrl();
  if (appUrl) {
    const mb = await tgCall('setChatMenuButton', {
      menu_button: { type: 'web_app', text: 'SOTKA', web_app: { url: appUrl } },
    });
    console.log('[BOT] menu button ->', appUrl, JSON.stringify(mb));
  } else {
    console.warn('[BOT] APP_URL не задан и нет RAILWAY_PUBLIC_DOMAIN — кнопка мини-аппа не будет показана');
  }
}
async function pollUpdates() {
  if (!BOT_TOKEN) return;
  try {
    const r = await fetch(
      `https://api.telegram.org/bot${BOT_TOKEN}/getUpdates?timeout=25&offset=${botOffset}`
    );
    const data = await r.json();
    if (!data.ok) {
      console.error('[BOT] getUpdates error:', data.error_code, data.description);
    } else {
      for (const upd of data.result) {
        botOffset = upd.update_id + 1;
        const msg = upd.message;
        if (msg && msg.text && msg.text.startsWith('/start')) {
          upsertUser(msg.from);
          const appUrl = getAppUrl();
          const replyMarkup = appUrl
            ? { inline_keyboard: [[{ text: '💸 Открыть SOTKA', web_app: { url: appUrl } }]] }
            : undefined;
          console.log('[BOT] /start от', msg.from && msg.from.id);
          const sent = await tgCall('sendMessage', {
            chat_id: msg.chat.id,
            text: '100 рублей за 10 минут. Нажмите кнопку ниже, чтобы указать номер для выплаты.',
            reply_markup: replyMarkup,
          });
          if (!sent || !sent.ok) console.error('[BOT] sendMessage failed:', JSON.stringify(sent));
        }
      }
    }
  } catch (e) {
    console.error('pollUpdates error', e.message);
  } finally {
    setTimeout(pollUpdates, 1000);
  }
}
initBot().then(pollUpdates);
