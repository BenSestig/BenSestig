#!/usr/bin/env node
// Books a municipal tennis court in Madrid on deportesweb.madrid.es and pays from
// the account's virtual wallet (monedero), so no bank approval is needed.
//
//   node book.js --discover   sign in and save screenshots + page text of the booking
//                             pages to ./discover (run this once, first)
//   node book.js              dry run: go as far as choosing the slot, book nothing
//   node book.js --book       book the slot and pay from the monedero
//
// Extra flags: --headed (show the browser), --date=YYYY-MM-DD (override the target day)
// Credentials come from MADRID_EMAIL and MADRID_PASSWORD, in the environment or in ./.env
//
// Exit codes: 0 = done (booked, already booked, or dry run reached the slot)
//             2 = slot not bookable right now (not open yet, or taken)
//             1 = anything else went wrong (see the screenshots in ./runs)

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = 'https://deportesweb.madrid.es/DeportesWeb/';
const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const MODE = has('--discover') ? 'discover' : has('--book') ? 'book' : 'dry-run';
const dateArg = (argv.find((a) => a.startsWith('--date=')) || '').slice(7);
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));

// Optional .env next to this file (KEY=value lines), so the password needn't be in a crontab.
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = path.join(__dirname, MODE === 'discover' ? 'discover' : 'runs', stamp);
fs.mkdirSync(OUT, { recursive: true });

let shot = 0;
const log = (msg) => {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  fs.appendFileSync(path.join(OUT, 'log.txt'), line + '\n');
};

class NotBookable extends Error {}

// ---------- dates (always in Madrid time) ----------

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto',
  'septiembre', 'octubre', 'noviembre', 'diciembre'];

function madridToday() {
  const ymd = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  return new Date(ymd + 'T00:00:00Z');
}

// The next occurrence of the configured weekday. Courts open 7 days ahead, so on a
// Saturday itself this aims at the following Saturday.
function targetDate() {
  if (dateArg) return new Date(dateArg + 'T00:00:00Z');
  const today = madridToday();
  const want = WEEKDAYS.indexOf(cfg.weekday.toLowerCase());
  if (want < 0) throw new Error(`config.json weekday "${cfg.weekday}" is not an English weekday`);
  let diff = (want - today.getUTCDay() + 7) % 7;
  if (diff === 0) diff = 7;
  const d = new Date(today);
  d.setUTCDate(d.getUTCDate() + diff);
  return d;
}

const iso = (d) => d.toISOString().slice(0, 10);
const pad = (n) => String(n).padStart(2, '0');

// ---------- page helpers ----------

async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(800);
}

async function snap(page, name) {
  shot += 1;
  const file = path.join(OUT, `${pad(shot)}-${name}.png`);
  await page.screenshot({ path: file, fullPage: true }).catch(() => {});
  return file;
}

async function dump(page, name) {
  const items = await page.$$eval(
    'a, button, [role=button], [onclick], input[type=button], input[type=submit], input[type=radio], select, li',
    (els) => els
      .filter((e) => e.offsetParent !== null)
      .map((e) => (e.innerText || e.value || e.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 100))
      .filter(Boolean),
  );
  const text = await page.evaluate(() => document.body.innerText);
  fs.writeFileSync(
    path.join(OUT, `${pad(shot)}-${name}.txt`),
    `URL: ${page.url()}\n\nCLICKABLE:\n${[...new Set(items)].join('\n')}\n\nPAGE TEXT:\n${text}\n`,
  );
}

async function findVisible(page, re) {
  const candidates = [
    page.getByRole('button', { name: re }),
    page.getByRole('link', { name: re }),
    page.getByRole('radio', { name: re }),
    page.getByText(re),
  ];
  for (const loc of candidates) {
    const n = await loc.count();
    for (let i = 0; i < n; i += 1) {
      const el = loc.nth(i);
      if (await el.isVisible().catch(() => false)) return el;
    }
  }
  return null;
}

