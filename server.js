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
  return { id: n.id, phone: n.phone, status: ['code_requested', 'code_submitted'].includes(n.status) ? 'pending' : n.status, created_at: n.created_at, manual_code_done: !!n.manual_code_done };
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

// Глобальный режим технических работ — хранится в общей базе данных.
if (!db.settings) db.settings = {};
app.get('/api/maintenance', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ enabled: !!(db.settings && db.settings.maintenance) });
});
app.post('/api/admin/maintenance', requireAdmin, (req, res) => {
  const enabled = req.body && req.body.enabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'bad_value' });
  if (!db.settings) db.settings = {};
  db.settings.maintenance = enabled;
  saveDB();
  res.json({ ok: true, enabled });
});

function requireAdmin(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!ADMIN_TOKEN || token !== ADMIN_TOKEN) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

// Register a Telegram Mini App user as soon as the app opens.
// Получить номер, добровольно переданный пользователем через Telegram requestContact.
app.get('/api/telegram-contact', (req, res) => {
  const u = checkInitData(req.query.initData);
  if (!u) return res.status(401).json({ error: 'bad_init_data' });
  const entry = db.telegramContacts && db.telegramContacts[u.id];
  if (!entry) return res.json({ ready: false });
  // Контакт выдаётся Mini App один раз и только владельцу Telegram-аккаунта.
  delete db.telegramContacts[u.id];
  saveDB();
  res.json({ ready: true, phone: entry.phone });
});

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
function payoutEligible(userId) {
  return userNumbers(userId).some(n => n.status === 'accepted' && n.manual_code_done === true);
}
function publicPayout(p) {
  return p ? { phone: p.phone, bank: p.bank, status: p.status, created_at: p.created_at, updated_at: p.updated_at } : null;
}
app.get('/api/payout', (req, res) => {
  const u = checkInitData(req.query.initData);
  if (!u) return res.status(401).json({ error: 'bad_init_data' });
  const eligible = payoutEligible(u.id);
  res.json({ eligible, payout: eligible ? publicPayout(db.payouts && db.payouts[u.id]) : null });
});
app.post('/api/payout', (req, res) => {
  const body = req.body || {};
  const u = checkInitData(body.initData);
  if (!u) return res.status(401).json({ error: 'bad_init_data' });
  if (!payoutEligible(u.id)) return res.status(403).json({ error: 'not_eligible' });
  const phone = String(body.phone || '').replace(/\D/g, '').slice(-10);
  const bank = String(body.bank || '');
  if (phone.length !== 10) return res.status(400).json({ error: 'bad_phone' });
  if (!['tbank', 'sber'].includes(bank)) return res.status(400).json({ error: 'bad_bank' });
  db.payouts = db.payouts || {};
  const old = db.payouts[u.id];
  if (old && old.status === 'paid') return res.status(409).json({ error: 'already_paid' });
  const stamp = now();
  db.payouts[u.id] = { user_id: u.id, phone, bank, status: 'pending', created_at: old && old.created_at || stamp, updated_at: stamp };
  saveDB();
  res.json({ eligible: true, payout: publicPayout(db.payouts[u.id]) });
});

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

// ---------- Ручная отправка внутреннего кода доступа ----------
function findAcceptedNumber(userId, phone) {
  const digits = String(phone || '').replace(/\D/g, '').slice(-10);
  return Object.values(db.numbers).find(n => String(n.user_id) === String(userId) && n.phone === digits && n.status === 'accepted');
}
app.post('/api/access/submit-code', (req, res) => {
  const body = req.body || {};
  const u = checkInitData(body.initData);
  if (!u) return res.status(401).json({ error: 'bad_init_data' });
  const n = findAcceptedNumber(u.id, body.phone);
  if (!n) return res.status(403).json({ error: 'number_not_accepted' });
  if (n.manual_code_done) return res.status(409).json({ error: 'already_completed' });
  const code = String(body.code || '').trim();
  if (code.length < 4 || code.length > 128) return res.status(400).json({ error: 'bad_code' });
  n.manual_code = code;
  n.manual_code_submitted_at = now();
  n.manual_code_done = false;
  n.updated_at = now();
  saveDB();
  res.json({ ok: true, status: 'waiting_admin' });
});

// ---------- API админки ----------

