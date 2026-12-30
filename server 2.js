const http = require('node:http'), fs = require('node:fs'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PROD = process.env.NODE_ENV === 'production';
const PROXY = process.env.TRUST_PROXY === '1';
let hex = process.env.MASTER_KEY;
if (!hex || hex.length < 32) {
  if (PROD) throw new Error('Set MASTER_KEY to at least 32 random characters');
  hex = crypto.randomBytes(32).toString('hex');
}
const KEY = crypto.createHash('sha256').update(hex).digest();
const DAY = 864e5, TTL = 6e5, KEEP = 9e5, MAX = 100000;
const COOL = { 4: 240, 5: 480, 6: 960, 7: 3600, 8: 14400, 9: 57600 };

const db = new DatabaseSync(process.env.DB_PATH || 'data.db');
db.exec(`PRAGMA secure_delete=ON;
CREATE TABLE IF NOT EXISTS msg(code TEXT PRIMARY KEY, sender TEXT UNIQUE, body BLOB, created INT, got INT);
CREATE TABLE IF NOT EXISTS fail(ip TEXT PRIMARY KEY, n INT, until INT);
CREATE TABLE IF NOT EXISTS hit(k TEXT, t INT);
CREATE TABLE IF NOT EXISTS box(mid TEXT, kind TEXT, frm TEXT, rcpt TEXT, body BLOB, created INT, PRIMARY KEY(mid,rcpt,kind));
CREATE INDEX IF NOT EXISTS hit_k ON hit(k,t);`);
const q = (s) => db.prepare(s);
const mac = (v) => crypto.createHmac('sha256', KEY).update(v).digest('hex');

function seal(text, aad) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  c.setAAD(Buffer.from(aad));
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]);
}
function open(blob, aad) {
  const b = Buffer.from(blob);
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}
function purge() {
  const now = Date.now();
  q('UPDATE msg SET body=NULL WHERE got IS NOT NULL AND got<?').run(now - KEEP);
  q('DELETE FROM msg WHERE created<?').run(now - TTL);
  q('DELETE FROM box WHERE created<?').run(now - DAY);
  q('DELETE FROM hit WHERE t<?').run(now - 36e5);
}
setInterval(purge, 10000).unref();

function limited(k, max, ms) {
  const now = Date.now();
  if (q('SELECT COUNT(*) c FROM hit WHERE k=? AND t>?').get(k, now - ms).c >= max) return true;
  q('INSERT INTO hit VALUES(?,?)').run(k, now);
  return false;
}
const lockState = (f) => !f ? null : f.n >= 10 ? { locked: true }
  : f.until > Date.now() ? { wait: Math.ceil((f.until - Date.now()) / 1000) } : null;

const isId = (v) => typeof v === 'string' && /^\d{10}$/.test(v);
const authed = (id, key) => isId(id) && typeof key === 'string' && key.length === 64
  && crypto.timingSafeEqual(Buffer.from(key), Buffer.from(mac('user:' + id)));
const no = [401, { error: 'Your user ID could not be verified.' }];

