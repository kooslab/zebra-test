// Zebra ZD220 thermal print server
// SVG → sharp (greyscale bitmap) → ZPL ^GFA hex graphic → lp

const express = require('express');
const sharp = require('sharp');
const { execFile } = require('child_process');
const { writeFile, unlink } = require('fs/promises');
const { tmpdir } = require('os');
const path = require('path');

const PRINTER_QUEUE = 'Zebra_Technologies_ZTC_ZD220_203dpi_ZPL';
const PORT = 3000;
const DPI = 203;
const MAX_PRINT_DOTS = Math.round(4.09 * DPI); // 830 — ZD220 hard limit
const MM_PER_INCH = 25.4;

// Label defaults from known stock: 10 cm × 15 cm
const DEFAULT_WIDTH_MM  = 100;
const DEFAULT_HEIGHT_MM = 150;
const DEFAULT_WIDTH_IN  = DEFAULT_WIDTH_MM  / MM_PER_INCH; // kept for internal use
const DEFAULT_HEIGHT_IN = DEFAULT_HEIGHT_MM / MM_PER_INCH;
const DEFAULT_FONT_SIZE = 50;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function escapeXml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Render text lines to a raw greyscale Buffer.
 * fontSize unit = printer dots (1 dot = 1/203 inch).
 */
