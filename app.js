const { createElement: h, useState, useEffect, useRef } = React;

const fromLink = (location.hash.match(/^#code=(\d{8})$/) || [])[1] || '';
if (fromLink) history.replaceState(null, '', location.pathname);

function QR({ code }) {
  const box = useRef(null);
  useEffect(() => {
    box.current.textContent = '';
    if (!window.QRCode) { box.current.textContent = 'QR code unavailable. Use the 8 digits.'; return; }
    new QRCode(box.current, { text: window.DEMO ? code : location.origin + '/#code=' + code, width: 200, height: 200 });
  }, [code]);
  return h('div', { className: 'qr', ref: box, role: 'img', 'aria-label': 'QR code for your sharing code' });
}
const canvas = document.createElement('canvas');
function decode(source, width, height) {
  if (!width || !window.jsQR) return '';
  const k = Math.min(1, 1000 / Math.max(width, height));
  canvas.width = width * k; canvas.height = height * k;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.drawImage(source, 0, 0, canvas.width, canvas.height);
  const found = jsQR(g.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
  return (found?.data.match(/(?:^|#code=)(\d{8})$/) || [])[1] || '';
}
async function scan(file, done, note) {
  try {
    const img = await createImageBitmap(file);
    const code = decode(img, img.width, img.height);
    if (code) done(code); else note('No ShariFiToOther code found in that picture.', true);
  } catch { note('Could not read that picture. Type the code instead.', true); }
}
function Scanner({ done, close, note }) {
  const video = useRef(null);
  useEffect(() => {
    let stream, timer, over = false;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        if (over) return stream.getTracks().forEach((t) => t.stop());
        const v = video.current;
        v.srcObject = stream;
        await v.play();
        timer = setInterval(() => {
          const code = decode(v, v.videoWidth, v.videoHeight);
          if (code) { clearInterval(timer); done(code); }
        }, 200);
      } catch {
        if (!over) { note('Camera is not available here. Choose from your library instead.', true); close(); }
      }
    })();
    return () => { over = true; clearInterval(timer); stream?.getTracks().forEach((t) => t.stop()); };
  }, []);
  return h('div', null, h('video', { ref: video, muted: true, playsInline: true }),
    h('button', { type: 'button', className: 'quiet', onClick: close }, 'STOP CAMERA'));
}
async function share(code, note) {
  if (!navigator.share) return copy(code, note);
  try {
    await navigator.share({ title: 'ShariFiToOther', text: window.DEMO ? `Code: ${code}` : `Code: ${code}\n${location.origin}/#code=${code}` });
  } catch (e) { if (e.name !== 'AbortError') copy(code, note); }
}

async function call(name, body) {
  try {
    const r = await fetch('/api/' + name, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { ok: r.ok, ...(await r.json()) };
  } catch {
    return { ok: false, error: 'No connection. Check your internet and try again.' };
  }
}
const clock = (s) => [s / 3600, (s % 3600) / 60, s % 60]
  .map((v) => String(Math.floor(v)).padStart(2, '0')).join(':');

function useCountdown() {
  const [end, setEnd] = useState(0), [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 500); return () => clearInterval(t); }, []);
  return [Math.max(0, Math.ceil((end - Date.now()) / 1000)), (s) => setEnd(Date.now() + s * 1000)];
}
async function copy(value, note) {
  try { await navigator.clipboard.writeText(value); note('Copied'); }
  catch { note('Copy failed. Select the text and copy it yourself.', true); }
}

async function paste(add, note) {
  try {
    const v = await navigator.clipboard.readText();
    if (v) add(v); else note('Nothing to paste. Copy something first.', true);
  } catch { note('Paste is blocked here. Long-press the box and choose Paste.', true); }
}
const linkify = (text) => text.split(/(https?:\/\/[^\s<>"']+)/g).map((part, i) => {
  if (i % 2 === 0) return part;
  let url = part.replace(/[.,!?;:]+$/, '');
  if (!url.includes('(')) url = url.replace(/\)+$/, '');
  return h(React.Fragment, { key: i },
    h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, url), part.slice(url.length));
});

function Send({ note }) {
  const [text, setText] = useState(''), [s, setS] = useState(null), [busy, setBusy] = useState(false);
  const [left, setLeft] = useCountdown();
  useEffect(() => {
    if (!s || s.state !== 'waiting') return;
    const t = setInterval(async () => {
      const r = await call('status', { token: s.token });
      if (!r.ok) return;
      if (r.state !== 'waiting') { setS({ ...s, state: r.state }); if (r.state === 'retrieved') note('Your message was received'); }
    }, 4000);
    return () => clearInterval(t);
  }, [s]);
  async function submit() {
    setBusy(true);
    const r = await call('send', { text });
    setBusy(false);
    if (!r.ok) return note(r.error, true);
    setS({ ...r, state: 'waiting' }); setLeft(r.expiresIn); setText('');
  }
  if (!s) return h('section', null, h('h2', null, 'Send text'),
    h('textarea', { value: text, maxLength: 100000, autoComplete: 'off', 'aria-label': 'Message',
      placeholder: 'Paste or type your message or link here…', onChange: (e) => setText(e.target.value) }),
    h('small', null, `${text.length.toLocaleString()} / 100,000`),
    h('button', { className: 'quiet', onClick: () => paste((v) => setText((t) => (t + v).slice(0, 100000)), note) }, 'PASTE'),
    h('button', { onClick: submit, disabled: busy || !text.trim() }, busy ? h('i', null) : 'ENTER'));
  return h('section', null, h('h2', null, 'Your sharing session is ready!'),
    h('output', { className: 'code' }, h('span', null, s.code.slice(0, 4)), h('span', null, s.code.slice(4))),
    s.state === 'waiting' && h(QR, { code: s.code }),
    h('button', { onClick: () => copy(s.code, note) }, 'COPY CODE'),
    h('button', { className: 'quiet', onClick: () => share(s.code, note) }, 'SHARE (NEARBY OR APPS)'),
    h('p', { role: 'status' }, s.state === 'retrieved' ? '✓ The receiver retrieved your message.'
      : s.state === 'expired' || !left ? 'This code has expired.'
      : `Waiting for the receiver. Code expires in ${clock(left)}`),
    h('button', { className: 'quiet', onClick: () => setS(null) }, 'Create another session'));
}

function Receive({ note, active }) {
  const [camera, setCamera] = useState(false);
  useEffect(() => { if (!active) setCamera(false); }, [active]);
  const [code, setCode] = useState(fromLink), [text, setText] = useState(null), [busy, setBusy] = useState(false);
  const [wait, setWait] = useCountdown(), [show, setShow] = useCountdown();
  const [locked, setLocked] = useState(false);
  useEffect(() => { if (text !== null && !show) setText(null); }, [show]);
  async function submit(code) {
    setBusy(true);
    const r = await call('receive', { code });
    setBusy(false);
    if (r.wait) setWait(r.wait);
    if (r.locked) setLocked(true);
    if (!r.ok) return note(r.error, true);
    setShow(r.clearIn); setText(r.text); setCode(''); note('Message received');
  }
  const scanned = (c) => { setCode(c); if (!busy && !locked && !wait) submit(c); };
  if (text !== null) return h('section', null, h('h2', null, 'Receive Text'),
    h('pre', null, linkify(text)),
    h('p', null, `Clears from this screen in ${clock(show)}. Copy it now; the code no longer works.`),
    h('button', { onClick: () => copy(text, note) }, 'COPY TEXT'),
    h('button', { className: 'quiet', onClick: () => setText(null) }, 'CLEAR'));
  return h('section', null, h('h2', null, 'Receive Text'),
    h('form', { onSubmit: (e) => { e.preventDefault(); submit(code); }, autoComplete: 'off' },
      h('input', { value: code, inputMode: 'numeric', 'aria-label': 'Security code',
        placeholder: 'Enter your 8-digit security code',
        onChange: (e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 8)) }),
      h('button', { type: 'button', className: 'quiet', onClick: () => paste((v) => setCode(v.replace(/\D/g, '').slice(0, 8)), note) }, 'PASTE CODE'),
      camera ? h(Scanner, { note, close: () => setCamera(false), done: (c) => { setCamera(false); scanned(c); } })
        : h('button', { type: 'button', disabled: busy || locked || wait > 0, onClick: () => setCamera(true) }, 'SCAN QR CODE'),
      h('label', { className: 'scan' }, 'CHOOSE FROM LIBRARY',
        h('input', { type: 'file', accept: 'image/*', onChange: (e) => {
          const f = e.target.files[0]; e.target.value = ''; if (f) scan(f, scanned, note); } })),
      h('button', { disabled: busy || locked || wait > 0 || code.length !== 8 }, busy ? h('i', null) : 'ENTER'),
      code && h('button', { type: 'button', className: 'quiet', onClick: () => setCode('') }, 'CLEAR')),
    locked ? h('p', { className: 'bad' }, 'Receiving is permanently locked for this connection.')
      : wait > 0 && h('p', { className: 'bad' }, `Too many wrong codes. Try again in ${clock(wait)}`));
}

