'use strict';

const SF_SENSITIVITY_DBM = { SF7: -123, SF8: -126, SF9: -129, SF10: -132, SF11: -134.5, SF12: -137 };
const ENVIRONMENTS = { urban: { n: 3.5, clutterLossDb: 15 }, suburban: { n: 2.8, clutterLossDb: 8 }, los: { n: 2.1, clutterLossDb: 0 } };
const DEFAULT_GATEWAY = { lat: -7.2820, lng: 112.7944 };
const PARAMS = [ // key, label, min, max, step
  ['freqMHz', 'Frekuensi (MHz)', 860, 930, 0.5],
  ['txPowerDbm', 'TX Power (dBm)', 0, 30, 0.5],
  ['txGainDbi', 'TX Antenna Gain (dBi)', 0, 15, 0.5],
  ['rxGainDbi', 'RX Antenna Gain (dBi)', 0, 12, 0.5],
  ['cableLossDb', 'Cable / Connector Loss (dB)', 0, 10, 0.1],
  ['hGwM', 'Tinggi antena gateway (m)', 1, 100, 1],
  ['hNodeM', 'Tinggi antena node (m)', 1, 50, 0.5],
  ['n', 'Path Loss Exponent n', 1.8, 4.5, 0.1],
  ['clutterLossDb', 'Clutter / Extra Loss (dB)', 0, 30, 0.5],
];
const STATUS = { strong: 'Strong', marginal: 'Marginal', out: 'Out of Range' };
const STRONG_MARGIN_DB = 15;

// Salinan data/sample_nodes.json untuk mode tanpa server: [name, lat, lng, rssi, snr, payload]
const FALLBACK_NODES = [
  ['Sukolilo', -7.2795, 112.7955, -73, 9.5, 12],
  ['Klampis', -7.287, 112.792, -81, 8.8, 16],
  ['Keputih', -7.276, 112.803, -92, 7.1, 12],
  ['Gebang', -7.295, 112.785, -96, 5.4, 24],
  ['Mulyorejo', -7.265, 112.78, -104, 3.2, 12],
  ['Semolowaru', -7.31, 112.8, -103, 2.9, 18],
  ['Kalijudan', -7.26, 112.76, -115, -1.6, 12],
  ['Rungkut', -7.325, 112.775, -110, 0.4, 20],
  ['Tambaksari', -7.245, 112.745, -119, -4.8, 12],
  ['Tenggilis', -7.35, 112.78, -116, -3.5, 16],
  ['Wonokromo', -7.282, 112.7, -121, -6.2, 12],
  ['Jemur-Andayani', -7.37, 112.73, -122, -7.1, 12],
].map(([name, lat, lng, measuredRssiDbm, snrDb, payloadBytes], i) => ({
  id: `N${String(i + 1).padStart(2, '0')}`, name, lat, lng, measuredRssiDbm, snrDb, payloadBytes,
  timestamp: new Date(Date.UTC(2026, 11, 1, 1, 0, i * 30)).toISOString(),
}));

