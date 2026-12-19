const path = require('path');
const fs = require('fs');
const express = require('express');
const multer = require('multer');
const nodemailer = require('nodemailer');

const PORT = process.env.PORT || 3000;
const MAX_MB = Number(process.env.MAX_FILE_MB || 50);
const MAX_SIDE = Number(process.env.MAX_SIDE_MM || 260);
const LIMIT_PER_HOUR = Number(process.env.RATE_LIMIT_PER_HOUR || 10);

const ROOT = __dirname;

// Каталоги с данными. На платформе публикации папка приложения пересоздаётся,
// поэтому заявки и модели нужно держать в постоянном томе: DATA_DIR=/data.
// Локально переменные не заданы — используется ./data и ./uploads.
function resolveDir(envValue, fallbackName) {
  const candidates = [envValue, path.join(ROOT, fallbackName)].filter(Boolean);
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch {
      // путь недоступен — пробуем следующий
    }
  }
  throw new Error('Нет доступного каталога для данных: ' + fallbackName);
}

const DATA = resolveDir(process.env.DATA_DIR, 'data');
const UPLOADS = resolveDir(process.env.UPLOAD_DIR, path.join('data', 'uploads'));
console.log('Заявки:', DATA, '| модели:', UPLOADS);

const ALLOWED = new Set(['.stl', '.obj', '.3mf', '.step', '.stp']);
const ALLOWED_MIME = new Set([
  'application/octet-stream', 'model/stl', 'model/obj', 'application/sla',
  'application/vnd.ms-pki.stl', 'model/3mf', 'application/zip', 'text/plain', ''
]);

