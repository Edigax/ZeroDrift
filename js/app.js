'use strict';

import {
  DS5,
  HID_FILTERS,
  NV_UNKNOWN_MESSAGE,
  POISONED_MESSAGE,
  isOldFirmware,
} from './ds5.js';
import { createOpGate } from './calib/ops.js';
import {
  DRIFT_MIN_STABLE,
  DRIFT_TEST_MS,
  analyzeDrift,
  extractStableSamples,
  parseSticks,
  summarizeResult,
  verdictFor,
} from './calib/measure.js';
import {
  CENTERED_MAX,
  WITHIN_ONE_STEP_MAX,
  formatOffset,
  tierFor,
  tierForOffset,
} from './calib/lattice.js';
import {
  STICK_LSB,
  createStickSource,
  measureOffset as measureOffsetFrom,
  waitForStable as waitForStableFrom,
} from './calib/sampling.js';
import { runQuick } from './calib/quick.js';
import { QUICK_CATASTROPHIC_PCT } from './calib/quick-policy.js';
import {
  WIZARD_DEFAULTS,
  captureRestReferenceDetailed,
  checkBefore,
  createCornerTracker,
  farStart,
  gateWizardSample,
  restTolerance,
  wizardComparison,
} from './calib/wizard-gate.js';
import {
  circularityRms,
  createRangeTracker,
  rangeStatus,
} from './calib/range-coverage.js';
import { createContactFaultDetector } from './calib/contact-fault.js';
import { CONNECT_CHECKLIST, connectErrorCopy } from './ui/connect-help.js';
import { contactFaultView } from './ui/contact-fault-view.js';
import {
  HANDS_OFF_LABELS,
  createHandsOffMeter,
  renderHandsOff,
} from './ui/hands-off.js';
import { rangeProgress, rangeRequirementsHtml } from './ui/range-progress.js';
import {
  driftMessage,
  flashSummary,
  guidedFarStartCopy,
  guidedOutcomeView,
  outcomeHtml,
  outcomeLogLine,
  quickOutcomeView,
  rangeOutcomeView,
  rangeRecheckView,
  writeLockFor,
} from './ui/outcome.js';

const $ = id => document.getElementById(id);

const SESSION_GUARD_KEY = 'zerodrift.openSession.v1';

const WIZARD_CORNERS = [
  { label: 'Top-Left', arrow: '↖', dotX: 22, dotY: 22, tx: -0.7, ty: -0.7 },
  { label: 'Top-Right', arrow: '↗', dotX: 82, dotY: 22, tx: 0.7, ty: -0.7 },
  { label: 'Bottom-Left', arrow: '↙', dotX: 22, dotY: 82, tx: -0.7, ty: 0.7 },
  { label: 'Bottom-Right', arrow: '↘', dotX: 82, dotY: 82, tx: 0.7, ty: 0.7 },
];

const ops = createOpGate();
const stickSource = createStickSource(() => performance.now());
const pageClock = {
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: id => window.clearTimeout(id),
};

const handsOff = createHandsOffMeter();
const contactFault = createContactFaultDetector();

let ds5 = null;
let deviceKey = null;
let deviceInfo = null;
let battery = null;
let lastBatteryAt = 0;
let lastNvStatus = null;

let sticks = { lx: 0, ly: 0, rx: 0, ry: 0 };
let rawSticks = { lx: 128, ly: 128, rx: 128, ry: 128 };
const trails = { left: [], right: [] };
const MAX_TRAIL = 56;

let unsaved = false;
let poisoned = false;
let needsPowerCycle = false;
let repairAllowed = true;
let centerOutcome = null;
let rangeLockState = null;
let lastOutcomeView = null;
let lastDriftResult = null;
let driftRun = null;

let quickCancelRequested = false;
let quickHoldKnown = false;
let quickForceNext = false;
let quickRouteNext = null;

let wizard = null;
let wizardForceNext = false;
let wizardFarForceNext = false;

let rangeSession = null;
let lastRangeTracker = null;
let rangeAnimTimer = null;

let logCount = 0;
let renderRaf = 0;

/* ----------------------------- logging & toasts ---------------------------- */

function log(message) {
  const ts = new Date().toLocaleTimeString('en-US', { hour12: false });
  const pre = $('log-pre');
  pre.textContent += `[${ts}] ${message}\n`;
  pre.scrollTop = pre.scrollHeight;
  logCount += 1;
  $('log-count').textContent = `${logCount} ${logCount === 1 ? 'event' : 'events'}`;
}

function toast(text, duration = 4500, { alert = false } = {}) {
  const el = document.createElement('div');
  el.className = alert ? 'toast toast-alert' : 'toast';
  el.textContent = text;
  $('toast-container').appendChild(el);
  setTimeout(() => el.remove(), duration);
}

/* ----------------------------- session guard ------------------------------- */