/* ---------- Model RF (fungsi murni) ---------- */
// Jarak lingkaran besar, radius bumi rata-rata 6371 km
function haversineKm(a, b) {
  const rad = (deg) => deg * Math.PI / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function computeLinkBudget(distanceKm, rf) {
  const eirpDbm = rf.txPowerDbm + rf.txGainDbi - rf.cableLossDb;
  // FSPL pada jarak referensi 1 km, lalu model log-distance dengan eksponen n
  const fspl1kmDb = 32.44 + 20 * Math.log10(rf.freqMHz);
  // Jarak di-clamp 0.01 km agar log10(0) tidak terjadi
  const pathLossDb = fspl1kmDb + 10 * rf.n * Math.log10(Math.max(distanceKm, 0.01)) + rf.clutterLossDb;
  const estimatedRssiDbm = eirpDbm + rf.rxGainDbi - pathLossDb;
  return { eirpDbm, pathLossDb, estimatedRssiDbm, linkMarginDb: estimatedRssiDbm - rf.rxSensitivityDbm };
}

// Invers log-distance: jarak saat link margin sama dengan target
function estimateMaxRangeKm(rf, targetMarginDb = 0) {
  const marginAt1kmDb = computeLinkBudget(1, rf).linkMarginDb;
  const distanceKm = 10 ** ((marginAt1kmDb - targetMarginDb) / (10 * rf.n));
  return Math.min(50, Math.max(0.05, distanceKm));
}

function classifyLinkStatus(linkMarginDb) {
  if (linkMarginDb >= STRONG_MARGIN_DB) return 'strong';
  return linkMarginDb >= 0 ? 'marginal' : 'out';
}

// Profil terrain: kelengkungan bumi (k=4/3), zona Fresnel pertama, difraksi knife-edge (ITU-R P.526)
function analyzeProfile(elev, distanceKm, hTx, hRx, freqMHz) {
  const d = distanceKm * 1000, lambda = 299.792458 / freqMHz, last = elev.length - 1;
  const a = elev[0] + hTx, b = elev[last] + hRx;
  let worstV = -Infinity, clearance = Infinity;
  const points = elev.map((z, i) => {
    const d1 = d * i / last, d2 = d - d1;
    const ground = z + d1 * d2 / (2 * (4 / 3) * 6371000);
    const los = a + (b - a) * i / last;
    const f1 = Math.sqrt(lambda * d1 * d2 / d);
    if (i > 0 && i < last) {
      worstV = Math.max(worstV, (ground - los) * Math.SQRT2 / f1);
      clearance = Math.min(clearance, (los - ground) / f1);
    }
    return { ground, los, f1 };
  });
  const lossDb = worstV > -0.78 ? 6.9 + 20 * Math.log10(Math.hypot(worstV - 0.1, 1) + worstV - 0.1) : 0;
  return { points, clearance, lossDb };
}

/* ---------- State ---------- */
const state = {
  rf: { freqMHz: 920, txPowerDbm: 14, txGainDbi: 5, rxGainDbi: 2, cableLossDb: 1.5, n: 3.5, clutterLossDb: 15, rxSensitivityDbm: -123, hGwM: 20, hNodeM: 2 },
  env: 'urban', sf: 'SF7', gateway: { ...DEFAULT_GATEWAY }, mode: 'inspect',
  samples: [], customNodes: [], revealedCount: 0, selectedId: null, pulseId: null,
  timerId: null, speed: 1,
};

let baseSamples = [];
const $ = (sel) => document.querySelector(sel);
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (v, digits = 1) => (Number.isFinite(v) ? v.toFixed(digits) : '-');

function evaluateNode(node) {
  const distanceKm = haversineKm(state.gateway, node);
  const link = computeLinkBudget(distanceKm, state.rf);
  const deltaDb = node.measuredRssiDbm === null ? null : node.measuredRssiDbm - link.estimatedRssiDbm;
  return { ...node, ...link, distanceKm, deltaDb, status: classifyLinkStatus(link.linkMarginDb) };
}
const visibleNodes = () => [...state.samples.slice(0, state.revealedCount), ...state.customNodes].map(evaluateNode);

function parseNodes(raw) {
  if (!Array.isArray(raw)) throw new Error('Root JSON harus array');
  const optional = (v) => (Number.isFinite(v) ? v : null);
  const nodes = raw
    .filter((d) => d && d.id && Number.isFinite(d.lat) && Number.isFinite(d.lng) &&
      Math.abs(d.lat) <= 90 && Math.abs(d.lng) <= 180 && !Number.isNaN(Date.parse(d.timestamp)))
    .map((d) => ({ ...d, name: d.name || d.id, measuredRssiDbm: optional(d.measuredRssiDbm), snrDb: optional(d.snrDb) }))
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  if (!nodes.length) throw new Error('Tidak ada node valid');
  return nodes;
}

const signed = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}`;

/* ---------- Peta ---------- */
const map = L.map('map', { zoomControl: false }).setView([state.gateway.lat, state.gateway.lng], 12);
L.control.zoom({ position: 'topleft' }).addTo(map);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
const ringLayer = L.layerGroup().addTo(map);
const nodeLayer = L.layerGroup().addTo(map);
// Marker gateway berada di luar layer group agar drag tidak terputus saat redraw
const gatewayMarker = L.marker([state.gateway.lat, state.gateway.lng], {
  draggable: true, title: 'Gateway', zIndexOffset: 1000,
  icon: L.divIcon({ className: 'gw', iconSize: [20, 20] }),
}).addTo(map);

const colorOf = (name) => getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim();

function drawMap(nodes) {
  ringLayer.clearLayers();
  nodeLayer.clearLayers();
  const center = [state.gateway.lat, state.gateway.lng];
  gatewayMarker.setLatLng(center);
  const ring = (radiusKm, color, dashArray) => L.circle(center, {
    radius: radiusKm * 1000, color, weight: 1, dashArray, fillOpacity: dashArray ? 0 : 0.05, interactive: false,
  }).addTo(ringLayer);
  // Reference: batas margin 0 dB tanpa clutter
  ring(estimateMaxRangeKm({ ...state.rf, clutterLossDb: 0 }), colorOf('dim'), '6 6');
  ring(estimateMaxRangeKm(state.rf), colorOf('marginal'));
  // Ring Strong disembunyikan bila margin 15 dB tidak tercapai pada jarak minimum
  if (computeLinkBudget(0.05, state.rf).linkMarginDb >= STRONG_MARGIN_DB) {
    ring(estimateMaxRangeKm(state.rf, STRONG_MARGIN_DB), colorOf('strong'));
  }
  nodes.forEach((node) => {
    L.circleMarker([node.lat, node.lng], {
      radius: node.id === state.selectedId ? 12 : 8, weight: 3, fillOpacity: 1,
      color: node.status === 'out' ? colorOf('out') : colorOf('text'),
      fillColor: colorOf(node.status === 'out' ? 'panel' : node.status), dashArray: node.status === 'out' ? '4 3' : null, bubblingMouseEvents: false,
    })
      .bindTooltip(`${escapeHtml(node.name)}: ${fmt(node.linkMarginDb)} dB`)
      .on('click', () => selectNode(node.id))
      .addTo(nodeLayer);
    L.marker([node.lat, node.lng], { interactive: false, keyboard: false, icon: L.divIcon({
      className: `margin-label ${node.status}`, iconSize: [48, 18], iconAnchor: [-13, 9], html: signed(node.linkMarginDb),
    }) }).addTo(nodeLayer);
    if (node.id === state.pulseId) {
      L.marker([node.lat, node.lng], { interactive: false, icon: L.divIcon({ className: '', iconSize: [40, 40], html: '<div class="pulse" style="width:40px;height:40px"></div>' }) }).addTo(nodeLayer);
    }
  });
}

/* ---------- Render ---------- */
function render() {
  const nodes = visibleNodes();
  const connected = nodes.filter((d) => d.linkMarginDb >= 0).length;
  $('#mEirp').textContent = fmt(computeLinkBudget(1, state.rf).eirpDbm);
  $('#mRange').textContent = fmt(estimateMaxRangeKm(state.rf), 2);
  $('#mNodes').textContent = `${connected}/${nodes.length}`;
  $('#mMargin').textContent = nodes.length ? fmt(nodes.reduce((sum, d) => sum + d.linkMarginDb, 0) / nodes.length) : '-';

  // Ingat fokus keyboard: daftar dan panel detail dibangun ulang tiap render
  const focused = document.activeElement;
  const focusedId = $('#nodeList').contains(focused) ? focused.dataset.id : null;
  const closeFocused = focused?.hasAttribute('data-close');
  $('#nodeList').innerHTML = nodes.map((d) => `<li><button aria-current="${d.id === state.selectedId}" data-id="${escapeHtml(d.id)}" style="--c:var(--${d.status});--m:${Math.min(1, Math.max(0.01, (d.linkMarginDb + 30) / 90))}">
    <span>${escapeHtml(d.name)}<small><span class="num">${fmt(d.distanceKm, 2)}</span> km | est <span class="num">${fmt(d.estimatedRssiDbm)}</span> | log <span class="num">${fmt(d.measuredRssiDbm)}</span> dBm</small></span>
    <span class="badge ${d.status}">${STATUS[d.status]}${d.status === 'out' && d.measuredRssiDbm !== null && d.measuredRssiDbm >= state.rf.rxSensitivityDbm ? '<small>log di atas batas</small>' : ''}</span></button></li>`).join('') || '<li class="note">Belum ada node. Tekan Play atau Step.</li>';

  $('#progress').max = state.samples.length || 1;
  $('#progress').value = state.revealedCount;
  const last = state.samples[state.revealedCount - 1];
  $('#progressText').textContent = `Packet ${state.revealedCount}/${state.samples.length}` +
    (last ? ` | ${new Date(last.timestamp).toLocaleTimeString('id-ID')} | ${last.payloadBytes ?? '-'} byte` : '');
  $('#playBtn').textContent = state.timerId ? 'Pause' : 'Play';
  document.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.mode === state.mode));

  $('#refKm').textContent = `${fmt(estimateMaxRangeKm({ ...state.rf, clutterLossDb: 0 }))} km`;
  map.getContainer().dataset.mode = state.mode;
  drawMap(nodes);
  renderDetail(nodes.find((d) => d.id === state.selectedId));
  if (focusedId) [...document.querySelectorAll('#nodeList [data-id]')].find((b) => b.dataset.id === focusedId)?.focus({ preventScroll: true });
  if (closeFocused) $('#detail [data-close]')?.focus({ preventScroll: true });
}

// Diagram level daya (dBm): TX -> EIRP -> setelah path loss -> RSSI, dibandingkan sensitivitas RX
function budgetDiagram(d) {
  const { txPowerDbm, rxSensitivityDbm } = state.rf;
  const levels = [['TX', txPowerDbm], ['EIRP', d.eirpDbm], ['Setelah PL', d.eirpDbm - d.pathLossDb], ['RSSI', d.estimatedRssiDbm]];
  const values = [...levels.map((l) => l[1]), rxSensitivityDbm];
  const top = Math.max(...values) + 10;
  const bottom = Math.min(...values) - 10;
  const y = (dbm) => 8 + (top - dbm) / (top - bottom) * 132;
  const path = levels.map(([, v], i) => `${i ? 'L' : 'M'}${i * 66} ${y(v)}h66`).join('');
  const labels = levels.map(([name, v], i) => `<text x="${i * 66 + 33}" y="${y(v) + (i ? -5 : 13)}" text-anchor="middle">${fmt(v)}</text>
    <text class="axis" x="${i * 66 + 33}" y="166" text-anchor="middle">${name}</text>`).join('');
  return `<svg class="budget" viewBox="0 0 264 184" role="img" aria-label="Link budget, margin ${signed(d.linkMarginDb)} dB">
    <line x1="0" x2="264" y1="${y(rxSensitivityDbm)}" y2="${y(rxSensitivityDbm)}" stroke="var(--dim)" stroke-dasharray="4 4"/>
    <path d="${path}" fill="none" stroke="var(--gateway)" stroke-width="2"/>
    <line x1="260" x2="260" y1="${y(d.estimatedRssiDbm)}" y2="${y(rxSensitivityDbm)}" stroke="var(--${d.status})" stroke-width="4"/>
    ${labels}
    <text class="axis" x="0" y="182">Sensitivitas ${rxSensitivityDbm} dBm</text>
    <text class="${d.status}" style="fill:currentColor" x="264" y="182" text-anchor="end">${signed(d.linkMarginDb)} dB</text>
  </svg>`;
}

const profiles = new Map(); // kunci: koordinat kedua ujung
function terrainHtml(d) {
  if (d.distanceKm < 0.05) return '<p class="note">Jarak terlalu dekat untuk profil terrain.</p>';
  const g = state.gateway;
  const key = [g.lat, g.lng, d.lat, d.lng].map((v) => v.toFixed(4)).join();
  const elev = profiles.get(key);
  if (elev === 'loading') return '<p class="note" role="status">Memuat elevasi…</p>';
  if (!Array.isArray(elev)) return `<button data-terrain="${key}">${elev === 'error' ? 'Elevasi gagal dimuat. Coba lagi' : 'Cek profil terrain'}</button>`;
  const r = analyzeProfile(elev, d.distanceKm, state.rf.hGwM, state.rf.hNodeM, state.rf.freqMHz);
  const all = r.points.flatMap((p) => [p.ground, p.los + p.f1, p.los - p.f1]);
  const lo = Math.min(...all), span = Math.max(...all) - lo || 1;
  const xy = (i, v) => `${(i / (r.points.length - 1) * 264).toFixed(1)},${(104 - (v - lo) / span * 100).toFixed(1)}`;
  const line = (fn) => r.points.map((p, i) => xy(i, fn(p))).join(' ');
  const zone = `${line((p) => p.los + p.f1)} ${r.points.map((p, i) => xy(i, p.los - p.f1)).reverse().join(' ')}`;
  const verdict = r.clearance >= 0.6 ? 'Lintasan bebas' : r.clearance >= 0 ? 'Zona Fresnel terganggu' : 'Line-of-sight terhalang';
  return `<strong>${verdict}</strong>
    <svg class="budget" viewBox="0 0 264 108" role="img" aria-label="Profil terrain: ${verdict}">
      <polygon points="${zone}" fill="var(--gateway)" opacity=".18"/>
      <polygon points="0,108 ${line((p) => p.ground)} 264,108" fill="var(--dim)" opacity=".6"/>
      <polyline points="${line((p) => p.los)}" fill="none" stroke="var(--gateway)" stroke-width="1.5"/>
    </svg>
    <p class="note">Gateway di kiri, node di kanan. Rugi difraksi ${fmt(r.lossDb)} dB; margin dengan terrain ${signed(d.linkMarginDb - r.lossDb)} dB. Gedung dan pohon tidak termasuk, dan clutter bisa tumpang tindih dengan rugi ini. Elevasi: Open-Meteo.</p>`;
}
async function loadTerrain(key) {
  const [lat1, lng1, lat2, lng2] = key.split(',').map(Number);
  const at = (a, b) => Array.from({ length: 64 }, (_, i) => (a + (b - a) * i / 63).toFixed(5)).join();
  profiles.set(key, 'loading');
  render();
  try {
    const res = await fetch(`https://api.open-meteo.com/v1/elevation?latitude=${at(lat1, lat2)}&longitude=${at(lng1, lng2)}`, { signal: AbortSignal.timeout(8000) });
    const { elevation } = await res.json();
    if (!res.ok || elevation?.length !== 64 || !elevation.every(Number.isFinite)) throw new Error('Data elevasi tidak valid');
    profiles.set(key, elevation);
  } catch (error) {
    console.warn(error.message);
    profiles.set(key, 'error');
  }
  render();
}