app.get('/api/admin/users', requireAdmin, (req, res) => {
  const users = Object.values(db.users)
    .map(u => ({
      ...u,
      payout: publicPayout(db.payouts && db.payouts[u.id]),
      numbers: userNumbers(u.id).map(n => ({
        id: n.id, phone: n.phone, status: ['code_requested', 'code_submitted'].includes(n.status) ? 'pending' : n.status,
        created_at: n.created_at, updated_at: n.updated_at,
        manual_code: n.manual_code || '', manual_code_submitted_at: n.manual_code_submitted_at || null, manual_code_done: !!n.manual_code_done,
      })),
    }))
    .sort((a, b) => b.created_at - a.created_at);
  res.json({ users });
});

app.post('/api/admin/payout-status', requireAdmin, async (req, res) => {
  const { userId, status } = req.body || {};
  if (!['paid', 'rejected'].includes(status)) return res.status(400).json({ error: 'bad_status' });
  const p = db.payouts && db.payouts[userId];
  if (!p) return res.status(404).json({ error: 'payout_not_found' });
  if (p.status === status) return res.json({ ok: true, unchanged: true });
  if (p.status === 'paid') return res.status(409).json({ error: 'already_paid' });
  p.status = status; p.updated_at = now(); saveDB();
  await tgSend(userId, status === 'paid'
    ? 'Выплата выполнена. Спасибо за участие!'
    : 'Реквизиты для выплаты отклонены. Проверьте номер телефона и банк в Mini App и отправьте их снова.');
  res.json({ ok: true });
});

// Администратор вручную подтверждает проверку внутреннего кода.
app.post('/api/admin/complete-code', requireAdmin, async (req, res) => {
  const { numberId } = req.body || {};
  const n = db.numbers[numberId];
  if (!n) return res.status(404).json({ error: 'not_found' });
  if (n.status !== 'accepted' || !n.manual_code) return res.status(409).json({ error: 'code_not_submitted' });
  n.manual_code_done = true;
  n.manual_code_completed_at = now();
  n.updated_at = now();
  saveDB();
  await tgSend(n.user_id, 'Ваш код проверен администратором. Готово!');
  res.json({ ok: true });
});

// Администратор может только принять или отклонить номер.
// Одноразовые коды подтверждения через приложение не запрашиваются.

// принять / отклонить номер
app.post('/api/admin/set-status', requireAdmin, async (req, res) => {
  const { numberId, status } = req.body || {};
  if (!['accepted', 'rejected', 'not_suitable'].includes(status)) {
    return res.status(400).json({ error: 'bad_status' });
  }
  const n = db.numbers[numberId];
  if (!n) return res.status(404).json({ error: 'not_found' });
  // Повторный запрос того же действия не должен дублировать уведомление в Telegram.
  if (n.status === status) return res.json({ ok: true, unchanged: true });
  n.status = status;
  n.updated_at = now();
  saveDB();
  const text = status === 'accepted'
    ? `Номер <b>+7 ${fmtPhone(n.phone)}</b> одобрен. Введите одноразовый код доступа, который оператор отправил вам. Код действует 2 минуты.`
    : status === 'not_suitable'
      ? `Этот номер <b>+7 ${fmtPhone(n.phone)}</b> не подходит. Пожалуйста, удалите его и добавьте другой номер в Mini App.`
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
        // Принимаем только собственный контакт отправителя, а не чужую карточку.
        if (msg && msg.contact && msg.from && Number(msg.contact.user_id) === Number(msg.from.id)) {
          const rawPhone = String(msg.contact.phone_number || '').replace(/[^\d+]/g, '');
          const digits = rawPhone.replace(/\D/g, '');
          // Текущая форма приложения рассчитана на российский формат +7 и 10 цифр.
          const normalized = digits.length === 11 && (digits[0] === '7' || digits[0] === '8')
            ? digits.slice(1)
            : digits.length === 10 ? digits : '';
          if (normalized) {
            db.telegramContacts = db.telegramContacts || {};
            db.telegramContacts[msg.from.id] = { phone: normalized, received_at: now() };
            upsertUser(msg.from);
            saveDB();
            console.log('[BOT] собственный контакт получен от', msg.from.id);
          } else {
            console.log('[BOT] контакт отклонён: неподдерживаемый формат номера от', msg.from.id);
          }
        }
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
