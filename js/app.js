/**
 * CareBridge Family Health Hub — Full Application Controller (js/app.js)
 * Restored Apple Health Minimalist UI & all previous features, powered 100%
 * by Firebase Authentication + Cloud Firestore real-time onSnapshot listeners.
 *
 * Strictly a personal organizer & reminder tracker — no medical diagnoses,
 * treatment recommendations, or automated clinical normal/abnormal claims.
 */

import {
  formatAuthError,
  loginUser,
  logoutUser,
  sendPasswordReset,
  signupUser,
  watchAuth
} from './auth.js';
import {
  addLabReport,
  addVital,
  checkInMember,
  deleteAppointment,
  deleteLabReport,
  deleteMedicine,
  deleteMember,
  deleteVital,
  escapeHtml,
  markDoseTaken,
  safeUrl,
  saveAppointment,
  saveDailyRoutine,
  saveMedicine,
  saveMember,
  saveSettings,
  subscribeAppointments,
  subscribeDailyRoutines,
  subscribeDoseLogs,
  subscribeLabReports,
  subscribeMedicines,
  subscribeMembers,
  subscribeSettings,
  subscribeVitals,
  undoDoseLog,
  updateMedicineStock
} from './db.js';

/* ==========================================================================
   CONSTANTS & STATE
   ========================================================================== */
const SLOT_ORDER = ['morning', 'afternoon', 'night'];
const SLOT_LABELS = { morning: 'Morning', afternoon: 'Afternoon', night: 'Night' };
const SLOT_END_HOURS = { morning: 11, afternoon: 15, night: 22 };
const VITAL_DEFAULT_UNITS = { BP: 'mmHg', Sugar: 'mg/dL', SpO2: '%', Temp: '°F' };
const PILL_COLOR_PRESETS = [
  { name: 'Soft White', hex: '#F3F4F6' },
  { name: 'Sky Blue', hex: '#60A5FA' },
  { name: 'Warm Peach', hex: '#FDBA74' },
  { name: 'Amber Gold', hex: '#F59E0B' },
  { name: 'Blush Pink', hex: '#F9A8D4' },
  { name: 'Sage Mint', hex: '#6EE7B7' },
  { name: 'Ivory Cream', hex: '#EFE6D5' },
  { name: 'Clinical Teal', hex: '#0F766E' }
];
const WHO_FALLBACK_ITEMS = [
  { title: 'Seasonal Influenza Fact Sheet', meta: 'Prevention & overview', link: 'https://www.who.int/news-room/fact-sheets/detail/influenza-(seasonal)', source: 'WHO' },
  { title: 'Disease Outbreak News (DONs)', meta: 'Global & regional advisories', link: 'https://www.who.int/emergencies/disease-outbreak-news', source: 'WHO' },
  { title: 'India Public Health Updates', meta: 'Regional health bulletins', link: 'https://www.who.int/india', source: 'WHO' }
];

const state = {
  user: null,
  profile: null,
  familyId: null,
  family: null,
  activeView: 'overview',
  activeMemberId: 'ALL',
  seniorMode: false,
  seniorMemberId: '',
  slotFilter: 'ALL',
  vitalsRangeDays: 14,
  featuredIndex: 0,
  members: [],
  medicines: [],
  doseLogs: [],
  vitals: [],
  labReports: [],
  appointments: [],
  dailyRoutines: [],
  settings: {},
  weather: null,
  unsubscribers: [],
  deferredInstallPrompt: null
};

const syncChannel = typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('carebridge_fb_sync_v1')
  : null;

/* ==========================================================================
   GENERIC HELPERS
   ========================================================================== */
function todayYMD() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function showToast(msg, type = 'info') {
  const box = document.getElementById('toast-container');
  if (!box) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function setAuthMessage(type, msg) {
  const errEl = document.getElementById('auth-error');
  const okEl = document.getElementById('auth-success');
  if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
  if (okEl) { okEl.hidden = true; okEl.textContent = ''; }
  if (!msg) return;
  const target = type === 'success' ? okEl : errEl;
  if (target) { target.textContent = msg; target.hidden = false; }
}

function setGlobalError(msg) {
  const el = document.getElementById('global-error');
  if (!el) return;
  el.hidden = !msg;
  el.textContent = msg || '';
}

function getMemberById(id) {
  return state.members.find((m) => m.id === id) || null;
}

function getMemberLabel(id) {
  const m = getMemberById(id);
  return m ? `${m.name} (${m.relation})` : 'Member';
}

function getMemberShort(id) {
  const m = getMemberById(id);
  return m ? m.relation : 'Member';
}

function filterByMember(list) {
  if (!Array.isArray(list)) return [];
  if (state.activeMemberId === 'ALL') return list;
  return list.filter((item) => item.memberId === state.activeMemberId);
}

function formatTs(ts) {
  if (!ts) return 'Just now';
  const d = typeof ts.toDate === 'function' ? ts.toDate() : new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function formatRelative(iso) {
  if (!iso) return 'Not yet';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const mins = Math.floor((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return hrs < 24 ? `${hrs}h ago` : d.toLocaleDateString();
}

function getInitials(name) {
  const parts = String(name || 'M').replace(/[^A-Za-z\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return (parts[0] || 'M').slice(0, 2).toUpperCase();
}

function getMedSlots(med) {
  if (Array.isArray(med.slots) && med.slots.length > 0) return med.slots;
  return [med.timing || 'morning'];
}

function isPastGrace(slot) {
  const grace = Number(state.settings.graceMins || 90);
  const endHr = SLOT_END_HOURS[slot] || 22;
  const now = new Date();
  return (now.getHours() * 60 + now.getMinutes()) > (endHr * 60 + grace);
}

function formatDualClock() {
  const now = new Date();
  const parentTz = 'Asia/Kolkata';
  const cgTz = state.settings.caregiverTz || parentTz;
  const fmt = (tz) => {
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
      }).format(now);
    } catch { return ''; }
  };
  const a = fmt(parentTz);
  const b = fmt(cgTz);
  return (b && b !== a) ? `${a} • ${b}` : a;
}

/* ==========================================================================
   VISUAL PILL IDENTIFICATION SVG GENERATOR (OFFLINE-SAFE)
   ========================================================================== */
function shadeHex(hex, delta) {
  const c = String(hex || '#60A5FA').replace('#', '');
  if (c.length !== 6) return '#94A3B8';
  const n = parseInt(c, 16);
  const r = Math.min(255, Math.max(0, (n >> 16) + delta));
  const g = Math.min(255, Math.max(0, ((n >> 8) & 255) + delta));
  const b = Math.min(255, Math.max(0, (n & 255) + delta));
  return '#' + (0x1000000 + (r << 16) + (g << 8) + b).toString(16).slice(1);
}

function getPillSvgDataUri(shape, colorHex, colorName) {
  const fill = /^#[0-9A-Fa-f]{6}$/.test(String(colorHex || '')) ? colorHex : '#60A5FA';
  const dark = shadeHex(fill, -42);
  const light = shadeHex(fill, 45);
  let art = '';
  switch (String(shape || 'round').toLowerCase()) {
    case 'oval':
      art = `<ellipse cx="60" cy="60" rx="40" ry="22" fill="${fill}" stroke="${dark}" stroke-width="3" transform="rotate(-18 60 60)"/>
        <line x1="47" y1="43" x2="73" y2="77" stroke="${dark}" stroke-width="2.5" stroke-opacity="0.45"/>
        <ellipse cx="52" cy="50" rx="16" ry="5" fill="${light}" fill-opacity="0.55" transform="rotate(-18 52 50)"/>`;
      break;
    case 'capsule':
      art = `<g transform="rotate(-28 60 60)"><rect x="20" y="42" width="80" height="36" rx="18" fill="${fill}" stroke="${dark}" stroke-width="3"/>
        <path d="M60 42 H82 A18 18 0 0 1 82 78 H60 Z" fill="#FFFFFF" stroke="${dark}" stroke-width="3"/>
        <rect x="29" y="48" width="22" height="7" rx="3.5" fill="${light}" fill-opacity="0.6"/></g>`;
      break;
    case 'strip':
      art = `<rect x="22" y="18" width="76" height="84" rx="10" fill="#E5E7EB" stroke="#6B7280" stroke-width="2.5"/>
        <circle cx="44" cy="40" r="10" fill="${fill}" stroke="${dark}" stroke-width="2"/>
        <circle cx="76" cy="40" r="10" fill="${fill}" stroke="${dark}" stroke-width="2"/>
        <circle cx="44" cy="68" r="10" fill="${fill}" stroke="${dark}" stroke-width="2"/>
        <circle cx="76" cy="68" r="10" fill="#D1D5DB" stroke="#9CA3AF" stroke-width="1.5" stroke-dasharray="3 2"/>`;
      break;
    case 'syrup':
      art = `<rect x="46" y="16" width="28" height="14" rx="4" fill="#1C1C1E"/><rect x="42" y="30" width="36" height="12" rx="4" fill="${dark}"/>
        <rect x="30" y="42" width="60" height="62" rx="12" fill="${fill}" stroke="${dark}" stroke-width="2.5"/>
        <rect x="37" y="57" width="46" height="30" rx="5" fill="#FFFFFF" fill-opacity="0.92"/>`;
      break;
    case 'dropper':
      art = `<path d="M52 16 H68 L65 36 H55 Z" fill="#1C1C1E"/><rect x="48" y="35" width="24" height="9" rx="3" fill="${dark}"/>
        <rect x="38" y="44" width="44" height="58" rx="14" fill="${fill}" stroke="${dark}" stroke-width="2.5"/>
        <rect x="44" y="58" width="32" height="24" rx="5" fill="#FFFFFF" fill-opacity="0.9"/><path d="M60 63 C55 70, 55 75, 60 77 C65 75, 65 70, 60 63 Z" fill="${fill}"/>`;
      break;
    default:
      art = `<circle cx="60" cy="60" r="34" fill="${fill}" stroke="${dark}" stroke-width="3"/>
        <line x1="30" y1="60" x2="90" y2="60" stroke="${dark}" stroke-width="2.5" stroke-opacity="0.4"/>
        <ellipse cx="49" cy="44" rx="13" ry="6" fill="${light}" fill-opacity="0.6" transform="rotate(-24 49 44)"/>`;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120" role="img" aria-label="${escapeHtml(colorName || shape)}">
    <rect width="120" height="120" rx="22" fill="#F5F5F7"/>${art}</svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function renderPillImg(med) {
  const fallback = getPillSvgDataUri(med.pillShape, med.pillColorHex, med.pillColorName);
  const custom = safeUrl(med.imageUrl);
  return `<img src="${escapeHtml(custom || fallback)}" alt="${escapeHtml(med.pillColorName || 'pill')}" loading="lazy">`;
}

/* ==========================================================================
   OPEN-METEO LIVE WEATHER (AUTO GPS -> REVERSE GEOCODE -> IP FALLBACK)
   ========================================================================== */
const WEATHER_CACHE_KEY = 'cb_weather_cache_v2';
let weatherFetching = false;

function getBrowserCoords(timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (!('geolocation' in navigator)) { resolve(null); return; }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
      () => resolve(null),
      { enableHighAccuracy: false, timeout: timeoutMs, maximumAge: 600000 }
    );
  });
}

async function fetchWeather(force = false) {
  if (weatherFetching) return;

  // Instant 0ms paint from localStorage cache
  if (!state.weather) {
    try {
      const saved = JSON.parse(localStorage.getItem(WEATHER_CACHE_KEY) || 'null');
      if (saved && saved.temp !== undefined) {
        state.weather = saved;
        renderWeatherUI();
        if (!force && saved.ts && (Date.now() - saved.ts) < 1800000) return; // 30 min fresh
      }
    } catch { /* ignore */ }
  }

  weatherFetching = true;
  try {
    let lat = null;
    let lon = null;
    let city = String(state.settings.parentsCity || '').trim();

    if (city) {
      const geo = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1`);
      if (geo.ok) {
        const gj = await geo.json();
        if (gj.results && gj.results[0]) {
          lat = gj.results[0].latitude;
          lon = gj.results[0].longitude;
          city = gj.results[0].name;
        }
      }
    }

    // Auto GPS detection when city is blank or geocoding didn't resolve
    if (lat === null || lon === null) {
      const gps = await getBrowserCoords(4000);
      if (gps) {
        lat = gps.lat;
        lon = gps.lon;
        try {
          const rev = await fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`);
          if (rev.ok) {
            const rj = await rev.json();
            city = rj.city || rj.locality || rj.principalSubdivision || 'Your Location';
          }
        } catch { city = 'Your Location'; }
      }
    }

    // Automatic IP location fallback (zero permission popup needed)
    if (lat === null || lon === null) {
      const ipRes = await fetch('https://get.geojs.io/v1/ip/geo.json');
      if (ipRes.ok) {
        const ij = await ipRes.json();
        lat = Number(ij.latitude);
        lon = Number(ij.longitude);
        city = ij.city || ij.region || 'Your City';
      }
    }

    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

    const wRes = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code`);
    if (!wRes.ok) return;
    const wj = await wRes.json();
    const temp = Math.round(wj.current.temperature_2m);
    const code = Number(wj.current.weather_code);
    const rain = code >= 51;
    const tip = rain
      ? 'Rain outside — prefer indoor walk/yoga'
      : temp >= 36
        ? 'Warm day — stay hydrated, avoid noon sun'
        : `Pleasant weather for a walk (${temp}°C)`;

    state.weather = { city, temp, tip, ts: Date.now() };
    try { localStorage.setItem(WEATHER_CACHE_KEY, JSON.stringify(state.weather)); } catch { /* ignore */ }

    // Auto-populate Settings city input if still blank
    const cityInp = document.getElementById('set-parents-city');
    if (cityInp && !cityInp.value && city && city !== 'Your Location' && city !== 'Your City') {
      cityInp.value = city;
    }

    renderWeatherUI();
  } catch { /* non-fatal */ }
  finally { weatherFetching = false; }
}

function renderWeatherUI() {
  const pill = document.getElementById('dashboard-weather-pill');
  const strip = document.getElementById('senior-weather-strip');
  if (!state.weather) return;
  if (pill) {
    pill.hidden = false;
    pill.innerHTML = `<strong>${state.weather.temp}&deg;C</strong><span>${escapeHtml(state.weather.city)} &middot; ${escapeHtml(state.weather.tip)}</span>`;
  }
  if (strip) {
    strip.hidden = false;
    strip.innerHTML = `<div class="sen-weather-left">
      <div class="sen-weather-temp">${state.weather.temp}&deg;C</div>
      <div><strong>${escapeHtml(state.weather.city)}</strong><span>${escapeHtml(state.weather.tip)}</span></div>
    </div>
    <span class="sen-weather-badge">Live Weather</span>`;
  }
}

/* ==========================================================================
   WHO PUBLIC HEALTH ADVISORIES
   ========================================================================== */
function renderWhoAdvisories() {
  const grid = document.getElementById('who-grid');
  if (!grid) return;
  grid.innerHTML = WHO_FALLBACK_ITEMS.map((it) => `
    <a class="who-tile" href="${escapeHtml(it.link)}" target="_blank" rel="noopener noreferrer">
      <strong>${escapeHtml(it.title)}</strong>
      <div class="meta-line" style="display:flex; justify-content:space-between;">
        <span>${escapeHtml(it.meta)}</span><span>${escapeHtml(it.source)}</span>
      </div>
    </a>`).join('');
}

/* ==========================================================================
   DAILY CHECKLIST & WALK STREAK HELPERS
   ========================================================================== */
function buildTodayChecklist() {
  const today = todayYMD();
  const meds = filterByMember(state.medicines);
  const rows = [];
  meds.forEach((m) => {
    getMedSlots(m).forEach((slot) => {
      const log = state.doseLogs.find((l) => l.date === today && l.medicineId === m.id && (l.slot || 'morning') === slot)
        || state.doseLogs.find((l) => l.date === today && l.medicineId === m.id && !l.slot);
      const status = log ? log.status : 'pending';
      rows.push({
        key: `${m.id}_${slot}`,
        medicineId: m.id,
        memberId: m.memberId,
        memberLabel: getMemberShort(m.memberId),
        name: m.name,
        dosage: m.dosage,
        mealTiming: m.mealTiming || 'After Food',
        pillShape: m.pillShape || 'round',
        pillColorHex: m.pillColorHex || '#60A5FA',
        pillColorName: m.pillColorName || 'Sky Blue',
        imageUrl: m.imageUrl || '',
        stockCount: Number(m.stockCount || 0),
        refillThreshold: Number(m.refillThreshold || 5),
        slot,
        status,
        logId: log ? log.id : '',
        pastGrace: status === 'pending' && isPastGrace(slot)
      });
    });
  });
  rows.sort((a, b) => SLOT_ORDER.indexOf(a.slot) - SLOT_ORDER.indexOf(b.slot));
  return rows;
}

function getTodayRoutine(memberId) {
  const today = todayYMD();
  return state.dailyRoutines.find((r) => r.memberId === memberId && r.date === today) || {
    memberId, date: today, waterGlasses: 0, walkMinutes: 0, meals: {}, sleepQuality: '', mood: ''
  };
}

function computeWalkStreak(memberId) {
  const active = new Set(
    state.dailyRoutines
      .filter((r) => r.memberId === memberId && Number(r.walkMinutes || 0) > 0)
      .map((r) => r.date)
  );
  let streak = 0;
  const cursor = new Date();
  if (!active.has(todayYMD())) cursor.setDate(cursor.getDate() - 1);
  for (let i = 0; i < 30; i++) {
    const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`;
    if (active.has(key)) { streak++; cursor.setDate(cursor.getDate() - 1); }
    else break;
  }
  return streak;
}