function renderDetail(d) {
  const box = $('#detail');
  box.hidden = !d;
  if (!d) return;
  const rows = [
    ['Status estimasi', `<span class="${d.status}">${STATUS[d.status]}</span>`], ['Link Margin (dB)', fmt(d.linkMarginDb)],
    ['ID', escapeHtml(d.id)], ['Lat', fmt(d.lat, 5)], ['Lng', fmt(d.lng, 5)], ['Jarak (km)', fmt(d.distanceKm, 3)],
    ['Path Loss (dB)', fmt(d.pathLossDb)], ['RSSI estimasi (dBm)', fmt(d.estimatedRssiDbm)],
    ['RSSI terukur (dBm)', fmt(d.measuredRssiDbm)], ['Delta (dB)', fmt(d.deltaDb)], ['SNR (dB)', fmt(d.snrDb)],
  ];
  box.innerHTML = `<div class="row"><strong>${escapeHtml(d.name)}</strong><button data-close>Tutup</button></div>
    ${budgetDiagram(d)}
    ${terrainHtml(d)}
    <dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
}

function selectNode(id) {
  state.selectedId = id;
  const node = visibleNodes().find((d) => d.id === id);
  if (node) map.panTo([node.lat, node.lng]);
  render();
}

function fitView() {
  const points = [state.gateway, ...visibleNodes()].map((p) => [p.lat, p.lng]);
  // Abaikan node di kota lain agar zoom tidak meloncat ke skala provinsi
  const near = points.filter((p) => haversineKm(state.gateway, { lat: p[0], lng: p[1] }) <= 60);
  // Ruang bawah disisakan setinggi legend agar node tidak tertutup
  if (near.length > 1) map.fitBounds(near, { paddingTopLeft: [40, 40], paddingBottomRight: [56, 40] });
  else map.setView(near[0], 12);
}

/* ---------- Replay ---------- */
function stopReplay() {
  clearInterval(state.timerId);
  state.timerId = null;
}
function stepReplay() {
  if (state.revealedCount >= state.samples.length) state.revealedCount = 0;
  const node = state.samples[state.revealedCount++];
  state.pulseId = node.id;
  if (state.revealedCount === state.samples.length) stopReplay();
  render();
  setTimeout(() => { if (state.pulseId === node.id) state.pulseId = null; }, 900);
}
function startReplay() {
  stopReplay();
  if (state.revealedCount >= state.samples.length) state.revealedCount = 0;
  state.timerId = setInterval(stepReplay, 1200 / state.speed);
  stepReplay();
}

/* ---------- Export ---------- */
function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  Object.assign(document.createElement('a'), { href: url, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const allNodes = () => [...state.samples, ...state.customNodes].map(evaluateNode);

// JSON berisi parameter, gateway, ringkasan, dan semua node (termasuk yang belum di-replay)
function exportJson() {
  const nodes = allNodes();
  const summary = {
    eirpDbm: computeLinkBudget(1, state.rf).eirpDbm,
    maxRangeKm: estimateMaxRangeKm(state.rf),
    totalNodes: nodes.length,
    connectedNodes: nodes.filter((d) => d.linkMarginDb >= 0).length,
    avgLinkMarginDb: nodes.length ? nodes.reduce((s, d) => s + d.linkMarginDb, 0) / nodes.length : null,
  };
  const payload = { exportedAt: new Date().toISOString(), environment: state.env, spreadingFactor: state.sf, rf: state.rf, gateway: state.gateway, summary, nodes };
  download('link_budget.json', JSON.stringify(payload, null, 2), 'application/json');
}

function exportCsv() {
  const header = 'id,name,lat,lng,distance_km,path_loss_db,est_rssi_dbm,measured_rssi_dbm,snr_db,link_margin_db,status';
  // Teks diapit kutip bila berisi koma/kutip/baris baru; awalan formula dinetralkan untuk Excel
  const cell = (v) => {
    if (v === null) return '';
    let s = String(v);
    if (typeof v === 'string' && /^[=+\-@]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const round = (v) => Math.round(v * 100) / 100;
  const rows = allNodes().map((d) => [d.id, d.name, d.lat, d.lng, Math.round(d.distanceKm * 1000) / 1000,
    round(d.pathLossDb), round(d.estimatedRssiDbm), d.measuredRssiDbm, d.snrDb, round(d.linkMarginDb), STATUS[d.status]].map(cell).join(','));
  download('link_budget.csv', `\uFEFF${[header, ...rows].join('\r\n')}`, 'text/csv;charset=utf-8');
}

/* ---------- Kontrol ---------- */
function buildParams() {
  const groups = { pRadio: ['freqMHz', 'txPowerDbm'], pAnt: ['txGainDbi', 'rxGainDbi', 'cableLossDb', 'hGwM', 'hNodeM'], pProp: ['n', 'clutterLossDb'] };
  Object.entries(groups).forEach(([id, keys]) => { $(`#${id}`).innerHTML = PARAMS.filter(([k]) => keys.includes(k)).map(([key, label, min, max, step]) => {
    const attrs = `min="${min}" max="${max}" step="${step}" data-key="${key}" aria-label="${label}"`;
    return `<div class="param"><span>${label}</span><input type="number" ${attrs}><input type="range" ${attrs}></div>`;
  }).join(''); });
}
function syncInputs(skip) {
  document.querySelectorAll('[data-key]').forEach((el) => { if (el !== skip) el.value = state.rf[el.dataset.key]; });
}
function onParamInput(el) {
  const value = el.value.trim() === '' ? NaN : Number(el.value);
  // Kosong, NaN, atau di luar rentang: nilai valid terakhir dipertahankan
  if (!Number.isFinite(value) || value < Number(el.min) || value > Number(el.max)) return;
  state.rf[el.dataset.key] = value;
  syncInputs(el);
  render();
}