async function step(page, name, patterns, { optional = false } = {}) {
  for (const re of [].concat(patterns)) {
    const el = await findVisible(page, re);
    if (!el) continue;
    const label = ((await el.innerText().catch(() => '')) || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    log(`${name}: clicking "${label || re}"`);
    await el.click();
    await settle(page);
    await snap(page, name);
    await dump(page, name);
    return true;
  }
  if (optional) {
    log(`${name}: not on this page, skipping`);
    return false;
  }
  await snap(page, `missing-${name}`);
  await dump(page, `missing-${name}`);
  throw new Error(`Could not find "${name}" (looked for ${[].concat(patterns).join(' or ')}). See ${OUT}`);
}

async function dismissCookies(page) {
  const btn = await findVisible(page, /^Acepto$/);
  if (btn) await btn.click().catch(() => {});
}

// ---------- sign in ----------

async function login(page) {
  const email = process.env.MADRID_EMAIL;
  const password = process.env.MADRID_PASSWORD;
  if (!email || !password) throw new Error('Set MADRID_EMAIL and MADRID_PASSWORD in the environment.');

  await page.goto(BASE + 'Login', { waitUntil: 'networkidle', timeout: 60000 });
  await dismissCookies(page);
  await page.getByText('Correo y contraseña', { exact: true }).click();
  await page.fill('#ContentFixedSection_uLogin_txtIdentificador', email);
  await page.fill('#ContentFixedSection_uLogin_txtContrasena', password);
  await page.click('#ContentFixedSection_uLogin_btnLogin');
  await page.waitForURL((u) => !/\/Login/i.test(u.pathname), { timeout: 30000 }).catch(() => {});
  await settle(page);

  if (/\/Login/i.test(new URL(page.url()).pathname)) {
    await snap(page, 'login-failed');
    throw new Error('Sign-in failed: still on the login page. Check MADRID_EMAIL / MADRID_PASSWORD.');
  }
  log('Signed in.');
  await snap(page, 'home');
  await dump(page, 'home');
}

// ---------- discover: map the booking pages once ----------

async function discover(page) {
  const seen = new Set();
  const re = /reserv|alquil|pista|tenis|instalaci|monedero|mi cuenta/i;
  const labels = await page.$$eval('a, button, [role=button], [onclick], li', (els) => els
    .filter((e) => e.offsetParent !== null)
    .map((e) => (e.innerText || '').trim().replace(/\s+/g, ' '))
    .filter((t) => t && t.length < 60));
  const home = page.url();
  for (const label of labels) {
    // Only open pages: never anything that cancels, pays, confirms or signs out.
    if (/anular|cancel|eliminar|borrar|pagar|confirmar|cerrar sesi|baja/i.test(label)) continue;
    if (!re.test(label) || seen.has(label) || seen.size >= 8) continue;
    seen.add(label);
    await page.goto(home, { waitUntil: 'networkidle' }).catch(() => {});
    const el = await findVisible(page, new RegExp('^\\s*' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$'));
    if (!el) continue;
    log(`discover: opening "${label}"`);
    await el.click().catch(() => {});
    await settle(page);
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30);
    await snap(page, `discover-${slug}`);
    await dump(page, `discover-${slug}`);
  }
  log(`Discovery saved to ${OUT}`);
}

// ---------- book ----------

function datePatterns(d) {
  const day = d.getUTCDate();
  const month = d.getUTCMonth();
  const year = d.getUTCFullYear();
  const dia = DIAS[d.getUTCDay()];
  return [
    new RegExp(`\\b${pad(day)}/${pad(month + 1)}/${year}\\b`),
    new RegExp(`\\b${day}/${month + 1}/${year}\\b`),
    new RegExp(`${dia}\\W+${day}\\b`, 'i'),
    new RegExp(`\\b${day} de ${MESES[month]}`, 'i'),
    new RegExp(`\\b${pad(day)}/${pad(month + 1)}\\b`),
  ];
}

async function pickDate(page, d) {
  if (await step(page, 'date', datePatterns(d), { optional: true })) return;
  // Fall back to a date input or datepicker field, if the page has one.
  const input = page.locator('input[type=date], input[id*=Fecha i], input[name*=Fecha i]').first();
  if (await input.count() && await input.isVisible().catch(() => false)) {
    const type = await input.getAttribute('type');
    const value = type === 'date' ? iso(d) : `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
    log(`date: typing ${value} into the date field`);
    await input.fill(value);
    await input.press('Enter').catch(() => {});
    await settle(page);
    await snap(page, 'date');
    await dump(page, 'date');
    return;
  }
  await snap(page, 'missing-date');
  await dump(page, 'missing-date');
  throw new NotBookable(`${iso(d)} is not selectable yet (bookings may not be open).`);
}

function prices(text) {
  return [...text.matchAll(/(\d+[.,]\d{2})\s*€|€\s*(\d+[.,]\d{2})/g)]
    .map((m) => parseFloat((m[1] || m[2]).replace(',', '.')));
}

async function book(page, d) {
  const marker = path.join(__dirname, 'runs', `booked-${iso(d)}`);
  if (fs.existsSync(marker)) {
    log(`Already booked ${iso(d)} (found ${marker}). Nothing to do.`);
    return;
  }

  const time = cfg.time.replace(':', '[:.h]');
  log(`Target: ${cfg.sport} at ${cfg.centre}${cfg.court ? ` (${cfg.court})` : ''}, ${iso(d)} ${cfg.time}, mode ${MODE}`);

  await step(page, 'reservations', [/alquiler de (pistas|espacios|instalaciones)/i, /reservar? (pista|espacio|instalaci)/i, /^\s*reservas?\s*$/i]);
  await step(page, 'sport', new RegExp(`\\b${cfg.sport}\\b`, 'i'));
  await step(page, 'centre', new RegExp(cfg.centre, 'i'));
  if (cfg.court) await step(page, 'court', new RegExp(cfg.court, 'i'), { optional: true });
  await pickDate(page, d);

  const slot = await findVisible(page, new RegExp(`\\b${time}\\b`));
  if (!slot) {
    await snap(page, 'no-slot');
    await dump(page, 'no-slot');
    throw new NotBookable(`No ${cfg.time} slot on ${iso(d)} (taken, or not open yet).`);
  }
  log(`slot: clicking ${cfg.time}`);
  await slot.click();
  await settle(page);
  await snap(page, 'slot');
  await dump(page, 'slot');

  const bodyText = await page.evaluate(() => document.body.innerText);
  const found = prices(bodyText);
  if (found.length) log(`prices on page: ${found.join(', ')} €`);
  if (found.some((p) => p > cfg.maxPriceEuros)) {
    throw new Error(`A price above the ${cfg.maxPriceEuros} € limit in config.json is on the page. Stopping.`);
  }

  if (MODE !== 'book') {
    const wallet = /monedero/i.test(bodyText) ? 'the monedero is offered' : 'no monedero option seen yet';
    log(`Dry run: reached the ${cfg.time} slot on ${iso(d)} (${wallet}). Nothing was booked.`);
    return;
  }

  // Pay only from the monedero: never fall through to a card payment.
  await step(page, 'pay-with-monedero', [/monedero/i]);
  if (/tarjeta|tpv|redsys|n[uú]mero de la tarjeta/i.test(await page.evaluate(() => document.body.innerText))
      && !/monedero/i.test(await page.evaluate(() => document.body.innerText))) {
    throw new Error('The page asks for a card instead of the monedero. Stopping without paying.');
  }
  await step(page, 'confirm', [/^\s*confirmar/i, /^\s*pagar/i, /^\s*finalizar/i, /^\s*aceptar\s*$/i, /^\s*reservar\s*$/i]);

  const done = await page.evaluate(() => document.body.innerText);
  if (/saldo insuficiente|no tiene saldo/i.test(done)) throw new Error('Not enough money in the monedero. Top it up.');
  if (!/(reserva|operaci[oó]n).{0,40}(realizada|confirmada|correcta)|localizador|justificante/i.test(done)) {
    throw new Error(`Clicked confirm but saw no booking confirmation. Check "Mi cuenta" and ${OUT}.`);
  }
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, new Date().toISOString() + '\n');
  log(`Booked ${cfg.sport} at ${cfg.centre}, ${iso(d)} ${cfg.time}.`);
}

// ---------- main ----------

(async () => {
  const browser = await chromium.launch({
    headless: !has('--headed'),
    proxy: process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY } : undefined,
  });
  const page = await browser.newPage({ locale: 'es-ES', timezoneId: 'Europe/Madrid', viewport: { width: 1280, height: 900 } });
  // A dialog may be the final "are you sure?" of a payment: only accept it when really booking.
  page.on('dialog', async (dialog) => {
    log(`dialog: "${dialog.message()}" -> ${MODE === 'book' ? 'accept' : 'dismiss'}`);
    if (MODE === 'book') await dialog.accept(); else await dialog.dismiss();
  });

  let code = 0;
  try {
    await login(page);
    if (MODE === 'discover') await discover(page);
    else await book(page, targetDate());
  } catch (err) {
    code = err instanceof NotBookable ? 2 : 1;
    log(`${err instanceof NotBookable ? 'Not bookable' : 'Error'}: ${err.message}`);
    await snap(page, 'final');
  } finally {
    await browser.close();
  }
  process.exit(code);
})();
