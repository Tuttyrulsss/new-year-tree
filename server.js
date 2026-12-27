// Новогодняя ёлка с фото гостей — сервер.
// Гость снимает селфи на странице / (или /photo), телефон уменьшает его до квадрата,
// фото уходит сюда и хранится ТОЛЬКО в памяти. Экран /tree показывает фото шариками на ёлке.

const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const HOST_PIN = process.env.HOST_PIN || ''; // необязательный PIN для экрана /tree

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // без похожих символов (0/O, 1/I)
const CODE_RE = /^[A-Z0-9]{4,8}$/;
const KEY_RE = /^[a-z0-9-]{16,64}$/i;
function newCode(map) {
  for (let i = 0; i < 200; i++) {
    let c = '';
    for (let j = 0; j < 4; j++) c += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!map.has(c)) return c;
  }
  return null;
}

const app = express();
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'photo.html')));
app.get('/photo', (req, res) => res.sendFile(path.join(__dirname, 'photo.html')));
app.get('/tree', (req, res) => res.sendFile(path.join(__dirname, 'tree.html')));
app.get('/healthz', (req, res) => res.send('ok'));
app.get('/qr.svg', async (req, res) => {
  const url = String(req.query.url || '');
  if (!/^https?:\/\//i.test(url) || url.length > 300) return res.status(400).end();
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, color: { dark: '#000000', light: '#ffffff' } });
  res.type('image/svg+xml').send(svg);
});

// ---------- Ёлка с фото ----------
// Гость снимает селфи на странице /photo, телефон сам уменьшает его до квадрата,
// фото уходит на сервер и хранится ТОЛЬКО в памяти. Экран /tree опрашивает сервер
// и показывает новые фото на ёлке. Перезапуск сервера или 6 часов без активности
// стирают все фото.
const treeRooms = new Map(); // code -> { code, key, epoch, photos: [], active }
const MAX_TREE_ROOMS = 20;
const MAX_TREE_PHOTOS = 700; // на одну ёлку
const MAX_PER_CLIENT = 2; // фото с одного телефона
const TREE_TTL_MS = 6 * 60 * 60 * 1000;

function createTree(code, key) {
  const r = {
    code,
    key,
    epoch: crypto.randomBytes(4).toString('hex'), // меняется, если ёлку создали заново
    photos: [], // { id, cid, buf, removed } ; id = индекс + 1
    active: Date.now(),
  };
  treeRooms.set(code, r);
  return r;
}
function getTree(code) {
  const r = treeRooms.get(String(code || '').toUpperCase());
  if (r) r.active = Date.now();
  return r;
}

// Создать ёлку (или вернуться в свою по коду + секретному ключу)
app.post('/api/tree/new', express.json({ limit: '2kb' }), (req, res) => {
  const b = req.body || {};
  if (HOST_PIN && String(b.pin || '') !== HOST_PIN) return res.status(401).json({ error: 'pin' });
  const code = String(b.room || '').toUpperCase();
  const key = typeof b.key === 'string' && KEY_RE.test(b.key) ? b.key : '';
  let r = null;
  if (code && key) {
    r = treeRooms.get(code);
    if (r && r.key !== key) return res.status(409).json({ room_taken: true });
    if (!r && CODE_RE.test(code) && treeRooms.size < MAX_TREE_ROOMS) r = createTree(code, key);
  }
  if (!r) {
    const c = treeRooms.size < MAX_TREE_ROOMS ? newCode(treeRooms) : null;
    if (!c) return res.status(503).json({ error: 'too_many' });
    r = createTree(c, crypto.randomUUID());
  }
  r.active = Date.now();
  res.json({ room: r.code, key: r.key, epoch: r.epoch });
});

// Гость отправляет фото (JPEG)
app.post('/api/tree/:room/photo', express.raw({ type: 'image/jpeg', limit: '250kb' }), (req, res) => {
  const r = getTree(req.params.room);
  if (!r) return res.status(404).json({ error: 'no_room' });
  const buf = req.body;
  const cid = String(req.get('x-client') || '');
  if (!Buffer.isBuffer(buf) || buf.length < 1000 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
    return res.status(400).json({ error: 'bad_image' });
  }
  if (!/^[a-z0-9-]{8,40}$/i.test(cid)) return res.status(400).json({ error: 'client' });
  if (r.photos.filter((p) => p.cid === cid).length >= MAX_PER_CLIENT) {
    return res.status(429).json({ error: 'limit' });
  }
  if (r.photos.length >= MAX_TREE_PHOTOS) return res.status(503).json({ error: 'full' });
  const p = { id: r.photos.length + 1, cid, buf, removed: false };
  r.photos.push(p);
  res.json({ ok: true, id: p.id });
});

// Экран спрашивает, что нового
app.get('/api/tree/:room/list', (req, res) => {
  const r = getTree(req.params.room);
  if (!r) return res.status(404).json({ error: 'no_room' });
  const after = String(req.query.epoch || '') === r.epoch ? parseInt(req.query.after, 10) || 0 : 0;
  res.set('Cache-Control', 'no-store').json({
    epoch: r.epoch,
    items: r.photos.filter((p) => p.id > after && !p.removed).map((p) => ({ id: p.id })),
    removed: r.photos.filter((p) => p.removed).map((p) => p.id),
  });
});

app.get('/api/tree/:room/photo/:id', (req, res) => {
  const r = getTree(req.params.room);
  const p = r && r.photos[(parseInt(req.params.id, 10) || 0) - 1];
  if (!p || p.removed) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=86400').type('image/jpeg').send(p.buf);
});

// Убрать одно фото / очистить всё (только с ключом ведущего)
app.post('/api/tree/:room/remove', express.json({ limit: '1kb' }), (req, res) => {
  const r = getTree(req.params.room);
  if (!r) return res.status(404).json({ error: 'no_room' });
  if (!req.body || req.body.key !== r.key) return res.status(403).json({ error: 'key' });
  const p = r.photos[(parseInt(req.body.id, 10) || 0) - 1];
  if (p) { p.removed = true; p.buf = null; }
  res.json({ ok: true });
});
app.post('/api/tree/:room/clear', express.json({ limit: '1kb' }), (req, res) => {
  const r = getTree(req.params.room);
  if (!r) return res.status(404).json({ error: 'no_room' });
  if (!req.body || req.body.key !== r.key) return res.status(403).json({ error: 'key' });
  r.photos.forEach((p) => { p.removed = true; p.buf = null; });
  res.json({ ok: true });
});

setInterval(() => {
  const now = Date.now();
  for (const [c, r] of treeRooms) if (now - r.active > TREE_TTL_MS) treeRooms.delete(c);
}, 60 * 1000);

const server = http.createServer(app);
server.listen(PORT, () => {
  console.log(`Ёлка с фото запущена на порту ${PORT}`);
  console.log(`  Экран:  http://localhost:${PORT}/tree  (демо: /tree?demo=1)`);
  console.log(`  Гости:  http://localhost:${PORT}/?room=КОД`);
  if (HOST_PIN) console.log('  PIN для экрана включён (?pin=...)');
});