// Gateway dipindah ke lokasi pengguna; pola node sampel ikut digeser (simulasi)
function moveTo(to) {
  stopReplay();
  const from = DEFAULT_GATEWAY;
  const cosLat = (p) => Math.cos(p.lat * Math.PI / 180);
  // Selisih bujur diskalakan agar jarak timur-barat tetap sama di lintang lain
  const lngScale = cosLat(from) / Math.max(cosLat(to), 0.01);
  if (!state.imported) state.samples = baseSamples.map((n) => ({ ...n, name: `Simulasi-${n.id}`, lat: n.lat - from.lat + to.lat, lng: to.lng + (n.lng - from.lng) * lngScale }));
  Object.assign(state, { gateway: to, selectedId: null, customNodes: [], revealedCount: state.samples.length });
  render();
  map.setView([to.lat, to.lng], 12);
}

function useMyLocation() {
  const say = (text) => { $('#locMsg').textContent = text; };
  if (!navigator.geolocation) return say('Browser ini tidak mendukung geolokasi.');
  say('Mencari lokasi...');
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => { say(''); moveTo({ lat: coords.latitude, lng: coords.longitude }); },
    (error) => say(error.code === 1 ? 'Izin lokasi ditolak. Aktifkan di pengaturan browser, atau geser gateway manual.' : 'Lokasi tidak didapat. Coba lagi, atau geser gateway manual.'),
    { timeout: 10000 },
  );
}

