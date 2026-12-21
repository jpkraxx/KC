'use strict';
/* global mod, $, api, active, sessions, fitShown, focusActive */
/* exported applySizes, changeFont */
// Bredden på maskinlistan och filpanelen samt terminalens textstorlek. Sparas mellan starterna.
const SIZES = { side: { normal: 270, min: 200 }, files: { normal: 380, min: 260 }, font: { normal: 14, min: 8, max: 32 }, local: { normal: 50, min: 12, max: 85 } };
const sizes = { side: 270, files: 380, font: 14, local: 50 };
let sizeTimer;

/** Det ska alltid finnas plats kvar för terminalen, även när fönstret krymper. */
function fitted(name) {
  const { min, max } = SIZES[name];
  if (max) return Math.min(max, Math.max(min, sizes[name]));
  const free = window.innerWidth - 220 - (name === 'files' ? fitted('side') : 0);
  return Math.max(min, Math.min(sizes[name], free));
}

function drawSizes() {
  document.documentElement.style.setProperty('--side-width', `${fitted('side')}px`);
  document.documentElement.style.setProperty('--files-width', `${fitted('files')}px`);
  document.documentElement.style.setProperty('--local-height', `${fitted('local')}%`);
  for (const t of sessions) if (t.term.options.fontSize !== fitted('font')) t.term.options.fontSize = fitted('font');
  fitShown();
}

function applySizes(saved) {
  for (const name of Object.keys(sizes)) if (Number.isFinite(saved?.[name])) sizes[name] = saved[name];
  drawSizes();
}

function setSize(name, value) {
  sizes[name] = Math.round(value);
  sizes[name] = fitted(name);
  drawSizes();
  clearTimeout(sizeTimer);
  sizeTimer = setTimeout(() => api.call('settings:sizes', { ...sizes }).catch(() => {}), 400);
}

/** step: 1 större, -1 mindre, 0 normal */
function changeFont(step) { setSize('font', step ? sizes.font + step : SIZES.font.normal); }

/** Handtag mellan två delar av fönstret. sign är 1 när delen växer åt höger. */
function grip(id, name, sign, flat = false) {
  const g = $(id);
  let start = null;
  g.addEventListener('pointerdown', (e) => { e.preventDefault(); g.setPointerCapture(e.pointerId); start = { at: flat ? e.clientY : e.clientX, size: fitted(name) }; });
  g.addEventListener('pointermove', (e) => { if (start && g.hasPointerCapture(e.pointerId)) setSize(name, start.size + sign * (flat ? ((e.clientY - start.at) / $('files').clientHeight) * 100 : e.clientX - start.at)); });
  g.addEventListener('pointerup', () => { start = null; focusActive(); });
  g.addEventListener('pointercancel', () => { start = null; });
  g.addEventListener('dblclick', () => setSize(name, SIZES[name].normal));
  g.addEventListener('keydown', (e) => {
    const way = (flat ? { ArrowUp: -5, ArrowDown: 5 } : { ArrowLeft: -20, ArrowRight: 20 })[e.key];
    if (!way) return;
    e.preventDefault();
    setSize(name, fitted(name) + sign * way);
  });
}
grip('side-grip', 'side', 1);
grip('files-grip', 'files', -1);
grip('local-grip', 'local', -1, true);
window.addEventListener('resize', drawSizes);
$('panes').addEventListener('wheel', (e) => {
  if (!mod(e) || !active || e.target.closest?.('.rdp')) return;
  e.preventDefault();
  e.stopPropagation();
  changeFont(e.deltaY < 0 ? 1 : -1);
}, { capture: true, passive: false });