async function renderLines(lines, { fontSize, labelWidthDots }) {
  const PADDING = 4;
  const safeDots = clamp(labelWidthDots, 1, MAX_PRINT_DOTS);
  const bytesPerRow = Math.ceil((safeDots + PADDING) / 8);
  const canvasWidth = bytesPerRow * 8;

  const lineHeight = Math.round(fontSize * 1.45);
  const paddingY = PADDING;
  const canvasHeight = lines.length * lineHeight + paddingY * 2;

  const textElements = lines
    .map((line, i) => {
      const y = paddingY + (i + 1) * lineHeight - Math.round(lineHeight * 0.15);
      return `<text x="${PADDING}" y="${y}">${escapeXml(line)}</text>`;
    })
    .join('\n    ');

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg width="${canvasWidth}" height="${canvasHeight}" xmlns="http://www.w3.org/2000/svg">
  <rect width="${canvasWidth}" height="${canvasHeight}" fill="white"/>
  <g font-size="${fontSize}"
     font-family="Apple SD Gothic Neo, AppleGothic, NanumGothic, Noto Sans CJK KR, sans-serif"
     fill="black">
    ${textElements}
  </g>
</svg>`;

  const { data, info } = await sharp(Buffer.from(svg))
    .flatten({ background: '#ffffff' })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  return { data, width: info.width, height: info.height, bytesPerRow, labelWidthDots: safeDots };
}

function pixelsToZplHex(data, width, height, bytesPerRow) {
  let hex = '';
  for (let y = 0; y < height; y++) {
    for (let bx = 0; bx < bytesPerRow; bx++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) {
        const x = bx * 8 + bit;
        if ((data[y * width + x] ?? 255) < 128) byte |= (0x80 >> bit);
      }
      hex += byte.toString(16).padStart(2, '0').toUpperCase();
    }
  }
  return hex;
}

// ---------------------------------------------------------------------------
// ZPL builders
// ---------------------------------------------------------------------------

async function buildZpl(text, { fontSize, labelWidthInches }) {
  const lines = text.split('\n');
  const labelWidthDots = Math.round(labelWidthInches * DPI);
  const { data, width, height, bytesPerRow, labelWidthDots: safeDots } =
    await renderLines(lines, { fontSize, labelWidthDots });

  const hexData = pixelsToZplHex(data, width, height, bytesPerRow);
  const totalBytes = bytesPerRow * height;

  return ['^XA', `^PW${safeDots}`, `^FO0,0^GFA,${totalBytes},${totalBytes},${bytesPerRow},${hexData}^FS`, '^XZ'].join('\n');
}

async function buildPng(text, { fontSize, labelWidthInches }) {
  const lines = text.split('\n');
  const labelWidthDots = Math.round(labelWidthInches * DPI);
  const { data, width, height } = await renderLines(lines, { fontSize, labelWidthDots });

  return {
    png: await sharp(data, { raw: { width, height, channels: 1 } }).png().toBuffer(),
    width,
    height,
  };
}

/**
 * Calibration label: outlined box with inch tick marks.
 * Uses ZPL ^GB (no font rendering needed).
 * Print → measure box width → enter as Label Width.
 */
function buildCalibrationZpl(labelWidthInches) {
  const w = clamp(Math.round(labelWidthInches * DPI), 1, MAX_PRINT_DOTS);
  const h = 200;
  const border = 2;
  const tickH = 30;
  const labelY = h - tickH - 28;

  return [
    '^XA',
    `^PW${w}`,
    `^FO0,0^GB${w},${h},${border}^FS`,
    ...[1, 2, 3].flatMap(inch => {
      const x = inch * DPI;
      if (x >= w) return [];
      return [
        `^FO${x},${h - tickH}^GB${border},${tickH},${border}^FS`,
        `^FO${x - 10},${labelY}^A0N,20,20^FD${inch}in^FS`,
      ];
    }),
    `^FO${Math.max(0, w - 80)},${labelY}^A0N,20,20^FD${(w / DPI).toFixed(2)}in^FS`,
    '^XZ',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// CUPS
// ---------------------------------------------------------------------------

async function printZpl(zpl) {
  const tmpFile = path.join(tmpdir(), `zebra-${Date.now()}.zpl`);
  await writeFile(tmpFile, zpl, 'utf8');
  try {
    return await new Promise((resolve, reject) => {
      execFile('lp', ['-d', PRINTER_QUEUE, '-o', 'raw', tmpFile], (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || err.message));
        resolve(stdout.trim());
      });
    });
  } finally {
    unlink(tmpFile).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Express
// ---------------------------------------------------------------------------

const app = express();
app.use(express.json({ limit: '1mb' }));

app.get('/status', (req, res) => {
  execFile('lpstat', ['-p', PRINTER_QUEUE], (err, stdout, stderr) => {
    res.json({ printer: PRINTER_QUEUE, output: (stdout || stderr).trim() });
  });
});

app.post('/preview', async (req, res) => {
  const { text = '', fontSize = DEFAULT_FONT_SIZE, labelWidthInches = DEFAULT_WIDTH_IN } = req.body;
  try {
    const { png, width, height } = await buildPng(text, {
      fontSize: Number(fontSize),
      labelWidthInches: Number(labelWidthInches),
    });
    res.set('Content-Type', 'image/png');
    res.set('X-Dots-Width', String(width));
    res.set('X-Dots-Height', String(height));
    res.send(png);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/print', async (req, res) => {
  const { text = '', fontSize = DEFAULT_FONT_SIZE, labelWidthInches = DEFAULT_WIDTH_IN } = req.body;
  try {
    const zpl = await buildZpl(text, { fontSize: Number(fontSize), labelWidthInches: Number(labelWidthInches) });
    const result = await printZpl(zpl);
    console.log('[print]', result);
    res.json({ ok: true, message: result });
  } catch (err) {
    console.error('[print] error:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/calibrate', async (req, res) => {
  const { labelWidthInches = DEFAULT_WIDTH_IN } = req.body;
  try {
    const zpl = buildCalibrationZpl(Number(labelWidthInches));
    const result = await printZpl(zpl);
    res.json({ ok: true, message: result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/', (_req, res) => {
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.end(
    HTML
      .replaceAll('__DEFAULT_WIDTH_MM__',  DEFAULT_WIDTH_MM)
      .replaceAll('__DEFAULT_WIDTH_IN__',  DEFAULT_WIDTH_IN)
      .replaceAll('__DEFAULT_HEIGHT_IN__', DEFAULT_HEIGHT_IN)
      .replaceAll('__DEFAULT_FONT__',      DEFAULT_FONT_SIZE)
  );
});

app.listen(PORT, () => {
  console.log('\nZebra print server  →  http://localhost:' + PORT);
  console.log('Label defaults: ' + DEFAULT_WIDTH_IN + '" wide (10 cm), font ' + DEFAULT_FONT_SIZE + 'px\n');
});

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Zebra ZD220 Print</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: #f5f5f5; padding: 24px 16px; color: #222;
  }
  .card {
    max-width: 960px; margin: 0 auto; background: #fff;
    border-radius: 10px; padding: 24px; box-shadow: 0 2px 12px rgba(0,0,0,.08);
  }
  h1 { font-size: 1.2rem; margin-bottom: 18px; }

  /* two-column layout */
  .layout { display: flex; gap: 24px; align-items: flex-start; }
  .col-left  { flex: 0 0 auto; display: flex; flex-direction: column; gap: 14px; }
  .col-right { flex: 1; min-width: 0; }

  label { display: block; font-size: .82rem; font-weight: 600; margin-bottom: 4px; color: #444; }
  .badge {
    display: inline-block; background: #f0f0f0; border-radius: 4px;
    padding: 2px 7px; font-size: .78rem; margin-left: 5px; font-weight: normal; color: #555;
  }

  /* textarea sized to label physical dimensions at 96 dpi */
  .textarea-wrap { position: relative; }
  textarea {
    display: block;
    font-family: "Apple SD Gothic Neo", "Noto Sans KR", sans-serif;
    font-size: 1rem; padding: 2px;
    border: 1px solid #ccc; border-radius: 6px; resize: none; line-height: 1.45;
    background: transparent; overflow-y: auto;
  }
  textarea:focus { outline: none; border-color: #555; }
  #guardrail {
    position: absolute; top: 4px; bottom: 4px;
    width: 0; border-left: 2px dashed #bbb;
    pointer-events: none;
  }

  .row { display: flex; gap: 12px; align-items: flex-end; }
  .field { flex: 1; }
  .field input[type=range] { width: 100%; }
  .field input[type=number] {
    width: 100%; padding: 7px 10px;
    border: 1px solid #ccc; border-radius: 6px; font-size: .9rem;
  }

  .actions { display: flex; gap: 8px; }
  button {
    flex: 1; padding: 10px 0; font-size: .9rem; border: none;
    border-radius: 6px; cursor: pointer; transition: opacity .15s;
  }
  button:disabled { opacity: .45; cursor: default; }
  #btnPrint     { background: #222; color: #fff; }
  #btnCalibrate { background: #fff; color: #555; border: 1px solid #ccc; flex: 0 0 auto; padding: 10px 14px; }

  .tip {
    padding: 9px 12px; border-radius: 6px;
    background: #fffbe6; border: 1px solid #ffe58f;
    font-size: .8rem; line-height: 1.5; display: none;
  }

  /* preview — right column */
  #previewWrap {
    border: 1px solid #ddd; border-radius: 6px; background: #fafafa;
    overflow: hidden; position: relative; min-height: 60px;
  }
  #previewImg { display: block; width: 100%; image-rendering: pixelated; }
  #previewSpinner {
    position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
    background: rgba(250,250,250,.85); font-size: .82rem; color: #999;
  }
  #previewMeta {
    font-size: .75rem; color: #999; padding: 4px 8px;
    border-top: 1px solid #eee; text-align: right;
  }

  #statusBox { margin-top: 12px; padding: 10px 14px; border-radius: 6px; font-size: .82rem; display: none; }
  .ok  { background: #d4edda; color: #155724; }
  .err { background: #f8d7da; color: #721c24; }
  pre  { white-space: pre-wrap; word-break: break-all; }

  @media (max-width: 620px) {
    .layout { flex-direction: column; }
    .col-left { width: 100% !important; }
    textarea  { width: 100% !important; height: 200px !important; }
  }
</style>
</head>
<body>
<div class="card">
  <h1>Zebra ZD220 &mdash; Print Label</h1>

  <div class="layout">
    <!-- LEFT: controls -->
    <div class="col-left" id="colLeft">
      <div>
        <label for="txt">Label text <span class="badge">Korean &amp; English OK</span></label>
        <div class="textarea-wrap">
          <textarea id="txt" spellcheck="false" placeholder="Hello, World!
안녕하세요!
Price: &quot;$9.99&quot; / Code: A-01?"></textarea>
          <div id="guardrail"></div>
        </div>
      </div>

      <div class="row">
        <div class="field">
          <label for="fs">Font size <span class="badge" id="fsVal">__DEFAULT_FONT__ px</span></label>
          <input type="range" id="fs" min="20" max="90" value="__DEFAULT_FONT__" step="2"
                 oninput="document.getElementById('fsVal').textContent=this.value+' px'; resizeTextarea(); schedulePreview()">
        </div>
        <div class="field" style="max-width:120px">
          <label for="lw">Width (mm)</label>
          <input type="number" id="lw" value="__DEFAULT_WIDTH_MM__" min="13" max="104" step="1"
                 oninput="resizeTextarea(); schedulePreview()">
        </div>
      </div>

      <div class="actions">
        <button id="btnPrint"     onclick="doPrint()">Print</button>
        <button id="btnCalibrate" onclick="doCalibrate()" title="Print a ruler label to find exact printable width">Calibrate</button>
      </div>

      <div class="tip" id="calibTip">
        <strong>Calibration label printed.</strong><br>
        Measure the box width, enter it as <em>Width</em>.
      </div>

      <div id="statusBox"><pre id="statusText"></pre></div>
    </div>

    <!-- RIGHT: preview -->
    <div class="col-right">
      <label>Preview</label>
      <div id="previewWrap">
        <img id="previewImg" alt="">
        <div id="previewSpinner">rendering…</div>
        <div id="previewMeta"></div>
      </div>
    </div>
  </div>
</div>

<script>
const SCREEN_DPI = 96;
const MM_TO_IN = 1 / 25.4;
const LABEL_HEIGHT_IN = __DEFAULT_HEIGHT_IN__; // 150 mm in inches

let previewTimer = null;
let previewSeq = 0;
let lastDotsW = null; // actual image width in dots from last render

function params() {
  const widthMm = Number(document.getElementById('lw').value) || __DEFAULT_WIDTH_MM__;
  return {
    text: document.getElementById('txt').value,
    fontSize: Number(document.getElementById('fs').value),
    labelWidthInches: widthMm * MM_TO_IN,
  };
}

// Size the textarea and left column to match the physical label at screen DPI.
// Font-size is scaled so character widths approximate the printed output:
//   screen_px = print_dots × (96 / 203)
function resizeTextarea() {
  const lw = (Number(document.getElementById('lw').value) || __DEFAULT_WIDTH_MM__) * MM_TO_IN;
  const fs = Number(document.getElementById('fs').value) || __DEFAULT_FONT__;
  const wPx = Math.round(lw * SCREEN_DPI);
  const hPx = Math.round(LABEL_HEIGHT_IN * SCREEN_DPI);
  const screenFontPx = Math.round(fs * SCREEN_DPI / 203);
  const ta = document.getElementById('txt');
  ta.style.width    = wPx + 'px';
  ta.style.height   = hPx + 'px';
  ta.style.fontSize = screenFontPx + 'px';
  document.getElementById('colLeft').style.width = wPx + 'px';
  updateGuardrail();
}

// Guardrail at the right edge of the printable area.
// Padding is now 2px (matching ~4 print-dot inset), so we use ta.clientWidth directly.
function updateGuardrail() {
  const p = params();
  const ta = document.getElementById('txt');
  const taW = ta.clientWidth;
  const labelDots = Math.round(p.labelWidthInches * 203);
  const dotsW = lastDotsW || (labelDots + 8);
  // 2px padding each side; guardrail at the label right edge mapped into screen space
  const lineX = 2 + (labelDots / dotsW) * (taW - 4);
  document.getElementById('guardrail').style.left = lineX + 'px';
}

function schedulePreview() {
  clearTimeout(previewTimer);
  updateGuardrail();
  previewTimer = setTimeout(renderPreview, 400);
}

async function renderPreview() {
  const seq = ++previewSeq;
  const spinner = document.getElementById('previewSpinner');
  spinner.style.display = 'flex';
  try {
    const p = params();
    const r = await fetch('/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(p),
    });
    if (seq !== previewSeq) return;
    if (!r.ok) throw new Error(await r.text());

    const dotsW = Number(r.headers.get('X-Dots-Width'));
    const dotsH = Number(r.headers.get('X-Dots-Height'));
    lastDotsW = dotsW;

    const blob = await r.blob();
    const url = URL.createObjectURL(blob);

    const img = document.getElementById('previewImg');
    const ta = document.getElementById('txt');
    // preview matches textarea width exactly → same coordinate space
    img.style.width = ta.clientWidth + 'px';
    img.style.height = 'auto';
    img.src = url;

    // now guardrail can use exact dot count
    updateGuardrail();

    const physW = (dotsW / 203).toFixed(2);
    const physH = (dotsH / 203).toFixed(2);
    document.getElementById('previewMeta').textContent =
      dotsW + ' \u00d7 ' + dotsH + ' dots  \u2192  ' + physW + '" \u00d7 ' + physH + '" @ 203 dpi';
  } catch(e) {
    // silent — errors surface on print
  } finally {
    if (seq === previewSeq) spinner.style.display = 'none';
  }
}

// real-time: fire on every textarea keystroke (debounced)
document.getElementById('txt').addEventListener('input', schedulePreview);

// keep guardrail positioned on resize
window.addEventListener('resize', () => { resizeTextarea(); updateGuardrail(); });

// initial sizing + render
resizeTextarea();
schedulePreview();

async function doPrint() {
  const btn = document.getElementById('btnPrint');
  btn.disabled = true; btn.textContent = 'Printing…';
  hideStatus(); hideTip();
  try {
    const r = await fetch('/print', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params()),
    });
    const data = await r.json();
    showStatus(data.ok, JSON.stringify(data, null, 2));
  } catch(e) {
    showStatus(false, e.message);
  } finally {
    btn.disabled = false; btn.textContent = 'Print';
  }
}

async function doCalibrate() {
  const btn = document.getElementById('btnCalibrate');
  btn.disabled = true; btn.textContent = 'Printing…';
  hideStatus(); hideTip();
  try {
    const r = await fetch('/calibrate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labelWidthInches: params().labelWidthInches }),
    });
    const data = await r.json();
    if (data.ok) document.getElementById('calibTip').style.display = 'block';
    else showStatus(false, data.error);
  } catch(e) {
    showStatus(false, e.message);
  } finally {
    btn.disabled = false; btn.textContent = 'Calibrate';
  }
}

function showStatus(ok, msg) {
  const box = document.getElementById('statusBox');
  box.className = ok ? 'ok' : 'err';
  document.getElementById('statusText').textContent = msg;
  box.style.display = 'block';
}
function hideStatus() { document.getElementById('statusBox').style.display = 'none'; }
function hideTip()    { document.getElementById('calibTip').style.display = 'none'; }
</script>
</body>
</html>`;