/* ==========================================================================
   REAL-TIME FIRESTORE SUBSCRIPTIONS
   ========================================================================== */
function unsubscribeAll() {
  while (state.unsubscribers.length > 0) {
    try { state.unsubscribers.pop()(); } catch { /* ignore */ }
  }
}

function startFamilySubscriptions(familyId) {
  unsubscribeAll();
  setGlobalError('');
  const syncLabel = document.getElementById('topbar-sync-label');
  if (syncLabel) syncLabel.textContent = 'Syncing...';

  const onErr = (err) => {
    setGlobalError((err && err.code === 'permission-denied')
      ? 'Permission denied for this family workspace.'
      : `Sync error: ${(err && err.message) || 'Check connection.'}`);
    if (syncLabel) syncLabel.textContent = 'Sync issue';
  };

  state.unsubscribers.push(
    subscribeMembers(familyId, (rows) => {
      state.members = rows;
      if (state.activeMemberId !== 'ALL' && !rows.some((m) => m.id === state.activeMemberId)) state.activeMemberId = 'ALL';
      if (!state.seniorMemberId || !rows.some((m) => m.id === state.seniorMemberId)) state.seniorMemberId = rows[0] ? rows[0].id : '';
      populateMemberSelects();
      renderAll();
    }, onErr),
    subscribeMedicines(familyId, (rows) => { state.medicines = rows; renderAll(); }, onErr),
    subscribeDoseLogs(familyId, (rows) => { state.doseLogs = rows; renderAll(); }, onErr),
    subscribeVitals(familyId, (rows) => { state.vitals = rows; renderAll(); }, onErr),
    subscribeLabReports(familyId, (rows) => { state.labReports = rows; renderAll(); }, onErr),
    subscribeAppointments(familyId, (rows) => { state.appointments = rows; renderAll(); }, onErr),
    subscribeDailyRoutines(familyId, (rows) => { state.dailyRoutines = rows; renderAll(); }, onErr),
    subscribeSettings(familyId, (s) => {
      state.settings = s || {};
      document.getElementById('topbar-family-name').textContent =
        state.settings.familyName || (state.family && state.family.familyName) || 'Family Health Hub';
      if (syncLabel) syncLabel.textContent = 'Live sync';
      renderSettingsView();
      fetchWeather();
    }, onErr)
  );
}

/* ==========================================================================
   CHARTS (PURE SVG)
   ========================================================================== */
