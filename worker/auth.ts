/**
 * Sign-in gate for the 3D viewer, shared by the Worker (worker/index.ts) and the
 * Cloudflare Pages middleware (functions/_middleware.ts), so it works however the site
 * is deployed. The 2D parts atlas and shared static files stay public.
 *
 * Signing in takes two things:
 *  1. a Kraus Hamdani work email (ALLOWED_EMAIL_DOMAINS, default khaero.com): a one-time
 *     6-digit code is emailed to it (valid 10 minutes), and
 *  2. the viewer password (the VIEWER_PASSWORD secret).
 * A signed, HttpOnly session cookie then keeps the person signed in for SESSION_DAYS.
 * Nothing is stored on the server: the pending code and the session are HMAC-signed cookies.
 */
export interface AuthEnv {
  /** password for the 3D viewer (secret) */
  VIEWER_PASSWORD?: string;
  /**
   * Websites allowed to embed the viewer / parts atlas in an iframe, comma or space separated
   * (e.g. "https://www.khaero.com, https://khaero.com"). Every other site is refused by the browser.
   */
  EMBED_ORIGINS?: string;
  /** email domains that may sign in, comma or space separated (default "khaero.com") */
  ALLOWED_EMAIL_DOMAINS?: string;
  /** API key for Resend (resend.com), which sends the sign-in code emails (secret) */
  RESEND_API_KEY?: string;
  /** sender of the code emails, on a domain verified in Resend, e.g. "K1000 Viewer <viewer@khaero.com>" */
  EMAIL_FROM?: string;
  /** optional extra secret for signing cookies; changing it (or the password) signs everyone out */
  AUTH_SECRET?: string;
}

/** Used when EMBED_ORIGINS is not set: only Kraus Hamdani's own website (and this site) may embed. */
const DEFAULT_EMBED_ORIGINS = 'https://www.khaero.com https://khaero.com';
const DEFAULT_EMAIL_DOMAINS = 'khaero.com';
const CODE_MINUTES = 10;
const RESEND_SECONDS = 30;
const SESSION_DAYS = 7;
const PENDING = 'k_pending';
const SESSION = 'k_session';

/** Copy of a response with a frame-ancestors policy: only the allowed websites may embed it. */
export function embedPolicy(res: Response, env: AuthEnv) {
  const origins = (env.EMBED_ORIGINS ?? DEFAULT_EMBED_ORIGINS).split(/[\s,]+/).filter((o) => /^https?:\/\/[a-z0-9.*-]+(:\d+)?$/i.test(o));
  const out = new Response(res.body, res);
  out.headers.set('Content-Security-Policy', `frame-ancestors 'self' ${origins.join(' ')}`.trim());
  return out;
}

/** Served without signing in: the 2D atlas, its scripts/styles/fonts and the brand images. */
export function isPublic(path: string) {
  return (
    path === '/parts' ||
    path.startsWith('/parts/') ||
    path === '/parts.html' ||
    path.startsWith('/assets/') ||
    path.startsWith('/brand/') ||
    path.startsWith('/api/') ||
    path === '/favicon.svg' ||
    path === '/og.png' ||
    path === '/embed.js' ||
    path === '/embed-demo.html'
  );
}

/**
 * The whole gate: sign-in page and endpoints, public files, then the session check.
 * `next` serves the requested static file.
 */
export async function gate(request: Request, env: AuthEnv, next: () => Promise<Response>): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === '/signin') return embedPolicy(env.VIEWER_PASSWORD ? signinPage(url) : notConfigured(), env);
  if (path === '/auth/send-code') return sendCode(request, env, url);
  if (path === '/auth/verify') return verify(request, env, url);
  if (path === '/auth/signout') return signout();
  if (isPublic(path)) return embedPolicy(await next(), env);
  if (!env.VIEWER_PASSWORD) return notConfigured();
  if (!(await signedIn(request, env))) {
    if (request.method === 'GET' && (request.headers.get('accept') ?? '').includes('text/html')) {
      return redirect(`/signin?next=${encodeURIComponent(path + url.search)}`);
    }
    return new Response('Sign in required for the K1000ULE 3D viewer.', { status: 401, headers: noStore('text/plain') });
  }
  return embedPolicy(privateCopy(await next(), path), env);
}