const storage = multer.diskStorage({
  destination: (_q, _f, cb) => cb(null, UPLOADS),
  filename: (_q, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const base = path.basename(file.originalname, ext)
      .replace(/[^\wа-яА-Я\- ]+/g, '')
      .slice(0, 60) || 'model';
    cb(null, `${Date.now()}-${base}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (_q, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED.has(ext)) return cb(new Error('BAD_FORMAT'));
    if (!ALLOWED_MIME.has(file.mimetype)) return cb(new Error('BAD_FORMAT'));
    cb(null, true);
  }
}).single('model');

/* ---------- габариты модели ---------- */
function bboxSTL(buf) {
  // бинарный STL: 80 байт заголовок + uint32 количество треугольников
  if (buf.length > 84) {
    const count = buf.readUInt32LE(80);
    const expect = 84 + count * 50;
    if (count > 0 && Math.abs(expect - buf.length) <= 4) {
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      let off = 84;
      for (let i = 0; i < count; i++) {
        off += 12;
        for (let v = 0; v < 3; v++) {
          for (let a = 0; a < 3; a++) {
            const val = buf.readFloatLE(off);
            off += 4;
            if (val < min[a]) min[a] = val;
            if (val > max[a]) max[a] = val;
          }
        }
        off += 2;
      }
      return [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    }
  }
  // ascii STL
  const text = buf.toString('utf8', 0, Math.min(buf.length, 5 * 1024 * 1024));
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const re = /vertex\s+(-?[\d.еE+]+)\s+(-?[\d.еE+]+)\s+(-?[\d.еE+]+)/g;
  let m, found = 0;
  while ((m = re.exec(text))) {
    found++;
    for (let a = 0; a < 3; a++) {
      const val = parseFloat(m[a + 1]);
      if (!Number.isFinite(val)) continue;
      if (val < min[a]) min[a] = val;
      if (val > max[a]) max[a] = val;
    }
  }
  if (!found) return null;
  return [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
}

function bboxOBJ(buf) {
  const text = buf.toString('utf8', 0, Math.min(buf.length, 8 * 1024 * 1024));
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  let found = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('v ')) {
      const p = line.trim().split(/\s+/).slice(1, 4).map(Number);
      if (p.length < 3 || p.some(n => !Number.isFinite(n))) continue;
      found++;
      for (let a = 0; a < 3; a++) {
        if (p[a] < min[a]) min[a] = p[a];
        if (p[a] > max[a]) max[a] = p[a];
      }
    }
  }
  if (!found) return null;
  return [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
}

function modelSize(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== '.stl' && ext !== '.obj') return null; // 3MF/STEP проверяются вручную
  try {
    const buf = fs.readFileSync(filePath);
    return ext === '.stl' ? bboxSTL(buf) : bboxOBJ(buf);
  } catch {
    return null;
  }
}

/* ---------- почта ---------- */
function transport() {
  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) return null;
  return nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT || 465),
    secure: String(SMTP_SECURE || 'true') === 'true',
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    // Без этих таймаутов форма висит, если порт SMTP заблокирован хостингом
    connectionTimeout: 12000,
    greetingTimeout: 12000,
    socketTimeout: 20000
  });
}

// Жёсткий предел на отправку: посетитель не должен ждать дольше 25 секунд
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_res, rej) => setTimeout(() => rej(new Error('mail timeout')), ms))
  ]);
}

const escape = s => String(s || '').replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));

function letterHtml(o) {
  const rows = [
    ['Имя', o.name], ['Почта', o.email], ['Телефон / Telegram', o.phone || '—'],
    ['Материал', o.material], ['Количество', o.qty], ['Размер модели, мм', o.size],
    ['Комментарий', o.comment || '—'], ['Файл', o.fileName], ['Размер файла', o.fileSize],
    ['Дата заявки', o.createdAt], ['IP', o.ip]
  ].map(([k, v]) => `<tr><td style="padding:8px 12px;color:#6b7280;border-bottom:1px solid #eee">${k}</td>
    <td style="padding:8px 12px;border-bottom:1px solid #eee"><b>${escape(v)}</b></td></tr>`).join('');
  return `<div style="font-family:Arial,sans-serif;max-width:640px">
    <h2 style="margin:0 0 4px">Заказ на печать</h2>
    <p style="color:#6b7280;margin:0 0 18px">Новая заявка с сайта dradex.ru</p>
    <table style="border-collapse:collapse;width:100%">${rows}</table>
    <p style="color:#6b7280;margin-top:18px">Ответить клиенту можно просто ответом на это письмо — адрес подставлен в Reply-To.</p>
  </div>`;
}

/* ---------- отправка письма ---------- */
// Канал 1 — Brevo по HTTPS (порт 443): работает там, где SMTP-порты закрыты.
// Канал 2 — обычный SMTP, если ключа Brevo нет.
const BREVO_KEY = () => String(process.env.BREVO_API_KEY || '').trim();
const MAIL_TO = () => process.env.MAIL_TO || 'dradex3d@bk.ru';
const MAIL_FROM_EMAIL = () => process.env.MAIL_FROM_EMAIL || MAIL_TO();
const MAIL_FROM_NAME = () => process.env.MAIL_FROM_NAME || 'Dradex 3D';

async function sendBrevo(order, file) {
  const payload = {
    sender: { email: MAIL_FROM_EMAIL(), name: MAIL_FROM_NAME() },
    to: [{ email: MAIL_TO() }],
    replyTo: { email: order.email },
    subject: `Заказ на печать — ${order.name} — ${order.createdAt}`,
    htmlContent: letterHtml(order)
  };
  if (file.size / 1024 / 1024 <= 20) {
    payload.attachment = [{ name: file.originalname, content: fs.readFileSync(file.path).toString('base64') }];
  }
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': BREVO_KEY(), 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!r.ok) throw new Error('brevo ' + r.status + ' ' + (await r.text()).slice(0, 300));
}

// возвращает true, если письмо реально отправлено; false — если почта не настроена
async function sendLetter(order, file) {
  if (BREVO_KEY()) { await sendBrevo(order, file); return true; }
  const tx = transport();
  if (!tx) return false;
  await tx.sendMail({
    from: process.env.MAIL_FROM || `Dradex 3D <${MAIL_TO()}>`,
    to: MAIL_TO(),
    replyTo: order.email,
    subject: `Заказ на печать — ${order.name} — ${order.createdAt}`,
    html: letterHtml(order),
    attachments: file.size / 1024 / 1024 <= 20 ? [{ filename: file.originalname, path: file.path }] : []
  });
  return true;
}

/* ---------- лимит заявок ---------- */
const hits = new Map();
function rateOk(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 3600 * 1000);
  if (arr.length >= LIMIT_PER_HOUR) { hits.set(ip, arr); return false; }
  arr.push(now); hits.set(ip, arr); return true;
}

const app = express();
app.use(express.urlencoded({ extended: true }));

// базовые заголовки безопасности
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// заявки клиентов и загруженные модели наружу не отдаём
const PRIVATE = ['/data', '/uploads', '/server.js', '/package.json', '/package-lock.json', '/.env', '/.git'];
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (PRIVATE.some(prefix => p === prefix || p.startsWith(prefix + '/'))) return res.status(404).end();
  next();
});

app.use(express.static(ROOT, { dotfiles: 'deny', index: 'index.html' }));

// Диагностика почты: откройте в браузере https://dradex.ru/api/mail-check
// Показывает, заданы ли переменные и пускает ли хостинг соединение с SMTP.
app.get('/api/mail-check', async (_req, res) => {
  const port = Number(process.env.SMTP_PORT || 465);
  // канал Brevo: проверяем ключ запросом к их API по HTTPS
  if (BREVO_KEY()) {
    try {
      const r = await withTimeout(fetch('https://api.brevo.com/v3/account', {
        headers: { 'api-key': BREVO_KEY(), accept: 'application/json' }
      }), 15000);
      const body = await r.text();
      return res.json({
        ok: r.ok, channel: 'brevo', configured: true, verified: r.ok,
        error: r.ok ? undefined : ('brevo ' + r.status + ' ' + body.slice(0, 200))
      });
    } catch (e) {
      return res.json({
        ok: false, channel: 'brevo', configured: true, verified: false,
        error: String((e && e.message) || 'ошибка соединения').slice(0, 200)
      });
    }
  }
  const tx = transport();
  if (!tx) {
    return res.json({ ok: false, channel: 'none', configured: false, port, error: 'нет SMTP_HOST, SMTP_USER или SMTP_PASS и нет BREVO_API_KEY' });
  }
  try {
    await withTimeout(tx.verify(), 15000);
    return res.json({ ok: true, channel: 'smtp', configured: true, verified: true, port });
  } catch (e) {
    return res.json({
      ok: false, channel: 'smtp', configured: true, verified: false, port,
      error: String((e && e.message) || 'ошибка соединения').slice(0, 200)
    });
  }
});

app.post('/api/order', (req, res) => {
  const ip = (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();
  if (req.body && req.body.website) return res.status(400).json({ ok: false, error: 'spam' });

  upload(req, res, async err => {
    if (err) {
      const code = err.code === 'LIMIT_FILE_SIZE' ? 'size' : (err.message === 'BAD_FORMAT' ? 'format' : 'upload');
      return res.status(400).json({ ok: false, error: code, maxMb: MAX_MB });
    }
    const { name = '', email = '', phone = '', material = 'PLA', qty = '1', comment = '' } = req.body || {};
    if (!name.trim() || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return res.status(400).json({ ok: false, error: 'fields' });
    }
    if (!req.file) return res.status(400).json({ ok: false, error: 'file' });

    const mm = modelSize(req.file.path);
    const sizeText = mm ? mm.map(v => Math.round(v)).join(' × ') + ' мм' : 'не определён';
    if (mm && mm.some(v => v > MAX_SIDE)) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        ok: false, error: 'too_big', size: sizeText, limit: MAX_SIDE
      });
    }

    // счётчик считает только заявки, прошедшие проверку, — чтобы
    // исправление ошибки в форме не упиралось в лимит
    if (!rateOk(ip)) {
      fs.unlink(req.file.path, () => {});
      return res.status(429).json({ ok: false, error: 'limit' });
    }

    const order = {
      id: Date.now().toString(36),
      name, email, phone, material, qty, comment,
      fileName: req.file.originalname,
      fileSize: (req.file.size / 1024 / 1024).toFixed(1) + ' МБ',
      size: sizeText, createdAt: new Date().toLocaleString('ru-RU'), ip
    };

    const log = path.join(DATA, 'orders.json');
    let all = [];
    try { all = JSON.parse(fs.readFileSync(log, 'utf8')); } catch {}
    all.unshift(order);
    fs.writeFileSync(log, JSON.stringify(all, null, 2));

    if (!BREVO_KEY() && !transport()) {
      return res.status(200).json({ ok: true, warning: 'mail_not_configured' });
    }
    try {
      await withTimeout(sendLetter(order, req.file), 25000);
    } catch (e) {
      console.error('mail failed', e.message);
      return res.status(200).json({ ok: true, warning: 'mail_failed', why: String(e.message || '').slice(0, 200) });
    }
    res.json({ ok: true });
  });
});

app.use((err, _req, res, _next) => res.status(500).json({ ok: false, error: 'server' }));

app.listen(PORT, () => console.log(`3D print site on :${PORT}`));