function buildLineChartSvg(points, { color, unit, secondaryPoints, secondaryColor }) {
  if (!points || points.length === 0) {
    return `<div class="empty-state" style="width:100%;">No readings logged yet for this chart.</div>`;
  }
  const w = 460; const h = 185; const pL = 40; const pR = 16; const pT = 16; const pB = 28;
  const plotW = w - pL - pR; const plotH = h - pT - pB;
  const all = points.map((p) => p.y).concat((secondaryPoints || []).map((p) => p.y));
  const minV = Math.floor(Math.min(...all) * 0.9);
  const maxV = Math.ceil(Math.max(...all) * 1.1) || minV + 10;
  const span = Math.max(1, maxV - minV);
  const xAt = (i, len) => len <= 1 ? pL + plotW / 2 : pL + (i / (len - 1)) * plotW;
  const yAt = (v) => pT + plotH - ((v - minV) / span) * plotH;
  const path = (arr) => arr.map((p, i) => `${i === 0 ? 'M' : 'L'}${xAt(i, arr.length).toFixed(1)},${yAt(p.y).toFixed(1)}`).join(' ');
  const dots = (arr, fill) => arr.map((p, i) =>
    `<circle cx="${xAt(i, arr.length).toFixed(1)}" cy="${yAt(p.y).toFixed(1)}" r="4" fill="${fill}" stroke="#FFFFFF" stroke-width="1.5"><title>${escapeHtml(p.label)}: ${p.y} ${escapeHtml(unit)}</title></circle>`
  ).join('');
  const grid = [0, 0.5, 1].map((t) => {
    const val = Math.round(minV + span * t); const y = yAt(val).toFixed(1);
    return `<line x1="${pL}" y1="${y}" x2="${w - pR}" y2="${y}" stroke="#E5E5EA" stroke-dasharray="3 3"/><text x="${pL - 8}" y="${Number(y) + 4}" text-anchor="end" font-size="10" fill="#6E6E73">${val}</text>`;
  }).join('');
  return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Trend chart">${grid}
    ${secondaryPoints && secondaryPoints.length ? `<path d="${path(secondaryPoints)}" fill="none" stroke="${secondaryColor}" stroke-width="2.2"/>` : ''}
    <path d="${path(points)}" fill="none" stroke="${color}" stroke-width="2.5"/>
    ${secondaryPoints && secondaryPoints.length ? dots(secondaryPoints, secondaryColor) : ''}
    ${dots(points, color)}
    <text x="${pL}" y="${h - 8}" font-size="10" fill="#6E6E73">${escapeHtml(points[0].label)}</text>
    <text x="${w - pR}" y="${h - 8}" text-anchor="end" font-size="10" fill="#6E6E73">${escapeHtml(points[points.length - 1].label)}</text></svg>`;
}

function renderTargetBadge(flag) {
  if (flag === 'WITHIN_TARGET') return `<span class="badge badge-ok">Within Set Target</span>`;
  if (flag === 'ABOVE_TARGET') return `<span class="badge badge-danger">Above Set Target</span>`;
  return `<span class="badge">No Target Set</span>`;
}

/* ==========================================================================
   VIEW SWITCHING & RENDERERS
   ========================================================================== */
function switchAuthTab(tab) {
  const titles = { signin: 'Sign In', signup: 'Create Account', reset: 'Reset Password' };
  document.getElementById('auth-heading').textContent = titles[tab] || 'Sign In';
  document.querySelectorAll('.auth-tab').forEach((b) => {
    const active = b.getAttribute('data-auth-tab') === tab;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  });
  document.getElementById('signin-form').hidden = tab !== 'signin';
  document.getElementById('signup-form').hidden = tab !== 'signup';
  document.getElementById('reset-form').hidden = tab !== 'reset';
  setAuthMessage('', '');
}

function getCurrentRole() {
  return String((state.profile && state.profile.role) || 'owner').toLowerCase();
}

function getRoleDisplayLabel(role) {
  const map = { owner: 'Admin', admin: 'Admin', co_caregiver: 'Co-Caregiver', parent: 'Parent', attendant: 'Attendant' };
  return map[String(role || 'owner').toLowerCase()] || 'Member';
}

function applyRoleUI() {
  const role = getCurrentRole();
  const isAttendant = role === 'attendant';
  const isOwner = role === 'owner' || role === 'admin';

  document.querySelectorAll('.nav-btn, .mb-btn').forEach((btn) => {
    const v = btn.getAttribute('data-view');
    if (isAttendant) {
      btn.hidden = !['schedule', 'vitals'].includes(v);
    } else if (v === 'settings') {
      btn.hidden = !isOwner;
    } else {
      btn.hidden = false;
    }
  });

  const senBtn = document.getElementById('open-senior-btn');
  if (senBtn) senBtn.hidden = !isOwner;

  if (isAttendant && !['schedule', 'vitals'].includes(state.activeView)) {
    state.activeView = 'schedule';
  } else if (!isOwner && state.activeView === 'settings') {
    state.activeView = 'overview';
  }
}

function showMode() {
  if (!state.user) {
    document.getElementById('auth-screen').hidden = false;
    document.getElementById('app-shell').hidden = true;
    document.getElementById('senior-mode-view').hidden = true;
    return;
  }
  const role = getCurrentRole();
  if (role === 'parent') state.seniorMode = true;

  document.getElementById('auth-screen').hidden = true;
  if (state.seniorMode) {
    document.getElementById('app-shell').hidden = true;
    document.getElementById('senior-mode-view').hidden = false;
    const backBtn = document.getElementById('senior-back-btn');
    if (backBtn) backBtn.hidden = role === 'parent';
    renderSeniorMode();
  } else {
    document.getElementById('senior-mode-view').hidden = true;
    document.getElementById('app-shell').hidden = false;
    const userLabel = (state.profile && state.profile.name) || state.user.email || 'Owner';
    document.getElementById('user-display-pill').textContent = `${userLabel} · ${getRoleDisplayLabel(role)}`;
    applyRoleUI();
    switchView(state.activeView);
    renderAll();
  }
}

function switchView(name) {
  const allowed = ['overview', 'schedule', 'medicines', 'vitals', 'reports', 'visits', 'emergency', 'settings'];
  const target = allowed.includes(name) ? name : 'overview';
  state.activeView = target;
  document.querySelectorAll('.view-section').forEach((s) => s.classList.toggle('active', s.id === `view-${target}`));
  document.querySelectorAll('.nav-btn, .mb-btn').forEach((b) => b.classList.toggle('active', b.getAttribute('data-view') === target));
  if (target === 'visits') renderWhoAdvisories();
  if (target === 'vitals') renderVitalsView();
}

function populateMemberSelects() {
  const ids = ['med-member', 'vit-member', 'rep-member', 'vis-member', 'tp-member'];
  ids.forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    const prev = el.value;
    const allOpt = id === 'tp-member' ? `<option value="ALL">All Members</option>` : '';
    el.innerHTML = allOpt + (state.members.length
      ? state.members.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)} (${escapeHtml(m.relation)})</option>`).join('')
      : `<option value="">Add a member first</option>`);
    if (prev && (prev === 'ALL' || state.members.some((m) => m.id === prev))) el.value = prev;
    else if (state.activeMemberId !== 'ALL') el.value = state.activeMemberId;
  });
}

function renderAll() {
  if (state.seniorMode) { renderSeniorMode(); return; }
  renderMemberFilterBar();
  renderOverview();
  renderScheduleView();
  renderMedicinesView();
  renderVitalsView();
  renderReportsView();
  renderVisitsView();
  renderEmergencyView();
  renderMembersGrid();
}

function renderMemberFilterBar() {
  const bar = document.getElementById('member-filter-bar');
  if (!bar) return;
  let html = `<button type="button" class="member-pill ${state.activeMemberId === 'ALL' ? 'active' : ''}" data-filter-member="ALL">All Parents</button>`;
  state.members.forEach((m) => {
    html += `<button type="button" class="member-pill ${state.activeMemberId === m.id ? 'active' : ''}" data-filter-member="${escapeHtml(m.id)}">${escapeHtml(m.relation)}</button>`;
  });
  bar.innerHTML = html;
}

function renderOverview() {
  const today = todayYMD();
  const checklist = buildTodayChecklist();
  const meds = filterByMember(state.medicines);
  const taken = checklist.filter((c) => c.status === 'taken').length;
  const lowStock = meds.filter((m) => Number(m.stockCount) <= Number(m.refillThreshold));
  const upcoming = filterByMember(state.appointments).filter((a) => a.status === 'UPCOMING' && a.date >= today);

  document.getElementById('kpi-taken-ratio').textContent = `${taken}/${checklist.length}`;
  document.getElementById('kpi-refills').textContent = String(lowStock.length);
  document.getElementById('kpi-visits').textContent = String(upcoming.length);

  const navBadge = document.getElementById('nav-refill-badge');
  if (navBadge) { navBadge.textContent = String(lowStock.length); navBadge.hidden = lowStock.length === 0; }

  // Morning Pulse Banner
  const pulse = document.getElementById('morning-pulse-banner');
  const activeMembers = filterByMember(state.members);
  if (pulse && activeMembers.length > 0) {
    const silent = activeMembers.filter((m) => {
      const checked = m.lastCheckInAt && String(m.lastCheckInAt).slice(0, 10) === today;
      const tookMorning = state.doseLogs.some((l) => l.memberId === m.id && l.date === today && l.status === 'taken' && (l.slot || 'morning') === 'morning');
      return !checked && !tookMorning;
    });
    pulse.hidden = false;
    if (silent.length > 0) {
      pulse.className = 'alert-banner';
      pulse.innerHTML = `<span><strong>Morning check-in pending:</strong> ${escapeHtml(silent.map((m) => m.relation).join(', '))}</span>`;
    } else {
      pulse.className = 'alert-banner pulse-calm';
      pulse.innerHTML = `<span><strong>Morning Pulse All Good</strong> &mdash; check-in or morning dose logged today.</span>`;
    }
  } else if (pulse) { pulse.hidden = true; }

  // Refill Banner
  const refillBanner = document.getElementById('overview-refill-banner');
  if (refillBanner) {
    if (lowStock.length > 0) {
      refillBanner.hidden = false;
      refillBanner.innerHTML = `<span><strong>${lowStock.length} refill reminder${lowStock.length === 1 ? '' : 's'}:</strong> ${escapeHtml(lowStock.slice(0, 2).map((m) => `${m.name} (${m.stockCount})`).join(', '))}</span>
        <button type="button" class="btn btn-emerald btn-sm" id="dash-wa-btn">WhatsApp Order</button>`;
      document.getElementById('dash-wa-btn').addEventListener('click', openWhatsAppRefill);
    } else { refillBanner.hidden = true; }
  }

  // Featured Medicine Carousel
  if (meds.length > 0) {
    if (state.featuredIndex >= meds.length) state.featuredIndex = 0;
    const m = meds[state.featuredIndex];
    document.getElementById('featured-med-visual').innerHTML = renderPillImg(m);
    document.getElementById('featured-eyebrow').textContent = `${getMemberShort(m.memberId).toUpperCase()} • ${(m.mealTiming || 'After Food').toUpperCase()}`;
    document.getElementById('featured-counter').textContent = `${String(state.featuredIndex + 1).padStart(2, '0')} / ${String(meds.length).padStart(2, '0')}`;
    document.getElementById('featured-title').textContent = m.name;
    document.getElementById('featured-desc').textContent = `${m.dosage} • ${m.pillColorName || 'Blue'} ${m.pillShape || 'round'}`;
    document.getElementById('featured-stock-note').textContent = `${m.stockCount} ${m.stockUnit || 'Tablets'} left`;
  } else {
    document.getElementById('featured-med-visual').innerHTML = `<img src="${getPillSvgDataUri('capsule', '#0F766E', 'Teal')}" alt="pill">`;
    document.getElementById('featured-counter').textContent = '00 / 00';
    document.getElementById('featured-title').textContent = 'No medicines added yet';
    document.getElementById('featured-desc').textContent = 'Add members and prescriptions to preview visual pills.';
    document.getElementById('featured-stock-note').textContent = '';
  }

  // Next Doses
  const pending = checklist.filter((c) => c.status === 'pending').slice(0, 4);
  document.getElementById('overview-schedule-list').innerHTML = pending.length
    ? pending.map((c) => `<div class="list-row">
        <div class="list-row-main"><strong>${escapeHtml(c.name)}</strong><div class="meta-line">${escapeHtml(c.memberLabel)} &middot; ${SLOT_LABELS[c.slot]} &middot; ${escapeHtml(c.mealTiming)}</div></div>
        <button type="button" class="btn btn-emerald btn-sm" data-take="${escapeHtml(c.medicineId)}" data-member="${escapeHtml(c.memberId)}" data-slot="${c.slot}">Taken</button>
      </div>`).join('')
    : `<div class="empty-state">All scheduled doses are logged today.</div>`;

  // Latest Vitals
  const vitals = filterByMember(state.vitals).slice(0, 4);
  document.getElementById('overview-vitals-list').innerHTML = vitals.length
    ? vitals.map((v) => `<div class="list-row">
        <div class="list-row-main"><strong>${escapeHtml(v.type)}: ${escapeHtml(v.value)} ${escapeHtml(v.unit || '')}</strong><div class="meta-line">${escapeHtml(getMemberShort(v.memberId))} &middot; ${escapeHtml(formatTs(v.recordedAt))}</div></div>
        ${renderTargetBadge(v.customFlag)}
      </div>`).join('')
    : `<div class="empty-state">No vitals logged yet.</div>`;

  // Daily Routine Cards
  const rGrid = document.getElementById('dashboard-routine-grid');
  if (rGrid) {
    rGrid.innerHTML = activeMembers.length
      ? activeMembers.map((m, idx) => {
          const r = getTodayRoutine(m.id);
          const streak = computeWalkStreak(m.id);
          const mealsDone = ['breakfast', 'lunch', 'tea', 'dinner'].filter((k) => r.meals && r.meals[k]).length;
          return `<div class="routine-card">
            <div class="routine-head">
              <div style="display:flex; align-items:center; gap:9px;">
                <div class="routine-avatar ${idx % 2 === 1 ? 'alt' : ''}">${escapeHtml(getInitials(m.name))}</div>
                <div><strong style="font-size:13.5px;">${escapeHtml(m.relation)} &middot; ${escapeHtml(m.name)}</strong><div class="meta-line">Today&rsquo;s routine</div></div>
              </div>
              <span class="badge ${streak > 0 ? 'badge-indigo' : ''}">${streak} day${streak === 1 ? '' : 's'} streak</span>
            </div>
            <div class="routine-metrics">
              <div class="routine-stat">Water<strong>${Number(r.waterGlasses || 0)} / 8 glasses</strong><div class="routine-mini-bar"><span style="width:${Math.min(100, Math.round((Number(r.waterGlasses || 0) / 8) * 100))}%;"></span></div></div>
              <div class="routine-stat">Walk<strong>${Number(r.walkMinutes || 0)} mins</strong><div class="routine-mini-bar"><span style="width:${Math.min(100, Math.round((Number(r.walkMinutes || 0) / 30) * 100))}%; background:#1C1C1E;"></span></div></div>
              <div class="routine-stat">Meals<strong>${mealsDone} / 4 logged</strong><div class="routine-mini-bar"><span style="width:${Math.min(100, Math.round((mealsDone / 4) * 100))}%; background:#059669;"></span></div></div>
              <div class="routine-stat">Sleep &amp; Mood<strong>${escapeHtml(r.sleepQuality || '—')} &middot; ${escapeHtml(r.mood || '—')}</strong></div>
            </div>
          </div>`;
        }).join('')
      : `<div class="empty-state">Add a family member to start tracking daily routines.</div>`;
  }
  renderWeatherUI();
}