function Art() {
  const box = (k, x, y, w, ht, r, c) => h('rect', { key: k, x, y, width: w, height: ht, rx: r, className: c });
  return h('svg', { viewBox: '0 0 320 150', className: 'art', role: 'img', 'aria-label': 'A message moving from a laptop to a phone' },
    box('a', 20, 30, 130, 86, 8, 'frame'), box('b', 8, 118, 154, 10, 5, 'solid'),
    box('c', 36, 50, 80, 8, 4, 'solid'), box('d', 36, 68, 96, 8, 4, 'soft'), box('e', 36, 86, 60, 8, 4, 'soft'),
    h('path', { d: 'M160 74 H232 M220 62 L234 74 L220 86', className: 'arrow' }),
    box('f', 244, 18, 62, 116, 12, 'frame'), box('g', 254, 42, 42, 8, 4, 'solid'),
    box('i', 254, 60, 32, 8, 4, 'soft'), box('j', 262, 118, 26, 4, 2, 'soft'));
}
const STEPS = [['Write', 'Paste a message or link and press ENTER.'],
  ['Share', 'Show the QR code or give the 8-digit code.'],
  ['Receive', 'Scan or type it on the other device.']];
const FAQ = [['Do I need an account?', 'No. No app, email or phone number either.'],
  ['How long does a code last?', '10 minutes, and it works only once.'],
  ['Is my message private?', 'It is encrypted while stored on our server. It is not end-to-end encrypted. Anyone who has your code can read it, so share the code carefully.']];
