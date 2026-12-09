/**
 * A year's closing statement as a two-page PDF, for the Statement button on
 * Stats: the overview, Performance and By Month closed on the first page, By
 * Platform and By Currency and Asset on the second (see `PAGES`).
 *
 * Closed trades only. A statement is what the year settled, so a position still
 * open is left out altogether - not a tile, not a column, not a dollar in Total
 * borrowed or Total fees paid. On the current year that makes it the year to
 * date, and the period in the header says so.
 *
 * Pure and synchronous like `lib/csv.js`, and served to the browser from
 * /lib/statement.js exactly as Node imports it, so the file can be checked from
 * the command line against the figures the page shows. It imports calc.js and
 * the logo's data and nothing else: the PDF is written by hand rather than by a library, because
 * nothing here is built or bundled and the production Content-Security-Policy
 * would not let the page load one from a CDN anyway.
 *
 * Every figure comes from `summaryReport`, the call the Stats view itself
 * makes, over the closed trades of the same tab on the same `asOf`, so a
 * closed figure on the statement and on the cards cannot disagree. Where a card decides what to print - a
 * dash, a "no rate" chip, a label that flips to "loss" - the same decision is
 * made here, and the comments beside the card in public/app.js say why.
 *
 * The whole file is ASCII. Text is set in the standard Helvetica pair, which
 * every reader has and nothing embeds, in WinAnsiEncoding; a character outside
 * plain ASCII is written as an octal escape inside its string. So the string
 * length is the byte length, and the cross-reference offsets are simply
 * `String.length`.
 */
import {
  ASSET_META,
  PLATFORM_META,
  asDecimal,
  breakdownTotal,
  derive,
  isRealized,
  isUsdPegged,
  summaryReport,
  todayISO,
} from './calc.js';
import { LOGO } from './logo.js';

/* ------------------------------------------------------------- formatting */

// The page's own formatters, as plain text. `format.js` has a set too, but it
// is server-only and never served, and public/app.js's build HTML. The rules
// are theirs: a figure nobody measured is a dash, and sign and colour come from
// the figure as printed, so -0.004 is `$0.00` with no minus and no red.

const DASH = '-';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const printsZero = (v, dp) => Number(Math.abs(v).toFixed(dp)) === 0;
const amount = (v, dp = 2) =>
  asDecimal(Math.abs(v)).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });

const usd = (v) => (isNum(v) ? `${v < 0 && !printsZero(v, 2) ? '-' : ''}$${amount(v)}` : '');
const signedUsd = (v) => (isNum(v) ? `${printsZero(v, 2) ? '' : v < 0 ? '-' : '+'}$${amount(v)}` : '');
const pct = (v) => (isNum(v) ? `${v < 0 && !printsZero(v, 2) ? '-' : ''}${amount(v)}%` : '');
const signedPct = (v) => (isNum(v) ? `${printsZero(v, 2) ? '' : v < 0 ? '-' : '+'}${amount(v)}%` : '');
const tone = (v) => (!isNum(v) ? '' : printsZero(v, 2) ? 'flat' : v >= 0 ? 'pos' : 'neg');

function fmtDate(iso) {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return '';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${Number(d)} ${MONTHS[Number(m) - 1] ?? '?'} ${y}`;
}

/* --------------------------------------------------------------- the font */

// Advance widths in thousandths of an em, from Adobe's AFM files for the two
// standard fonts, for ASCII 32 to 126. They are what lets a figure be set flush
// right and a long line be wrapped; a reader draws the glyphs itself.
// prettier-ignore
const WIDTHS = {
  F1: [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
    1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
    333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
    556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
  ],
  F2: [
    278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
    975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
    333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
    611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
  ],
};

// The few characters beyond ASCII that this page writes, at their WinAnsi
// codes. Anything else becomes `?` rather than a wrong glyph: a currency name or
// a date arrives from the database, and a byte the font maps to some other
// letter would print a word that was never typed.
const WIN_ANSI = { '€': [0o200, 556], '·': [0o267, 278], '–': [0o226, 556], '—': [0o227, 1000] };

function glyphs(text) {
  return [...String(text)].map((ch) => {
    const c = ch.codePointAt(0);
    if (c >= 32 && c <= 126) return { ch, code: c };
    if (WIN_ANSI[ch]) return { ch, code: WIN_ANSI[ch][0] };
    return { ch: '?', code: 63 };
  });
}

function textWidth(text, font, size) {
  let w = 0;
  for (const { ch, code } of glyphs(text)) {
    w += code <= 126 ? WIDTHS[font][code - 32] : WIN_ANSI[ch][1];
  }
  return (w * size) / 1000;
}

/** A PDF string literal: `\ ( )` escaped, anything past ASCII as octal. */
export function pdfString(text) {
  let out = '';
  for (const { code } of glyphs(text)) {
    if (code === 92 || code === 40 || code === 41) out += `\\${String.fromCharCode(code)}`;
    else if (code > 126) out += `\\${code.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(code);
  }
  return `(${out})`;
}