function renderScheduleView() {
  document.getElementById('schedule-date-badge').textContent = todayYMD();
  const all = buildTodayChecklist();
  const taken = all.filter((c) => c.status === 'taken').length;
  const pct = all.length ? Math.round((taken / all.length) * 100) : 0;
  document.getElementById('schedule-progress-label').textContent = `${taken} of ${all.length} doses logged`;
  document.getElementById('schedule-progress-pct').textContent = `${pct}%`;
  document.getElementById('schedule-progress-bar').style.width = `${pct}%`;

  const overdue = all.filter((c) => c.pastGrace);
  const odBanner = document.getElementById('schedule-overdue-banner');
  if (odBanner) {
    if (overdue.length > 0) {
      const phone = String(state.settings.emergPhone || '').replace(/[^0-9]/g, '');
      const msg = encodeURIComponent(`Gentle CareBridge reminder: ${overdue.length} dose(s) still pending — ${overdue.slice(0, 3).map((i) => i.name).join(', ')}.`);
      odBanner.hidden = false;
      odBanner.innerHTML = `<span><strong>${overdue.length} dose(s) past grace time</strong></span>
        <a href="https://wa.me/${phone}?text=${msg}" target="_blank" rel="noopener noreferrer" class="btn btn-emerald btn-sm">WhatsApp Reminder</a>`;
    } else { odBanner.hidden = true; }
  }

  const slots = state.slotFilter === 'ALL' ? SLOT_ORDER : [state.slotFilter];
  const html = slots.map((slot) => {
    const items = all.filter((c) => c.slot === slot);
    if (!items.length) return '';
    return `<div class="card">
      <div class="card-head"><h3>${SLOT_LABELS[slot]}</h3><span class="badge">${items.filter((x) => x.status === 'taken').length}/${items.length} taken</span></div>
      <div class="list-stack">${items.map((item) => `
        <div class="list-row">
          <div style="display:flex; align-items:center; gap:12px; flex:1; min-width:220px;">
            <div class="pill-thumb">${renderPillImg(item)}</div>
            <div class="list-row-main">
              <strong>${escapeHtml(item.name)}</strong>
              <div class="meta-line">${escapeHtml(item.memberLabel)} &middot; ${escapeHtml(item.dosage)} &middot; ${escapeHtml(item.mealTiming)} &middot; ${escapeHtml(item.pillColorName)} ${escapeHtml(item.pillShape)}</div>
            </div>
          </div>
          <div class="row-actions">
            ${item.status === 'taken' ? `<span class="badge badge-ok">Taken</span><button type="button" class="btn btn-outline btn-sm" data-undo-log="${escapeHtml(item.logId)}" data-med="${escapeHtml(item.medicineId)}" data-was-taken="true">Undo</button>` : ''}
            ${item.status === 'missed' ? `<span class="badge badge-danger">Missed</span><button type="button" class="btn btn-outline btn-sm" data-undo-log="${escapeHtml(item.logId)}" data-med="${escapeHtml(item.medicineId)}" data-was-taken="false">Undo</button>` : ''}
            ${item.status !== 'taken' ? `<button type="button" class="btn btn-emerald btn-sm" data-take="${escapeHtml(item.medicineId)}" data-member="${escapeHtml(item.memberId)}" data-slot="${slot}">Mark Taken</button>` : ''}
            ${item.status === 'pending' ? `<button type="button" class="btn btn-outline btn-sm" data-missed="${escapeHtml(item.medicineId)}" data-member="${escapeHtml(item.memberId)}" data-slot="${slot}">Missed</button>` : ''}
          </div>
        </div>`).join('')}</div>
    </div>`;
  }).join('');
  document.getElementById('schedule-groups').innerHTML = html || `<div class="card"><div class="empty-state">No medicines scheduled for this filter.</div></div>`;
}

function renderMedicinesView() {
  const q = (document.getElementById('med-search-input').value || '').trim().toLowerCase();
  const f = document.getElementById('med-refill-filter').value || 'ALL';
  let meds = filterByMember(state.medicines);
  if (q) meds = meds.filter((m) => `${m.name} ${m.purposeTag || ''} ${m.genericComposition || ''}`.toLowerCase().includes(q));
  if (f === 'LOW') meds = meds.filter((m) => Number(m.stockCount) <= Number(m.refillThreshold));
  if (f === 'OK') meds = meds.filter((m) => Number(m.stockCount) > Number(m.refillThreshold));

  const grid = document.getElementById('medicines-grid');
  grid.innerHTML = meds.length
    ? meds.map((m) => {
        const isOut = Number(m.stockCount) <= 0;
        const isLow = !isOut && Number(m.stockCount) <= Number(m.refillThreshold);
        const badge = isOut ? `<span class="badge badge-danger">Out of Stock</span>` : isLow ? `<span class="badge badge-warn">Refill Soon</span>` : `<span class="badge badge-ok">In Stock</span>`;
        return `<div class="card" style="display:flex; flex-direction:column; gap:10px;">
          <div style="display:flex; align-items:center; gap:12px;">
            <div class="pill-thumb">${renderPillImg(m)}</div>
            <div style="flex:1; min-width:0;"><strong>${escapeHtml(m.name)}</strong><div class="meta-line">${escapeHtml(getMemberShort(m.memberId))} &middot; ${escapeHtml(m.dosage)}</div></div>
            ${badge}
          </div>
          <div class="meta-line">${escapeHtml(getMedSlots(m).map((s) => SLOT_LABELS[s] || s).join(', '))} &middot; ${escapeHtml(m.mealTiming || 'After Food')}</div>
          <div class="meta-line">Stock: <strong>${Number(m.stockCount)} ${escapeHtml(m.stockUnit || 'Tablets')}</strong> (alert &le; ${Number(m.refillThreshold)})</div>
          <div class="row-actions" style="margin-top:auto;">
            <button type="button" class="btn btn-outline btn-sm" data-edit-med="${escapeHtml(m.id)}">Edit</button>
            <button type="button" class="btn btn-emerald btn-sm" data-open-stock="${escapeHtml(m.id)}">Restock</button>
            <button type="button" class="btn btn-danger-outline btn-sm" data-del-med="${escapeHtml(m.id)}">Delete</button>
          </div>
        </div>`;
      }).join('')
    : `<div class="card" style="grid-column:1 / -1;"><div class="empty-state">No medicines match this filter.</div></div>`;
}

function renderVitalsView() {
  const cutoff = Date.now() - state.vitalsRangeDays * 86400000;
  const vitals = filterByMember(state.vitals).filter((v) => {
    const d = v.recordedAt && typeof v.recordedAt.toDate === 'function' ? v.recordedAt.toDate().getTime() : Date.now();
    return d >= cutoff;
  });

  const bpRaw = vitals.filter((v) => v.type === 'BP').slice(0, 20).reverse();
  const sysPts = []; const diaPts = [];
  bpRaw.forEach((v) => {
    const [s, d] = String(v.value || '').split('/').map(Number);
    const lbl = formatTs(v.recordedAt).split(',')[0];
    if (s > 0) sysPts.push({ label: lbl, y: s });
    if (d > 0) diaPts.push({ label: lbl, y: d });
  });
  document.getElementById('bp-chart-box').innerHTML = buildLineChartSvg(sysPts, { color: '#1C1C1E', secondaryPoints: diaPts, secondaryColor: '#0F766E', unit: 'mmHg' });

  const sugPts = vitals.filter((v) => v.type === 'Sugar').slice(0, 20).reverse()
    .map((v) => ({ label: formatTs(v.recordedAt).split(',')[0], y: Number(String(v.value).replace(/[^\d.]/g, '')) }))
    .filter((p) => p.y > 0);
  document.getElementById('sugar-chart-box').innerHTML = buildLineChartSvg(sugPts, { color: '#059669', unit: 'mg/dL' });

  const tbody = document.getElementById('vitals-table-body');
  tbody.innerHTML = vitals.length
    ? vitals.map((v) => `<tr>
        <td>${escapeHtml(getMemberLabel(v.memberId))}</td>
        <td><span class="badge">${escapeHtml(v.type)}</span></td>
        <td><strong>${escapeHtml(v.value)}</strong> ${escapeHtml(v.unit || '')}</td>
        <td>${renderTargetBadge(v.customFlag)}</td>
        <td>${escapeHtml(formatTs(v.recordedAt))}</td>
        <td><button type="button" class="btn btn-danger-outline btn-sm" data-del-vital="${escapeHtml(v.id)}">Delete</button></td>
      </tr>`).join('')
    : `<tr><td colspan="6" style="text-align:center; color:#6E6E73;">No vitals recorded in this range.</td></tr>`;
}