function Extra() {
  return h(React.Fragment, null,
    h('h2', null, 'How it works'),
    h('ol', null, STEPS.map(([t, d]) => h('li', { key: t }, h('b', null, t), h('span', null, d)))),
    h('h2', null, 'Common questions'),
    FAQ.map(([q, a]) => h('details', { key: q }, h('summary', null, q), h('p', null, a))),
    h('footer', null, h('strong', null, 'ShariFiToOther'),
      h('p', null, 'Simple text sharing between your devices.'),
      h('h3', null, 'Privacy'),
      h('p', null, 'No accounts. To limit abuse, we keep a scrambled form of your IP address with request records and your count of wrong codes.'),
      h('h3', null, 'Acceptable use'),
      h('p', null, 'Do not use this service for unlawful, harmful or abusive content.'),
      h('p', null, `© ${new Date().getFullYear()} ShariFiToOther`)));
}

function App() {
  const [tab, setTab] = useState(fromLink ? 'receive' : 'send'), [msg, setMsg] = useState(null);
  const [dark, setDark] = useState(matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => { document.documentElement.dataset.theme = dark ? 'dark' : 'light'; }, [dark]);
  useEffect(() => { if (!msg) return; const t = setTimeout(() => setMsg(null), 4000); return () => clearTimeout(t); }, [msg]);
  const note = (t, bad) => setMsg({ t, bad });
  return h('main', null,
    h('button', { className: 'theme quiet', onClick: () => setDark(!dark) }, dark ? 'Light mode' : 'Dark mode'),
    h('h1', null, 'ShariFiToOther'),
    h('p', null, 'Share text between your devices. Instantly. Securely. Simply.'),
    h(Art),
    h('nav', null, ['send', 'receive'].map((id) => h('button', { key: id,
      className: tab === id ? '' : 'quiet', onClick: () => setTab(id) }, id === 'send' ? 'SEND TEXT' : 'RECEIVE TEXT'))),
    h('div', { hidden: tab !== 'send' }, h(Send, { note })),
    h('div', { hidden: tab !== 'receive' }, h(Receive, { note, active: tab === 'receive' })),
    h(Extra),
    msg && h('div', { role: 'alert', className: 'toast' + (msg.bad ? ' bad' : '') }, msg.t));
}
ReactDOM.createRoot(document.getElementById('root')).render(h(App));