function bindEvents() {
  $('#params').addEventListener('input', (e) => onParamInput(e.target));
  $('#params').addEventListener('change', () => syncInputs());
  $('#envSelect').addEventListener('change', (e) => {
    state.env = e.target.value;
    Object.assign(state.rf, ENVIRONMENTS[state.env]);
    syncInputs();
    render();
  });
  $('#sfSelect').addEventListener('change', (e) => {
    state.sf = e.target.value;
    state.rf.rxSensitivityDbm = SF_SENSITIVITY_DBM[state.sf];
    render();
  });
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => { state.mode = b.dataset.mode; render(); }));
  $('#locBtn').addEventListener('click', useMyLocation);
  map.on('click', ({ latlng }) => {
    const { lat, lng } = latlng.wrap();
    if (state.mode === 'gateway') state.gateway = { lat, lng };
    if (state.mode === 'add') {
      const i = state.customNodes.length + 1;
      state.customNodes.push({ id: `C${i}`, name: `Node-Custom-${i}`, lat, lng, measuredRssiDbm: null, snrDb: null, timestamp: new Date().toISOString(), payloadBytes: null });
    }
    if (state.mode === 'inspect') state.selectedId = null;
    render();
  });
  gatewayMarker.on('drag', () => {
    const { lat, lng } = gatewayMarker.getLatLng().wrap();
    state.gateway = { lat, lng };
    render();
  });
  $('#nodeList').addEventListener('click', (e) => {
    const button = e.target.closest('[data-id]');
    if (button) selectNode(button.dataset.id);
  });
  $('#detail').addEventListener('click', (e) => {
    const t = e.target.closest('[data-terrain]');
    if (t) loadTerrain(t.dataset.terrain);
    if (e.target.closest('[data-close]')) { state.selectedId = null; render(); }
  });
  $('#playBtn').addEventListener('click', () => {
    if (state.timerId) { stopReplay(); render(); } else startReplay();
  });
  $('#stepBtn').addEventListener('click', () => { stopReplay(); stepReplay(); render(); });
  $('#resetBtn').addEventListener('click', () => {
    stopReplay();
    Object.assign(state, { revealedCount: 0, customNodes: [], pulseId: null, selectedId: null });
    render();
  });
  $('#speedSelect').addEventListener('change', (e) => {
    state.speed = Number(e.target.value);
    if (state.timerId) { stopReplay(); state.timerId = setInterval(stepReplay, 1200 / state.speed); }
  });
  $('#themeBtn').addEventListener('click', () => {
    const light = document.documentElement.dataset.theme !== 'light';
    document.documentElement.dataset.theme = light ? 'light' : 'dark';
    $('#themeBtn').textContent = light ? 'Tema gelap' : 'Tema terang';
    render();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !state.selectedId) return;
    const id = state.selectedId;
    state.selectedId = null;
    render();
    [...document.querySelectorAll('#nodeList [data-id]')].find((b) => b.dataset.id === id)?.focus();
  });
  $('#panelBtn').addEventListener('click', () => {
    const hidden = document.body.classList.toggle('wide');
    $('#panelBtn').textContent = hidden ? 'Tampilkan panel' : 'Sembunyikan panel';
    $('#panelBtn').setAttribute('aria-expanded', !hidden);
    map.invalidateSize();
  });
  $('#viewBtn').addEventListener('click', fitView);
  $('#jsonBtn').addEventListener('click', exportJson);
  $('#csvBtn').addEventListener('click', exportCsv);
}