/** Copy of a protected response that shared caches must not store. */
export function privateCopy(res: Response, path: string) {
  const out = new Response(res.body, res);
  out.headers.set('cache-control', path.startsWith('/models/') ? 'private, max-age=3600' : 'private, no-cache');
  return out;
}

// ── signing ─────────────────────────────────────────────────────────────────

const encoder = new TextEncoder();
const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

/** HMAC key derived from the password (and AUTH_SECRET): changing either signs everyone out. */
async function key(env: AuthEnv) {
  const raw = await crypto.subtle.digest('SHA-256', encoder.encode(`k1000-auth|${env.AUTH_SECRET ?? ''}|${env.VIEWER_PASSWORD ?? ''}`));
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function sign(env: AuthEnv, data: string) {
  return b64url(await crypto.subtle.sign('HMAC', await key(env), encoder.encode(data)));
}
/** constant-time check of a signature */
async function check(env: AuthEnv, data: string, sig: string) {
  try {
    return await crypto.subtle.verify('HMAC', await key(env), unb64url(sig), encoder.encode(data));
  } catch {
    return false;
  }
}

/** Constant-time string comparison (hash both, then compare the digests). */
async function same(a: string, b: string) {
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', encoder.encode(a)), crypto.subtle.digest('SHA-256', encoder.encode(b))]);
  return crypto.subtle.timingSafeEqual(x, y);
}

function cookie(request: Request, name: string) {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
const setCookie = (name: string, value: string, maxAge: number, path = '/') => `${name}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

/** session cookie: base64url(email).expiry.signature */
async function signedIn(request: Request, env: AuthEnv) {
  const [e, x, sig] = (cookie(request, SESSION) ?? '').split('.');
  if (!e || !x || !sig || +x < Date.now() / 1000) return false;
  return check(env, `session|${e}|${x}`, sig);
}

// ── endpoints ───────────────────────────────────────────────────────────────

const noStore = (type: string) => ({ 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
const json = (body: object, status = 200, headers: HeadersInit = {}) => {
  const h = new Headers({ ...noStore('application/json'), ...headers });
  return new Response(JSON.stringify(body), { status, headers: h });
};
const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to, 'cache-control': 'no-store' } });

/** POSTs must come from this site's own sign-in page (stops other sites triggering emails). */
async function readPost(request: Request, url: URL): Promise<Record<string, string> | null> {
  if (request.method !== 'POST') return null;
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) return null;
  try {
    const body = await request.json();
    return body && typeof body === 'object' ? (body as Record<string, string>) : null;
  } catch {
    return null;
  }
}

function allowedEmail(env: AuthEnv, email: string) {
  const m = /^[^\s@]+@([^\s@]+\.[^\s@]+)$/.exec(email);
  if (!m) return false;
  const domains = (env.ALLOWED_EMAIL_DOMAINS ?? DEFAULT_EMAIL_DOMAINS)
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
  return domains.includes(m[1]);
}

async function sendCode(request: Request, env: AuthEnv, url: URL) {
  if (!env.VIEWER_PASSWORD) return json({ error: 'The 3D viewer has not been set up yet.' }, 503);
  const body = await readPost(request, url);
  if (!body) return json({ error: 'Bad request.' }, 400);
  const email = String(body.email ?? '')
    .trim()
    .toLowerCase();
  if (!allowedEmail(env, email)) return json({ error: 'Use your Kraus Hamdani email address.' }, 400);

  // one email per RESEND_SECONDS per browser
  const [pe, px] = (cookie(request, PENDING) ?? '').split('.');
  if (pe === b64url(encoder.encode(email)) && +px - CODE_MINUTES * 60 + RESEND_SECONDS > Date.now() / 1000) {
    return json({ error: 'A code was just sent. Wait a few seconds before asking for another.' }, 429);
  }

  const n = new Uint32Array(1);
  crypto.getRandomValues(n);
  const code = String(n[0] % 1_000_000).padStart(6, '0');
  const e = b64url(encoder.encode(email));
  const x = String(Math.floor(Date.now() / 1000) + CODE_MINUTES * 60);
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(9)));
  const sig = await sign(env, `pending|${e}|${x}|${nonce}|${code}`);

  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (env.RESEND_API_KEY) {
    const sent = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: env.EMAIL_FROM ?? 'K1000 Viewer <viewer@khaero.com>',
        to: [email],
        subject: `Your K1000 viewer sign-in code: ${code}`,
        text: `Your sign-in code for the K1000ULE 3D viewer is ${code}.\n\nIt expires in ${CODE_MINUTES} minutes. If you didn't ask for it, you can ignore this email.`,
        html: `<p>Your sign-in code for the K1000ULE 3D viewer is</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${code}</p><p>It expires in ${CODE_MINUTES} minutes. If you didn't ask for it, you can ignore this email.</p>`,
      }),
    });
    if (!sent.ok) {
      console.error('Resend error', sent.status, await sent.text());
      return json({ error: "We couldn't send the email. Try again in a minute." }, 502);
    }
  } else if (local) {
    console.log(`[dev] sign-in code for ${email}: ${code}`); // local testing without an email service
  } else {
    return json({ error: 'Email sign-in has not been set up yet (RESEND_API_KEY is missing).' }, 503);
  }
  return json({ ok: true }, 200, { 'set-cookie': setCookie(PENDING, `${e}.${x}.${nonce}.${sig}`, CODE_MINUTES * 60, '/auth/') });
}

