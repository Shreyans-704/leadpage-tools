import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../public/dashboard.html', import.meta.url), 'utf8');
const start = html.indexOf('function qrSafeText');
const end = html.indexOf('/* Deleted QRs must stay deleted');
assert.ok(start > 0 && end > start, 'poster functions present');
const code = html.slice(start, end);

function render(tool) {
  const fills = [];
  const ctx = new Proxy({}, { get: (t, k) => {
    if (k === 'createLinearGradient') return () => ({ addColorStop() {} });
    if (k === 'fillText') return (txt) => fills.push(txt);
    if (k in t) return t[k];
    return () => {};
  }, set: (t, k, v) => (t[k] = v, true) });
  const canvas = () => ({ width: 0, height: 0, style: {}, getContext: () => ctx,
    toDataURL: () => 'data:image/png;base64,x', remove() {} });
  const holder = { style: {}, querySelector: () => canvas(), remove() {} };
  const sandbox = {
    document: { createElement: (tag) => tag === 'canvas' ? canvas() : holder,
      body: { appendChild() {} } },
    QRCode: Object.assign(function (el, opts) { sandbox.lastText = opts.text; },
      { CorrectLevel: { M: 0 } }),
    toolName: (id) => id, Path2D: class { constructor(d) { this.d = d; } },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const cv = sandbox.posterCanvas(
    { tool, biz: 'Lovely Sweets' },
    'https://leadpage-tools.vercel.app/q?t=abc₹—é');
  return { cv, fills, lastText: sandbox.lastText };
}

test('dashboard poster preview renders for all six QR types', () => {
  for (const tool of ['whatsapp', 'review', 'menu', 'bio', 'offer', 'builder']) {
    const { cv, fills, lastText } = render(tool);
    assert.equal(cv.width, 1080, tool);
    assert.equal(cv.height, 1350, tool);
    assert.ok(fills.includes('Lovely Sweets'), tool);
    assert.match(lastText, /^[\x20-\x7E]+$/, tool + ' QR text ASCII-safe');
  }
});