/* ---------- Data pengguna ---------- */
const STORAGE_KEY = 'lora-dashboard-data';

// CSV dengan field berkutip; koma atau titik koma dibaca dari baris header
function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, '');
  const sep = clean.split('\n')[0].includes(';') ? ';' : ',';
  const rows = [[]];
  let value = '', quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (quoted) {
      if (c !== '"') value += c;
      else if (clean[i + 1] === '"') { value += c; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === sep || c === '\n') {
      rows.at(-1).push(value.trim()); value = '';
      if (c === '\n') rows.push([]);
    } else value += c;
  }
  rows.at(-1).push(value.trim());
  const [header, ...body] = rows;
  return body.filter((r) => r.some(Boolean)).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

// Menerima nama kolom dari skema JSON maupun hasil Export CSV; sel kosong menjadi null, bukan 0
function normalizeRows(rows) {
  const num = (v) => (v === null || v === undefined || String(v).trim() === '' ? null : Number(String(v).replace(',', '.')));
  return rows.map((r, i) => ({
    id: `U${i + 1}`, name: String(r?.name || r?.id || `Node-${i + 1}`),
    lat: num(r?.lat), lng: num(r?.lng),
    measuredRssiDbm: num(r?.measuredRssiDbm ?? r?.measured_rssi_dbm), snrDb: num(r?.snrDb ?? r?.snr_db),
    payloadBytes: num(r?.payloadBytes),
    timestamp: r?.timestamp || new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
  }));
}