async function verify(request: Request, env: AuthEnv, url: URL) {
  if (!env.VIEWER_PASSWORD) return json({ error: 'The 3D viewer has not been set up yet.' }, 503);
  const body = await readPost(request, url);
  if (!body) return json({ error: 'Bad request.' }, 400);
  const [e, x, nonce, sig] = (cookie(request, PENDING) ?? '').split('.');
  if (!e || !x || !nonce || !sig || +x < Date.now() / 1000) return json({ error: 'That code has expired. Ask for a new one.', expired: true }, 400);
  const code = String(body.code ?? '').replace(/\D/g, '');
  const [codeOk, passOk] = await Promise.all([check(env, `pending|${e}|${x}|${nonce}|${code}`, sig), same(String(body.password ?? ''), env.VIEWER_PASSWORD)]);
  if (!codeOk || !passOk) return json({ error: 'That code or password is not right.' }, 401);
  const until = String(Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400);
  const session = `${e}.${until}.${await sign(env, `session|${e}|${until}`)}`;
  const h = new Headers(noStore('application/json'));
  h.append('set-cookie', setCookie(SESSION, session, SESSION_DAYS * 86400));
  h.append('set-cookie', setCookie(PENDING, '', 0, '/auth/'));
  return new Response(JSON.stringify({ ok: true }), { headers: h });
}

function signout() {
  const h = new Headers({ location: '/signin', 'cache-control': 'no-store' });
  h.append('set-cookie', setCookie(SESSION, '', 0));
  return new Response(null, { status: 302, headers: h });
}

function notConfigured() {
  return new Response('The 3D viewer password has not been set yet.', { status: 503, headers: noStore('text/plain') });
}

// ── sign-in page ────────────────────────────────────────────────────────────