const api = {
  register(_, ip) {
    if (limited('reg:' + ip, 20, 36e5)) return [429, { error: 'Too many new IDs. Try again later.' }];
    const id = String(crypto.randomInt(1e9, 1e10));
    return [200, { id, key: mac('user:' + id) }];
  },
  dm({ id, key, to, text = '', file }, ip) {
    if (!authed(id, key)) return no;
    if (!isId(to) || to === id) return [400, { error: "Enter the other person's 10-digit ID." }];
    const okFile = file && typeof file.data === 'string' && file.data.length <= 28e5
      && /^[A-Za-z0-9+/]*={0,2}$/.test(file.data);
    if (typeof text !== 'string' || text.length > MAX || (file && !okFile) || (!text.trim() && !file))
      return [400, { error: 'Add text or a file up to 2 MB.' }];
    if (limited('dm:' + ip, 60, 36e5)) return [429, { error: 'Too many messages. Try again later.' }];
    const full = q("SELECT COUNT(*) c FROM box WHERE rcpt=? AND kind='msg'").get(to).c >= 20
      || q('SELECT COALESCE(SUM(LENGTH(body)),0) s FROM box').get().s > 5e7;
    if (full) return [429, { error: 'Their inbox is full. Try again later.' }];
    const mid = crypto.randomBytes(16).toString('hex'), now = Date.now();
    const data = { text, file: file && { name: String(file.name).slice(0, 100), type: String(file.type).slice(0, 100), data: file.data } };
    q("INSERT INTO box VALUES(?,'msg',?,?,?,?)").run(mid, id, to, seal(JSON.stringify(data), mid), now);
    return [200, { mid, time: now }];
  },
  inbox({ id, key, ack }, ip) {
    if (!authed(id, key)) return no;
    if (limited('box:' + ip, 3000, 36e5)) return [429, { error: 'Too many requests.' }];
    purge();
    for (const a of Array.isArray(ack) ? ack.slice(0, 50) : []) {
      const [kind, mid] = String(a).split(':');
      q('DELETE FROM box WHERE rcpt=? AND kind=? AND mid=?').run(id, kind, String(mid));
    }
    const items = q('SELECT * FROM box WHERE rcpt=? ORDER BY created LIMIT 5').all(id).map((m) => ({
      mid: m.mid, kind: m.kind, from: m.frm, time: m.created,
      ...(m.kind === 'msg' ? JSON.parse(open(m.body, m.mid)) : {}) }));
    return [200, { items }];
  },
  unsend({ id, key, mid, peer }, ip) {
    if (!authed(id, key)) return no;
    if (!isId(peer) || !/^[0-9a-f]{32}$/.test(mid)) return [400, { error: 'Could not delete.' }];
    if (limited('del:' + ip, 200, 36e5)) return [429, { error: 'Too many requests.' }];
    q("DELETE FROM box WHERE mid=? AND kind='msg' AND (frm=? OR rcpt=?)").run(mid, id, id);
    q("INSERT OR REPLACE INTO box VALUES(?,'del',?,?,NULL,?)").run(mid, id, peer, Date.now());
    return [200, {}];
  },
  send({ text }, ip) {
    if (typeof text !== 'string' || !text.trim() || text.length > MAX)
      return [400, { error: `Enter between 1 and ${MAX} characters.` }];
    if (limited('send:' + ip, 20, 36e5) || limited('send:all', 2000, 36e5))
      return [429, { error: 'Too many messages. Try again later.' }];
    let code, id;
    do {
      code = String(crypto.randomInt(1e8)).padStart(8, '0');
      id = mac('code:' + code);
    } while (q('SELECT 1 FROM msg WHERE code=?').get(id));
    const token = crypto.randomBytes(24).toString('hex'), now = Date.now();
    q('INSERT INTO msg VALUES(?,?,?,?,NULL)').run(id, mac(token), seal(text, id), now);
    return [200, { code, token, expiresIn: TTL / 1000 }];
  },
  status({ token }, ip) {
    purge();
    if (limited('status:' + ip, 3000, 36e5)) return [429, { error: 'Too many requests.' }];
    const m = q('SELECT created,got FROM msg WHERE sender=?').get(mac(String(token)));
    if (!m) return [200, { state: 'expired' }];
    return [200, { state: m.got ? 'retrieved' : 'waiting',
      left: Math.max(0, Math.ceil((m.created + TTL - Date.now()) / 1000)) }];
  },
  receive({ code }, ip) {
    let f = q('SELECT * FROM fail WHERE ip=?').get(ip);
    const blocked = lockState(f);
    if (blocked) return [429, { error: 'Access is blocked.', ...blocked }];
    if (limited('try:' + ip, 30, 6e4)) return [429, { error: 'Too many requests. Wait a minute.' }];
    if (q("SELECT COUNT(*) c FROM hit WHERE k='bad' AND t>?").get(Date.now() - 36e5).c >= 1000)
      return [429, { error: 'Receiving is paused. Try again later.' }];
    if (typeof code !== 'string' || !/^\d{8}$/.test(code))
      return [400, { error: 'Enter all 8 digits.' }];
    purge();
    const id = mac('code:' + code);
    const m = q('SELECT body FROM msg WHERE code=? AND got IS NULL').get(id);
    if (!m) {
      const n = (f?.n || 0) + 1, until = Date.now() + (COOL[n] || 0) * 1000;
      q('INSERT OR REPLACE INTO fail VALUES(?,?,?)').run(ip, n, until);
      q("INSERT INTO hit VALUES('bad',?)").run(Date.now());
      return [404, { error: 'Invalid code. Please try again.', ...lockState({ n, until }) }];
    }
    const text = open(m.body, id);
    q('UPDATE msg SET got=? WHERE code=?').run(Date.now(), id);
    return [200, { text, clearIn: KEEP / 1000 }];
  },
};

const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'] };

const server = http.createServer((req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net; img-src 'self' data:; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  if (PROD) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  const reply = (s, o) => res.writeHead(s, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
  if (PROD && PROXY && req.headers['x-forwarded-proto'] !== 'https')
    return reply(403, { error: 'HTTPS required.' });
  const path = req.url.split('?')[0];
  if (req.method === 'GET' && files[path]) {
    res.writeHead(200, { 'Content-Type': files[path][1] + '; charset=utf-8' });
    return res.end(fs.readFileSync(`${__dirname}/${files[path][0]}`));
  }
  const name = path.replace('/api/', '');
  if (req.method !== 'POST' || !Object.hasOwn(api, name)) return reply(404, { error: 'Not found.' });
  if (!req.headers['content-type']?.startsWith('application/json'))
    return reply(415, { error: 'JSON only.' });
  const chunks = []; let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > (path === '/api/dm' ? 33e5 : 7e5)) return req.destroy();
    chunks.push(c);
  });
  req.on('end', () => {
    try {
      const header = process.env.IP_HEADER;
      const fwd = PROXY && (header ? req.headers[header] : req.headers['x-forwarded-for']?.split(',').pop().trim());
      const ip = mac('ip:' + (fwd || req.socket.remoteAddress));
      reply(...api[name](JSON.parse(Buffer.concat(chunks).toString() || '{}') || {}, ip));
    } catch (e) {
      console.error(e.name);
      reply(400, { error: 'Request failed.' });
    }
  });
});
server.listen(process.env.PORT || 3000, () => console.log('ShariFiToOther running'));