function useData(samples, gateway) {
  stopReplay();
  state.imported = true;
  state.samples = baseSamples = samples;
  // Tanpa posisi gateway di file, gateway ditaruh di tengah sebaran node
  const mean = (key) => samples.reduce((s, n) => s + n[key], 0) / samples.length;
  Object.assign(state, {
    gateway: Number.isFinite(gateway?.lat) && Number.isFinite(gateway?.lng) ? gateway : { lat: mean('lat'), lng: mean('lng') },
    customNodes: [], selectedId: null, revealedCount: samples.length,
  });
  $('.sim').textContent = 'Data dari file Anda. Hasil hitung tetap estimasi model.';
  render();
  fitView();
}

async function importFile(input) {
  const file = input.files[0];
  if (!file) return;
  const say = (text) => { $('#importMsg').textContent = text; };
  try {
    const text = await file.text();
    const raw = file.name.toLowerCase().endsWith('.json') ? JSON.parse(text) : parseCsv(text);
    const rows = Array.isArray(raw) ? raw : raw.nodes;
    if (!Array.isArray(rows)) throw new Error('Daftar node tidak ditemukan');
    const samples = parseNodes(normalizeRows(rows));
    useData(samples, raw.gateway);
    say(`${samples.length} node dimuat, ${rows.length - samples.length} baris dilewati.`);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ samples, gateway: state.gateway })); }
    catch { say(`${samples.length} node dimuat, tetapi tidak bisa disimpan di browser ini.`); }
  } catch (error) {
    say(`Gagal memuat file: ${error.message}. Periksa kolom name, lat, lng.`);
  }
  input.value = '';
}