function signinPage(url: URL) {
  const raw = url.searchParams.get('next') ?? '/';
  const next = raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/\\') ? raw : '/';
  return new Response(SIGNIN_HTML.replace('__NEXT__', JSON.stringify(next).replace(/</g, '\\u003c')), {
    headers: { ...noStore('text/html'), 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' },
  });
}

const SIGNIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Sign in · K1000ULE</title>
<link rel="icon" href="/favicon.svg">
<style>
  :root { --ink:#1b2440; --dim:#5b6782; --line:#d6dce8; --blue:#2f5fd9; --blue-hi:#244fc0; --bg:#eef1f6; --card:#fff; --err:#b42318; }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:24px 16px; background:var(--bg); color:var(--ink);
    font: 16px/1.5 Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { width:100%; max-width:440px; }
  .logo { display:block; height:34px; margin:0 auto 22px; filter:brightness(0); opacity:.82; } /* the brand mark is white: draw it dark on this light page */
  .card { background:var(--card); border-radius:16px; padding:28px; box-shadow:0 1px 2px rgba(16,24,40,.06), 0 8px 24px rgba(16,24,40,.08); }
  h1 { margin:0 0 6px; font-size:22px; line-height:1.25; }
  p.lead { margin:0 0 22px; color:var(--dim); }
  label { display:block; font-weight:600; font-size:15px; margin:0 0 8px; }
  input { width:100%; font:inherit; color:var(--ink); padding:12px 14px; border:1px solid var(--line); border-radius:10px; background:#fff; margin:0 0 16px; }
  input:focus { outline:none; border-color:var(--blue); box-shadow:0 0 0 3px rgba(47,95,217,.18); }
  input.code { letter-spacing:.35em; font-variant-numeric:tabular-nums; }
  button { width:100%; font:inherit; font-weight:700; color:#fff; background:var(--blue); border:0; border-radius:10px; padding:13px 16px; cursor:pointer; margin-top:4px; }
  button:hover { background:var(--blue-hi); }
  button:disabled { opacity:.6; cursor:default; }
  .err { color:var(--err); font-size:14px; margin:-4px 0 14px; min-height:0; }
  .err:empty { display:none; }
  .links { display:flex; justify-content:space-between; gap:12px; margin-top:16px; font-size:14px; }
  .links button { width:auto; background:none; color:var(--blue); font-weight:600; padding:0; margin:0; }
  .links button:hover { background:none; text-decoration:underline; }
  [hidden] { display:none !important; }
</style>
</head>
<body>
<main>
  <img class="logo" src="/brand/kraus-hamdani-aerospace.png" alt="Kraus Hamdani Aerospace">
  <form class="card" id="step1" novalidate>
    <h1>Sign in</h1>
    <p class="lead">Use your Kraus Hamdani email address. We’ll send you a one-time code to confirm it’s you.</p>
    <label for="email">Work email</label>
    <input id="email" type="email" autocomplete="email" placeholder="name@khaero.com" required>
    <div class="err" id="err1" role="alert"></div>
    <button type="submit">Send code</button>
  </form>
  <form class="card" id="step2" novalidate hidden>
    <h1>Check your email</h1>
    <p class="lead">We sent a 6-digit code to <strong id="sentTo"></strong>. It expires in ${CODE_MINUTES} minutes.</p>
    <label for="code">Code</label>
    <input id="code" class="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" required>
    <label for="password">Viewer password</label>
    <input id="password" type="password" autocomplete="current-password" required>
    <div class="err" id="err2" role="alert"></div>
    <button type="submit">Sign in</button>
    <div class="links">
      <button type="button" id="back">Use a different email</button>
      <button type="button" id="resend">Resend code</button>
    </div>
  </form>
</main>
<script>
  const NEXT = __NEXT__;
  const $ = (id) => document.getElementById(id);
  const post = async (path, body) => {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
    let data = {};
    try { data = await r.json(); } catch {}
    if (!r.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Try again.'), data);
    return data;
  };
  const busy = (form, on) => form.querySelectorAll('button').forEach((b) => (b.disabled = on));
  let email = '';
  async function send(err) {
    email = $('email').value.trim();
    if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) { err.textContent = 'Enter your work email address.'; return false; }
    await post('/auth/send-code', { email });
    $('sentTo').textContent = email;
    return true;
  }
  $('step1').addEventListener('submit', async (e) => {
    e.preventDefault(); $('err1').textContent = ''; busy($('step1'), true);
    try { if (await send($('err1'))) { $('step1').hidden = true; $('step2').hidden = false; $('code').focus(); } }
    catch (x) { $('err1').textContent = x.message; }
    busy($('step1'), false);
  });
  $('step2').addEventListener('submit', async (e) => {
    e.preventDefault(); $('err2').textContent = ''; busy($('step2'), true);
    try { await post('/auth/verify', { code: $('code').value, password: $('password').value }); location.replace(NEXT); return; }
    catch (x) { $('err2').textContent = x.message; }
    busy($('step2'), false);
  });
  $('back').addEventListener('click', () => { $('step2').hidden = true; $('step1').hidden = false; $('err2').textContent = ''; $('email').focus(); });
  $('resend').addEventListener('click', async () => {
    $('err2').textContent = ''; busy($('step2'), true);
    try { await send($('err2')); $('err2').textContent = ''; $('code').value = ''; $('code').focus(); }
    catch (x) { $('err2').textContent = x.message; }
    busy($('step2'), false);
  });
  $('email').focus();
</script>
</body>
</html>`;