function wrap(text, font, size, maxW) {
  const lines = [];
  let line = '';
  // A separator dot travels with the word after it, so a line never ends on
  // one: a tile's sub-line broke as "EURC, 20 Jan 2026 ·" over "+$9,150.00".
  const words = String(text)
    .split(/\s+/)
    .filter(Boolean)
    .reduce((out, w, i, all) => (all[i - 1] === '\u00b7' ? [...out.slice(0, -1), `\u00b7 ${w}`] : [...out, w]), []);
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (line && textWidth(next, font, size) > maxW) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

/* --------------------------------------------------------------- the page */

// A4 portrait, in points. y is measured from the top in everything below and
// turned over only when an operator is written.
const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 36;
const CONTENT_W = PAGE_W - MARGIN * 2;

// The light theme's tokens from public/styles.css: a statement is for paper.
const COLOR = {
  text: [0x0b, 0x0b, 0x0b],
  muted: [0x6e, 0x76, 0x81],
  faint: [0x9a, 0xa0, 0xaa],
  sunken: [0xf4, 0xf4, 0xf5],
  surface: [0xff, 0xff, 0xff],
  hairline: [0xe3, 0xe4, 0xe7],
  accent: [0x6b, 0x66, 0xff],
  pos: [0x1c, 0x7c, 0x54],
  neg: [0xc0, 0x36, 0x2c],
  flat: [0x6e, 0x76, 0x81],
  warn: [0x9a, 0x67, 0x00],
  warnSoft: [0xf3, 0xec, 0xdc],
  barTrack: [0xec, 0xed, 0xef],
};

// Each coin's brand colour, standing in for its icon.
const COIN_COLOR = {
  USDC: [0x27, 0x75, 0xca],
  USDT: [0x26, 0xa1, 0x7b],
  DAI: [0xf5, 0xac, 0x37],
  GHO: [0x9b, 0x8a, 0xf2],
  EURC: [0x2f, 0x6f, 0xdb],
};

// And each asset's, for the By asset rows: ETH's indigo, Coinbase's blue,
// Solana's purple, and Phantom's lavender for PSOL - darker than GHO's dot.
const ASSET_COLOR = {
  eth: [0x62, 0x7e, 0xea],
  cbbtc: [0x00, 0x52, 0xff],
  wbtc: [0xf0, 0x93, 0x1a],
  sol: [0x99, 0x45, 0xff],
  psol: [0x6e, 0x56, 0xcf],
};

// And each platform's, for By Platform, where the page shows its logo: the
// statement draws no third-party art, only the logo of its own.
const PLATFORM_COLOR = {
  aave: [0xb6, 0x50, 0x9e],
  etherfi: [0x73, 0x5c, 0xf7],
  morpho: [0x24, 0x70, 0xff],
  jupiter: [0x19, 0xb3, 0x94],
  kamino: [0x1b, 0x2a, 0x4a],
};

const rgb = ([r, g, b]) => `${(r / 255).toFixed(3)} ${(g / 255).toFixed(3)} ${(b / 255).toFixed(3)}`;
const f = (v) => Number(v.toFixed(2)).toString();

/** A rectangle's outline, its corners rounded to `radius`, ready to paint or clip. */
function roundedPath(x, y, w, h, radius) {
  const r = Math.min(radius, w / 2, h / 2);
  const X = x;
  const Y = PAGE_H - y - h;
  if (r <= 0) return `${f(X)} ${f(Y)} ${f(w)} ${f(h)} re`;
  // Four quarter circles, each a cubic with the usual 0.5523 handle.
  const k = r * 0.5523;
  return (
    `${f(X + r)} ${f(Y)} m ${f(X + w - r)} ${f(Y)} l ` +
    `${f(X + w - r + k)} ${f(Y)} ${f(X + w)} ${f(Y + r - k)} ${f(X + w)} ${f(Y + r)} c ` +
    `${f(X + w)} ${f(Y + h - r)} l ${f(X + w)} ${f(Y + h - r + k)} ${f(X + w - r + k)} ${f(Y + h)} ${f(X + w - r)} ${f(Y + h)} c ` +
    `${f(X + r)} ${f(Y + h)} l ${f(X + r - k)} ${f(Y + h)} ${f(X)} ${f(Y + h - r + k)} ${f(X)} ${f(Y + h - r)} c ` +
    `${f(X)} ${f(Y + r)} l ${f(X)} ${f(Y + r - k)} ${f(X + r - k)} ${f(Y)} ${f(X + r)} ${f(Y)} c h`
  );
}

class Canvas {
  constructor() {
    // One entry per page, each with its own content and links; drawing goes to
    // the last. `lowest` is how far down each page was drawn, for the checks.
    this.pages = [];
    this.newPage();
  }

  newPage() {
    this.pages.push({ ops: [], links: [], lowest: 0 });
  }

  get page() {
    return this.pages[this.pages.length - 1];
  }

  get ops() {
    return this.page.ops;
  }

  /** A clickable area, in the page's top-down coordinates, opening `uri`. */
  link(x, y, w, h, uri) {
    this.page.links.push({ rect: [x, PAGE_H - y - h, x + w, PAGE_H - y], uri });
  }

  // Everything drawn is measured against the bottom margin. Overflowing it
  // throws rather than clipping, because a statement that has quietly lost its
  // last rows still looks complete.
  reach(y) {
    this.page.lowest = Math.max(this.page.lowest, y);
    if (y > PAGE_H - MARGIN + 0.01) {
      throw new Error(`statement runs past page ${this.pages.length} (${f(y)}pt of ${f(PAGE_H - MARGIN)}pt)`);
    }
  }

  text(x, y, str, { font = 'F1', size = 9, color = COLOR.text, align = 'left' } = {}) {
    const s = String(str);
    if (!s) return 0;
    const w = textWidth(s, font, size);
    const left = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
    this.reach(y + size * 0.25);
    this.ops.push(`BT /${font} ${f(size)} Tf ${rgb(color)} rg ${f(left)} ${f(PAGE_H - y)} Td ${pdfString(s)} Tj ET`);
    return w;
  }

  rect(x, y, w, h, { fill = null, stroke = null, radius = 0, lineWidth = 0.6 } = {}) {
    this.reach(y + h);
    const op = fill && stroke ? 'B' : fill ? 'f' : 'S';
    const style = `${fill ? `${rgb(fill)} rg ` : ''}${stroke ? `${rgb(stroke)} RG ${f(lineWidth)} w ` : ''}`;
    this.ops.push(`${style}${roundedPath(x, y, w, h, radius)} ${op}`);
  }

  /** The logo, `size` points square, its corners rounded as the header's are. */
  logo(x, y, size, radius) {
    this.reach(y + size);
    this.ops.push(
      `q ${roundedPath(x, y, size, size, radius)} W n ` +
        `${f(size)} 0 0 ${f(size)} ${f(x)} ${f(PAGE_H - y - size)} cm /Logo Do Q`,
    );
  }

  line(x1, y, x2, color = COLOR.hairline, width = 0.6) {
    this.reach(y);
    this.ops.push(`${rgb(color)} RG ${f(width)} w ${f(x1)} ${f(PAGE_H - y)} m ${f(x2)} ${f(PAGE_H - y)} l S`);
  }

  dot(cx, cy, r, color) {
    this.rect(cx - r, cy - r, r * 2, r * 2, { fill: color, radius: r });
  }

  /** The "no rate" chip, the one the page draws beside a partial total. */
  chip(x, y, size = 7.5) {
    const label = 'no rate';
    const w = textWidth(label, 'F2', size) + 8;
    this.rect(x, y - size - 1.5, w, size + 5, { fill: COLOR.warnSoft, radius: 3 });
    this.text(x + 4, y, label, { font: 'F2', size, color: COLOR.warn });
    return w;
  }
}

/**
 * A figure on a tile: its text, its colour, and whether a "no rate" chip
 * follows it. An empty text is a dash.
 */
function figure(text, cls = '', noRate = false) {
  return { text: text || (noRate ? '' : DASH), cls, noRate };
}

/** The value as large as it fits in `maxW`, down to a floor. */
function fitSize(text, font, size, maxW, floor = 9) {
  let s = size;
  while (s > floor && textWidth(text, font, s) > maxW) s -= 0.5;
  return s;
}

function drawFigure(c, x, y, fig, size, maxW) {
  const chipW = fig.noRate ? textWidth('no rate', 'F2', 7.5) + 12 : 0;
  const s = fitSize(fig.text, 'F2', size, maxW - chipW);
  const w = c.text(x, y, fig.text, { font: 'F2', size: s, color: COLOR[fig.cls] ?? COLOR.text });
  if (fig.noRate) c.chip(x + w + (w ? 5 : 0), y - (s - 7.5) / 2);
}

/** A card: a sunken panel with its title, an optional note, and a rule. */
function card(c, y, title, height, note = '') {
  c.rect(MARGIN, y, CONTENT_W, height, { fill: COLOR.sunken, radius: 7 });
  c.text(MARGIN + 14, y + 19, title, { font: 'F2', size: 10.5 });
  if (note) c.text(MARGIN + CONTENT_W - 14, y + 19, note, { size: 8.5, color: COLOR.muted, align: 'right' });
  c.line(MARGIN, y + 28, MARGIN + CONTENT_W, COLOR.hairline);
  return y + 28;
}

/* ------------------------------------------------------------- the content */

// The labels that flip, as `bestLabel` / `worstLabel` in public/app.js: on a
// year that lost money the second of a pair is a loss, and the card says so.
function bestLabel(entry, key, unit) {
  const v = entry ? entry[key] : null;
  return isNum(v) && v < 0 && !printsZero(v, 2) ? `Smallest loss in ${unit}` : `Biggest gain in ${unit}`;
}

function worstLabel(entry, key, unit) {
  const v = entry ? entry[key] : null;
  return isNum(v) && v < 0 && !printsZero(v, 2) ? `Biggest loss in ${unit}` : `Smallest gain in ${unit}`;
}

// The trade's coin and date, then the other figure on a line of its own: the
// annualized rate under a dollar headline, the dollars under a rate. Run
// together with a dot they wrapped wherever the tile ran out, a word of the
// rate or the dollar figure alone on the second line.
function extremeTile(label, entry, by) {
  if (!entry) return { label, fig: figure('') };
  const rate = isNum(entry.pct) ? `${signedPct(entry.pct)} (annualized)` : '';
  const money = isNum(entry.netGain) ? signedUsd(entry.netGain) : '';
  const headline = by === 'pct' ? entry.pct : entry.netGain;
  return {
    label,
    fig: figure(by === 'pct' ? signedPct(entry.pct) : signedUsd(entry.netGain), tone(headline)),
    sub: [`${entry.currency}, ${fmtDate(entry.date)}`, by === 'pct' ? money : rate].filter(Boolean),
  };
}

/** The overview tiles, as `statTiles` draws them, less Open positions. */
function overviewTiles(r) {
  const closedNoRate = r.closedCount > r.valuedCount;
  return [
    { label: 'Realized net gain', fig: figure(signedUsd(r.netGain), tone(r.netGain), closedNoRate) },
    { label: 'Blended annualized', fig: figure(pct(r.avgPct), tone(r.avgPct)) },
    { label: 'Closed trades', fig: figure(String(r.closedCount)) },
  ];
}

/** The Performance card's eight tiles, in the order the page lays them out. */
function performanceTiles(r) {
  const valuedAny = r.valuedCount > 0;
  return [
    {
      label: 'Total borrowed',
      fig: figure(r.totalBorrowed > 0 ? usd(r.totalBorrowed) : '', '', r.totalBorrowedMissingFx > 0),
    },
    { label: 'Interest paid', fig: figure(valuedAny ? usd(r.interestPaid) : '') },
    // The fees recorded, with no line for those left blank: the owner leaves
    // the optional ones blank on purpose, and had it taken off here and on Stats.
    { label: 'Total fees paid', fig: figure(isNum(r.feesPaid) ? usd(r.feesPaid) : '') },
    { label: 'Average hold', fig: figure(isNum(r.avgHoldDays) ? `${amount(r.avgHoldDays, 1)} days` : '') },
    extremeTile(bestLabel(r.best, 'netGain', 'USD'), r.best, 'usd'),
    extremeTile(worstLabel(r.worst, 'netGain', 'USD'), r.worst, 'usd'),
    extremeTile(bestLabel(r.bestPct, 'pct', '%'), r.bestPct, 'pct'),
    extremeTile(worstLabel(r.worstPct, 'pct', '%'), r.worstPct, 'pct'),
  ];
}

// "3 closed of 4" on the page counts the open trade the statement leaves out.
function performanceNote(r) {
  const n = `${r.closedCount} closed trade${r.closedCount === 1 ? '' : 's'}`;
  return r.valuedCount > 0 ? n : `${n}, none with a rate yet`;
}

/**
 * What the statement covers: the calendar year, or up to the day it was drawn
 * on the year still running. "As of" alone dated a 2025 statement 7 Oct 2026
 * and never said which months it spoke for.
 */
function period(year, asOf) {
  const end = asOf.slice(0, 4) === year ? fmtDate(asOf) : `31 Dec ${year}`;
  return { range: `1 Jan \u2013 ${end}`, toDate: asOf.slice(0, 4) === year };
}
const SITE = 'https://ethroundtrip.com';
// Where the rates are published, linked from the note as the Stats page links
// it (`ECB_RATES_URL` in public/app.js): a conversion can be checked there.
const ECB_RATES_URL =
  'https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html';
const ECB_PHRASE = 'European Central Bank reference rate';
const FOOT_NOTE =
  'Every figure is in US dollars, except the grey EURC total beneath its Borrowed figure. ' +
  'Amounts in a currency other than the dollar are converted at the ' +
  'European Central Bank reference rate for the day of each transaction, or for the last business ' +
  'day before it.';

/**
 * The brand row and the period, at the top of every page: a second sheet read
 * apart from the first still says whose statement it is and what it covers.
 * Returns where the page's content starts.
 */
function drawHeader(c, year, asOf) {
  const right = MARGIN + CONTENT_W;
  const { range, toDate } = period(year, asOf);
  const y = MARGIN;
  // The app's header in miniature - the logo, rounded, then the name - and the
  // site, linked: a statement read away from the app should say where it came
  // from. 24px at a 7px radius on screen, the same proportions here.
  const mark = 22;
  c.logo(MARGIN, y, mark, mark * (7 / 24));
  const nameX = MARGIN + mark + 8;
  const name = c.text(nameX, y + 16, 'ETH Roundtrip', { font: 'F2', size: 15 });
  const site = c.text(nameX + name, y + 16, ` :: ${SITE.replace(/^https:\/\//, '')}`, {
    size: 10,
    color: COLOR.accent,
  });
  c.link(MARGIN, y, nameX + name + site - MARGIN, mark, SITE);
  c.text(right, y + 9, range, { font: 'F2', size: 9, align: 'right' });
  c.text(right, y + 21, toDate ? 'Closed trades, year to date' : 'Closed trades', {
    size: 9,
    color: COLOR.muted,
    align: 'right',
  });
  return y + mark;
}

/** "Page 1 of 2", at the foot of the page, on the right. */
function drawPageNumber(c, n, of) {
  c.text(MARGIN + CONTENT_W, PAGE_H - MARGIN - 2, `Page ${n} of ${of}`, {
    size: 7.5,
    color: COLOR.muted,
    align: 'right',
  });
}

// What each page holds. The first: the overview, Performance and By month
// closed, which a year's twelve months fill in one column, newest first, as
// Stats lists them. The second: By Platform, then By Currency and Asset, and
// the note on rates that explains its native totals. On one page the months
// had to go in two columns, and Dec to Sep down the left read as a year that
// stopped in September; By currency's rows were pressed to 14pt.
const PAGES = 2;

function draw(c, r, year, asOf) {
  drawHeader(c, year, asOf);
  // A blank line between the brand and the title, so the title stands apart.
  c.text(MARGIN, MARGIN + 64, `${year} statement`, { font: 'F2', size: 22 });
  let y = MARGIN + 74;

  // Scoped to the year's closed trades, unlike the page's banner: the banner
  // sits above a button that fetches every year's rates, and an open trade
  // waiting on one is not on this page at all.
  // It names what is left out: "its result is left out of the totals" was
  // read as the whole trade, while Total fees paid counts its fees (typed in
  // dollars, they need no rate) and Total borrowed its loan when that day's
  // rate is known - with its own chip when it is not.
  if (r.missingFx > 0) {
    const n = r.missingFx;
    const its = n === 1 ? 'its' : 'their';
    const msg =
      `${n} trade${n === 1 ? ' has' : 's have'} no exchange rate yet, so ` +
      `${its} gain${n === 1 ? '' : 's'} and interest are left out of the totals below; ${its} fees are counted.`;
    c.text(MARGIN, y + 8.5, msg, { font: 'F2', size: 8.5, color: COLOR.warn });
    y += 12;
  }
  y += 8;

  // --- overview
  const ov = overviewTiles(r);
  y = card(c, y, `${year} overview`, 76);
  const ovW = (CONTENT_W - 28) / ov.length;
  ov.forEach((t, i) => {
    const x = MARGIN + 14 + i * ovW;
    c.text(x, y + 16, t.label, { size: 8.5, color: COLOR.muted });
    drawFigure(c, x, y + 37, t.fig, 17, ovW - 10);
  });
  y += 48 + 10;

  // --- performance
  const perf = performanceTiles(r);
  const tileH = 56;
  const gap = 8;
  y = card(c, y, 'Performance', 28 + 14 + tileH * 2 + gap + 14, performanceNote(r));
  y += 14;
  const tileW = (CONTENT_W - 28 - gap * 3) / 4;
  perf.forEach((t, i) => {
    const x = MARGIN + 14 + (i % 4) * (tileW + gap);
    const ty = y + Math.floor(i / 4) * (tileH + gap);
    c.rect(x, ty, tileW, tileH, { fill: COLOR.surface, stroke: COLOR.hairline, radius: 5 });
    c.text(x + 9, ty + 14, t.label, { size: 7.5, color: COLOR.muted });
    drawFigure(c, x + 9, ty + 31, t.fig, 13, tileW - 18);
    (t.sub ?? [])
      .flatMap((s) => wrap(s, 'F1', 6.8, tileW - 18))
      .slice(0, 2)
      .forEach((line, j) => c.text(x + 9, ty + 42 + j * 8, line, { size: 6.8, color: COLOR.muted }));
  });
  y += tileH * 2 + gap + 14 + 10;

  // --- by month closed, one row a month, newest first down the card, as Stats
  // lists them. A year has at most twelve, so the first page always holds them.
  const cx = MARGIN + 14;
  const cw = CONTENT_W - 28;
  const months = r.byMonth;
  const monthRowH = 18;
  const monthBody = months.length ? 18 + months.length * monthRowH : 22;
  y = card(c, y, 'By Month closed', 28 + monthBody + 8);
  if (!months.length) {
    // The months hold only trades with a dollar result. A year whose closed
    // trades all wait on a rate said "No trades have been closed yet" under
    // an overview reading Closed trades 1 - the page's `monthTable` rule.
    const short = r.closedCount - r.valuedCount;
    const empty =
      short > 0
        ? `${short} closed trade${short === 1 ? '' : 's'}, none with an exchange rate yet.`
        : 'No trades have been closed yet.';
    c.text(cx, y + 15, empty, { size: 8.5, color: COLOR.muted });
  } else {
    // The largest month fills its bar, and a month printed $0.00 sets no
    // scale - the rule `monthTable` keeps on the page.
    const peak = Math.max(...months.map((m) => (printsZero(m.netGain, 2) ? 0 : Math.abs(m.netGain)))) || 1;
    // Right edges of the figures and the bar's span, as fractions of the
    // table, in the proportions the page's own table has.
    const tradesAt = 0.4;
    const gainAt = 0.67;
    const barX = cx + cw * 0.72;
    const barW = cw * 0.28;
    c.text(cx, y + 13, 'MONTH', { font: 'F2', size: 6.8, color: COLOR.muted });
    c.text(cx + cw * tradesAt, y + 13, 'TRADES', { font: 'F2', size: 6.8, color: COLOR.muted, align: 'right' });
    c.text(cx + cw * gainAt, y + 13, 'NET GAIN', { font: 'F2', size: 6.8, color: COLOR.muted, align: 'right' });
    c.text(cx + cw, y + 13, 'SHARE', { font: 'F2', size: 6.8, color: COLOR.muted, align: 'right' });
    let ry = y + 18;
    months.forEach((m, i) => {
      if (i > 0) c.line(cx, ry, cx + cw);
      const base = ry + 12;
      c.text(cx, base, m.label, { size: 8.5 });
      c.text(cx + cw * tradesAt, base, String(m.trades), { size: 8.5, align: 'right' });
      const cls = tone(m.netGain);
      c.text(cx + cw * gainAt, base, signedUsd(m.netGain), { size: 8.5, color: COLOR[cls] ?? COLOR.text, align: 'right' });
      c.rect(barX, base - 5, barW, 4, { fill: COLOR.barTrack, radius: 2 });
      const share = Math.max(Math.abs(m.netGain) / peak, 0.02);
      c.rect(barX, base - 5, barW * share, 4, { fill: COLOR[cls] ?? COLOR.faint, radius: 2 });
      ry += monthRowH;
    });
  }
  drawPageNumber(c, 1, PAGES);

  // --- the second page
  c.newPage();
  y = drawHeader(c, year, asOf) + 18;
  const curRowH = 17;
  const rowBase = 11.25;

  // --- by platform, as Stats' card has it but over the closed trades alone:
  // no Open column, which a closing statement would fill with dashes. Its
  // Total is `breakdownTotal`, the page's own, and the rows add up to it.
  const plats = r.byPlatform;
  const ptotal = breakdownTotal(r);
  // Right edges as fractions of the table, set so a nine-figure loan and an
  // eight-figure gain keep clear of their neighbours.
  const platCols = [
    ['CLOSED', 0.253],
    ['BORROWED', 0.4],
    ['INTEREST|PAID', 0.521],
    ['FEES|PAID', 0.63],
    ['AVG|HOLD', 0.737],
    ['NET|GAIN', 0.885],
    ['AVG|ANNUALIZED', 1],
  ];
  const platHeadH = 26;
  // Each row's share of Closed, Borrowed, Interest paid and Fees paid, as on
  // Stats (`closedShare`...), in brackets on a second line beneath its figure:
  // beside the figures the four needed about 550pt of a 495pt table. A row
  // with any share is that line taller.
  const SHARES = ['closedShare', 'borrowedShare', 'interestShare', 'feesShare'];
  const platH = (row) => curRowH + (SHARES.some((k) => isNum(row[k])) ? 7 : 0);
  // The rows, a rule, and the Total.
  const platBody = plats.length ? platHeadH + plats.reduce((h, row) => h + platH(row), 0) + 3 + platH(ptotal) : 22;
  y = card(c, y, 'By Platform', 28 + platBody + 8);
  if (!plats.length) {
    c.text(cx, y + 15, 'No trades were closed.', { size: 8.5, color: COLOR.muted });
  } else {
    // The headers wrap onto two lines, as the page's do: on one, AVG
    // ANNUALIZED ran into NET GAIN.
    c.text(cx, y + 21, 'PLATFORM', { font: 'F2', size: 6.8, color: COLOR.muted });
    for (const [label, at] of platCols) {
      const [top, bottom] = label.split('|');
      const head = { font: 'F2', size: 6.8, color: COLOR.muted, align: 'right' };
      if (bottom) c.text(cx + cw * at, y + 13, top, head);
      c.text(cx + cw * at, y + 21, bottom ?? top, head);
    }
    const platRow = (row, ry, { label, color, bold = false }) => {
      const font = bold ? 'F2' : 'F1';
      const base = ry + rowBase;
      let nameX = cx;
      if (color) {
        c.dot(cx + 4, base - 3, 4, color);
        nameX = cx + 13;
      }
      const nameW = c.text(nameX, base, label, { font, size: 8.5, color: row.platform === null && !bold ? COLOR.muted : COLOR.text });
      if (row.missingFx) c.chip(nameX + nameW + 5, base - 0.5, 6.5);
      const cell = (at, text, cls = '') =>
        c.text(cx + cw * at, base, text || DASH, { font, size: 8.5, color: COLOR[cls] ?? COLOR.text, align: 'right' });
      const [closedAt, borrowedAt, interestAt, feesAt, holdAt, gainAt, pctAt] = platCols.map(([, at]) => at);
      cell(closedAt, row.closed ? String(row.closed) : '');
      cell(borrowedAt, usd(row.borrowed));
      cell(interestAt, usd(row.interestPaid));
      cell(feesAt, usd(row.feesPaid));
      // The shares beneath, quiet as By Currency's coin line, the Total's too.
      [closedAt, borrowedAt, interestAt, feesAt].forEach((at, k) => {
        const share = row[SHARES[k]];
        if (isNum(share)) c.text(cx + cw * at, base + 8.5, `(${pct(share)})`, { size: 6.8, color: COLOR.muted, align: 'right' });
      });
      cell(holdAt, isNum(row.avgHoldDays) ? `${amount(row.avgHoldDays, 1)} days` : '');
      cell(gainAt, signedUsd(row.netGain), tone(row.netGain));
      cell(pctAt, pct(row.avgPct), tone(row.avgPct));
    };
    let ry = y + platHeadH;
    plats.forEach((row, i) => {
      if (i > 0) c.line(cx, ry, cx + cw);
      const meta = PLATFORM_META[row.platform];
      platRow(row, ry, {
        label: meta ? meta.label : 'Not recorded',
        color: (meta && PLATFORM_COLOR[row.platform]) || COLOR.faint,
      });
      ry += platH(row);
    });
    ry += 3;
    c.line(cx, ry, cx + cw, COLOR.faint, 1);
    platRow({ ...ptotal, platform: 'total' }, ry, { label: 'Total', bold: true });
  }
  y += platBody + 8 + 10;

  // --- by currency, and by asset under it
  //
  // By asset shares this card - its own header row and the same columns -
  // rather than taking one of its own: the two tables answer the same
  // question, what the year's money ran through, and read best together.
  const rows = r.byCurrency;
  const assets = rows.length ? r.byAsset : [];
  const assetBody = assets.length ? 6 + 18 + assets.length * curRowH : 0;
  const curBody =
    (rows.length ? 18 + rows.reduce((h, row) => h + curRowH + (nativeLine(row) ? 7 : 0), 0) : 22) + assetBody;
  y = card(c, y, assets.length ? 'By Currency and Asset' : 'By Currency', 28 + curBody + 8);
  // Right edges of the numeric columns, as fractions of the table.
  const curCols = [
    ['Closed', 0.4],
    ['Borrowed', 0.62],
    ['Net gain', 0.8],
    ['Avg annualized', 1],
  ];
  if (!rows.length) {
    c.text(cx, y + 15, 'No trades were closed.', { size: 8.5, color: COLOR.muted });
  } else {
    c.text(cx, y + 13, 'CURRENCY', { font: 'F2', size: 6.8, color: COLOR.muted });
    for (const [label, at] of curCols) {
      c.text(cx + cw * at, y + 13, label.toUpperCase(), { font: 'F2', size: 6.8, color: COLOR.muted, align: 'right' });
    }
    let ry = y + 18;
    rows.forEach((row, i) => {
      const native = nativeLine(row);
      const h = curRowH + (native ? 7 : 0);
      if (i > 0) c.line(cx, ry, cx + cw);
      const base = ry + rowBase;
      c.dot(cx + 4, base - 3, 4, COIN_COLOR[row.currency] ?? COLOR.faint);
      const nameW = c.text(cx + 13, base, row.currency, { size: 8.5 });
      if (row.missingFx) c.chip(cx + 13 + nameW + 5, base - 0.5, 6.5);
      const cell = (at, text, cls = '') =>
        c.text(cx + cw * at, base, text || DASH, { size: 8.5, color: COLOR[cls] ?? COLOR.text, align: 'right' });
      cell(0.4, row.closed ? String(row.closed) : '');
      cell(0.62, usd(row.borrowed));
      if (native) c.text(cx + cw * 0.62, base + 8.5, native, { size: 6.8, color: COLOR.muted, align: 'right' });
      cell(0.8, signedUsd(row.netGain), tone(row.netGain));
      cell(1, pct(row.avgPct), tone(row.avgPct));
      ry += h;
    });

    if (assets.length) {
      ry += 6;
      c.line(cx, ry, cx + cw);
      c.text(cx, ry + 13, 'ASSET', { font: 'F2', size: 6.8, color: COLOR.muted });
      ry += 18;
      assets.forEach((row, i) => {
        if (i > 0) c.line(cx, ry, cx + cw);
        const base = ry + rowBase;
        c.dot(cx + 4, base - 3, 4, ASSET_COLOR[row.asset] ?? COLOR.faint);
        const label = row.asset === null ? 'Nothing bought' : ASSET_META[row.asset]?.ticker ?? row.asset;
        const nameW = c.text(cx + 13, base, label, { size: 8.5 });
        if (row.missingFx) c.chip(cx + 13 + nameW + 5, base - 0.5, 6.5);
        const cell = (at, text, cls = '') =>
          c.text(cx + cw * at, base, text || DASH, { size: 8.5, color: COLOR[cls] ?? COLOR.text, align: 'right' });
        cell(0.4, row.closed ? String(row.closed) : '');
        cell(0.62, usd(row.borrowed));
        cell(0.8, signedUsd(row.netGain), tone(row.netGain));
        cell(1, pct(row.avgPct), tone(row.avgPct));
        ry += curRowH;
      });
    }
  }
  y += curBody + 8 + 10;

  // --- foot, under the table whose grey native totals it explains. The ECB's
  // name is a link, drawn in the accent colour and underlined as the page draws
  // it, on each line it falls on: wrapped, it can start on one line and end on
  // the next, and each part is clickable.
  const size = 7.5;
  const from = FOOT_NOTE.indexOf(ECB_PHRASE);
  const to = from + ECB_PHRASE.length;
  let at = 0;
  for (const line of wrap(FOOT_NOTE, 'F1', size, CONTENT_W)) {
    // `wrap` splits on single spaces, so each line starts one past the last.
    const start = FOOT_NOTE.indexOf(line, at);
    const end = start + line.length;
    at = end;
    const a = Math.min(Math.max(from - start, 0), line.length);
    const b = Math.min(Math.max(to - start, 0), line.length);
    let x = MARGIN;
    x += c.text(x, y + size, line.slice(0, a), { size, color: COLOR.muted });
    const linked = line.slice(a, b);
    if (linked) {
      const w = c.text(x, y + size, linked, { size, color: COLOR.accent });
      c.line(x, y + size + 1.2, x + w, COLOR.accent, 0.4);
      c.link(x, y, w, size + 2.5, ECB_RATES_URL);
      x += w;
    }
    c.text(x, y + size, line.slice(b), { size, color: COLOR.muted });
    y += 10;
  }
  drawPageNumber(c, 2, PAGES);
}

/** The native total under Borrowed, for a coin that is not a dollar. */
function nativeLine(row) {
  return isNum(row.borrowed) && isNum(row.borrowedNative) && !isUsdPegged(row.currency)
    ? `${row.borrowedNative < 0 ? '-' : ''}${amount(row.borrowedNative)} ${row.currency}`
    : '';
}

/* ------------------------------------------------------------- the file */

/**
 * The logo as an image object. The PNG's own compressed data, read with its
 * predictors (see scripts/make-logo.mjs), and hex encoded on top so that the
 * file stays ASCII from end to end - which is what keeps every offset in the
 * cross-reference table a string length.
 */
function logoObject() {
  const bin = atob(LOGO.data);
  let hex = '';
  for (let i = 0; i < bin.length; i += 1) {
    hex += bin.charCodeAt(i).toString(16).padStart(2, '0');
    if (i % 64 === 63) hex += '\n';
  }
  hex += '>';
  return (
    `<< /Type /XObject /Subtype /Image /Width ${LOGO.width} /Height ${LOGO.height} ` +
    '/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter [/ASCIIHexDecode /FlateDecode] ' +
    `/DecodeParms [null << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns ${LOGO.width} >>] ` +
    `/Length ${hex.length} >>\nstream\n${hex}\nendstream`
  );
}

/**
 * The file around `pages` ({ content, links } each). Six fixed objects - the
 * catalog, the page tree, the two fonts, the document's info and the logo, which
 * every page shares - then for each page its page object, its content stream and
 * its link annotations, numbered in that order.
 */
function pdfFile(pages, title, producer) {
  const FIXED = 6;
  let next = FIXED + 1;
  const numbered = pages.map(({ content, links }) => {
    const page = next;
    const stream = next + 1;
    const annots = links.map((_, i) => stream + 1 + i);
    next = stream + 1 + links.length;
    return { content, links, page, stream, annots };
  });
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${numbered.map((p) => `${p.page} 0 R`).join(' ')}] /Count ${numbered.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    `<< /Title ${pdfString(title)} /Producer ${pdfString(producer)} >>`,
    logoObject(),
    ...numbered.flatMap(({ content, links, stream, annots }) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(PAGE_W)} ${f(PAGE_H)}] ` +
        `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << /Logo 6 0 R >> >> /Contents ${stream} 0 R` +
        `${annots.length ? ` /Annots [${annots.map((n) => `${n} 0 R`).join(' ')}]` : ''} >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      ...links.map(
        ({ rect, uri }) =>
          `<< /Type /Annot /Subtype /Link /Rect [${rect.map(f).join(' ')}] /Border [0 0 0] ` +
          `/A << /S /URI /URI ${pdfString(uri)} >> >>`,
      ),
    ]),
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