function initUserData() {
  $('#importInput').addEventListener('change', (e) => importFile(e.target));
  $('#sampleBtn').addEventListener('click', () => {
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* penyimpanan diblokir: tidak ada yang perlu dihapus */ }
    location.reload();
  });
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (saved) useData(parseNodes(saved.samples), saved.gateway);
  } catch { /* data tersimpan rusak atau diblokir: tetap pakai data contoh */ }
}

async function init() {
  buildParams();
  syncInputs();
  $('#sfSelect').innerHTML = Object.entries(SF_SENSITIVITY_DBM).map(([sf, dbm]) => `<option value="${sf}">${sf} (${dbm} dBm)</option>`).join('');
  try {
    const response = await fetch('data/sample_nodes.json');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    state.samples = parseNodes(await response.json());
  } catch (error) {
    console.warn('Memakai data fallback:', error.message);
    state.samples = FALLBACK_NODES;
  }
  baseSamples = state.samples;
  state.revealedCount = state.samples.length;
  bindEvents();
  // Layar sempit: legenda tertutup dulu agar peta tidak tertutup
  if (matchMedia('(max-width: 760px)').matches) $('#legend').open = false;
  // Label margin disembunyikan saat zoom jauh agar tidak saling menimpa
  const toggleLabels = () => map.getContainer().classList.toggle('far', map.getZoom() < 12);
  map.on('zoomend', toggleLabels);
  render();
  fitView();
  initUserData();
  toggleLabels();
}
init();