function renderReportsView() {
  const q = (document.getElementById('report-search-input').value || '').trim().toLowerCase();
  const cat = document.getElementById('report-category-filter').value || 'ALL';
  let reps = filterByMember(state.labReports);
  if (cat !== 'ALL') reps = reps.filter((r) => (r.category || 'Blood Test') === cat);
  if (q) reps = reps.filter((r) => `${r.title} ${r.labName || ''} ${r.notes || ''}`.toLowerCase().includes(q));

  document.getElementById('reports-grid').innerHTML = reps.length
    ? reps.map((r) => {
        const url = safeUrl(r.fileUrl);
        return `<div class="card" style="display:flex; flex-direction:column; gap:8px;">
          <div class="card-head" style="margin-bottom:0;"><strong>${escapeHtml(r.title)}</strong><span class="badge">${escapeHtml(r.reportDate || '')}</span></div>
          <div class="meta-line">${escapeHtml(getMemberShort(r.memberId))} &middot; ${escapeHtml(r.category || 'Report')} ${r.labName ? '· ' + escapeHtml(r.labName) : ''}</div>
          ${r.notes ? `<p class="meta-line" style="margin:0;">${escapeHtml(r.notes)}</p>` : ''}
          <div class="row-actions" style="margin-top:auto;">
            ${url ? `<a class="btn btn-outline btn-sm" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Open File</a>` : ''}
            <button type="button" class="btn btn-danger-outline btn-sm" data-del-report="${escapeHtml(r.id)}">Delete</button>
          </div>
        </div>`;
      }).join('')
    : `<div class="card" style="grid-column:1 / -1;"><div class="empty-state">No lab reports found.</div></div>`;
}

function renderVisitsView() {
  const list = filterByMember(state.appointments);
  document.getElementById('visits-grid').innerHTML = list.length
    ? list.map((a) => `<div class="card" style="display:flex; flex-direction:column; gap:8px;">
        <div class="card-head" style="margin-bottom:0;"><strong>${escapeHtml(a.doctorName)}</strong><span class="badge ${a.status === 'UPCOMING' ? 'badge-indigo' : ''}">${escapeHtml(a.status)}</span></div>
        <div class="meta-line">${escapeHtml(getMemberShort(a.memberId))} &middot; ${escapeHtml(a.date)} ${escapeHtml(a.time || '')} ${a.clinic ? '· ' + escapeHtml(a.clinic) : ''}</div>
        ${a.purpose ? `<p class="meta-line" style="margin:0;"><strong>Purpose:</strong> ${escapeHtml(a.purpose)}</p>` : ''}
        ${a.questions ? `<p class="meta-line" style="margin:0; white-space:pre-line;"><strong>Questions:</strong> ${escapeHtml(a.questions)}</p>` : ''}
        <div class="row-actions" style="margin-top:auto;">
          <button type="button" class="btn btn-outline btn-sm" data-edit-visit="${escapeHtml(a.id)}">Edit</button>
          <button type="button" class="btn btn-danger-outline btn-sm" data-del-visit="${escapeHtml(a.id)}">Delete</button>
        </div>
      </div>`).join('')
    : `<div class="card" style="grid-column:1 / -1;"><div class="empty-state">No doctor visits scheduled yet.</div></div>`;
  renderWhoAdvisories();
}

function renderEmergencyView() {
  const members = filterByMember(state.members);
  document.getElementById('emergency-cards-grid').innerHTML = members.length
    ? members.map((m) => `<div class="card" style="display:flex; flex-direction:column; gap:8px; background:var(--bg-soft-teal); border-color:var(--border-soft-teal);">
        <div class="card-head" style="margin-bottom:0;"><strong>${escapeHtml(m.name)}</strong><span class="badge badge-indigo">${escapeHtml(m.bloodGroup || 'BG —')}</span></div>
        <div class="meta-line">${escapeHtml(m.relation)} &middot; Age ${m.age || '—'}</div>
        <div class="meta-line"><strong>Allergies:</strong> ${escapeHtml(m.allergies || 'None noted')}</div>
        <div class="meta-line"><strong>Doctor:</strong> ${escapeHtml(m.doctorName || '—')} ${m.doctorPhone ? '(' + escapeHtml(m.doctorPhone) + ')' : ''}</div>
        <div class="meta-line"><strong>Hospital:</strong> ${escapeHtml(m.hospitalName || '—')}</div>
        <div class="meta-line"><strong>Targets:</strong> BP &le; ${m.bpSysMax || '--'}/${m.bpDiaMax || '--'} &middot; Sugar &le; ${m.postMealSugarMax || m.fastingSugarMax || '--'}</div>
      </div>`).join('')
    : `<div class="card" style="grid-column:1 / -1;"><div class="empty-state">Add member profiles to generate Emergency Health Cards.</div></div>`;
}

function renderMembersGrid() {
  const grid = document.getElementById('members-grid');
  if (!grid) return;
  grid.innerHTML = state.members.length
    ? state.members.map((m) => `<div class="card" style="display:flex; flex-direction:column; gap:8px; background:#FFFFFF;">
        <div class="card-head" style="margin-bottom:0;"><strong>${escapeHtml(m.name)}</strong><span class="badge badge-indigo">${escapeHtml(m.relation)}</span></div>
        <div class="meta-line">Age ${m.age || '—'} &middot; BG ${escapeHtml(m.bloodGroup || '—')}</div>
        <div class="meta-line">Targets: BP &le; ${m.bpSysMax || '--'}/${m.bpDiaMax || '--'} &middot; Fasting &le; ${m.fastingSugarMax || '--'}</div>
        <div class="row-actions" style="margin-top:auto;">
          <button type="button" class="btn btn-outline btn-sm" data-edit-member="${escapeHtml(m.id)}">Edit</button>
          <button type="button" class="btn btn-danger-outline btn-sm" data-del-member="${escapeHtml(m.id)}">Remove</button>
        </div>
      </div>`).join('')
    : `<div class="empty-state" style="grid-column:1 / -1;">No member profiles added yet.</div>`;
}

function renderSettingsView() {
  const s = state.settings || {};
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v !== undefined ? v : ''; };
  setVal('set-family-name', s.familyName || (state.family && state.family.familyName) || '');
  setVal('set-emerg-name', s.emergName || '');
  setVal('set-emerg-phone', s.emergPhone || '');
  setVal('set-pharmacy-name', s.pharmacyName || '');
  setVal('set-pharmacy-wa', s.pharmacyWa || '');
  setVal('set-parents-city', s.parentsCity || '');
  setVal('set-caregiver-tz', s.caregiverTz || 'Asia/Kolkata');
  setVal('set-grace-mins', s.graceMins || 90);
  setVal('set-pulse-hour', s.pulseHour || 10);
  const fid = document.getElementById('settings-family-id');
  if (fid) fid.textContent = state.familyId || '--';
  const jCode = document.getElementById('settings-join-code');
  if (jCode) jCode.textContent = (state.family && state.family.joinCode) || state.familyId || '--';
}

/* ==========================================================================
   SENIOR PARENT MODE RENDERER
   ========================================================================== */