function readSessionGuard() {
  try {
    const raw = sessionStorage.getItem(SESSION_GUARD_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function openSessionGuard(kind) {
  try {
    sessionStorage.setItem(SESSION_GUARD_KEY, JSON.stringify({
      key: deviceKey,
      kind,
      at: Date.now(),
    }));
  } catch {
    // ignore storage errors
  }
}

function clearSessionGuard() {
  try {
    sessionStorage.removeItem(SESSION_GUARD_KEY);
  } catch {
    // ignore
  }
}

function checkReloadSessionGuard() {
  const saved = readSessionGuard();
  if (!saved) return;
  if (!saved.key || !deviceKey || saved.key === deviceKey) {
    needsPowerCycle = true;
    repairAllowed = false;
    log('Detected unfinished calibration session from previous page load; requiring controller restart before calibrating.');
  }
}

/* ----------------------------- modal & tab UI ------------------------------ */

function setTab(name) {
  document.querySelectorAll('.tab').forEach(btn => {
    const active = btn.dataset.tab === name;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-pane').forEach(pane => {
    pane.classList.toggle('active', pane.id === `tab-${name}`);
  });
}

function openModal(id) {
  $(id).classList.remove('hidden');
}

function closeModal(id) {
  $(id).classList.add('hidden');
}

function setUnsaved(value) {
  unsaved = value;
  $('chip-unsaved').classList.toggle('hidden', !value);
  $('banner-unsaved').classList.toggle('hidden', !value);
  syncSaveTab();
}

function syncBanners() {
  $('banner-powercycle').classList.toggle('hidden', !needsPowerCycle && !poisoned);
  if (poisoned) {
    $('powercycle-text').textContent = POISONED_MESSAGE;
  } else if (needsPowerCycle) {
    $('powercycle-text').textContent = 'A calibration session was interrupted or left open. Hold PS for 10 s to power off the controller, reconnect via USB, then confirm.';
  }
  syncSaveTab();
}

function currentWriteLock() {
  return writeLockFor({
    center: centerOutcome,
    range: rangeLockState,
    poisoned,
    needsPowerCycle,
  });
}

function syncSaveTab() {
  const lock = currentWriteLock();
  const canAttemptFlash = Boolean(ds5) && unsaved && !ops.busy && lock.mode !== 'disabled';
  $('btn-open-flash').disabled = !canAttemptFlash;
  $('btn-reboot-controller').disabled = !ds5 || ops.busy;

  $('save-status-label').textContent = unsaved ? 'Unsaved RAM changes' : 'Synced / Idle';
  $('save-status-detail').textContent = unsaved
    ? 'Calibration is active in controller RAM. Write to Memory (NVS) to keep after power off.'
    : 'No unpersisted calibration changes recorded in this session.';

  const reasonsBox = $('save-lock-reasons');
  if (lock.reasons.length > 0 && unsaved) {
    reasonsBox.classList.remove('hidden');
    reasonsBox.innerHTML = lock.reasons.map(r => `<p>${escapeHtml(r.text)}</p>`).join('');
  } else {
    reasonsBox.classList.add('hidden');
    reasonsBox.innerHTML = '';
  }

  const outcomeEl = $('calib-outcome');
  const saveAllowed = unsaved && !ops.busy && lock.mode !== 'disabled'
    && (lastNvStatus === 'locked' || lastNvStatus === 'unknown' || lastNvStatus === null);
  outcomeEl.dataset.save = saveAllowed ? 'on' : 'off';
}

function showOutcome(view) {
  lastOutcomeView = view;
  const el = $('calib-outcome');
  if (!view) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  el.dataset.tone = view.tone || 'neutral';
  el.innerHTML = outcomeHtml(view);
  el.classList.remove('hidden');
  syncSaveTab();
}

function clearOutcome() {
  showOutcome(null);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

/* ---------------------------- live telemetry UI ---------------------------- */

function drawStickCanvas(canvasId, x, y, trail, rangeStick = null) {
  const canvas = $(canvasId);
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  const cx = w / 2;
  const cy = h / 2;
  const radius = Math.min(cx, cy) - 18;

  ctx.clearRect(0, 0, w, h);

  // Subtle background grid
  ctx.fillStyle = '#080d1a';
  ctx.fillRect(0, 0, w, h);

  // Range calibration sector ring (if available)
  if (rangeStick && rangeStick.bins) {
    const n = rangeStick.bins.length;
    const step = (Math.PI * 2) / n;
    for (let i = 0; i < n; i++) {
      const a0 = -Math.PI + i * step;
      const a1 = a0 + step;
      const binR = Math.min(1.1, rangeStick.bins[i]);
      const covered = binR >= (rangeStick.p?.minRadius ?? 0.9);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, radius * Math.max(0.15, binR), a0, a1);
      ctx.closePath();
      ctx.fillStyle = covered ? 'rgba(16, 185, 129, 0.22)' : 'rgba(56, 189, 248, 0.09)';
      ctx.fill();
    }
  }

  // Concentric reference circles: 100%, 15% (Quick guard), 5%
  const rings = [
    { r: 1, stroke: 'rgba(148, 163, 184, 0.24)', dash: [] },
    { r: 0.5, stroke: 'rgba(148, 163, 184, 0.12)', dash: [4, 4] },
    { r: 0.15, stroke: 'rgba(56, 189, 248, 0.22)', dash: [3, 3] },
  ];
  for (const ring of rings) {
    ctx.beginPath();
    ctx.setLineDash(ring.dash);
    ctx.arc(cx, cy, radius * ring.r, 0, Math.PI * 2);
    ctx.strokeStyle = ring.stroke;
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // Crosshair axes
  ctx.beginPath();
  ctx.moveTo(cx - radius, cy);
  ctx.lineTo(cx + radius, cy);
  ctx.moveTo(cx, cy - radius);
  ctx.lineTo(cx, cy + radius);
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Trail
  if (trail.length > 1) {
    for (let i = 1; i < trail.length; i++) {
      const alpha = (i / trail.length) * 0.55;
      ctx.beginPath();
      ctx.moveTo(cx + trail[i - 1].x * radius, cy + trail[i - 1].y * radius);
      ctx.lineTo(cx + trail[i].x * radius, cy + trail[i].y * radius);
      ctx.strokeStyle = `rgba(34, 211, 238, ${alpha.toFixed(2)})`;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
  }

  // Stick vector dot & crosshair
  const px = cx + x * radius;
  const py = cy + y * radius;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(px, py);
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const mag = Math.hypot(x, y) * 100;
  const dotColor = mag < CENTERED_MAX ? '#34d399' : mag <= 15 ? '#22d3ee' : '#818cf8';
  ctx.beginPath();
  ctx.arc(px, py, 6, 0, Math.PI * 2);
  ctx.fillStyle = dotColor;
  ctx.fill();
  ctx.strokeStyle = '#070b14';
  ctx.lineWidth = 2;
  ctx.stroke();
}

function updateLiveRender() {
  renderRaf = 0;
  if (!ds5) return;

  const activeRange = rangeSession?.tracker || lastRangeTracker;
  drawStickCanvas('canvas-left', sticks.lx, sticks.ly, trails.left, activeRange?.left || null);
  drawStickCanvas('canvas-right', sticks.rx, sticks.ry, trails.right, activeRange?.right || null);

  const lOff = Math.hypot(sticks.lx, sticks.ly) * 100;
  const rOff = Math.hypot(sticks.rx, sticks.ry) * 100;

  $('lx-ly-badge').textContent = `X ${(sticks.lx * 100 >= 0 ? '+' : '')}${(sticks.lx * 100).toFixed(1)}% · Y ${(sticks.ly * 100 >= 0 ? '+' : '')}${(sticks.ly * 100).toFixed(1)}%`;
  $('rx-ry-badge').textContent = `X ${(sticks.rx * 100 >= 0 ? '+' : '')}${(sticks.rx * 100).toFixed(1)}% · Y ${(sticks.ry * 100 >= 0 ? '+' : '')}${(sticks.ry * 100).toFixed(1)}%`;

  $('left-offset').textContent = `${lOff.toFixed(1)}%`;
  $('right-offset').textContent = `${rOff.toFixed(1)}%`;
  $('left-raw').textContent = `${rawSticks.lx}, ${rawSticks.ly}`;
  $('right-raw').textContent = `${rawSticks.rx}, ${rawSticks.ry}`;

  if (activeRange) {
    const lCirc = circularityRms(activeRange.left);
    const rCirc = circularityRms(activeRange.right);
    $('left-circ').textContent = Number.isFinite(lCirc) ? `${lCirc.toFixed(1)}%` : '—';
    $('right-circ').textContent = Number.isFinite(rCirc) ? `${rCirc.toFixed(1)}%` : '—';
  }

  // Update hands-off pill when a modal is visible
  const now = performance.now();
  if (!$('modal-quick').classList.contains('hidden')) {
    const level = quickHoldKnown ? 'held' : handsOff.level(now);
    renderHandsOff($('quick-handsoff'), level, HANDS_OFF_LABELS.quick);
  }
  if (!$('modal-wizard').classList.contains('hidden')) {
    const level = wizard?.gateTimedOut ? 'held' : handsOff.level(now);
    renderHandsOff($('wizard-handsoff'), level, HANDS_OFF_LABELS.guided);
  }
}

function scheduleRender() {
  if (!renderRaf) {
    renderRaf = requestAnimationFrame(updateLiveRender);
  }
}

function updateButtonsUi(d) {
  if (!d || d.byteLength < 10) return;
  const l2 = Math.round((d.getUint8(4) / 255) * 100);
  const r2 = Math.round((d.getUint8(5) / 255) * 100);
  $('l2-val').textContent = `${l2}%`;
  $('r2-val').textContent = `${r2}%`;
  $('l2-bar').style.width = `${l2}%`;
  $('r2-bar').style.width = `${r2}%`;

  const b7 = d.getUint8(7);
  const b8 = d.getUint8(8);
  const b9 = d.getUint8(9);
  const hat = b7 & 0x0f;
  const states = {
    up: hat === 0 || hat === 1 || hat === 7,
    right: hat === 1 || hat === 2 || hat === 3,
    down: hat === 3 || hat === 4 || hat === 5,
    left: hat === 5 || hat === 6 || hat === 7,
    square: Boolean(b7 & 0x10),
    cross: Boolean(b7 & 0x20),
    circle: Boolean(b7 & 0x40),
    triangle: Boolean(b7 & 0x80),
    l1: Boolean(b8 & 0x01),
    r1: Boolean(b8 & 0x02),
    create: Boolean(b8 & 0x10),
    options: Boolean(b8 & 0x20),
    l3: Boolean(b8 & 0x40),
    r3: Boolean(b8 & 0x80),
    ps: Boolean(b9 & 0x01),
    touch: Boolean(b9 & 0x02),
  };
  document.querySelectorAll('.btn-chip[data-btn]').forEach(el => {
    el.classList.toggle('active', Boolean(states[el.dataset.btn]));
  });
}

function setBatteryChip() {
  const chip = $('chip-bat');
  if (!battery) {
    chip.classList.add('hidden');
    return;
  }
  chip.classList.remove('hidden', 'status-ok', 'status-warn');
  chip.textContent = battery.charging ? `Bat ${battery.level}% ⚡` : `Bat ${battery.level}%`;
  chip.classList.add(battery.level <= 15 ? 'status-warn' : 'status-ok');
}

function setNvChip(nv) {
  const chip = $('chip-nv');
  const label = $('nvs-state-label');
  const detail = $('nvs-state-detail');
  chip.classList.remove('hidden', 'status-ok', 'status-warn', 'status-danger');

  if (!nv) {
    lastNvStatus = null;
    chip.textContent = 'NVS —';
    label.textContent = 'Unknown';
    return;
  }

  lastNvStatus = nv.status;
  if (nv.status === 'locked') {
    chip.textContent = 'NVS Locked';
    chip.classList.add('status-ok');
    label.textContent = 'Locked (Protected)';
    detail.textContent = 'Normal state. Calibrations stay in RAM until you click Write to Memory.';
  } else if (nv.status === 'unlocked') {
    chip.textContent = 'NVS Unlocked';
    chip.classList.add('status-warn');
    label.textContent = 'Unlocked';
    detail.textContent = 'Write-protect is currently open. Write to Memory or restart controller to relock.';
  } else if (nv.status === 'pending_reboot') {
    chip.textContent = 'Reboot Pending';
    chip.classList.add('status-warn');
    label.textContent = 'Saved (Restart Pending)';
    detail.textContent = 'NVS changes are committed. Power cycle or Restart Controller to finalize.';
  } else {
    chip.textContent = `NVS ${nv.status}`;
    chip.classList.add('status-danger');
    label.textContent = `Unknown (${nv.status})`;
    detail.textContent = NV_UNKNOWN_MESSAGE;
  }
  syncSaveTab();
}

async function refreshNv(controller = ds5) {
  if (!controller) return null;
  const nv = await controller.queryNvStatus();
  if (controller !== ds5) return null;
  setNvChip(nv);
  return nv;
}

/* -------------------------- WebHID report handler -------------------------- */

function onInputReport(event) {
  const parsed = parseSticks(event.reportId, event.data);
  if (!parsed) return;

  const d = event.data;
  rawSticks = {
    lx: d.getUint8(0),
    ly: d.getUint8(1),
    rx: d.getUint8(2),
    ry: d.getUint8(3),
  };

  const now = performance.now();
  const eventAt = Number.isFinite(event.timeStamp) && event.timeStamp > 0
    && event.timeStamp <= now + 50 && event.timeStamp >= now - 60000
    ? event.timeStamp
    : now;

  sticks = parsed;
  stickSource.push(sticks, eventAt);

  trails.left.push({ x: parsed.lx, y: parsed.ly });
  if (trails.left.length > MAX_TRAIL) trails.left.shift();
  trails.right.push({ x: parsed.rx, y: parsed.ry });
  if (trails.right.length > MAX_TRAIL) trails.right.shift();

  if (driftRun) {
    driftRun.samples.push(parsed);
    const pct = Math.min(100, Math.round(((now - driftRun.startedAt) / DRIFT_TEST_MS) * 100));
    $('drift-pct').textContent = `${pct}%`;
    $('drift-bar').style.width = `${pct}%`;
  }

  if (rangeSession) {
    rangeSession.tracker.push(sticks);
  }
  if (wizard?.tracker) {
    wizard.tracker.push(sticks);
  }

  handsOff.push(sticks, now);
  const findings = contactFault.push?.(sticks, now);
  if (findings?.length) {
    const view = contactFaultView(findings);
    if (view) {
      const box = $('contact-fault-box');
      box.innerHTML = view.html;
      box.classList.remove('hidden');
    }
  }

  updateButtonsUi(d);

  if (now - lastBatteryAt > 2000 && ds5) {
    lastBatteryAt = now;
    const bat = ds5.parseBattery(d);
    if (bat) {
      battery = bat;
      setBatteryChip();
    }
  }

  scheduleRender();
}

/* ------------------------------- Connection -------------------------------- */

async function connect() {
  if (!('hid' in navigator)) return;
  $('connect-error').classList.add('hidden');
  let devices = [];
  try {
    devices = await navigator.hid.requestDevice({ filters: HID_FILTERS });
  } catch (err) {
    const copy = connectErrorCopy(err);
    showConnectError(`${copy.title} ${copy.detail}`);
    return;
  }
  if (!devices.length) {
    showConnectError(`No controller selected. ${CONNECT_CHECKLIST[0]} ${CONNECT_CHECKLIST[3]}`);
    return;
  }
  await adoptDevice(devices[0]);
}

function showConnectError(msg) {
  const el = $('connect-error');
  el.textContent = msg;
  el.classList.remove('hidden');
}

async function adoptDevice(device) {
  if (ds5) await disconnect();

  try {
    if (!device.opened) await device.open();
  } catch (err) {
    const copy = connectErrorCopy(err);
    showConnectError(`${copy.title} ${copy.detail}`);
    log(`Open failed: ${err.message}`);
    return;
  }

  const controller = new DS5(device);
  if (controller.isBluetooth()) {
    await controller.close();
    showConnectError('Bluetooth connection detected. Plug in via a USB-C data cable to read NVS status and calibrate sticks.');
    log('Rejected Bluetooth connection: USB-C cable required for calibration.');
    return;
  }

  ds5 = controller;
  device.oninputreport = onInputReport;

  $('empty-stage').classList.add('hidden');
  $('workspace').classList.remove('hidden');
  $('btn-connect').classList.add('hidden');
  $('btn-disconnect').classList.remove('hidden');

  const connChip = $('chip-conn');
  connChip.textContent = 'Connected (USB)';
  connChip.className = 'status-pill status-ok';

  log(`Connected: ${device.productName || 'DualSense Wireless Controller'}`);

  let info = {};
  try {
    info = await controller.getInfo();
  } catch (err) {
    log(`Device info read partial/failed: ${err.message}`);
  }
  if (ds5 !== controller) return;

  deviceInfo = info;
  deviceKey = info.serial || `${device.vendorId}:${device.productId}`;
  poisoned = false;
  needsPowerCycle = false;
  repairAllowed = true;
  checkReloadSessionGuard();

  $('meta-board').textContent = info.board || 'DualSense';
  $('meta-color').textContent = info.color || 'Standard';
  $('meta-build').textContent = info.buildDate || '—';
  $('meta-serial').textContent = info.serial ? `${info.serial.slice(0, 6)}••••${info.serial.slice(-4)}` : 'Unavailable';

  const boardChip = $('chip-board');
  boardChip.textContent = info.board || 'DualSense';
  boardChip.classList.remove('hidden');

  const fwChip = $('chip-fw');
  fwChip.textContent = info.fwversion ? `FW ${info.fwversion}` : 'FW —';
  fwChip.classList.remove('hidden');
  fwChip.classList.toggle('status-warn', isOldFirmware(info.buildDate));

  if (isOldFirmware(info.buildDate)) {
    toast('Older DualSense firmware detected (2020–2021). NVS behavior can be limited; proceed carefully.', 6500);
    log(`Warning: early firmware build date detected (${info.buildDate}).`);
  }

  await refreshNv(controller);
  syncBanners();
  scheduleRender();
}

async function disconnect() {
  cancelDriftTest();
  if (rangeAnimTimer) {
    clearInterval(rangeAnimTimer);
    rangeAnimTimer = null;
  }
  rangeSession = null;
  wizard = null;
  closeModal('modal-quick');
  closeModal('modal-wizard');
  closeModal('modal-range');
  closeModal('modal-flash');
  ops.reset();

  const current = ds5;
  ds5 = null;
  deviceInfo = null;
  deviceKey = null;
  battery = null;
  lastRangeTracker = null;
  trails.left.length = 0;
  trails.right.length = 0;
  setUnsaved(false);

  if (current) {
    try {
      if (current.device) current.device.oninputreport = null;
      await current.close();
    } catch {
      // ignore close error
    }
  }

  $('workspace').classList.add('hidden');
  $('empty-stage').classList.remove('hidden');
  $('btn-connect').classList.remove('hidden');
  $('btn-disconnect').classList.add('hidden');
  $('chip-conn').textContent = 'Disconnected';
  $('chip-conn').className = 'status-pill status-idle';
  ['chip-board', 'chip-fw', 'chip-nv', 'chip-bat', 'chip-unsaved'].forEach(id => $(id).classList.add('hidden'));
  $('banner-powercycle').classList.add('hidden');
  clearOutcome();
  log('Disconnected controller.');
}

/* ------------------------------- Drift Test -------------------------------- */

function cancelDriftTest() {
  if (!driftRun) return;
  clearTimeout(driftRun.timer);
  driftRun = null;
  $('drift-progress-wrap').classList.add('hidden');
  $('btn-drift-cancel').classList.add('hidden');
  $('btn-drift-start').disabled = false;
}

function startDriftTest() {
  if (!ds5 || ops.busy || driftRun) return;
  setTab('drift');
  $('btn-drift-start').disabled = true;
  $('btn-drift-cancel').classList.remove('hidden');
  $('drift-progress-wrap').classList.remove('hidden');
  $('drift-pct').textContent = '0%';
  $('drift-bar').style.width = '0%';
  $('drift-advice').classList.add('hidden');

  const controller = ds5;
  const startedAt = performance.now();
  log(`Starting ${DRIFT_TEST_MS / 1000}s resting drift test…`);

  const timer = setTimeout(() => {
    if (!driftRun || ds5 !== controller) return;
    const samples = driftRun.samples;
    driftRun = null;
    $('drift-progress-wrap').classList.add('hidden');
    $('btn-drift-cancel').classList.add('hidden');
    $('btn-drift-start').disabled = false;

    if (samples.length < 10) {
      toast('Not enough HID reports received during drift test.', 4500, { alert: true });
      log('Drift test failed: insufficient HID samples.');
      return;
    }

    const extracted = extractStableSamples(samples);
    const activeSamples = extracted?.stable?.length ? extracted.stable : samples;
    const rawResult = analyzeDrift(activeSamples);
    if (!rawResult) {
      toast('Not enough HID reports received during drift test.', 4500, { alert: true });
      log('Drift test failed: insufficient HID samples.');
      return;
    }

    const result = {
      ...rawResult,
      stableFraction: extracted?.fraction ?? 1,
      unstable: (extracted?.fraction ?? 1) < DRIFT_MIN_STABLE,
    };

    const prevSummary = lastDriftResult ? summarizeResult(lastDriftResult) : null;
    lastDriftResult = result;
    renderDriftResults(result, prevSummary);
  }, DRIFT_TEST_MS);

  driftRun = { startedAt, samples: [], timer };
}

function renderDriftResults(result, previous = null) {
  const lVerdict = verdictFor(result.left);
  const rVerdict = verdictFor(result.right);
  const lBadge = tierFor(result.left)?.badge || lVerdict.label;
  const rBadge = tierFor(result.right)?.badge || rVerdict.label;

  $('drift-results').classList.remove('hidden');
  $('drift-left-val').textContent = formatOffset(result.left.offset);
  $('drift-right-val').textContent = formatOffset(result.right.offset);
  const stablePct = Math.round((result.stableFraction ?? 1) * 100);
  $('drift-left-detail').textContent = `Noise ${result.left.noise.toFixed(2)}% · Stable ${stablePct}%`;
  $('drift-right-detail').textContent = `Noise ${result.right.noise.toFixed(2)}% · Stable ${stablePct}%`;

  const applyPill = (id, label, cls) => {
    const el = $(id);
    el.textContent = label;
    el.className = `verdict-pill ${cls || ''}`;
  };
  applyPill('drift-left-verdict', lBadge, lVerdict.cls);
  applyPill('drift-right-verdict', rBadge, rVerdict.cls);

  const msg = driftMessage(result, {
    previous,
    unsaved,
    writeLock: currentWriteLock().mode,
  });
  const adviceEl = $('drift-advice');
  if (msg?.text) {
    adviceEl.textContent = msg.text;
    adviceEl.classList.remove('hidden');
  }

  log(`Drift test complete — Left: ${formatOffset(result.left.offset)} (${lVerdict.label}), Right: ${formatOffset(result.right.offset)} (${rVerdict.label}).`);
}

/* -------------------------- Quick Auto-Center ------------------------------ */

function resetQuickModal() {
  quickForceNext = false;
  quickRouteNext = null;
  quickCancelRequested = false;
  quickHoldKnown = false;
  $('quick-bar').style.width = '0%';
  $('quick-msg').textContent = 'Release both thumbsticks completely and keep your hands off during sampling.';
  $('btn-quick-go').textContent = 'Start';
  $('btn-quick-go').disabled = false;
  $('btn-quick-cancel').disabled = false;
  $('btn-quick-cancel').textContent = 'Cancel';
  $('btn-quick-alt').classList.add('hidden');
}

function openQuickModal() {
  if (!ds5 || ops.busy || needsPowerCycle || poisoned) {
    if (needsPowerCycle || poisoned) toast('Restart the controller first before running Quick Calibration.', 5000, { alert: true });
    return;
  }
  resetQuickModal();
  openModal('modal-quick');
}

async function runQuickFlow() {
  if (!ds5 || ops.busy || needsPowerCycle || poisoned) return;
  if (quickRouteNext === 'guided') {
    closeModal('modal-quick');
    openWizardModal();
    return;
  }

  const controller = ds5;
  const force = quickForceNext;
  const op = ops.beginOp();
  cancelDriftTest();
  clearOutcome();
  quickCancelRequested = false;
  quickHoldKnown = false;
  $('btn-quick-go').disabled = true;
  $('btn-quick-cancel').disabled = true;
  $('btn-quick-alt').classList.add('hidden');
  syncSaveTab();

  try {
    const run = await runQuick({
      controller,
      source: stickSource,
      clock: pageClock,
      isCurrent: () => ds5 === controller,
      isCancelled: () => quickCancelRequested,
      force,
      repairStaleSession: repairAllowed,
      onSession: phase => {
        if (phase === 'opening') {
          openSessionGuard('quick');
        } else if (phase === 'closed') {
          clearSessionGuard();
        }
      },
      onProgress: ({ phase, pass, bar }) => {
        if (Number.isFinite(bar)) {
          $('quick-bar').style.width = `${Math.round(bar * 100)}%`;
        }
        if (phase === 'held' || phase === 'unstable') {
          quickHoldKnown = true;
          $('quick-msg').textContent = 'Hands detected on sticks — release completely and keep still…';
        } else if (phase === 'pass') {
          quickHoldKnown = false;
          $('quick-msg').textContent = `Running centering pass ${pass ?? 1}…`;
        } else if (phase === 'verify') {
          quickHoldKnown = false;
          $('quick-msg').textContent = 'Verifying resulting center alignment…';
        } else if (phase === 'stalled') {
          $('quick-msg').textContent = 'Calibration stalled waiting for stable sticks. You can cancel and restart the controller.';
          $('btn-quick-cancel').disabled = false;
        } else if (phase === 'committed') {
          setUnsaved(true);
        }
      },
      log,
    });

    if (!ops.isCurrent(op)) return;
    ops.endOp(op);

    if (run.outcome === 'disconnected') return;

    if (run.outcome === 'already-centered' && !force) {
      quickForceNext = true;
      $('quick-msg').textContent = `Sticks already read centered (${formatOffset(run.worst)}). Run a calibration pass anyway?`;
      $('btn-quick-go').textContent = 'Calibrate Anyway';
      $('btn-quick-go').disabled = false;
      $('btn-quick-cancel').disabled = false;
      $('btn-quick-cancel').textContent = 'Close';
      syncSaveTab();
      return;
    }

    if (run.outcome === 'preflight' && run.preflight?.reason === 'off-center') {
      quickRouteNext = 'guided';
      $('quick-msg').textContent = `A stick rests beyond Quick's 15% safety window (${run.preflight.side}: ${formatOffset(run.preflight.offset)}). Use Guided 4-Corner Calibration instead.`;
      $('btn-quick-go').textContent = 'Switch to Guided';
      $('btn-quick-go').disabled = false;
      $('btn-quick-cancel').disabled = false;
      syncSaveTab();
      return;
    }

    if (run.needsPowerCycle) {
      needsPowerCycle = true;
      repairAllowed = false;
      syncBanners();
    }
    if (run.committed) {
      setUnsaved(true);
    }

    closeModal('modal-quick');
    const view = quickOutcomeView(run, { nvStatus: lastNvStatus });
    centerOutcome = view.center ?? {
      outcome: run.outcome,
      worst: run.worst ?? null,
      beforeWorst: run.beforeWorst ?? null,
      bestWorst: run.bestWorst ?? null,
      committed: Boolean(run.committed),
    };
    showOutcome(view);
    log(outcomeLogLine(run));
  } catch (err) {
    if (ops.isCurrent(op)) ops.endOp(op);
    if (err?.poisoned) poisoned = true;
    needsPowerCycle = true;
    repairAllowed = false;
    closeModal('modal-quick');
    syncBanners();
    showOutcome(quickOutcomeView({
      outcome: 'error',
      error: err,
      committed: Boolean(err?.committed),
      needsPowerCycle: true,
    }, { nvStatus: lastNvStatus }));
    log(`Quick calibration error: ${err.message}`);
  }
}

/* ------------------------- Guided 4-Corner Wizard -------------------------- */

function setWizardDots(activeIdx, doneCount = activeIdx) {
  const dots = $('wizard-dots').querySelectorAll('.w-dot');
  dots.forEach((dot, idx) => {
    dot.classList.toggle('done', idx < doneCount);
    dot.classList.toggle('active', idx === activeIdx);
  });
}

function showWizardCorner(idx, extraNotice = '') {
  const c = WIZARD_CORNERS[idx];
  $('wizard-corner-visual').classList.remove('hidden');
  $('wizard-corner-arrow').textContent = c.arrow;
  $('wizard-target-dot').style.left = `${c.dotX}%`;
  $('wizard-target-dot').style.top = `${c.dotY}%`;
  $('wizard-corner-live').textContent = `Corner ${idx + 1} of 4: Hold both sticks ${c.label}, then release gently`;
  $('wizard-msg').innerHTML = extraNotice || `Hold both sticks all the way <strong>${c.label}</strong>, then press <strong>Sample Corner</strong> (or keep holding and release smoothly after sampling begins).`;
  $('btn-wizard-next').textContent = 'Sample Corner';
}

function openWizardModal() {
  if (!ds5 || ops.busy || needsPowerCycle || poisoned) {
    if (needsPowerCycle || poisoned) toast('Restart the controller first before running Guided Calibration.', 5000, { alert: true });
    return;
  }
  wizardForceNext = false;
  wizardFarForceNext = false;
  wizard = {
    phase: 'intro',
    step: 0,
    corner: 0,
    controller: ds5,
    tracker: null,
    ref: null,
    tol: null,
    before: null,
    sessionOpen: false,
    committed: false,
    gateTimedOut: false,
    running: false,
  };
  setWizardDots(0, 0);
  $('wizard-corner-visual').classList.add('hidden');
  $('btn-wizard-cancel').classList.remove('hidden');
  $('btn-wizard-escape').classList.add('hidden');
  $('btn-wizard-next').textContent = 'Start';
  $('btn-wizard-next').disabled = false;
  $('wizard-msg').textContent = 'Release both sticks completely. Click Start to measure resting center before calibrating.';
  openModal('modal-wizard');
}

async function wizardNextStep() {
  const w = wizard;
  if (!w || !ds5 || ds5 !== w.controller || w.running) return;
  w.running = true;
  const btn = $('btn-wizard-next');
  btn.disabled = true;

  const ensure = () => {
    if (wizard !== w || ds5 !== w.controller) throw Object.assign(new Error('Controller disconnected'), { gone: true });
  };
  const isCancelled = () => wizard !== w || ds5 !== w.controller;

  try {
    if (w.phase === 'intro') {
      $('btn-wizard-cancel').classList.add('hidden');
      w.op = ops.beginOp();
      syncSaveTab();
      btn.textContent = 'Measuring…';
      $('wizard-msg').textContent = 'Keep your hands off both sticks while resting baseline is sampled…';

      const steady = await waitForStableFrom(stickSource, pageClock, {
        spread: WIZARD_DEFAULTS.spread,
        holdMs: WIZARD_DEFAULTS.holdMs,
        timeoutMs: WIZARD_DEFAULTS.timeoutMs,
        isCancelled,
      });
      ensure();
      if (!steady) {
        ops.endOp(w.op);
        w.op = null;
        $('btn-wizard-cancel').classList.remove('hidden');
        btn.textContent = 'Start';
        $('wizard-msg').textContent = 'Sticks moved during pre-check. Let go of both sticks and click Start again.';
        return;
      }

      const measured = await measureOffsetFrom(stickSource, pageClock, 1000);
      ensure();
      const beforeCheck = checkBefore(measured);
      if (!beforeCheck.ok) {
        ops.endOp(w.op);
        w.op = null;
        $('btn-wizard-cancel').classList.remove('hidden');
        btn.textContent = 'Start';
        $('wizard-msg').textContent = 'Rest measurement was disturbed. Let go completely and click Start again.';
        return;
      }

      w.before = summarizeResult(measured);
      const startWorst = Math.max(...w.before.off);
      if (!wizardForceNext && startWorst <= WITHIN_ONE_STEP_MAX) {
        ops.endOp(w.op);
        w.op = null;
        wizardForceNext = true;
        $('btn-wizard-cancel').classList.remove('hidden');
        btn.textContent = 'Calibrate Anyway';
        $('wizard-msg').textContent = `Sticks are already near center (${formatOffset(startWorst)}). Quick Calibration is usually better here, or click Calibrate Anyway.`;
        return;
      }
      wizardForceNext = false;

      const far = farStart(w.before);
      if (far.length && !wizardFarForceNext) {
        ops.endOp(w.op);
        w.op = null;
        wizardFarForceNext = true;
        $('btn-wizard-cancel').classList.remove('hidden');
        btn.textContent = 'Try Anyway';
        const copy = guidedFarStartCopy({ far });
        $('wizard-msg').textContent = `${copy.lead} ${copy.lines.join(' ')}`;
        return;
      }
      wizardFarForceNext = false;

      w.tol = restTolerance(w.before);
      openSessionGuard('guided');
      const begun = await w.controller.calibBegin({ repair: repairAllowed });
      w.sessionOpen = true;
      if (begun?.committed) {
        w.committed = true;
        setUnsaved(true);
      }
      ensure();
      w.phase = 'ref';

      const { center: ref } = await captureRestReferenceDetailed(stickSource, pageClock, { isCancelled });
      ensure();
      if (!ref) {
        $('btn-wizard-escape').classList.remove('hidden');
        $('wizard-msg').textContent = 'Could not capture stable center reference inside calibration session. Release sticks and retry or Stop & Power Off.';
        btn.textContent = 'Retry Center';
        return;
      }

      w.ref = ref;
      w.phase = 'corner';
      w.corner = 0;
      w.tracker = createCornerTracker(WIZARD_CORNERS[0]);
      setWizardDots(1, 1);
      showWizardCorner(0);
    } else if (w.phase === 'ref') {
      const { center: ref } = await captureRestReferenceDetailed(stickSource, pageClock, { isCancelled });
      ensure();
      if (!ref) {
        $('wizard-msg').textContent = 'Still waiting for steady sticks. Keep hands off and retry.';
        return;
      }
      w.ref = ref;
      w.phase = 'corner';
      w.corner = 0;
      w.tracker = createCornerTracker(WIZARD_CORNERS[0]);
      setWizardDots(1, 1);
      showWizardCorner(0);
    } else if (w.phase === 'corner') {
      btn.textContent = 'Sampling…';
      $('wizard-msg').textContent = 'Hold steady at the corner, then let both sticks settle cleanly…';
      const gate = await gateWizardSample(stickSource, pageClock, {
        tracker: w.tracker,
        ref: w.ref,
        tol: w.tol,
        isCancelled,
      });
      ensure();
      if (!gate.ok) {
        w.gateTimedOut = gate.reason !== 'corner';
        $('btn-wizard-escape').classList.remove('hidden');
        showWizardCorner(w.corner, gate.reason === 'corner'
          ? `Did not detect full throw in ${WIZARD_CORNERS[w.corner].label}. Push all the way to the corner rim and try again.`
          : 'Sticks did not settle cleanly. Let go and click Sample Corner again.');
        return;
      }

      w.gateTimedOut = false;
      await w.controller.calibSample();
      ensure();
      log(`Guided sample ${w.corner + 1}/4 (${WIZARD_CORNERS[w.corner].label}) captured.`);

      if (w.corner < WIZARD_CORNERS.length - 1) {
        w.corner += 1;
        w.tracker = createCornerTracker(WIZARD_CORNERS[w.corner]);
        setWizardDots(w.corner + 1, w.corner + 1);
        showWizardCorner(w.corner);
        return;
      }

      // Finalize 4-corner session
      w.tracker = null;
      btn.textContent = 'Finalizing…';
      $('wizard-msg').textContent = 'Committing 4-corner center calibration to controller RAM…';
      await pageClock.sleep(350);
      ensure();
      await w.controller.calibEnd();
      w.sessionOpen = false;
      clearSessionGuard();
      w.committed = true;
      setUnsaved(true);
      ensure();

      const measuredAfter = await measureOffsetFrom(stickSource, pageClock, 1500);
      ensure();
      const catastrophic = measuredAfter && Math.max(measuredAfter.left.offset, measuredAfter.right.offset) >= QUICK_CATASTROPHIC_PCT;
      const after = measuredAfter && (measuredAfter.stableFraction >= DRIFT_MIN_STABLE || catastrophic)
        ? summarizeResult(measuredAfter)
        : null;

      ops.endOp(w.op);
      setWizardDots(5, 5);
      closeModal('modal-wizard');
      wizard = null;

      const view = guidedOutcomeView({
        before: w.before,
        after,
        committed: true,
        leftOpen: false,
      }, { nvStatus: lastNvStatus });

      const cmp = after ? wizardComparison(w.before, after) : null;
      centerOutcome = view.center ?? {
        outcome: cmp?.improved ? 'improved' : 'unchanged',
        worst: after ? Math.max(...after.off) : null,
        beforeWorst: w.before ? Math.max(...w.before.off) : null,
        committed: true,
      };
      showOutcome(view);
      log(`Guided calibration finished${after ? ` (worst: ${formatOffset(Math.max(...after.off))})` : ''}.`);
    }
  } catch (err) {
    if (w.op && ops.isCurrent(w.op)) ops.endOp(w.op);
    if (w.sessionOpen || err?.openSession) {
      needsPowerCycle = true;
      repairAllowed = false;
      if (err?.poisoned) poisoned = true;
      syncBanners();
    }
    if (err?.gone) return;
    if (err?.committed || w.committed) setUnsaved(true);
    closeModal('modal-wizard');
    wizard = null;
    showOutcome(guidedOutcomeView({
      before: w.before,
      error: err,
      committed: Boolean(err?.committed || w.committed),
      leftOpen: Boolean(w.sessionOpen || err?.openSession),
    }, { nvStatus: lastNvStatus }));
    log(`Guided calibration error: ${err.message}`);
  } finally {
    if (wizard === w) {
      w.running = false;
      btn.disabled = false;
      syncSaveTab();
    }
  }
}

/* --------------------------- Range Calibration ----------------------------- */

function openRangeModal() {
  if (!ds5 || ops.busy || needsPowerCycle || poisoned) {
    if (needsPowerCycle || poisoned) toast('Restart the controller first before running Range Calibration.', 5000, { alert: true });
    return;
  }
  $('range-timer').textContent = '0s';
  $('range-msg').textContent = 'Press Start, then slowly rotate both sticks along their outer plastic rings (2 full turns + ½ turn reverse).';
  $('range-checklists').classList.add('hidden');
  $('btn-range-start').classList.remove('hidden');
  $('btn-range-start').disabled = false;
  $('btn-range-done').classList.add('hidden');
  $('btn-range-done').disabled = true;
  $('btn-range-cancel').classList.remove('hidden');
  $('btn-range-cancel').disabled = false;
  openModal('modal-range');
}

async function startRangeSession() {
  if (!ds5 || ops.busy || needsPowerCycle || poisoned) return;
  const controller = ds5;
  const op = ops.beginOp();
  cancelDriftTest();
  clearOutcome();
  syncSaveTab();

  $('btn-range-start').disabled = true;
  $('btn-range-cancel').disabled = true;

  try {
    await controller.rangeBegin();
  } catch (err) {
    if (ops.isCurrent(op)) ops.endOp(op);
    if (err?.maybeReceived || err?.poisoned) {
      if (err?.poisoned) poisoned = true;
      needsPowerCycle = true;
      repairAllowed = false;
      syncBanners();
    }
    closeModal('modal-range');
    showOutcome(rangeOutcomeView({ error: err, leftOpen: Boolean(err?.maybeReceived) }));
    log(`Range start failed: ${err.message}`);
    return;
  }

  if (ds5 !== controller) {
    if (ops.isCurrent(op)) ops.endOp(op);
    return;
  }

  const tracker = createRangeTracker();
  lastRangeTracker = tracker;
  rangeSession = {
    controller,
    op,
    tracker,
    startedAt: performance.now(),
  };

  $('btn-range-start').classList.add('hidden');
  $('btn-range-cancel').classList.add('hidden');
  $('btn-range-done').classList.remove('hidden');
  $('range-checklists').classList.remove('hidden');

  if (rangeAnimTimer) clearInterval(rangeAnimTimer);
  rangeAnimTimer = setInterval(updateRangeProgressUi, 120);
  updateRangeProgressUi();
  log('Range calibration active: rotate both thumbsticks along the full circular boundary.');
}

function updateRangeProgressUi() {
  if (!rangeSession) return;
  const elapsedMs = performance.now() - rangeSession.startedAt;
  $('range-timer').textContent = `${Math.floor(elapsedMs / 1000)}s`;

  const prog = rangeProgress(rangeSession.tracker, elapsedMs);
  $('range-msg').textContent = prog.hint;

  const renderList = (ulId, reqs) => {
    $(ulId).innerHTML = reqs.map(r => (
      `<li class="${r.met ? 'met' : ''}"><span>${escapeHtml(r.label)}</span><span class="mono">${escapeHtml(r.value)}</span></li>`
    )).join('');
  };
  renderList('range-req-left', prog.left.requirements);
  renderList('range-req-right', prog.right.requirements);

  const st = rangeStatus(rangeSession.tracker, elapsedMs);
  const doneBtn = $('btn-range-done');
  doneBtn.disabled = !st.canFinish;
  doneBtn.textContent = st.finishAnyway ? 'Finish Anyway' : 'Done';
}

async function finishRangeSession() {
  if (!rangeSession || !ds5) return;
  const session = rangeSession;
  const elapsedMs = performance.now() - session.startedAt;
  const st = rangeStatus(session.tracker, elapsedMs);
  if (!st.canFinish) return;

  let incomplete = false;
  if (!st.complete) {
    const proceed = window.confirm('Range coverage is incomplete. Writing to NVS will stay locked until a complete range calibration is finished. Finish anyway?');
    if (!proceed) return;
    incomplete = true;
  }

  if (rangeAnimTimer) {
    clearInterval(rangeAnimTimer);
    rangeAnimTimer = null;
  }
  rangeSession = null;
  $('btn-range-done').disabled = true;

  try {
    const res = await session.controller.rangeEnd();
    if (ops.isCurrent(session.op)) ops.endOp(session.op);

    setUnsaved(true);
    closeModal('modal-range');

    const alreadyClosed = Boolean(res?.alreadyClosed);
    rangeLockState = { incomplete, alreadyClosed, centerUnchecked: false };

    // Post-range center check
    toast('Measuring center alignment after range calibration…', 3500);
    const recheck = await measureOffsetFrom(stickSource, pageClock, 1500);
    const afterSummary = recheck && recheck.stableFraction >= DRIFT_MIN_STABLE
      ? summarizeResult(recheck)
      : null;

    const lCirc = circularityRms(session.tracker.left);
    const rCirc = circularityRms(session.tracker.right);
    const summaryEl = $('range-last-summary');
    summaryEl.textContent = `Last Range Check — Circularity RMS: Left ${Number.isFinite(lCirc) ? `${lCirc.toFixed(1)}%` : '—'} · Right ${Number.isFinite(rCirc) ? `${rCirc.toFixed(1)}%` : '—'}`;
    summaryEl.classList.remove('hidden');

    if (afterSummary) {
      const recheckView = rangeRecheckView({
        before: lastDriftResult ? summarizeResult(lastDriftResult) : null,
        after: afterSummary,
      });
      centerOutcome = recheckView.center ?? null;
      showOutcome(recheckView);
    } else {
      rangeLockState.centerUnchecked = true;
      showOutcome(rangeOutcomeView({ incomplete, alreadyClosed, committed: true }));
    }

    log(`Range calibration completed${incomplete ? ' (incomplete)' : ''}.`);
  } catch (err) {
    if (ops.isCurrent(session.op)) ops.endOp(session.op);
    if (err?.poisoned) poisoned = true;
    needsPowerCycle = true;
    repairAllowed = false;
    rangeLockState = { incomplete: true };
    closeModal('modal-range');
    syncBanners();
    showOutcome(rangeOutcomeView({ error: err, committed: Boolean(err?.committed), leftOpen: true }));
    log(`Range calibration error: ${err.message}`);
  }
}

/* ----------------------------- NVS Flash & Reboot -------------------------- */

function openFlashModal() {
  if (!ds5 || ops.busy || !unsaved) return;
  const lock = currentWriteLock();
  if (lock.mode === 'disabled') {
    toast('Write to Memory is blocked due to calibration safety checks.', 4500, { alert: true });
    return;
  }
  const sum = flashSummary(lastOutcomeView, lock);
  $('flash-summary-list').innerHTML = sum.numbers.length
    ? sum.numbers.map(line => `<li>${escapeHtml(line)}</li>`).join('')
    : '<li>Active RAM calibration (center / range).</li>';

  const guardBox = $('flash-guard-box');
  $('flash-ack').checked = false;
  if (sum.guarded) {
    guardBox.classList.remove('hidden');
    $('flash-guard-text').textContent = sum.warnings.join(' ');
    $('btn-flash-go').disabled = true;
  } else {
    guardBox.classList.add('hidden');
    $('btn-flash-go').disabled = false;
  }
  openModal('modal-flash');
}

async function doFlash() {
  if (!ds5 || ops.busy) return;
  const lock = currentWriteLock();
  if (lock.mode === 'disabled' || (lock.mode === 'guarded' && !$('flash-ack').checked)) return;

  const controller = ds5;
  const op = ops.beginOp();
  $('btn-flash-go').disabled = true;
  closeModal('modal-flash');
  syncSaveTab();

  try {
    await controller.flash();
    const nv = await refreshNv(controller);
    if (!ops.isCurrent(op) || ds5 !== controller) return;
    ops.endOp(op);

    if (nv?.status === 'locked' || nv?.status === 'pending_reboot') {
      setUnsaved(false);
      centerOutcome = null;
      rangeLockState = null;
      if (nv.status === 'pending_reboot') {
        toast('Saved to NVS! Use Restart Controller to finalize.', 5500);
      } else {
        toast('Calibration permanently written to DualSense NVS memory!');
      }
      log(`NVS flash succeeded (status: ${nv.status}).`);
      syncSaveTab();
    } else {
      toast('NVS status could not be confirmed locked after flash. Inspect log before disconnecting.', 6500, { alert: true });
      log(`NVS flash unconfirmed (status: ${nv?.status ?? 'unknown'}).`);
    }
  } catch (err) {
    if (ops.isCurrent(op)) ops.endOp(op);
    if (err?.poisoned) poisoned = true;
    if (err?.nvUnknown) needsPowerCycle = true;
    await refreshNv(controller).catch(() => {});
    syncBanners();
    toast(`Write to Memory failed: ${err.message}`, 6500, { alert: true });
    log(`NVS flash error: ${err.message}`);
  }
}

async function rebootController() {
  if (!ds5 || ops.busy) return;
  const controller = ds5;
  const op = ops.beginOp();
  syncSaveTab();
  try {
    const res = await controller.reboot();
    if (ops.isCurrent(op)) ops.endOp(op);
    if (res?.sent) {
      toast('Reboot command sent to controller.');
      log('Sent soft reboot request to DualSense.');
    } else {
      toast(`Reboot failed: ${res?.error || 'unsupported'}`, 4500, { alert: true });
      log(`Reboot failed: ${res?.error || 'unknown'}`);
    }
  } catch (err) {
    if (ops.isCurrent(op)) ops.endOp(op);
    toast(`Reboot error: ${err.message}`, 4500, { alert: true });
  }
  syncSaveTab();
}

/* ----------------------------- Event Wiring -------------------------------- */

function handleOutcomeAction(action) {
  if (action === 'drift') startDriftTest();
  else if (action === 'quick') openQuickModal();
  else if (action === 'guided') openWizardModal();
  else if (action === 'range') openRangeModal();
  else if (action === 'write') openFlashModal();
  else if (action === 'restart' || action === 'reboot') rebootController();
}

function wireEvents() {
  $('btn-connect').addEventListener('click', connect);
  $('btn-connect-hero').addEventListener('click', connect);
  $('btn-disconnect').addEventListener('click', disconnect);
  $('btn-clear-trails').addEventListener('click', () => {
    trails.left.length = 0;
    trails.right.length = 0;
    scheduleRender();
  });

  document.querySelectorAll('.tab').forEach(btn => {
    btn.addEventListener('click', () => setTab(btn.dataset.tab));
  });

  $('btn-drift-start').addEventListener('click', startDriftTest);
  $('btn-drift-cancel').addEventListener('click', cancelDriftTest);

  $('btn-quick-open').addEventListener('click', openQuickModal);
  $('btn-quick-go').addEventListener('click', runQuickFlow);
  $('btn-quick-cancel').addEventListener('click', () => {
    quickCancelRequested = true;
    if (!ops.busy) closeModal('modal-quick');
  });

  $('btn-guided-open').addEventListener('click', openWizardModal);
  $('btn-wizard-next').addEventListener('click', wizardNextStep);
  $('btn-wizard-cancel').addEventListener('click', () => {
    if (!ops.busy) {
      wizard = null;
      closeModal('modal-wizard');
    }
  });
  $('btn-wizard-escape').addEventListener('click', () => {
    wizard = null;
    closeModal('modal-wizard');
    needsPowerCycle = true;
    repairAllowed = false;
    ops.reset();
    syncBanners();
    toast('Turn the controller off (hold PS for 10 s) before calibrating again.', 6000, { alert: true });
  });

  $('btn-range-open').addEventListener('click', openRangeModal);
  $('btn-range-start').addEventListener('click', startRangeSession);
  $('btn-range-done').addEventListener('click', finishRangeSession);
  $('btn-range-cancel').addEventListener('click', () => closeModal('modal-range'));

  $('btn-nv-refresh').addEventListener('click', () => refreshNv());
  $('btn-open-flash').addEventListener('click', openFlashModal);
  $('btn-banner-save').addEventListener('click', () => {
    setTab('save');
    openFlashModal();
  });
  $('flash-ack').addEventListener('change', e => {
    $('btn-flash-go').disabled = !e.target.checked;
  });
  $('btn-flash-cancel').addEventListener('click', () => closeModal('modal-flash'));
  $('btn-flash-go').addEventListener('click', doFlash);
  $('btn-reboot-controller').addEventListener('click', rebootController);

  $('btn-powercycle-done').addEventListener('click', () => {
    needsPowerCycle = false;
    poisoned = false;
    repairAllowed = true;
    clearSessionGuard();
    syncBanners();
    log('User confirmed controller power-cycle; calibration controls re-enabled.');
  });

  $('calib-outcome').addEventListener('click', e => {
    const btn = e.target.closest('[data-outcome-action]');
    if (btn) handleOutcomeAction(btn.dataset.outcomeAction);
  });

  $('btn-toggle-log').addEventListener('click', e => {
    const expanded = e.currentTarget.getAttribute('aria-expanded') === 'true';
    e.currentTarget.setAttribute('aria-expanded', String(!expanded));
    $('log-body').classList.toggle('hidden', expanded);
  });

  $('btn-clear-log').addEventListener('click', () => {
    $('log-pre').textContent = '';
    logCount = 0;
    $('log-count').textContent = '0 events';
  });
}

async function boot() {
  wireEvents();

  if (!('hid' in navigator)) {
    $('banner-webhid').classList.remove('hidden');
    $('btn-connect').disabled = true;
    $('btn-connect-hero').disabled = true;
    log('WebHID API is unavailable in this browser.');
    return;
  }

  navigator.hid.addEventListener('disconnect', event => {
    if (ds5 && event.device === ds5.device) {
      toast('Controller disconnected.', 4000, { alert: true });
      disconnect();
    }
  });

  // Auto-reconnect previously paired USB DualSense if available
  try {
    const paired = await navigator.hid.getDevices();
    const match = paired.find(d => d.vendorId === 0x054c && d.productId === 0x0ce6);
    if (match) {
      log('Found previously authorized DualSense device; opening…');
      await adoptDevice(match);
    }
  } catch (err) {
    log(`Auto-reconnect skipped: ${err.message}`);
  }
}

boot();