/**
 * The trades a statement covers: the closed ones, by `isRealized`, the test
 * the page's own Closed trades count uses.
 */
export function closedTrades(trades, asOf = todayISO()) {
  return trades.filter((t) => isRealized(t.derived ?? derive(t, asOf)));
}

/**
 * The statement for one year tab, as the bytes of a PDF.
 *
 * `trades` are the tab's trades - the caller filters them with `statsYear`,
 * the way the Stats view does - and `asOf` the day the tab was drawn; the open
 * ones are dropped here. The text is ASCII throughout (see the top of the
 * file), so each character is a byte.
 */
export function statementPdf(trades, year, asOf = todayISO()) {
  const r = summaryReport(closedTrades(trades, asOf), asOf);
  const c = new Canvas();
  draw(c, r, String(year), asOf);
  const pages = c.pages.map(({ ops, links }) => ({ content: ops.join('\n'), links }));
  const text = pdfFile(pages, `ETH Roundtrip statement ${year}`, 'ETH Roundtrip');
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
}

/** The file name for a year: eth-roundtrip-statement-2026.pdf. */
export function statementFileName(year) {
  return `eth-roundtrip-statement-${/^\d{4}$/.test(String(year)) ? year : 'all'}.pdf`;
}

// Exported for the checks, which measure what fits.
export const STATEMENT_PAGE = { width: PAGE_W, height: PAGE_H, margin: MARGIN };
export { textWidth };