function renderSeniorMode() {
  const m = getMemberById(state.seniorMemberId) || state.members[0];
  const hr = new Date().getHours();
  document.getElementById('senior-greeting').textContent = hr < 12 ? 'Good Morning' : hr < 17 ? 'Good Afternoon' : 'Good Evening';
  document.getElementById('senior-heading').textContent = m ? `${m.relation}'s Daily Care` : 'Daily Medicines';
  document.getElementById('senior-member-tabs').innerHTML = state.members.length > 1
    ? state.members.map((x) => `<button type="button" class="btn btn-sm ${m && x.id === m.id ? 'btn-primary' : 'btn-outline'}" data-sen-member="${escapeHtml(x.id)}">${escapeHtml(x.relation)}</button>`).join('')
    : '';
  document.getElementById('senior-last-checkin').textContent = m && m.lastCheckInAt
    ? `Last confirmed: ${formatRelative(m.lastCheckInAt)}`
    : 'Tap to let your family know you are doing well.';

  document.getElementById('sen-call-admin').href = 'tel:' + (state.settings.emergPhone || '');
  document.getElementById('sen-call-doctor').href = 'tel:' + ((m && m.doctorPhone) || '');

  // Routine widget (modern 2x2 responsive bento grid, zero emojis)
  const rBox = document.getElementById('senior-routine-container');
  if (m && rBox) {
    const r = getTodayRoutine(m.id);
    const water = Number(r.waterGlasses || 0);
    const walk = Number(r.walkMinutes || 0);
    const streak = computeWalkStreak(m.id);
    const meals = r.meals || {};
    const mealsDone = ['breakfast', 'lunch', 'tea', 'dinner'].filter((k) => meals[k]).length;
    const dropSvg = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>';
    const waterPct = Math.min(100, Math.round((water / 8) * 100));
    const walkPct = Math.min(100, Math.round((walk / 30) * 100));

    rBox.innerHTML = `
      <div class="sen-routine-header">
        <h2>Daily Routine &amp; Wellness</h2>
        <span class="badge ${streak > 0 ? 'badge-teal' : ''}">${streak} day${streak === 1 ? '' : 's'} walk streak</span>
      </div>
      <div class="sen-routine-grid">
        <div class="sen-routine-tile">
          <div class="sen-tile-head"><strong>Water Intake</strong><span class="sen-tile-count">${water} / 8</span></div>
          <div class="sen-progress"><span style="width:${waterPct}%"></span></div>
          <div class="water-grid">${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `<button type="button" class="water-btn ${n <= water ? 'filled' : ''}" data-sen-water="${n}" aria-label="${n} glasses">${dropSvg}<span>${n}</span></button>`).join('')}</div>
        </div>

        <div class="sen-routine-tile">
          <div class="sen-tile-head"><strong>Walk / Yoga</strong><span class="sen-tile-count">${walk} mins</span></div>
          <div class="sen-progress"><span style="width:${walkPct}%; background:#1C1C1E;"></span></div>
          <div class="sen-seg-row">${[10, 15, 20, 30].map((min) => `<button type="button" class="sen-chip" data-sen-walk="${min}">+${min} min</button>`).join('')}</div>
        </div>

        <div class="sen-routine-tile">
          <div class="sen-tile-head"><strong>Meals Today</strong><span class="sen-tile-count">${mealsDone} / 4</span></div>
          <div class="sen-seg-row sen-grid-2">${['breakfast', 'lunch', 'tea', 'dinner'].map((k) => `<button type="button" class="sen-chip ${meals[k] ? 'active-ok' : ''}" data-sen-meal="${k}">${meals[k] ? '&#10003; ' : ''}${k === 'tea' ? 'Evening Tea' : k.charAt(0).toUpperCase() + k.slice(1)}</button>`).join('')}</div>
        </div>

        <div class="sen-routine-tile">
          <div class="sen-tile-head"><strong>How Are You Feeling?</strong><span class="sen-tile-count">${escapeHtml(r.mood || 'Not set')}</span></div>
          <div class="sen-seg-row sen-grid-3">${['Good', 'Okay', 'Tired'].map((mood) => `<button type="button" class="sen-chip ${r.mood === mood ? 'active-dark' : ''}" data-sen-mood="${mood}">${mood}</button>`).join('')}</div>
        </div>
      </div>`;
  }

  // Medicines list
  const listEl = document.getElementById('senior-medicines-list');
  const today = todayYMD();
  const meds = m ? state.medicines.filter((x) => x.memberId === m.id) : [];
  const cards = [];
  meds.forEach((med) => {
    getMedSlots(med).forEach((slot) => {
      const log = state.doseLogs.find((l) => l.date === today && l.medicineId === med.id && (l.slot || 'morning') === slot);
      const isTaken = log && log.status === 'taken';
      cards.push(`<div class="senior-med-card ${isTaken ? 'taken' : ''}">
        <div class="pill-thumb-lg">${renderPillImg(med)}</div>
        <div class="senior-med-info">
          <h3>${escapeHtml(med.name)}</h3>
          <p>${SLOT_LABELS[slot]} &middot; ${escapeHtml(med.dosage)} &middot; ${escapeHtml(med.mealTiming || 'After Food')}</p>
        </div>
        ${isTaken
          ? `<button type="button" class="btn btn-outline" style="min-height:48px;" data-undo-log="${escapeHtml(log.id)}" data-med="${escapeHtml(med.id)}" data-was-taken="true">Taken &#10003;</button>`
          : `<button type="button" class="btn btn-emerald" style="min-height:52px; padding:0 24px; font-size:15px;" data-take="${escapeHtml(med.id)}" data-member="${escapeHtml(med.memberId)}" data-slot="${slot}">Mark Taken</button>`}
      </div>`);
    });
  });
  listEl.innerHTML = cards.length
    ? cards.join('')
    : `<div class="senior-empty-card">
        <div class="sen-empty-icon" aria-hidden="true"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="8" width="18" height="8" rx="4" transform="rotate(-45 12 12)"/><line x1="8.5" y1="8.5" x2="15.5" y2="15.5"/></svg></div>
        <div>
          <strong>No medicines scheduled today</strong>
          <span>When your family admin adds medicines, they will appear here with visual pill guides.</span>
        </div>
      </div>`;
  renderWeatherUI();
}

/* ==========================================================================
   WHATSAPP, CSV, PRINT & TRAVEL PACKER
   ========================================================================== */
function openWhatsAppRefill() {
  const low = filterByMember(state.medicines).filter((m) => Number(m.stockCount) <= Number(m.refillThreshold));
  if (low.length === 0) { showToast('No low-stock medicines right now.', 'info'); return; }
  const phone = String(state.settings.pharmacyWa || '').replace(/[^0-9]/g, '');
  const lines = low.map((m) => `- ${m.name} (${m.dosage}) — currently ${m.stockCount} left`).join('\n');
  const text = encodeURIComponent(`Hello ${state.settings.pharmacyName || ''},\nPlease arrange a refill for:\n${lines}`);
  window.open(`https://wa.me/${phone}?text=${text}`, '_blank', 'noopener,noreferrer');
}

function exportVitalsCsv() {
  const rows = [['Member', 'Type', 'Value', 'Unit', 'Target Status', 'Recorded']];
  filterByMember(state.vitals).forEach((v) => {
    rows.push([getMemberLabel(v.memberId), v.type, v.value, v.unit || '', v.customFlag || '', formatTs(v.recordedAt)]);
  });
  const csv = rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = `carebridge-vitals-${todayYMD()}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function triggerPrint(html) {
  const sheet = document.getElementById('print-sheet');
  sheet.innerHTML = html;
  window.print();
}

function printEmergencyCard() {
  const m = (state.activeMemberId !== 'ALL' ? getMemberById(state.activeMemberId) : state.members[0]);
  if (!m) { showToast('Add a member profile first.', 'info'); return; }
  const meds = state.medicines.filter((x) => x.memberId === m.id);
  triggerPrint(`<h1>EMERGENCY HEALTH CARD &mdash; ${escapeHtml(m.name)}</h1>
    <p>Relation: ${escapeHtml(m.relation)} | Age: ${m.age || '--'} | Blood Group: <strong>${escapeHtml(m.bloodGroup || '--')}</strong></p>
    <p><strong>Allergies:</strong> ${escapeHtml(m.allergies || 'None noted')}</p>
    <p><strong>Doctor:</strong> ${escapeHtml(m.doctorName || '--')} (${escapeHtml(m.doctorPhone || '--')}) | Hospital: ${escapeHtml(m.hospitalName || '--')}</p>
    <p><strong>Family Contact:</strong> ${escapeHtml(state.settings.emergName || '--')} (${escapeHtml(state.settings.emergPhone || '--')})</p>
    <h2>Active Medicines</h2>
    <table class="print-table"><thead><tr><th>Medicine</th><th>Dosage</th><th>Slots</th><th>Timing</th></tr></thead>
    <tbody>${meds.map((x) => `<tr><td>${escapeHtml(x.name)}</td><td>${escapeHtml(x.dosage)}</td><td>${escapeHtml(getMedSlots(x).join(', '))}</td><td>${escapeHtml(x.mealTiming || '')}</td></tr>`).join('')}</tbody></table>`);
}

function printDoctorSummary() {
  const m = (state.activeMemberId !== 'ALL' ? getMemberById(state.activeMemberId) : state.members[0]);
  if (!m) { showToast('Add a member profile first.', 'info'); return; }
  const vitals = state.vitals.filter((v) => v.memberId === m.id).slice(0, 30);
  const meds = state.medicines.filter((x) => x.memberId === m.id);
  triggerPrint(`<h1>30-DAY DOCTOR SUMMARY &mdash; ${escapeHtml(m.name)}</h1><p>Date: ${todayYMD()} | Age: ${m.age || '--'} | BG: ${escapeHtml(m.bloodGroup || '--')}</p>
    <h2>Medicines</h2><table class="print-table"><thead><tr><th>Name</th><th>Dosage</th><th>Slots</th><th>Stock</th></tr></thead>
    <tbody>${meds.map((x) => `<tr><td>${escapeHtml(x.name)}</td><td>${escapeHtml(x.dosage)}</td><td>${escapeHtml(getMedSlots(x).join(', '))}</td><td>${x.stockCount}</td></tr>`).join('')}</tbody></table>
    <h2>Recent Vitals</h2><table class="print-table"><thead><tr><th>Date</th><th>Type</th><th>Value</th><th>Target Status</th></tr></thead>
    <tbody>${vitals.map((v) => `<tr><td>${escapeHtml(formatTs(v.recordedAt))}</td><td>${escapeHtml(v.type)}</td><td>${escapeHtml(v.value)} ${escapeHtml(v.unit || '')}</td><td>${escapeHtml(v.customFlag || '')}</td></tr>`).join('')}</tbody></table>`);
}

function renderTravelPacker() {
  const pid = document.getElementById('tp-member').value || 'ALL';
  const days = Math.max(1, Math.min(60, Number(document.getElementById('tp-days').value || 3)));
  const meds = state.medicines.filter((m) => pid === 'ALL' || m.memberId === pid);
  const out = document.getElementById('tp-output');
  out.innerHTML = meds.length
    ? `<table class="data-table"><thead><tr><th>Medicine</th><th>Slots</th><th>Pack Qty (${days}d)</th><th>Stock</th></tr></thead>
      <tbody>${meds.map((m) => {
        const need = getMedSlots(m).length * days;
        const short = need - Number(m.stockCount || 0);
        return `<tr><td><strong>${escapeHtml(m.name)}</strong><div class="meta-line">${escapeHtml(getMemberShort(m.memberId))}</div></td>
          <td>${escapeHtml(getMedSlots(m).join(', '))}</td><td><strong>${need}</strong></td>
          <td>${short > 0 ? `<span class="badge badge-danger">Short +${short}</span>` : `<span class="badge badge-ok">OK (${m.stockCount})</span>`}</td></tr>`;
      }).join('')}</tbody></table>`
    : `<div class="empty-state">No medicines to pack.</div>`;
}

/* ==========================================================================
   MODALS
   ========================================================================== */
function updateMedPreview() {
  const shape = document.getElementById('med-shape').value;
  const hex = document.getElementById('med-color-hex').value;
  const cname = document.getElementById('med-color-name').value || 'Custom';
  document.getElementById('med-visual-preview').innerHTML = `<img src="${getPillSvgDataUri(shape, hex, cname)}" alt="preview">`;
  document.getElementById('med-preview-label').textContent = `${cname} ${shape}`;
}

function openMedicineDialog(medId = '') {
  populateMemberSelects();
  document.getElementById('medicine-form').reset();
  document.getElementById('med-id').value = medId;
  document.getElementById('medicine-dialog-title').textContent = medId ? 'Edit Medicine' : 'Add Medicine';
  if (medId) {
    const m = state.medicines.find((x) => x.id === medId);
    if (m) {
      document.getElementById('med-member').value = m.memberId;
      document.getElementById('med-name').value = m.name;
      document.getElementById('med-dosage').value = m.dosage;
      document.getElementById('med-meal-timing').value = m.mealTiming || 'After Food';
      document.getElementById('med-shape').value = m.pillShape || 'round';
      document.getElementById('med-color-hex').value = m.pillColorHex || '#60A5FA';
      document.getElementById('med-color-name').value = m.pillColorName || 'Sky Blue';
      document.getElementById('med-stock').value = m.stockCount;
      document.getElementById('med-threshold').value = m.refillThreshold;
      document.getElementById('med-unit').value = m.stockUnit || 'Tablets';
      document.getElementById('med-purpose').value = m.purposeTag || '';
      const slots = getMedSlots(m);
      document.querySelectorAll('input[name="med-slot"]').forEach((c) => { c.checked = slots.includes(c.value); });
    }
  }
  updateMedPreview();
  document.getElementById('medicine-dialog').showModal();
}

function openMemberDialog(memberId = '') {
  document.getElementById('member-form').reset();
  document.getElementById('mem-id').value = memberId;
  document.getElementById('member-dialog-title').textContent = memberId ? 'Edit Member Profile' : 'Add Member Profile';
  if (memberId) {
    const m = getMemberById(memberId);
    if (m) {
      document.getElementById('mem-name').value = m.name || '';
      document.getElementById('mem-relation').value = m.relation || '';
      document.getElementById('mem-age').value = m.age || '';
      document.getElementById('mem-blood').value = m.bloodGroup || '';
      document.getElementById('mem-allergies').value = m.allergies || '';
      document.getElementById('mem-doc-name').value = m.doctorName || '';
      document.getElementById('mem-doc-phone').value = m.doctorPhone || '';
      document.getElementById('mem-hospital').value = m.hospitalName || '';
      document.getElementById('mem-bp-sys').value = m.bpSysMax || '';
      document.getElementById('mem-bp-dia').value = m.bpDiaMax || '';
      document.getElementById('mem-sug-fast').value = m.fastingSugarMax || '';
      document.getElementById('mem-sug-post').value = m.postMealSugarMax || '';
      document.getElementById('mem-emerg-note').value = m.emergencyNote || '';
    }
  }
  document.getElementById('member-dialog').showModal();
}

function openVisitDialog(apptId = '') {
  populateMemberSelects();
  document.getElementById('visit-form').reset();
  document.getElementById('vis-id').value = apptId;
  document.getElementById('vis-date').value = todayYMD();
  document.getElementById('visit-dialog-title').textContent = apptId ? 'Edit Doctor Visit' : 'Schedule Doctor Visit';
  if (apptId) {
    const a = state.appointments.find((x) => x.id === apptId);
    if (a) {
      document.getElementById('vis-member').value = a.memberId;
      document.getElementById('vis-status').value = a.status || 'UPCOMING';
      document.getElementById('vis-date').value = a.date;
      document.getElementById('vis-time').value = a.time || '10:30';
      document.getElementById('vis-doctor').value = a.doctorName;
      document.getElementById('vis-specialty').value = a.specialty || '';
      document.getElementById('vis-clinic').value = a.clinic || '';
      document.getElementById('vis-purpose').value = a.purpose || '';
      document.getElementById('vis-questions').value = a.questions || '';
      document.getElementById('vis-notes').value = a.notes || '';
    }
  }
  document.getElementById('visit-dialog').showModal();
}

/* ==========================================================================
   EVENT BINDINGS
   ========================================================================== */
function bindEvents() {
  const tick = () => { const el = document.getElementById('topbar-clock'); if (el) el.textContent = formatDualClock(); };
  tick();
  setInterval(tick, 30000);

  // Auto-refresh overdue status & clock every 60s
  setInterval(() => {
    if (!state.user) return;
    if (!state.seniorMode && state.activeView === 'schedule') renderScheduleView();
    if (!state.seniorMode && state.activeView === 'overview') renderOverview();
  }, 60000);

  // Auto-refresh weather, clock & overdue state when returning to tab
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.user) {
      fetchWeather(false);
      renderAll();
    }
  });

  if (syncChannel) {
    syncChannel.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'LOGOUT') logoutUser().catch(() => {});
    });
  }

  document.querySelectorAll('.auth-tab').forEach((b) => b.addEventListener('click', () => switchAuthTab(b.getAttribute('data-auth-tab'))));

  // Color presets in Medicine modal
  const presets = document.getElementById('med-color-presets');
  presets.innerHTML = PILL_COLOR_PRESETS.map((c) => `<button type="button" class="color-swatch" style="background:${c.hex}" data-hex="${c.hex}" data-cname="${escapeHtml(c.name)}" title="${escapeHtml(c.name)}"></button>`).join('');
  presets.addEventListener('click', (e) => {
    const sw = e.target.closest('[data-hex]');
    if (!sw) return;
    document.getElementById('med-color-hex').value = sw.getAttribute('data-hex');
    document.getElementById('med-color-name').value = sw.getAttribute('data-cname');
    updateMedPreview();
  });
  ['med-shape', 'med-color-hex', 'med-color-name'].forEach((id) => document.getElementById(id).addEventListener('input', updateMedPreview));

  // Auth forms
  document.getElementById('signin-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('signin-submit'); btn.disabled = true; setAuthMessage('', '');
    try { await loginUser(document.getElementById('signin-email').value.trim(), document.getElementById('signin-password').value); }
    catch (err) { setAuthMessage('error', formatAuthError(err)); }
    finally { btn.disabled = false; }
  });
  document.getElementById('signup-mode').addEventListener('change', (e) => {
    const isJoin = e.target.value === 'join';
    document.getElementById('signup-family-group').hidden = isJoin;
    document.getElementById('signup-join-group').hidden = !isJoin;
    document.getElementById('signup-submit').textContent = isJoin ? 'Join Family Hub' : 'Create Family Account';
  });

  document.getElementById('signup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('signup-submit'); btn.disabled = true; setAuthMessage('', '');
    const mode = document.getElementById('signup-mode').value || 'create';
    try {
      const res = await signupUser(
        document.getElementById('signup-name').value.trim(),
        document.getElementById('signup-email').value.trim(),
        document.getElementById('signup-password').value,
        document.getElementById('signup-family').value.trim(),
        {
          familyMode: mode,
          joinCode: document.getElementById('signup-join-code').value.trim().toUpperCase(),
          accountRole: document.getElementById('signup-role').value
        }
      );
      showToast(mode === 'join' ? 'Joined family workspace!' : `Family created! Join Code: ${res.joinCode}`, 'success');
    } catch (err) { setAuthMessage('error', formatAuthError(err)); }
    finally { btn.disabled = false; }
  });
  document.getElementById('reset-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('reset-submit'); btn.disabled = true; setAuthMessage('', '');
    try { await sendPasswordReset(document.getElementById('reset-email').value.trim()); setAuthMessage('success', 'Reset link sent! Check your email.'); }
    catch (err) { setAuthMessage('error', formatAuthError(err)); }
    finally { btn.disabled = false; }
  });

  const doLogout = async () => {
    unsubscribeAll();
    if (syncChannel) syncChannel.postMessage({ type: 'LOGOUT' });
    await logoutUser();
  };
  document.getElementById('logout-btn').addEventListener('click', doLogout);
  const railLogoutBtn = document.getElementById('rail-logout-btn');
  if (railLogoutBtn) railLogoutBtn.addEventListener('click', doLogout);
  const seniorLogoutBtn = document.getElementById('senior-logout-btn');
  if (seniorLogoutBtn) seniorLogoutBtn.addEventListener('click', doLogout);

  // Senior Mode toggles
  document.getElementById('open-senior-btn').addEventListener('click', () => { state.seniorMode = true; showMode(); });
  document.getElementById('senior-back-btn').addEventListener('click', () => { state.seniorMode = false; showMode(); });
  document.getElementById('senior-checkin-btn').addEventListener('click', async () => {
    const m = getMemberById(state.seniorMemberId) || state.members[0];
    if (!m || !state.familyId) return;
    await checkInMember(state.familyId, m.id);
    showToast('Checked in! Family can see you are doing well.', 'success');
  });
  document.getElementById('sen-print-card-btn').addEventListener('click', printEmergencyCard);

  // Featured carousel
  document.getElementById('featured-prev-btn').addEventListener('click', () => {
    const len = filterByMember(state.medicines).length;
    if (len) { state.featuredIndex = (state.featuredIndex - 1 + len) % len; renderOverview(); }
  });
  document.getElementById('featured-next-btn').addEventListener('click', () => {
    const len = filterByMember(state.medicines).length;
    if (len) { state.featuredIndex = (state.featuredIndex + 1) % len; renderOverview(); }
  });

  // Toolbar actions
  document.getElementById('add-medicine-btn').addEventListener('click', () => openMedicineDialog(''));
  document.getElementById('add-member-btn').addEventListener('click', () => openMemberDialog(''));
  document.getElementById('add-visit-btn').addEventListener('click', () => openVisitDialog(''));
  document.getElementById('whatsapp-refill-btn').addEventListener('click', openWhatsAppRefill);
  document.getElementById('export-vitals-csv-btn').addEventListener('click', exportVitalsCsv);
  document.getElementById('print-emergency-btn').addEventListener('click', printEmergencyCard);
  document.getElementById('print-doctor-summary-btn').addEventListener('click', printDoctorSummary);
  document.getElementById('open-travel-packer-btn').addEventListener('click', () => { populateMemberSelects(); renderTravelPacker(); document.getElementById('travel-dialog').showModal(); });
  document.getElementById('tp-member').addEventListener('change', renderTravelPacker);
  document.getElementById('tp-days').addEventListener('input', renderTravelPacker);
  document.getElementById('tp-print-btn').addEventListener('click', () => triggerPrint(`<h1>TRAVEL PILL-BOX PACKING LIST</h1>${document.getElementById('tp-output').innerHTML}`));
  document.getElementById('med-search-input').addEventListener('input', renderMedicinesView);
  document.getElementById('med-refill-filter').addEventListener('change', renderMedicinesView);
  document.getElementById('report-search-input').addEventListener('input', renderReportsView);
  document.getElementById('report-category-filter').addEventListener('change', renderReportsView);
  document.getElementById('vit-type').addEventListener('change', (e) => { document.getElementById('vit-unit').value = VITAL_DEFAULT_UNITS[e.target.value] || ''; });
  document.getElementById('copy-family-id-btn').addEventListener('click', async () => {
    const code = (state.family && state.family.joinCode) || state.familyId || '';
    try { await navigator.clipboard.writeText(code); showToast(`Copied Join Code: ${code}`, 'success'); } catch { showToast(code); }
  });
  document.getElementById('export-backup-btn').addEventListener('click', () => {
    const data = { exportedAt: new Date().toISOString(), familyId: state.familyId, settings: state.settings, members: state.members, medicines: state.medicines, doseLogs: state.doseLogs, vitals: state.vitals, labReports: state.labReports, appointments: state.appointments, dailyRoutines: state.dailyRoutines };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = `carebridge-backup-${todayYMD()}.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  // Slot & range filters
  document.getElementById('schedule-slot-filters').addEventListener('click', (e) => {
    const c = e.target.closest('[data-slot-filter]');
    if (!c) return;
    document.querySelectorAll('#schedule-slot-filters .slot-chip').forEach((x) => x.classList.remove('active'));
    c.classList.add('active');
    state.slotFilter = c.getAttribute('data-slot-filter');
    renderScheduleView();
  });
  document.getElementById('vitals-range-pills').addEventListener('click', (e) => {
    const c = e.target.closest('[data-range]');
    if (!c) return;
    document.querySelectorAll('#vitals-range-pills .slot-chip').forEach((x) => x.classList.remove('active'));
    c.classList.add('active');
    state.vitalsRangeDays = Number(c.getAttribute('data-range'));
    renderVitalsView();
  });

  // Delegated clicks
  document.body.addEventListener('click', async (e) => {
    const t = e.target;
    const viewBtn = t.closest('[data-view]'); if (viewBtn) { switchView(viewBtn.getAttribute('data-view')); return; }
    const gotoBtn = t.closest('[data-goto]'); if (gotoBtn) { switchView(gotoBtn.getAttribute('data-goto')); return; }
    const filt = t.closest('[data-filter-member]'); if (filt) { state.activeMemberId = filt.getAttribute('data-filter-member'); renderAll(); return; }
    const openDlg = t.closest('[data-open-dialog]'); if (openDlg) { populateMemberSelects(); if (openDlg.getAttribute('data-open-dialog') === 'report-dialog') document.getElementById('rep-date').value = todayYMD(); document.getElementById(openDlg.getAttribute('data-open-dialog')).showModal(); return; }
    const closeDlg = t.closest('[data-close-dialog]'); if (closeDlg) { document.getElementById(closeDlg.getAttribute('data-close-dialog')).close(); return; }
    const editMed = t.closest('[data-edit-med]'); if (editMed) { openMedicineDialog(editMed.getAttribute('data-edit-med')); return; }
    const editMem = t.closest('[data-edit-member]'); if (editMem) { openMemberDialog(editMem.getAttribute('data-edit-member')); return; }
    const editVis = t.closest('[data-edit-visit]'); if (editVis) { openVisitDialog(editVis.getAttribute('data-edit-visit')); return; }
    const senMem = t.closest('[data-sen-member]'); if (senMem) { state.seniorMemberId = senMem.getAttribute('data-sen-member'); renderSeniorMode(); return; }
    const addBump = t.closest('[data-stock-add]'); if (addBump) { const inp = document.getElementById('stock-new-count'); inp.value = String(Math.max(0, Number(inp.value || 0) + Number(addBump.getAttribute('data-stock-add')))); return; }
    const openStock = t.closest('[data-open-stock]'); if (openStock) {
      const m = state.medicines.find((x) => x.id === openStock.getAttribute('data-open-stock'));
      if (!m) return;
      document.getElementById('stock-med-id').value = m.id;
      document.getElementById('stock-med-label').textContent = `${m.name} — current stock: ${m.stockCount}`;
      document.getElementById('stock-new-count').value = String(m.stockCount);
      document.getElementById('stock-dialog').showModal();
      return;
    }

    // Dose take / missed / undo
    const takeBtn = t.closest('[data-take]');
    if (takeBtn && state.familyId) {
      takeBtn.disabled = true;
      try {
        await markDoseTaken(state.familyId, { medicineId: takeBtn.getAttribute('data-take'), memberId: takeBtn.getAttribute('data-member'), date: todayYMD(), slot: takeBtn.getAttribute('data-slot') || 'morning', status: 'taken', loggedByUid: state.user.uid });
        showToast('Dose marked taken & stock updated.', 'success');
      } catch (err) { showToast(err.message, 'error'); takeBtn.disabled = false; }
      return;
    }
    const missBtn = t.closest('[data-missed]');
    if (missBtn && state.familyId) {
      await markDoseTaken(state.familyId, { medicineId: missBtn.getAttribute('data-missed'), memberId: missBtn.getAttribute('data-member'), date: todayYMD(), slot: missBtn.getAttribute('data-slot') || 'morning', status: 'missed', loggedByUid: state.user.uid });
      return;
    }
    const undoBtn = t.closest('[data-undo-log]');
    if (undoBtn && state.familyId) {
      await undoDoseLog(state.familyId, { logId: undoBtn.getAttribute('data-undo-log'), medicineId: undoBtn.getAttribute('data-med'), wasTaken: undoBtn.getAttribute('data-was-taken') === 'true' });
      showToast('Dose log undone.', 'info');
      return;
    }

    // Senior Routine 1-tap controls
    const wBtn = t.closest('[data-sen-water]');
    if (wBtn && state.familyId) { const m = getMemberById(state.seniorMemberId) || state.members[0]; if (m) await saveDailyRoutine(state.familyId, m.id, todayYMD(), { waterGlasses: Number(wBtn.getAttribute('data-sen-water')) }); return; }
    const wkBtn = t.closest('[data-sen-walk]');
    if (wkBtn && state.familyId) { const m = getMemberById(state.seniorMemberId) || state.members[0]; if (m) { const cur = Number(getTodayRoutine(m.id).walkMinutes || 0); await saveDailyRoutine(state.familyId, m.id, todayYMD(), { walkMinutes: cur + Number(wkBtn.getAttribute('data-sen-walk')) }); } return; }
    const mlBtn = t.closest('[data-sen-meal]');
    if (mlBtn && state.familyId) { const m = getMemberById(state.seniorMemberId) || state.members[0]; if (m) { const k = mlBtn.getAttribute('data-sen-meal'); const meals = { ...(getTodayRoutine(m.id).meals || {}) }; meals[k] = !meals[k]; await saveDailyRoutine(state.familyId, m.id, todayYMD(), { meals }); } return; }
    const mdBtn = t.closest('[data-sen-mood]');
    if (mdBtn && state.familyId) { const m = getMemberById(state.seniorMemberId) || state.members[0]; if (m) await saveDailyRoutine(state.familyId, m.id, todayYMD(), { mood: mdBtn.getAttribute('data-sen-mood') }); return; }

    // Deletes
    const delMed = t.closest('[data-del-med]'); if (delMed && confirm('Delete this medicine?')) { await deleteMedicine(state.familyId, delMed.getAttribute('data-del-med')); showToast('Medicine deleted.', 'success'); return; }
    const delVit = t.closest('[data-del-vital]'); if (delVit && confirm('Delete this vital?')) { await deleteVital(state.familyId, delVit.getAttribute('data-del-vital')); return; }
    const delRep = t.closest('[data-del-report]'); if (delRep && confirm('Delete this report?')) { await deleteLabReport(state.familyId, delRep.getAttribute('data-del-report')); return; }
    const delVis = t.closest('[data-del-visit]'); if (delVis && confirm('Delete this visit?')) { await deleteAppointment(state.familyId, delVis.getAttribute('data-del-visit')); return; }
    const delMem = t.closest('[data-del-member]'); if (delMem && confirm('Remove this member profile?')) { await deleteMember(state.familyId, delMem.getAttribute('data-del-member')); return; }
  });

  // Close dialogs on backdrop click
  document.querySelectorAll('dialog.cb-dialog').forEach((d) => d.addEventListener('click', (e) => { if (e.target === d) d.close(); }));

  // Form submits
  document.getElementById('member-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await saveMember(state.familyId, {
        name: document.getElementById('mem-name').value,
        relation: document.getElementById('mem-relation').value,
        age: document.getElementById('mem-age').value,
        bloodGroup: document.getElementById('mem-blood').value,
        allergies: document.getElementById('mem-allergies').value,
        doctorName: document.getElementById('mem-doc-name').value,
        doctorPhone: document.getElementById('mem-doc-phone').value,
        hospitalName: document.getElementById('mem-hospital').value,
        bpSysMax: document.getElementById('mem-bp-sys').value,
        bpDiaMax: document.getElementById('mem-bp-dia').value,
        fastingSugarMax: document.getElementById('mem-sug-fast').value,
        postMealSugarMax: document.getElementById('mem-sug-post').value,
        emergencyNote: document.getElementById('mem-emerg-note').value
      }, document.getElementById('mem-id').value);
      document.getElementById('member-dialog').close();
      showToast('Profile saved.', 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });

  document.getElementById('medicine-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const slots = Array.from(document.querySelectorAll('input[name="med-slot"]:checked')).map((x) => x.value);
    try {
      await saveMedicine(state.familyId, {
        memberId: document.getElementById('med-member').value,
        name: document.getElementById('med-name').value,
        dosage: document.getElementById('med-dosage').value,
        mealTiming: document.getElementById('med-meal-timing').value,
        slots,
        pillShape: document.getElementById('med-shape').value,
        pillColorHex: document.getElementById('med-color-hex').value,
        pillColorName: document.getElementById('med-color-name').value,
        stockCount: document.getElementById('med-stock').value,
        refillThreshold: document.getElementById('med-threshold').value,
        stockUnit: document.getElementById('med-unit').value,
        purposeTag: document.getElementById('med-purpose').value
      }, document.getElementById('med-id').value);
      document.getElementById('medicine-dialog').close();
      showToast('Medicine saved.', 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });

  document.getElementById('stock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await updateMedicineStock(state.familyId, document.getElementById('stock-med-id').value, document.getElementById('stock-new-count').value);
      document.getElementById('stock-dialog').close();
      showToast('Stock updated.', 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });

  document.getElementById('vital-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const mId = document.getElementById('vit-member').value;
    try {
      await addVital(state.familyId, {
        memberId: mId,
        type: document.getElementById('vit-type').value,
        value: document.getElementById('vit-value').value,
        unit: document.getElementById('vit-unit').value,
        sugarType: document.getElementById('vit-sugar-type').value,
        notes: document.getElementById('vit-notes').value
      }, getMemberById(mId));
      e.target.reset();
      document.getElementById('vit-unit').value = 'mmHg';
      document.getElementById('vital-dialog').close();
      showToast('Reading saved.', 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });

  document.getElementById('senior-vital-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const m = getMemberById(state.seniorMemberId) || state.members[0];
    if (!m) return;
    const bp = document.getElementById('sen-bp').value.trim();
    const sug = document.getElementById('sen-sugar').value.trim();
    try {
      if (bp) await addVital(state.familyId, { memberId: m.id, type: 'BP', value: bp, unit: 'mmHg' }, m);
      if (sug) await addVital(state.familyId, { memberId: m.id, type: 'Sugar', value: sug, unit: 'mg/dL' }, m);
      e.target.reset();
      showToast('Reading saved!', 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });

  document.getElementById('report-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await addLabReport(state.familyId, {
        memberId: document.getElementById('rep-member').value,
        title: document.getElementById('rep-title').value,
        category: document.getElementById('rep-category').value,
        reportDate: document.getElementById('rep-date').value,
        labName: document.getElementById('rep-lab').value,
        fileUrl: document.getElementById('rep-url').value,
        notes: document.getElementById('rep-notes').value
      });
      e.target.reset();
      document.getElementById('report-dialog').close();
      showToast('Report saved.', 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });

  document.getElementById('visit-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await saveAppointment(state.familyId, {
        memberId: document.getElementById('vis-member').value,
        status: document.getElementById('vis-status').value,
        date: document.getElementById('vis-date').value,
        time: document.getElementById('vis-time').value,
        doctorName: document.getElementById('vis-doctor').value,
        specialty: document.getElementById('vis-specialty').value,
        clinic: document.getElementById('vis-clinic').value,
        purpose: document.getElementById('vis-purpose').value,
        questions: document.getElementById('vis-questions').value,
        notes: document.getElementById('vis-notes').value
      }, document.getElementById('vis-id').value);
      document.getElementById('visit-dialog').close();
      showToast('Doctor visit saved.', 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });

  document.getElementById('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await saveSettings(state.familyId, {
        familyName: document.getElementById('set-family-name').value.trim(),
        emergName: document.getElementById('set-emerg-name').value.trim(),
        emergPhone: document.getElementById('set-emerg-phone').value.trim(),
        pharmacyName: document.getElementById('set-pharmacy-name').value.trim(),
        pharmacyWa: document.getElementById('set-pharmacy-wa').value.trim(),
        parentsCity: document.getElementById('set-parents-city').value.trim(),
        caregiverTz: document.getElementById('set-caregiver-tz').value,
        graceMins: Number(document.getElementById('set-grace-mins').value || 90),
        pulseHour: Number(document.getElementById('set-pulse-hour').value || 10)
      });
      showToast('Settings saved.', 'success');
    } catch (err) { showToast(err.message, 'error'); }
  });
}

function setupPWA() {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.protocol === 'http:')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  // Button style classes matched to original UI
  const toggle = (v) => document.querySelectorAll('.pwa-install-btn').forEach((b) => { b.hidden = !v; });
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); state.deferredInstallPrompt = e; toggle(true); });
  window.addEventListener('appinstalled', () => { state.deferredInstallPrompt = null; toggle(false); showToast('App installed!', 'success'); });
  document.querySelectorAll('.pwa-install-btn').forEach((b) => b.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    const c = await state.deferredInstallPrompt.userChoice;
    if (c && c.outcome === 'accepted') toggle(false);
    state.deferredInstallPrompt = null;
  }));
}

document.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  setupPWA();
  watchAuth(({ user, profile, familyId, family, error }) => {
    if (!user) {
      unsubscribeAll();
      state.user = null; state.profile = null; state.familyId = null; state.family = null;
      state.seniorMode = false;
      showMode();
      return;
    }
    if (error || !familyId) {
      unsubscribeAll();
      showMode();
      setAuthMessage('error', (error && error.message) || 'No family workspace found.');
      return;
    }
    state.user = user; state.profile = profile; state.familyId = familyId; state.family = family;
    showMode();
    startFamilySubscriptions(familyId);
  });
});
