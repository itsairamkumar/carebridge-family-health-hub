/**
 * ============================================================================
 * CareBridge Family Health Hub — Frontend Application Logic (app.js)
 * ============================================================================
 * Modular Vanilla JS client communicating with Google Apps Script REST API
 * using CORS-safe text/plain JSON POST requests.
 *
 * Strictly a personal organizer & reminder tracker — no medical diagnoses,
 * treatment recommendations, or automated clinical normal/abnormal claims.
 */

(function () {
  'use strict';

  /* ==========================================================================
     1. CONFIG, CONSTANTS & PERSISTENT STATE
     ========================================================================== */
  const DEFAULT_API_URL = 'https://script.google.com/macros/s/AKfycbw8mHLG_v5Nfe4fWnAroJsbyWAkVpt2a9EiCsmu4YH35K1A7pQctG875yo4Mha2n20y/exec';

  const STORAGE_KEYS = {
    API_URL: 'cb_api_url_v1',
    SESSION: 'cb_session_v1',
    CACHE: 'cb_bootstrap_cache_v1',
    QUEUE: 'cb_offline_queue_v1',
    WEATHER: 'cb_weather_cache_v1',
    CITY: 'cb_parents_city_v1',
    HEALTH_FEED: 'cb_health_feed_v1'
  };

  /* ---- BroadcastChannel API: Instant 0ms Multi-Tab Real-Time Sync ---- */
  const TAB_ID = 'tab_' + Math.random().toString(36).slice(2, 10);
  const syncChannel = (typeof BroadcastChannel !== 'undefined')
    ? new BroadcastChannel('carebridge_sync_v1')
    : null;

  function broadcastSync(type, payload) {
    const msg = { type: type, payload: payload || null, tabId: TAB_ID, ts: Date.now() };
    if (syncChannel) {
      try { syncChannel.postMessage(msg); } catch (e) { /* ignore closed channel */ }
    }
    try { localStorage.setItem('cb_tab_ping_v1', JSON.stringify(msg)); } catch (e) { /* ignore quota */ }
  }

  function applyIncomingSync(msg) {
    if (!msg || msg.tabId === TAB_ID) return;
    if (msg.type === 'LOGOUT') {
      forceLogoutLocal(true);
      return;
    }
    if (!state.user) return;
    if (msg.type === 'DOSE_UPDATE' && msg.payload) {
      const p = msg.payload;
      const item = (state.data.todayChecklist || []).find((c) => c.key === p.key);
      if (item) {
        item.Status = p.status;
        item.ActionTime = p.actionTime || '';
        item.PAST_GRACE = false;
        if (typeof p.stockQty === 'number') item.StockQty = p.stockQty;
      }
      if (p.medicine) {
        const idx = (state.data.medicines || []).findIndex((m) => m.MedicineID === p.medicine.MedicineID);
        if (idx !== -1) state.data.medicines[idx] = p.medicine;
      }
      saveJson_(STORAGE_KEYS.CACHE, state.data);
      if (state.user.role === 'PARENT' || state.seniorPreviewMode) renderSeniorMode();
      else renderAllCaregiverViews();
      return;
    }
    if (msg.type === 'ROUTINE_UPDATE' && msg.payload) {
      const { parentId, date, routine, walkStreakDays } = msg.payload;
      if (!Array.isArray(state.data.dailyRoutines)) state.data.dailyRoutines = [];
      const idx = state.data.dailyRoutines.findIndex((r) => r.ParentID === parentId && String(r.Date) === String(date));
      if (idx !== -1) state.data.dailyRoutines[idx] = routine;
      else state.data.dailyRoutines.push(routine);
      if (walkStreakDays !== undefined) {
        if (!state.data.walkStreaks) state.data.walkStreaks = {};
        state.data.walkStreaks[parentId] = walkStreakDays;
      }
      saveJson_(STORAGE_KEYS.CACHE, state.data);
      if (state.user.role === 'PARENT' || state.seniorPreviewMode) renderSeniorRoutine(getParentById(parentId));
      else renderDashboardRoutineSnapshot();
      return;
    }
    if (msg.type === 'DATA_REFRESH') {
      const cached = loadJson_(STORAGE_KEYS.CACHE, null);
      if (cached && cached.success) {
        state.data = cached;
        if (state.user.role === 'PARENT' || state.seniorPreviewMode) renderSeniorMode();
        else renderAllCaregiverViews();
      }
    }
  }

  if (syncChannel) {
    syncChannel.addEventListener('message', (e) => applyIncomingSync(e.data));
  } else {
    window.addEventListener('storage', (e) => {
      if (e.key === 'cb_tab_ping_v1' && e.newValue) {
        try { applyIncomingSync(JSON.parse(e.newValue)); } catch (err) { /* ignore */ }
      }
    });
  }

  /* ---- WHO Public Health Advisories (Auto-updated every 6h, inside Doctor Visits) ---- */
  let healthFeedLoading = false;
  function renderPublicHealthFeed(feed) {
    const body = document.getElementById('public-health-feed-body');
    const pill = document.getElementById('health-feed-updated-pill');
    if (!body) return;
    if (pill && feed && feed.ts) {
      pill.textContent = 'Synced ' + formatRelativeTime(new Date(feed.ts).toISOString());
    }
    const items = [];
    if (feed && feed.disease && (feed.disease.todayCases > 0 || feed.disease.recovered > 0)) {
      const d = feed.disease;
      items.push({
        title: `${d.country} Seasonal Monitor`,
        meta: `Today: ${Number(d.todayCases || 0).toLocaleString()} · Active: ${Number(d.active || 0).toLocaleString()}`,
        link: 'https://www.who.int/india',
        source: 'Disease.sh'
      });
    }
    const whoItems = (feed && Array.isArray(feed.whoItems)) ? feed.whoItems : [];
    whoItems.forEach((it) => {
      items.push({
        title: it.title,
        meta: it.pubDate || 'Reference Guide',
        link: it.link,
        source: it.source || 'WHO'
      });
    });
    if (items.length === 0) {
      items.push(
        { title: 'Seasonal Influenza Fact Sheet', meta: 'Prevention & overview', link: 'https://www.who.int/news-room/fact-sheets/detail/influenza-(seasonal)', source: 'WHO' },
        { title: 'Disease Outbreak News (DONs)', meta: 'Global & regional advisories', link: 'https://www.who.int/emergencies/disease-outbreak-news', source: 'WHO' },
        { title: 'India Public Health Updates', meta: 'Regional health bulletins', link: 'https://www.who.int/india', source: 'WHO' }
      );
    }
    body.innerHTML = items.slice(0, 4).map((it) => `
      <a class="who-tile" href="${escapeHtml(it.link)}" target="_blank" rel="noopener noreferrer">
        <div class="who-tile-top">
          <h4 class="who-tile-title">${escapeHtml(it.title)}</h4>
          <span class="who-tile-arrow" aria-hidden="true">&#8599;</span>
        </div>
        <div class="who-tile-meta">
          <span>${escapeHtml(it.meta)}</span>
          <span>${escapeHtml(it.source)}</span>
        </div>
      </a>`).join('');
  }

  async function fetchPublicHealthFeeds(force) {
    if (!state.user || (state.user.role !== 'ADMIN' && state.user.role !== 'CO_CAREGIVER')) return;
    const body = document.getElementById('public-health-feed-body');
    if (!body || healthFeedLoading) return;

    const cached = loadJson_(STORAGE_KEYS.HEALTH_FEED, null);
    const SIX_HOURS = 6 * 60 * 60 * 1000;
    const hasFreshWho = cached && cached.ts && (Date.now() - cached.ts) < SIX_HOURS && Array.isArray(cached.whoItems) && cached.whoItems.length > 0;
    if (!force && hasFreshWho) {
      renderPublicHealthFeed(cached);
      return;
    }

    // Paint cached items immediately while refreshing in background
    if (cached) renderPublicHealthFeed(cached);

    healthFeedLoading = true;
    const result = { ts: Date.now(), disease: null, whoItems: [] };
    try {
      const dResp = await fetch('https://disease.sh/v3/covid-19/countries/India?strict=true');
      if (dResp.ok) {
        const dJson = await dResp.json();
        if (dJson.todayCases > 0 || dJson.recovered > 0) {
          result.disease = {
            country: dJson.country || 'India',
            active: dJson.active || 0,
            todayCases: dJson.todayCases || 0,
            recovered: dJson.recovered || 0
          };
        }
      }
    } catch (e) { /* non-fatal */ }

    try {
      const wRes = await apiCall('get_public_health_feed', {}, { ignoreAuthExpiry: true });
      if (wRes && wRes.success && Array.isArray(wRes.items)) {
        result.whoItems = wRes.items;
      }
    } catch (e) { /* fallback handled in renderer */ }

    if (!result.whoItems.length) {
      result.whoItems = [
        { title: 'WHO Seasonal Influenza Fact Sheet', link: 'https://www.who.int/news-room/fact-sheets/detail/influenza-(seasonal)', pubDate: '', source: 'WHO Official' },
        { title: 'WHO Disease Outbreak News (DONs)', link: 'https://www.who.int/emergencies/disease-outbreak-news', pubDate: '', source: 'WHO Official' },
        { title: 'WHO India Public Health Updates', link: 'https://www.who.int/india', pubDate: '', source: 'WHO Official' }
      ];
    }

    saveJson_(STORAGE_KEYS.HEALTH_FEED, result);
    renderPublicHealthFeed(result);
    healthFeedLoading = false;
  }

  // Auto-refresh public health advisories silently when returning to tab
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.user) {
      fetchPublicHealthFeeds(false);
    }
  });

  const SLOT_ORDER = ['Morning', 'Afternoon', 'Evening', 'Night'];
  const ROLE_META = {
    ADMIN: { label: 'Admin', badgeClass: 'role-admin', avatarClass: 'role-admin' },
    PARENT: { label: 'Parent', badgeClass: 'role-parent', avatarClass: 'role-parent' },
    CO_CAREGIVER: { label: 'Co-Caregiver', badgeClass: 'role-co_caregiver', avatarClass: 'role-co_caregiver' },
    ATTENDANT: { label: 'Attendant', badgeClass: 'role-attendant', avatarClass: 'role-attendant' }
  };

  function getRoleLabel(role) {
    const key = String(role || '').trim().toUpperCase();
    if (!key) return 'Member';
    if (ROLE_META[key]) return ROLE_META[key].label;
    return key.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function getRoleBadgeClass(role) {
    const key = String(role || '').trim().toUpperCase();
    return ROLE_META[key] ? ROLE_META[key].badgeClass : 'role-member';
  }

  function getMemberRole(p) {
    if (!p) return 'PARENT';
    if (p.MemberRole) return String(p.MemberRole).trim().toUpperCase();
    const members = (state.data && state.data.familyMembers) || [];
    const nm = String(p.FullName || '').trim().toLowerCase();
    const match = members.find((m) => String(m.FullName || '').trim().toLowerCase() === nm);
    if (match && match.Role) return String(match.Role).trim().toUpperCase();
    const hint = (String(p.ConditionsNote || '') + ' ' + String(p.FullName || '')).toLowerCase();
    if (/attendant|nurse/.test(hint)) return 'ATTENDANT';
    if (/co[- ]?caregiver|sibling/.test(hint)) return 'CO_CAREGIVER';
    return 'PARENT';
  }

  function getMemberDisplayLabel(p) {
    if (!p) return 'Member';
    if (p.DisplayLabel && !/^home$/i.test(String(p.DisplayLabel).trim())) {
      return String(p.DisplayLabel).trim();
    }
    const role = getMemberRole(p);
    const rel = String(p.RelationLabel || '').trim();
    const nameStr = String(p.FullName || '').trim();
    if (role === 'ATTENDANT' && (/^home$/i.test(rel) || (!rel && /^home\b/i.test(nameStr)))) {
      return 'Nurse';
    }
    if (rel && !/^home$/i.test(rel)) return rel;
    if (role === 'CO_CAREGIVER' && /^co[- ]?caregiver\b/i.test(nameStr)) return 'Co-Caregiver';
    if (role === 'ATTENDANT' && /^attendant\b/i.test(nameStr)) return 'Attendant';
    const firstWord = nameStr.replace(/[^A-Za-z0-9\s-]/g, ' ').trim().split(/\s+/).filter(Boolean)[0];
    return firstWord || getRoleLabel(role);
  }

  function getMemberInitials(fullName, fallback) {
    const clean = String(fullName || fallback || 'M')
      .replace(/[^A-Za-z\s]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (clean.length >= 2) return (clean[0][0] + clean[1][0]).toUpperCase();
    if (clean.length === 1) return clean[0].slice(0, 2).toUpperCase();
    return String(fallback || 'MB').replace(/[^A-Za-z]/g, '').slice(0, 2).toUpperCase() || 'MB';
  }

  function getMemberAvatarClass(p, idx) {
    const role = getMemberRole(p);
    if (role === 'PARENT') {
      return idx % 2 === 1 ? 'role-parent-alt' : 'role-parent';
    }
    return ROLE_META[role] ? ROLE_META[role].avatarClass : 'role-member';
  }

  function getOnlyParents(profiles) {
    if (!Array.isArray(profiles)) return [];
    return profiles.filter((p) => getMemberRole(p) === 'PARENT');
  }

  function getSwitcherAllLabel() {
    return 'All Parents';
  }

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

  const state = {
    apiUrl: localStorage.getItem(STORAGE_KEYS.API_URL) || DEFAULT_API_URL,
    token: null,
    user: null,
    activeView: 'dashboard',
    activeParentId: 'ALL',
    seniorPreviewMode: false,
    seniorParentId: '',
    slotFilter: 'ALL',
    vitalsRangeDays: 14,
    featuredIndex: 0,
    lastLatencyMs: null,
    isOnline: navigator.onLine,
    data: {
      today: new Date().toISOString().slice(0, 10),
      settings: {},
      parents: [],
      medicines: [],
      todayChecklist: [],
      doseLogs: [],
      dailyRoutines: [],
      walkStreaks: {},
      vitals: [],
      reports: [],
      appointments: [],
      summaryStats: {}
    },
    usersCache: [],
    auditCache: [],
    offlineQueue: loadJson_(STORAGE_KEYS.QUEUE, []),
    activeBlobUrls: [],
    inFlightCount: 0,
    bootstrapPromise: null,
    deferredInstallPrompt: null,
    lastCacheHit: false,
    weather: loadJson_(STORAGE_KEYS.WEATHER, null),
    parentsCity: localStorage.getItem(STORAGE_KEYS.CITY) || ''
  };

  /* ---- Open-Meteo Free Weather & Walk Tip (Zero API Key, ~50ms) ---- */
  function mapWmoWeather(code) {
    const c = Number(code);
    const svgWrap = (inner) => `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
    const sun = svgWrap('<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32l1.41-1.41"/>');
    const cloud = svgWrap('<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>');
    const rain = svgWrap('<path d="M16 13V21M8 13V21M12 15V21M20 16.58A5 5 0 0 0 18 7h-1.26A8 8 0 1 0 4 15.25"/>');
    const storm = svgWrap('<path d="M19 16.9A5 5 0 0 0 18 7h-1.26a8 8 0 1 0-11.62 9"/><polyline points="13 11 9 17 15 17 11 23"/>');
    const snow = svgWrap('<path d="M20 17.58A5 5 0 0 0 18 8h-1.26A8 8 0 1 0 4 16.25"/><path d="M8 16h.01M8 20h.01M12 18h.01M12 22h.01M16 16h.01M16 20h.01"/>');
    if (c === 0) return { icon: sun, label: 'Clear Sky', rain: false };
    if (c <= 3) return { icon: cloud, label: 'Partly Cloudy', rain: false };
    if (c <= 48) return { icon: cloud, label: 'Fog / Mist', rain: false };
    if (c <= 67) return { icon: rain, label: 'Rain / Drizzle', rain: true };
    if (c <= 77) return { icon: snow, label: 'Snow', rain: true };
    if (c <= 82) return { icon: rain, label: 'Rain Showers', rain: true };
    if (c >= 95) return { icon: storm, label: 'Thunderstorm', rain: true };
    return { icon: cloud, label: 'Mild Weather', rain: false };
  }

  function getWalkTip(w, isHi) {
    if (!w) return '';
    if (w.rain || Number(w.rainChance || 0) >= 60) {
      return isHi ? 'Bahar barish ho sakti hai — indoor yoga/walk karein.' : 'Rain likely — consider indoor walking or light yoga.';
    }
    if (Number(w.temp) >= 36) {
      return isHi ? 'Garmi zyada hai — indoor routine rakhein aur paani piyen.' : 'Warm outside — prefer indoor routine & keep water handy.';
    }
    if (Number(w.temp) <= 12) {
      return isHi ? 'Thand zyada hai — warm kapde pehen kar hi bahar jayein.' : 'Chilly outside — wear a warm layer before stepping out.';
    }
    return isHi
      ? `Morning walk ke liye acha mausam hai (${Math.round(w.temp)}°C)!`
      : `Pleasant weather for a morning or evening walk (${Math.round(w.temp)}°C)!`;
  }

  async function detectLocationCoords() {
    // 1. Try browser Geolocation (exact GPS/Wi-Fi location if user allows)
    const gpsCoords = await new Promise((resolve) => {
      if (!('geolocation' in navigator)) return resolve(null);
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude, source: 'gps' }),
        () => resolve(null),
        { timeout: 3500, maximumAge: 600000 }
      );
    });
    if (gpsCoords) {
      try {
        const rev = await fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${gpsCoords.lat}&longitude=${gpsCoords.lon}&localityLanguage=en`);
        const rData = await rev.json();
        const cityName = rData.city || rData.locality || rData.principalSubdivision || 'Your Location';
        return { lat: gpsCoords.lat, lon: gpsCoords.lon, city: cityName, country: rData.countryCode || '' };
      } catch (e) {
        return { lat: gpsCoords.lat, lon: gpsCoords.lon, city: 'Your Location', country: '' };
      }
    }

    // 2. Fallback: silent IP-based location (zero permission popup, HTTPS, CORS-safe)
    try {
      const ipRes = await fetch('https://get.geojs.io/v1/ip/geo.json');
      const ip = await ipRes.json();
      if (ip && ip.latitude && ip.longitude) {
        return {
          lat: Number(ip.latitude),
          lon: Number(ip.longitude),
          city: ip.city || ip.region || 'Your City',
          country: ip.country_code || ''
        };
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  async function fetchParentsWeather(forceCity) {
    const manualCity = String(forceCity !== undefined ? forceCity : (state.parentsCity || '')).trim();
    const cached = state.weather;
    const isFresh = cached && cached.fetchedAt && (Date.now() - cached.fetchedAt) < 1800000 &&
      !cached.isAutoCleared &&
      (!manualCity || (cached.city && cached.city.toLowerCase() === manualCity.toLowerCase()));

    if (isFresh && !forceCity) {
      renderWeatherWidgets();
      return;
    }

    try {
      let loc = null;
      if (manualCity) {
        const geoRes = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(manualCity)}&count=1&format=json`);
        const geoData = await geoRes.json();
        const first = geoData && geoData.results && geoData.results[0];
        if (first) loc = { lat: first.latitude, lon: first.longitude, city: first.name, country: first.country_code || '' };
      } else {
        loc = await detectLocationCoords();
      }
      if (!loc) return;

      const fxUrl = `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}&current=temperature_2m,relative_humidity_2m,precipitation,weather_code,wind_speed_10m&daily=precipitation_probability_max&timezone=auto&forecast_days=1`;
      const fxRes = await fetch(fxUrl);
      const fx = await fxRes.json();
      const cur = fx && fx.current;
      if (!cur) return;

      const info = mapWmoWeather(cur.weather_code);
      const rainChance = (fx.daily && fx.daily.precipitation_probability_max && fx.daily.precipitation_probability_max[0]) || 0;
      state.weather = {
        city: loc.city,
        country: loc.country || '',
        temp: Number(cur.temperature_2m),
        humidity: Number(cur.relative_humidity_2m || 0),
        wind: Number(cur.wind_speed_10m || 0),
        rainChance: Number(rainChance),
        icon: info.icon,
        label: info.label,
        rain: info.rain || Number(cur.precipitation || 0) > 0.2,
        fetchedAt: Date.now()
      };
      saveJson_(STORAGE_KEYS.WEATHER, state.weather);
      renderWeatherWidgets();
    } catch (e) { /* offline / network error — keep cached weather silently */ }
  }

  function renderWeatherWidgets() {
    const w = state.weather;
    const pill = document.getElementById('dashboard-weather-pill');
    if (pill) {
      if (w) {
        pill.hidden = false;
        pill.title = `Click to change city (${w.city}: ${w.label}, Humidity ${w.humidity}%, Rain chance ${w.rainChance}%)`;
        pill.innerHTML = `
          <span style="font-size:20px; line-height:1;">${w.icon}</span>
          <span class="weather-temp">${Math.round(w.temp)}&deg;C</span>
          <span class="weather-meta">
            <strong>${escapeHtml(w.city)} &middot; ${escapeHtml(w.label)}</strong>
            <small>${escapeHtml(getWalkTip(w, false))}</small>
          </span>`;
      } else {
        pill.hidden = true;
      }
    }

    const senStrip = document.getElementById('senior-weather-strip');
    if (senStrip) {
      if (w) {
        const isHi = state.voiceLang === 'hi-IN';
        senStrip.hidden = false;
        senStrip.innerHTML = `
          <div class="senior-weather-main">
            <span class="senior-weather-icon">${w.icon}</span>
            <div>
              <strong>${escapeHtml(w.city)} &middot; ${Math.round(w.temp)}&deg;C (${escapeHtml(w.label)})</strong>
              <span>${escapeHtml(getWalkTip(w, isHi))}</span>
            </div>
          </div>
          <span class="pill-tag" style="font-size:15px;">Rain: ${w.rainChance}%</span>`;
      } else {
        senStrip.hidden = true;
      }
    }
  }

  /* ---- Multi-Timezone Smart Clock Helpers ---- */
  const SLOT_SAMPLE_TIMES = { Morning: '08:00', Afternoon: '13:00', Evening: '18:00', Night: '21:00' };

  function getTzPair() {
    const s = state.data.settings || {};
    const parentTz = s.timezone || 'Asia/Kolkata';
    const caregiverTz = s.caregiver_timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || parentTz;
    return { parentTz, caregiverTz };
  }

  function tzShortLabel(tz) {
    try {
      const part = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' })
        .formatToParts(new Date())
        .find((p) => p.type === 'timeZoneName');
      return part ? part.value : tz.split('/').pop();
    } catch (e) { return tz.split('/').pop(); }
  }

  function formatDualClock() {
    const now = new Date();
    const { parentTz, caregiverTz } = getTzPair();
    try {
      const pTime = new Intl.DateTimeFormat('en-US', { timeZone: parentTz, hour: '2-digit', minute: '2-digit' }).format(now);
      const pZone = tzShortLabel(parentTz);
      const cTime = new Intl.DateTimeFormat('en-US', { timeZone: caregiverTz, hour: '2-digit', minute: '2-digit' }).format(now);
      const cZone = tzShortLabel(caregiverTz);
      // Avoid duplicate display like "10:44 PM GMT+5:30 • 10:44 PM GMT+5:30" (Asia/Kolkata vs Asia/Calcutta)
      if (`${pTime} ${pZone}` === `${cTime} ${cZone}`) {
        return `${pTime} ${pZone === 'GMT+5:30' ? 'IST' : pZone}`;
      }
      return `${pTime} ${pZone === 'GMT+5:30' ? 'IST' : pZone} • ${cTime} ${cZone === 'GMT+5:30' ? 'IST' : cZone}`;
    } catch (e) {
      return now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
  }

  function formatDualTimeForHM(hmStr) {
    if (!hmStr || !/^\d{1,2}:\d{2}$/.test(hmStr)) return hmStr || '';
    const { parentTz, caregiverTz } = getTzPair();
    const [hh, mm] = hmStr.split(':').map(Number);
    // Approximate parent-local date to UTC offset for display conversion
    const ref = new Date();
    const parentNowStr = new Intl.DateTimeFormat('en-CA', { timeZone: parentTz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ref);
    const localProbe = new Date(`${parentNowStr}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z`);
    // Adjust probe by parentTz offset relative to UTC
    const pParts = new Intl.DateTimeFormat('en-US', { timeZone: parentTz, hour12: false, hour: '2-digit', minute: '2-digit' }).formatToParts(localProbe);
    const pH = Number((pParts.find((p) => p.type === 'hour') || {}).value || 0) % 24;
    const pM = Number((pParts.find((p) => p.type === 'minute') || {}).value || 0);
    const diffMins = (hh * 60 + mm) - (pH * 60 + pM);
    const exactDate = new Date(localProbe.getTime() + diffMins * 60000);

    try {
      const pFmt = new Intl.DateTimeFormat('en-US', { timeZone: parentTz, hour: '2-digit', minute: '2-digit' }).format(exactDate);
      if (parentTz === caregiverTz) return `${pFmt} ${tzShortLabel(parentTz)}`;
      const cFmt = new Intl.DateTimeFormat('en-US', { timeZone: caregiverTz, hour: '2-digit', minute: '2-digit' }).format(exactDate);
      return `${pFmt} ${tzShortLabel(parentTz)} • ${cFmt} ${tzShortLabel(caregiverTz)}`;
    } catch (e) {
      return hmStr;
    }
  }

  /* ---- Voice-to-Confirm Medicine Reminder (Web Speech API) ---- */
  function speakText(text, lang) {
    if (!('speechSynthesis' in window)) {
      showToast('Voice readout is not supported on this browser.', 'warning');
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = lang || state.voiceLang || 'hi-IN';
      utter.rate = 0.92;
      window.speechSynthesis.speak(utter);
    } catch (e) {
      showToast('Could not play voice reminder.', 'warning');
    }
  }

  function buildMedicineSpeechLine(item, parentName) {
    const first = String(parentName || 'Parent').split(' ')[0];
    if (state.voiceLang === 'hi-IN') {
      const timingHi = item.MealTiming === 'Before Food' ? 'khane se pehle'
        : item.MealTiming === 'With Food' ? 'khane ke saath' : 'khane ke baad';
      return `${first} ji, abhi ${timingHi} ${item.PillColorName || ''} ${item.PillShape || ''} dawa — ${item.MedicineName} — (${item.DosageLabel}) leni hai.`;
    }
    return `${first}, it is time for your ${item.PillColorName || ''} ${item.PillShape || ''} ${item.MedicineName}, ${item.DosageLabel}, ${item.MealTiming}.`;
  }

  function setTopSyncBar(active) {
    const bar = document.getElementById('top-sync-bar');
    if (bar) bar.classList.toggle('active', active);
  }

  function loadJson_(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function saveJson_(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (e) { /* storage quota guard */ }
  }

  function escapeHtml(str) {
    return String(str === undefined || str === null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(message, type) {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = 'toast ' + (type || 'info');
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => { el.remove(); }, 3600);
  }

  /* ==========================================================================
     2. API CLIENT & OFFLINE SYNC QUEUE
     ========================================================================== */
  async function apiCall(action, payload, options) {
    const opts = options || {};
    if (!state.apiUrl) {
      throw new Error('Please configure your Google Apps Script Web App URL under "API Setup" first.');
    }

    const bodyObj = Object.assign({ action: action }, payload || {});
    if (state.token && !bodyObj.token) {
      bodyObj.token = state.token;
    }

    const started = performance.now();
    state.inFlightCount++;
    setTopSyncBar(true);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), opts.timeoutMs || 18000) : null;

    try {
      const fetchOpts = {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(bodyObj)
      };
      if (controller) fetchOpts.signal = controller.signal;

      const res = await fetch(state.apiUrl, fetchOpts);
      const elapsed = Math.round(performance.now() - started);
      state.lastLatencyMs = elapsed;
      state.isOnline = true;
      updateSyncStatusUI();

      if (!res.ok) {
        throw new Error('HTTP ' + res.status + ' communicating with Apps Script.');
      }

      const data = await res.json();
      if (data && typeof data.latencyMs === 'number') {
        state.lastServerMs = data.latencyMs;
      }
      if (data && data.expired && !opts.ignoreAuthExpiry) {
        showToast('Session expired. Please sign in again.', 'warning');
        forceLogoutLocal();
        throw new Error(data.error || 'Session expired');
      }
      return data;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('Request timed out. Please check connection and retry.');
      }
      if (!navigator.onLine || /Failed to fetch|NetworkError/i.test(String(err.message))) {
        state.isOnline = false;
        updateSyncStatusUI();
      }
      throw err;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      state.inFlightCount = Math.max(0, state.inFlightCount - 1);
      if (state.inFlightCount === 0) setTopSyncBar(false);
    }
  }

  function enqueueOfflineAction(action, payload) {
    state.offlineQueue.push({
      id: 'q_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      username: state.user ? state.user.username : '',
      action: action,
      payload: payload,
      queuedAt: new Date().toISOString()
    });
    saveJson_(STORAGE_KEYS.QUEUE, state.offlineQueue);
    updateSyncStatusUI();
  }

  async function flushOfflineQueue() {
    if (!state.token || !state.user || state.offlineQueue.length === 0 || !navigator.onLine) return;
    const currentUsername = state.user.username;
    const pending = state.offlineQueue.slice();
    let synced = 0;
    const remaining = [];

    for (const item of pending) {
      // Never replay another user's offline action under the current user's session token
      if (item.username && item.username !== currentUsername) {
        remaining.push(item);
        continue;
      }
      try {
        const res = await apiCall(item.action, item.payload, { ignoreAuthExpiry: false });
        if (res && res.success) {
          synced++;
        } else {
          remaining.push(item);
        }
      } catch (e) {
        remaining.push(item);
      }
    }

    state.offlineQueue = remaining;
    saveJson_(STORAGE_KEYS.QUEUE, state.offlineQueue);
    updateSyncStatusUI();

    if (synced > 0) {
      showToast('Synced ' + synced + ' offline change' + (synced === 1 ? '' : 's') + '.', 'success');
      await refreshBootstrap(true);
    }
  }

  function updateSyncStatusUI() {
    const pill = document.getElementById('sync-status-pill');
    const text = document.getElementById('sync-status-text');
    const qPill = document.getElementById('pending-sync-pill');
    const qCount = document.getElementById('pending-sync-count');

    if (pill && text) {
      if (state.isOnline && navigator.onLine) {
        pill.className = 'status-pill status-online';
        text.textContent = state.lastServerMs !== undefined
          ? `${state.lastServerMs}ms`
          : (state.lastLatencyMs !== null ? `${state.lastLatencyMs}ms` : 'Online');
        pill.title = state.lastLatencyMs !== null
          ? `API Connected • Total: ${state.lastLatencyMs}ms${state.lastServerMs !== undefined ? ' | Server: ' + state.lastServerMs + 'ms' : ''}`
          : 'API Connected';
      } else {
        pill.className = 'status-pill status-offline';
        text.textContent = 'Offline';
        pill.title = 'Offline Mode — changes will queue locally';
      }
    }

    if (qPill && qCount) {
      const n = state.offlineQueue.length;
      qCount.textContent = String(n);
      qPill.hidden = n === 0;
    }
  }

  /* ==========================================================================
     3. VISUAL PILL IDENTIFICATION SVG GENERATOR (OFFLINE-SAFE)
     ========================================================================== */
  function shadeHex(hex, percent) {
    const clean = String(hex || '#60A5FA').replace('#', '');
    if (clean.length !== 6) return '#94A3B8';
    const num = parseInt(clean, 16);
    const r = Math.min(255, Math.max(0, (num >> 16) + percent));
    const g = Math.min(255, Math.max(0, ((num >> 8) & 0x00FF) + percent));
    const b = Math.min(255, Math.max(0, (num & 0x0000FF) + percent));
    return '#' + (0x1000000 + (r << 16) + (g << 8) + b).toString(16).slice(1);
  }

  function getMedicineVisualSVG(name, shape, colorHex, colorName) {
    const fill = /^#[0-9A-Fa-f]{6}$/.test(String(colorHex || '')) ? colorHex : '#60A5FA';
    const dark = shadeHex(fill, -42);
    const light = shadeHex(fill, 45);
    const safeLabel = escapeHtml((colorName || shape || 'pill').slice(0, 14));
    let art = '';

    switch (String(shape || 'round').toLowerCase()) {
      case 'oval':
        art = `
          <ellipse cx="60" cy="60" rx="40" ry="22" fill="${fill}" stroke="${dark}" stroke-width="3" transform="rotate(-18 60 60)"/>
          <line x1="47" y1="43" x2="73" y2="77" stroke="${dark}" stroke-width="2.5" stroke-opacity="0.45"/>
          <ellipse cx="52" cy="50" rx="16" ry="5" fill="${light}" fill-opacity="0.55" transform="rotate(-18 52 50)"/>
        `;
        break;
      case 'capsule':
        art = `
          <g transform="rotate(-28 60 60)">
            <rect x="20" y="42" width="80" height="36" rx="18" fill="${fill}" stroke="${dark}" stroke-width="3"/>
            <path d="M60 42 H82 A18 18 0 0 1 82 78 H60 Z" fill="#FFFFFF" stroke="${dark}" stroke-width="3"/>
            <rect x="29" y="48" width="22" height="7" rx="3.5" fill="${light}" fill-opacity="0.6"/>
          </g>
        `;
        break;
      case 'strip':
        art = `
          <rect x="22" y="18" width="76" height="84" rx="10" fill="#E5E7EB" stroke="#6B7280" stroke-width="2.5"/>
          <circle cx="44" cy="40" r="10" fill="${fill}" stroke="${dark}" stroke-width="2"/>
          <circle cx="76" cy="40" r="10" fill="${fill}" stroke="${dark}" stroke-width="2"/>
          <circle cx="44" cy="68" r="10" fill="${fill}" stroke="${dark}" stroke-width="2"/>
          <circle cx="76" cy="68" r="10" fill="#D1D5DB" stroke="#9CA3AF" stroke-width="1.5" stroke-dasharray="3 2"/>
        `;
        break;
      case 'syrup':
        art = `
          <rect x="46" y="16" width="28" height="14" rx="4" fill="#2B2926"/>
          <rect x="42" y="30" width="36" height="12" rx="4" fill="${dark}"/>
          <rect x="30" y="42" width="60" height="62" rx="12" fill="${fill}" stroke="${dark}" stroke-width="2.5"/>
          <rect x="37" y="57" width="46" height="30" rx="5" fill="#FFFFFF" fill-opacity="0.92"/>
          <line x1="44" y1="68" x2="76" y2="68" stroke="${dark}" stroke-width="3" stroke-linecap="round"/>
          <line x1="44" y1="77" x2="66" y2="77" stroke="#9CA3AF" stroke-width="2.5" stroke-linecap="round"/>
        `;
        break;
      case 'dropper':
        art = `
          <path d="M52 16 H68 L65 36 H55 Z" fill="#2B2926"/>
          <rect x="48" y="35" width="24" height="9" rx="3" fill="${dark}"/>
          <rect x="38" y="44" width="44" height="58" rx="14" fill="${fill}" stroke="${dark}" stroke-width="2.5"/>
          <rect x="44" y="58" width="32" height="24" rx="5" fill="#FFFFFF" fill-opacity="0.9"/>
          <path d="M60 63 C55 70, 55 75, 60 77 C65 75, 65 70, 60 63 Z" fill="${fill}"/>
        `;
        break;
      default: // round
        art = `
          <circle cx="60" cy="60" r="34" fill="${fill}" stroke="${dark}" stroke-width="3"/>
          <line x1="30" y1="60" x2="90" y2="60" stroke="${dark}" stroke-width="2.5" stroke-opacity="0.4"/>
          <ellipse cx="49" cy="44" rx="13" ry="6" fill="${light}" fill-opacity="0.6" transform="rotate(-24 49 44)"/>
        `;
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120" role="img" aria-label="${safeLabel}">
      <rect width="120" height="120" rx="22" fill="#FAF7F2"/>
      ${art}
    </svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  function renderMedicineThumbHtml(med, altSizeClass) {
    const fallback = getMedicineVisualSVG(med.MedicineName, med.PillShape, med.PillColorHex, med.PillColorName);
    const hasCustomUrl = med.ImageURL && /^https?:\/\//i.test(String(med.ImageURL).trim());
    const src = hasCustomUrl ? escapeHtml(med.ImageURL.trim()) : fallback;
    const alt = escapeHtml((med.PillColorName || '') + ' ' + (med.PillShape || 'pill'));
    return `<img class="${altSizeClass || ''}" src="${src}" alt="${alt}" loading="lazy" data-fallback="${escapeHtml(fallback)}" onerror="this.onerror=null;this.src=this.dataset.fallback;">`;
  }

  /* ==========================================================================
     4. AUTHENTICATION, RBAC & DUAL-MODE ROUTING
     ========================================================================== */
  function restoreSession() {
    const saved = loadJson_(STORAGE_KEYS.SESSION, null);
    const cached = loadJson_(STORAGE_KEYS.CACHE, null);
    if (saved && saved.token && saved.user) {
      state.token = saved.token;
      state.user = saved.user;
      if (cached) state.data = cached;
      enterAuthenticatedUI();
      refreshBootstrap(true);
    } else {
      showLoginOverlay();
    }
  }

  function showLoginOverlay() {
    document.getElementById('login-overlay').hidden = false;
    document.getElementById('app-shell').hidden = true;
    document.getElementById('senior-mode-view').hidden = true;
    const mbNav = document.getElementById('mobile-bottom-nav');
    if (mbNav) mbNav.hidden = true;
    const urlInput = document.getElementById('api-url-input');
    if (urlInput) urlInput.value = state.apiUrl;
    if (!state.apiUrl) {
      const drawer = document.getElementById('api-config-drawer');
      const btn = document.getElementById('toggle-api-config-btn');
      if (drawer) drawer.hidden = false;
      if (btn) btn.setAttribute('aria-expanded', 'true');
    }
  }

  function forceLogoutLocal(fromBroadcast) {
    revokeActiveBlobUrls();
    state.token = null;
    state.user = null;
    state.seniorPreviewMode = false;
    state.seniorParentId = '';
    state.activeParentId = 'ALL';
    state.usersCache = [];
    state.auditCache = [];
    state.familyInfo = null;
    state.data = {
      today: new Date().toISOString().slice(0, 10),
      settings: {}, parents: [], medicines: [], todayChecklist: [],
      doseLogs: [], vitals: [], reports: [], appointments: [], summaryStats: {}
    };
    localStorage.removeItem(STORAGE_KEYS.SESSION);
    localStorage.removeItem(STORAGE_KEYS.CACHE); // Shared-device privacy: prevent next role from viewing cached records
    if (!fromBroadcast) broadcastSync('LOGOUT');
    showLoginOverlay();
  }

  async function handleLogout() {
    try {
      if (state.token && state.apiUrl) {
        await apiCall('logout', {}, { ignoreAuthExpiry: true });
      }
    } catch (e) { /* ignore network error on logout */ }
    forceLogoutLocal();
  }

  function applyRBAC() {
    const role = state.user ? state.user.role : '';
    document.querySelectorAll('[data-roles]').forEach((el) => {
      const allowed = String(el.getAttribute('data-roles') || '').split(',').map((s) => s.trim());
      if (allowed.includes(role)) {
        el.hidden = false;
        el.style.removeProperty('display');
      } else {
        el.hidden = true;
        el.style.display = 'none';
      }
    });
  }

  function enterAuthenticatedUI() {
    document.getElementById('login-overlay').hidden = true;
    const role = state.user.role;

    if (role === 'PARENT' || state.seniorPreviewMode) {
      document.getElementById('app-shell').hidden = true;
      document.getElementById('senior-mode-view').hidden = false;
      const mbNav = document.getElementById('mobile-bottom-nav');
      if (mbNav) mbNav.hidden = true;
      document.getElementById('senior-back-admin-btn').hidden = !(role === 'ADMIN' && state.seniorPreviewMode);
      renderSeniorMode();
      return;
    }

    document.getElementById('senior-mode-view').hidden = true;
    document.getElementById('app-shell').hidden = false;
    const mbNav = document.getElementById('mobile-bottom-nav');
    if (mbNav) mbNav.hidden = false;
    document.getElementById('current-user-name').textContent = state.user.fullName || state.user.username;
    const badge = document.getElementById('current-role-badge');
    badge.textContent = getRoleLabel(role);
    badge.className = 'role-badge ' + getRoleBadgeClass(role);
    badge.title = (state.user.fullName || state.user.username) + ' (' + getRoleLabel(role) + ')';

    applyRBAC();

    // Ensure active view is allowed for role
    const defaultView = role === 'ATTENDANT' ? 'schedule' : 'dashboard';
    const viewEl = document.getElementById('view-' + state.activeView);
    const allowedRoles = viewEl ? String(viewEl.getAttribute('data-roles') || '').split(',') : [];
    if (!allowedRoles.includes(role)) {
      state.activeView = defaultView;
    }

    switchView(state.activeView);
    renderAllCaregiverViews();
  }

  function isViewAllowedForRole(viewName) {
    if (!state.user) return false;
    const viewEl = document.getElementById('view-' + viewName);
    if (!viewEl) return false;
    const allowed = String(viewEl.getAttribute('data-roles') || '').split(',').map((s) => s.trim());
    return allowed.includes(state.user.role);
  }

  function switchView(viewName) {
    const target = isViewAllowedForRole(viewName)
      ? viewName
      : (state.user && state.user.role === 'ATTENDANT' ? 'schedule' : 'dashboard');

    state.activeView = target;
    document.querySelectorAll('.app-view').forEach((sec) => {
      sec.classList.toggle('active', sec.id === 'view-' + target);
    });
    document.querySelectorAll('.rail-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-view') === target);
    });
    document.querySelectorAll('.mb-nav-btn[data-mb-view]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-mb-view') === target);
    });
    closeMobileDrawer();

    if (target === 'dashboard') renderDashboardView();
    else if (target === 'schedule') renderScheduleView();
    else if (target === 'medicines') renderMedicinesView();
    else if (target === 'vitals') renderVitalsView();
    else if (target === 'reports') renderReportsView();
    else if (target === 'appointments') { renderAppointmentsView(); fetchPublicHealthFeeds(false); }
    else if (target === 'emergency') renderEmergencyCardsView();
    else if (target === 'settings') renderSettingsView();
    else if (target === 'users' && state.user && state.user.role === 'ADMIN') {
      loadUsersAndAudits();
    }
  }

  function closeMobileDrawer() {
    document.getElementById('sidebar-rail').classList.remove('open');
    document.getElementById('mobile-drawer-backdrop').hidden = true;
    document.getElementById('mobile-menu-btn').setAttribute('aria-expanded', 'false');
  }

  /* ==========================================================================
     5. BOOTSTRAP & PARENT FILTER HELPERS
     ========================================================================== */
  async function refreshBootstrap(silent, forceRefresh) {
    // Request deduplication: reuse active fetch if already running
    if (state.bootstrapPromise && !forceRefresh) {
      return state.bootstrapPromise;
    }

    const reqPayload = { forceRefresh: Boolean(forceRefresh) };
    if (!forceRefresh && state.data && state.data.syncVersion) {
      reqPayload.knownVersion = state.data.syncVersion;
    }

    state.bootstrapPromise = (async () => {
      try {
        const res = await apiCall('get_bootstrap', reqPayload);
        if (res && res.success) {
          // Fast-path: server confirmed cached snapshot is already fresh
          if (res.notModified) {
            state.lastCacheHit = true;
            updateSyncStatusUI();
            if (!silent) showToast('Already up to date (' + state.lastLatencyMs + 'ms).', 'success');
            return;
          }

          state.lastCacheHit = Boolean(res.cached);
          state.data = res;
          saveJson_(STORAGE_KEYS.CACHE, res);
          broadcastSync('DATA_REFRESH');
          const parentIds = (res.parents || []).map((p) => p.ParentID);
          if (state.activeParentId !== 'ALL' && !parentIds.includes(state.activeParentId)) {
            state.activeParentId = 'ALL';
          }
          if (!state.seniorParentId || !parentIds.includes(state.seniorParentId)) {
            state.seniorParentId = parentIds[0] || '';
          }
          if (state.user && (state.user.role === 'PARENT' || state.seniorPreviewMode)) {
            renderSeniorMode();
          } else {
            renderAllCaregiverViews();
          }
          if (!silent) showToast('Synced latest records (' + state.lastLatencyMs + 'ms).', 'success');
        }
      } catch (err) {
        if (!silent) showToast('Using cached records: ' + err.message, 'warning');
        if (state.user && (state.user.role === 'PARENT' || state.seniorPreviewMode)) renderSeniorMode();
        else renderAllCaregiverViews();
      } finally {
        state.bootstrapPromise = null;
      }
    })();

    return state.bootstrapPromise;
  }

  function filterByParent(arr) {
    if (!Array.isArray(arr)) return [];
    if (state.activeParentId === 'ALL') return arr;
    return arr.filter((item) => item.ParentID === state.activeParentId);
  }

  function getParentById(id) {
    return (state.data.parents || []).find((p) => p.ParentID === id) || null;
  }

  function populateParentSelects() {
    const parents = getOnlyParents(state.data.parents || []);
    const ids = ['med-parent', 'vit-parent', 'rep-parent', 'appt-parent'];
    ids.forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      const current = el.value;
      el.innerHTML = parents.map((p) =>
        `<option value="${escapeHtml(p.ParentID)}">${escapeHtml(getMemberDisplayLabel(p))} &mdash; ${escapeHtml(p.FullName)}</option>`
      ).join('');
      if (state.activeParentId !== 'ALL' && parents.some((p) => p.ParentID === state.activeParentId)) {
        el.value = state.activeParentId;
      } else if (current && parents.some((p) => p.ParentID === current)) {
        el.value = current;
      }
    });
  }

  function formatRelativeTime(iso) {
    if (!iso) return 'Not yet';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    const diffMins = Math.floor((Date.now() - d.getTime()) / 60000);
    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return diffMins + 'm ago';
    const hrs = Math.floor(diffMins / 60);
    if (hrs < 24) return hrs + 'h ago';
    return d.toLocaleDateString();
  }

  /* ==========================================================================
     6. RENDER ALL CAREGIVER VIEWS
     ========================================================================== */
  function renderAllCaregiverViews() {
    document.getElementById('top-family-name').textContent =
      (state.data.settings && state.data.settings.family_name) || 'CAREBRIDGE HUB';
    renderParentSwitcher();
    populateParentSelects();
    updateLastCheckInPill();
    updateSyncStatusUI();

    // Fast lazy render: only build DOM for the currently visible view
    const v = state.activeView;
    if (v === 'dashboard') renderDashboardView();
    else if (v === 'schedule') renderScheduleView();
    else if (v === 'medicines') renderMedicinesView();
    else if (v === 'vitals') renderVitalsView();
    else if (v === 'reports') renderReportsView();
    else if (v === 'appointments') renderAppointmentsView();
    else if (v === 'emergency') renderEmergencyCardsView();
    else if (v === 'settings') renderSettingsView();
    else renderDashboardView();
  }

  function updateLastCheckInPill() {
    const parents = filterByParent(state.data.parents || []);
    const latest = parents
      .map((p) => p.LastCheckInAt)
      .filter(Boolean)
      .sort()
      .pop();
    const el = document.getElementById('last-checkin-text');
    if (el) el.textContent = latest ? formatRelativeTime(latest) : 'None yet';
  }

  function renderParentSwitcher() {
    const bar = document.getElementById('parent-switcher');
    const rail = document.getElementById('rail-parent-avatars');
    const parents = getOnlyParents(state.data.parents || []);

    if (bar) {
      const allLabel = getSwitcherAllLabel(parents);
      let html = `<button type="button" class="parent-pill-btn ${state.activeParentId === 'ALL' ? 'active' : ''}" data-parent="ALL">${escapeHtml(allLabel)}</button>`;
      parents.forEach((p) => {
        const displayLabel = getMemberDisplayLabel(p);
        const roleLabel = getRoleLabel(getMemberRole(p));
        html += `<button type="button" class="parent-pill-btn ${state.activeParentId === p.ParentID ? 'active' : ''}" data-parent="${escapeHtml(p.ParentID)}" title="${escapeHtml(p.FullName + ' (' + roleLabel + ')')}">${escapeHtml(displayLabel)}</button>`;
      });
      bar.innerHTML = html;
      bar.querySelectorAll('[data-parent]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.activeParentId = btn.getAttribute('data-parent');
          renderAllCaregiverViews();
        });
      });
    }

    if (rail) {
      rail.innerHTML = parents.map((p) => {
        const displayLabel = getMemberDisplayLabel(p);
        const initials = getMemberInitials(displayLabel, p.FullName);
        return `<button type="button" class="rail-avatar-btn ${state.activeParentId === p.ParentID ? 'active' : ''}" data-rail-parent="${escapeHtml(p.ParentID)}" title="Filter: ${escapeHtml(p.FullName)} (${escapeHtml(getRoleLabel(getMemberRole(p)))})">${escapeHtml(initials)}</button>`;
      }).join('');
      rail.querySelectorAll('[data-rail-parent]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const pid = btn.getAttribute('data-rail-parent');
          state.activeParentId = state.activeParentId === pid ? 'ALL' : pid;
          renderAllCaregiverViews();
        });
      });
    }
  }

  /* ---- VIEW 1: DASHBOARD ---- */
  function renderDashboardView() {
    const checklist = filterByParent(state.data.todayChecklist || []);
    const meds = filterByParent(state.data.medicines || []);
    const appts = filterByParent(state.data.appointments || []).filter(
      (a) => a.Status === 'UPCOMING' && String(a.Date) >= String(state.data.today)
    );
    const taken = checklist.filter((c) => c.Status === 'TAKEN').length;
    const total = checklist.length;
    const lowStock = meds.filter((m) => m.refillStatus === 'REFILL_SOON' || m.refillStatus === 'OUT_OF_STOCK');

    document.getElementById('kpi-taken-ratio').textContent = taken + '/' + total;
    document.getElementById('kpi-low-stock').textContent = String(lowStock.length);
    document.getElementById('kpi-upcoming-visits').textContent = String(appts.length);

    const pct = total > 0 ? Math.round((taken / total) * 100) : 0;
    document.getElementById('dashboard-progress-fill').style.width = pct + '%';

    // Live Morning Pulse Status Banner
    const pulseBanner = document.getElementById('morning-pulse-banner');
    if (pulseBanner) {
      const activeParents = filterByParent(state.data.parents || []);
      const todayStr = state.data.today;
      const morningTakenParents = new Set(
        (state.data.todayChecklist || [])
          .filter((c) => c.Slot === 'Morning' && c.Status === 'TAKEN')
          .map((c) => c.ParentID)
      );
      const silent = activeParents.filter((p) => {
        const checkedToday = p.LastCheckInAt && String(p.LastCheckInAt).slice(0, 10) === todayStr;
        return !checkedToday && !morningTakenParents.has(p.ParentID);
      });
      const pulseHr = Number((state.data.settings && state.data.settings.morning_pulse_hour) || 10);
      const curHr = new Date().getHours();
      if (activeParents.length > 0 && silent.length > 0) {
        const names = silent.map((p) => p.RelationLabel).join(', ');
        const phone = String((state.data.settings && state.data.settings.emergency_primary_phone) || '').replace(/[^0-9]/g, '');
        const msg = encodeURIComponent(`Namaste! Gentle CareBridge check-in: please tap "I'm Okay Today" or mark your Morning medicine when free. Sending love!`);
        pulseBanner.hidden = false;
        pulseBanner.className = curHr >= pulseHr ? 'pulse-banner is-nudge' : 'pulse-banner';
        pulseBanner.innerHTML = `
          <div class="banner-lead">
            <span class="banner-icon-dot dot-nudge"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg></span>
            <div class="banner-copy">
              <strong>Morning check-in pending</strong>
              <span>No check-in yet for ${escapeHtml(names)}</span>
            </div>
          </div>
          <div class="banner-actions">
            <a href="https://wa.me/${phone}?text=${msg}" target="_blank" rel="noopener noreferrer" class="btn-soft-sm">Nudge</a>
          </div>`;
      } else if (activeParents.length > 0) {
        pulseBanner.hidden = false;
        pulseBanner.className = 'pulse-banner';
        pulseBanner.innerHTML = `
          <div class="banner-lead">
            <span class="banner-icon-dot dot-ok">&#10003;</span>
            <div class="banner-copy">
              <strong>Morning Pulse All Good</strong>
              <span>Mom/Dad checked in or logged Morning dose today</span>
            </div>
          </div>`;
      } else {
        pulseBanner.hidden = true;
      }
    }

    // Refill Banner
    const banner = document.getElementById('dashboard-refill-banner');
    if (lowStock.length > 0) {
      banner.hidden = false;
      const names = lowStock.slice(0, 2).map((m) => `${m.MedicineName.replace(/\s*\(Demo\)/i, '')} (${m.StockQty})`).join(', ');
      const extra = lowStock.length > 2 ? ` +${lowStock.length - 2} more` : '';
      banner.innerHTML = `
        <div class="banner-lead">
          <span class="banner-icon-dot dot-amber"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg></span>
          <div class="banner-copy">
            <strong>${lowStock.length} refill reminder${lowStock.length === 1 ? '' : 's'}</strong>
            <span title="${escapeHtml(lowStock.map((m) => m.MedicineName + ' (' + m.StockQty + ' left)').join(', '))}">${escapeHtml(names + extra)}</span>
          </div>
        </div>
        <div class="banner-actions">
          <button type="button" class="btn-emerald-sm" id="dash-wa-refill-btn">WhatsApp</button>
          <button type="button" class="btn-soft-sm" data-goto="medicines">Manage</button>
        </div>`;
      const waBtn = document.getElementById('dash-wa-refill-btn');
      if (waBtn) waBtn.addEventListener('click', openWhatsAppRefill);
    } else {
      banner.hidden = true;
    }

    // Featured Medicine Carousel Card
    const list = meds.length ? meds : [];
    const dotsEl = document.getElementById('featured-dots');
    if (list.length > 0) {
      if (state.featuredIndex >= list.length) state.featuredIndex = 0;
      const m = list[state.featuredIndex];
      const p = getParentById(m.ParentID);
      document.getElementById('featured-med-visual').innerHTML = renderMedicineThumbHtml(m);
      document.getElementById('featured-eyebrow').textContent = (p ? p.RelationLabel.toUpperCase() : 'MEDICINE') + ' • ' + String(m.MealTiming || '').toUpperCase();
      document.getElementById('featured-counter').textContent = String(state.featuredIndex + 1).padStart(2, '0') + ' / ' + String(list.length).padStart(2, '0');
      document.getElementById('featured-title').textContent = m.MedicineName;
      document.getElementById('featured-desc').textContent = `${m.DosageLabel} • ${m.PillColorName} ${m.PillShape} • ${m.StockQty} ${m.StockUnit} left (~${m.daysRemaining}d)`;
      dotsEl.innerHTML = list.slice(0, 6).map((_, idx) =>
        `<span class="featured-dot ${idx === (state.featuredIndex % 6) ? 'active' : ''}"></span>`
      ).join('');
    } else {
      document.getElementById('featured-med-visual').innerHTML = `<img src="${escapeHtml(getMedicineVisualSVG('Demo', 'capsule', '#0F766E', 'Teal'))}" alt="Pill">`;
      document.getElementById('featured-title').textContent = 'No medicines added yet';
      document.getElementById('featured-desc').textContent = 'Add prescriptions or run Demo DB Setup to explore.';
      dotsEl.innerHTML = '';
    }

    // Next Doses compact list
    const nextDoses = checklist.filter((c) => c.Status === 'PENDING').slice(0, 4);
    document.getElementById('dashboard-next-doses').innerHTML = nextDoses.length
      ? nextDoses.map((item) => `
          <div class="compact-row">
            <div>
              <strong>${escapeHtml(item.MedicineName)}</strong>
              <div class="helper-text">${escapeHtml(item.ParentLabel)} &middot; ${escapeHtml(item.Slot)} &middot; ${escapeHtml(item.MealTiming)}</div>
            </div>
            <button type="button" class="btn-emerald-sm" data-quick-take="${escapeHtml(item.key)}">Taken &#10003;</button>
          </div>`).join('')
      : `<p class="helper-text">All scheduled doses for this view are logged today.</p>`;

    document.querySelectorAll('[data-quick-take]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-quick-take');
        const item = (state.data.todayChecklist || []).find((c) => c.key === key);
        if (item) markDose(item, 'TAKEN');
      });
    });

    // Latest Vitals compact list
    const latestVitals = filterByParent(state.data.vitals || []).slice(0, 4);
    document.getElementById('dashboard-latest-vitals').innerHTML = latestVitals.length
      ? latestVitals.map((v) => {
          const p = getParentById(v.ParentID);
          const bp = v.SystolicBP ? `${v.SystolicBP}/${v.DiastolicBP}` : '--';
          const sug = v.BloodSugar ? `${v.BloodSugar} mg/dL` : '--';
          return `<div class="compact-row">
            <div>
              <strong>${escapeHtml(p ? p.RelationLabel : v.ParentID)} &middot; ${escapeHtml(v.Date)}</strong>
              <div class="helper-text">BP: ${escapeHtml(bp)} &middot; Sugar: ${escapeHtml(sug)}</div>
            </div>
            ${renderTargetBadge(v.CustomFlag)}
          </div>`;
        }).join('')
      : `<p class="helper-text">No readings logged yet.</p>`;

    renderDashboardRoutineSnapshot();
    renderWeatherWidgets();
    fetchParentsWeather();
  }

  /* ---- Daily Routine Helpers & Renderers (Water, Walk, Meals, Sleep & Mood) ---- */
  function getTodayRoutineForParent(parentId) {
    const todayStr = state.data.today;
    const list = state.data.dailyRoutines || [];
    let rec = list.find((r) => r.ParentID === parentId && String(r.Date) === todayStr);
    if (!rec) {
      rec = {
        RoutineID: '',
        Date: todayStr,
        ParentID: parentId,
        WaterGlasses: 0,
        WalkMinutes: 0,
        meals: { breakfast: false, lunch: false, tea: false, dinner: false },
        SleepQuality: '',
        Mood: ''
      };
    } else if (!rec.meals) {
      try { rec.meals = JSON.parse(String(rec.MealsJSON || '{}')); }
      catch (e) { rec.meals = { breakfast: false, lunch: false, tea: false, dinner: false }; }
    }
    return rec;
  }

  function renderMoodEmoji(val, fallback) {
    if (val === 'Good' || val === 'Okay' || val === 'Tired' || val === 'Restless') return val;
    return fallback || '—';
  }

  function renderDashboardRoutineSnapshot() {
    const grid = document.getElementById('dashboard-routine-grid');
    if (!grid) return;
    const parents = getOnlyParents(filterByParent(state.data.parents || []));
    const streaks = state.data.walkStreaks || {};

    if (parents.length === 0) {
      grid.innerHTML = `<p class="helper-text">No parent profiles available.</p>`;
      return;
    }

    grid.innerHTML = parents.map((p, idx) => {
      const r = getTodayRoutineForParent(p.ParentID);
      const streak = Number(streaks[p.ParentID] || 0);
      const water = Number(r.WaterGlasses || 0);
      const walk = Number(r.WalkMinutes || 0);
      const meals = r.meals || {};
      const mealsDone = ['breakfast', 'lunch', 'tea', 'dinner'].filter((k) => meals[k]).length;
      const waterPct = Math.min(100, Math.round((water / 8) * 100));
      const walkPct = Math.min(100, Math.round((walk / 30) * 100));
      const mealPct = Math.min(100, Math.round((mealsDone / 4) * 100));
      const cleanRel = getMemberDisplayLabel(p);
      const roleKey = getMemberRole(p);
      const roleLabel = getRoleLabel(roleKey);
      const initials = getMemberInitials(p.FullName, cleanRel);
      const avatarClass = getMemberAvatarClass(p, idx);
      const sleepTxt = r.SleepQuality || '—';
      const moodTxt = r.Mood || '—';
      const sleepMoodLine = (!r.SleepQuality && !r.Mood) ? 'Not logged' : `${sleepTxt} · ${moodTxt}`;

      const icoDrop = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>';
      const icoWalk = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="13" cy="4" r="2"/><path d="M7 21l3-6 2-3 4 2 2 7M10 15l-2-4 4-3 3 2"/></svg>';
      const icoMeal = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2M7 2v20M21 15V2v0a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7"/></svg>';
      const icoMoon = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';

      return `
        <div class="routine-parent-card">
          <div class="routine-parent-head">
            <div class="routine-parent-identity">
              <div class="routine-avatar ${escapeHtml(avatarClass)}">${escapeHtml(initials)}</div>
              <div>
                <strong>${escapeHtml(cleanRel)} &middot; ${escapeHtml(p.FullName)}</strong>
                <small>${escapeHtml(roleLabel)} &middot; Today&rsquo;s routine</small>
              </div>
            </div>
            <span class="streak-badge ${streak === 0 ? 'is-zero' : ''}">${streak} day${streak === 1 ? '' : 's'} streak</span>
          </div>
          <div class="routine-metrics-row">
            <div class="routine-stat-pill">
              <div class="routine-stat-top"><span style="display:inline-flex;align-items:center;gap:4px;">${icoDrop} Water</span><span>${waterPct}%</span></div>
              <strong>${water} / 8 glasses</strong>
              <div class="routine-mini-bar"><span style="width:${waterPct}%; background:#0F6A63;"></span></div>
            </div>
            <div class="routine-stat-pill">
              <div class="routine-stat-top"><span style="display:inline-flex;align-items:center;gap:4px;">${icoWalk} Walk</span><span>30m goal</span></div>
              <strong>${walk} mins</strong>
              <div class="routine-mini-bar"><span style="width:${walkPct}%; background:#24221F;"></span></div>
            </div>
            <div class="routine-stat-pill">
              <div class="routine-stat-top"><span style="display:inline-flex;align-items:center;gap:4px;">${icoMeal} Meals</span><span>${mealsDone}/4</span></div>
              <strong>${mealsDone === 0 ? 'None logged' : mealsDone + ' / 4 logged'}</strong>
              <div class="routine-mini-bar"><span style="width:${mealPct}%; background:#15803D;"></span></div>
            </div>
            <div class="routine-stat-pill">
              <div class="routine-stat-top"><span style="display:inline-flex;align-items:center;gap:4px;">${icoMoon} Sleep &amp; Mood</span></div>
              <strong style="font-size:13px; color:${!r.SleepQuality && !r.Mood ? 'var(--ink-muted)' : 'var(--ink-primary)'};">${escapeHtml(sleepMoodLine)}</strong>
            </div>
          </div>
        </div>`;
    }).join('');
  }

  async function saveDailyRoutinePatch(parentId, patch) {
    if (!parentId) return;
    if (!Array.isArray(state.data.dailyRoutines)) state.data.dailyRoutines = [];
    const todayStr = state.data.today;
    let rec = state.data.dailyRoutines.find((r) => r.ParentID === parentId && String(r.Date) === todayStr);
    if (!rec) {
      rec = {
        RoutineID: '', Date: todayStr, ParentID: parentId,
        WaterGlasses: 0, WalkMinutes: 0,
        meals: { breakfast: false, lunch: false, tea: false, dinner: false },
        SleepQuality: '', Mood: ''
      };
      state.data.dailyRoutines.push(rec);
    }

    // Instant 0ms optimistic update
    if (patch.WaterGlasses !== undefined) rec.WaterGlasses = patch.WaterGlasses;
    if (patch.WalkMinutes !== undefined) rec.WalkMinutes = patch.WalkMinutes;
    if (patch.SleepQuality !== undefined) rec.SleepQuality = patch.SleepQuality;
    if (patch.Mood !== undefined) rec.Mood = patch.Mood;
    if (patch.meals) rec.meals = Object.assign({}, rec.meals, patch.meals);

    saveJson_(STORAGE_KEYS.CACHE, state.data);
    broadcastSync('ROUTINE_UPDATE', { parentId: parentId, date: todayStr, routine: rec, walkStreakDays: (state.data.walkStreaks && state.data.walkStreaks[parentId]) });
    if (state.user && (state.user.role === 'PARENT' || state.seniorPreviewMode)) renderSeniorRoutine(getParentById(parentId));
    else renderDashboardRoutineSnapshot();

    const payload = { parentId: parentId, date: todayStr, routine: patch };
    try {
      const res = await apiCall('save_daily_routine', payload);
      if (res && res.success) {
        if (res.routine) {
          const idx = state.data.dailyRoutines.findIndex((r) => r.ParentID === parentId && String(r.Date) === todayStr);
          if (idx !== -1) state.data.dailyRoutines[idx] = res.routine;
        }
        if (res.walkStreakDays !== undefined) {
          if (!state.data.walkStreaks) state.data.walkStreaks = {};
          state.data.walkStreaks[parentId] = res.walkStreakDays;
        }
        saveJson_(STORAGE_KEYS.CACHE, state.data);
        broadcastSync('ROUTINE_UPDATE', { parentId: parentId, date: todayStr, routine: res.routine || rec, walkStreakDays: res.walkStreakDays });
        if (state.user && (state.user.role === 'PARENT' || state.seniorPreviewMode)) renderSeniorRoutine(getParentById(parentId));
        else renderDashboardRoutineSnapshot();
      } else {
        throw new Error((res && res.error) || 'Could not save routine');
      }
    } catch (err) {
      if (!navigator.onLine || /Failed to fetch|NetworkError/i.test(String(err.message))) {
        enqueueOfflineAction('save_daily_routine', payload);
        showToast('Saved offline. Will sync automatically.', 'warning');
      } else {
        showToast(err.message, 'error');
      }
    }
  }

  function renderSeniorRoutine(parent) {
    const box = document.getElementById('senior-routine-container');
    if (!box || !parent) return;
    const r = getTodayRoutineForParent(parent.ParentID);
    const meals = r.meals || {};
    const streak = Number((state.data.walkStreaks && state.data.walkStreaks[parent.ParentID]) || 0);

    const icoDropBig = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>';
    const glassesHtml = Array.from({ length: 8 }, (_, idx) => {
      const num = idx + 1;
      const filled = num <= Number(r.WaterGlasses || 0);
      return `<button type="button" class="water-glass-btn ${filled ? 'filled' : ''}" data-water-set="${num}" aria-label="${num} glasses">
        ${icoDropBig}<small>${num}</small>
      </button>`;
    }).join('');

    const mealDefs = [
      { key: 'breakfast', label: 'Breakfast' },
      { key: 'lunch', label: 'Lunch' },
      { key: 'tea', label: 'Evening Tea' },
      { key: 'dinner', label: 'Dinner' }
    ];

    box.innerHTML = `
      <div class="sen-routine-block">
        <div class="sen-routine-head">
          <h3>Water / Hydration (8 Glasses)</h3>
          <span class="pill-tag badge-taken" style="font-size:15px;">${r.WaterGlasses || 0} / 8</span>
        </div>
        <p class="helper-text" style="font-size:15px; margin-bottom:10px;">Tap the number of glasses of water you have had today.</p>
        <div class="water-grid-8">${glassesHtml}</div>
      </div>

      <div class="sen-routine-block">
        <div class="sen-routine-head">
          <h3>Daily Walk / Yoga / Physio</h3>
          <span class="streak-badge ${streak === 0 ? 'is-zero' : ''}" style="font-size:14px;">${streak} day${streak === 1 ? '' : 's'} streak</span>
        </div>
        <p class="helper-text" style="font-size:15px; margin-bottom:10px;">Today: <strong>${r.WalkMinutes || 0} mins</strong> — tap to add minutes:</p>
        <div class="sen-chip-row">
          ${[10, 15, 20, 30].map((m) => `<button type="button" class="sen-toggle-pill" data-walk-add="${m}">+${m} mins</button>`).join('')}
        </div>
        ${r.WalkMinutes > 0 ? `<button type="button" class="inline-arrow-link" id="sen-walk-reset" style="margin-top:8px; font-size:14px;">Reset walk minutes</button>` : ''}
      </div>

      <div class="sen-routine-block">
        <div class="sen-routine-head">
          <h3>Meals Check-in</h3>
        </div>
        <div class="sen-chip-row">
          ${mealDefs.map((md) => `<button type="button" class="sen-toggle-pill ${meals[md.key] ? 'active' : ''}" data-meal-toggle="${md.key}">
            ${meals[md.key] ? '&#10003; ' : ''}${md.label}
          </button>`).join('')}
        </div>
      </div>

      <div class="sen-routine-block">
        <div class="sen-routine-head"><h3>Last Night Sleep</h3></div>
        <div class="sen-emoji-grid">
          ${[{ v: 'Good', l: 'Good' }, { v: 'Okay', l: 'Okay' }, { v: 'Restless', l: 'Restless' }]
            .map((o) => `<button type="button" class="sen-emoji-btn ${r.SleepQuality === o.v ? 'active' : ''}" data-sleep-set="${o.v}">${o.l}</button>`).join('')}
        </div>
      </div>

      <div class="sen-routine-block">
        <div class="sen-routine-head"><h3>How Is Your Mood Today?</h3></div>
        <div class="sen-emoji-grid">
          ${[{ v: 'Good', l: 'Good' }, { v: 'Okay', l: 'Okay' }, { v: 'Tired', l: 'Tired' }]
            .map((o) => `<button type="button" class="sen-emoji-btn ${r.Mood === o.v ? 'active' : ''}" data-mood-set="${o.v}">${o.l}</button>`).join('')}
        </div>
      </div>
    `;

    // Bind instant 1-tap handlers
    box.querySelectorAll('[data-water-set]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const num = Number(btn.getAttribute('data-water-set'));
        const nextVal = Number(r.WaterGlasses || 0) === num ? num - 1 : num;
        saveDailyRoutinePatch(parent.ParentID, { WaterGlasses: Math.max(0, nextVal) });
      });
    });
    box.querySelectorAll('[data-walk-add]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const add = Number(btn.getAttribute('data-walk-add'));
        saveDailyRoutinePatch(parent.ParentID, { WalkMinutes: Math.min(300, Number(r.WalkMinutes || 0) + add) });
      });
    });
    const resetWalk = document.getElementById('sen-walk-reset');
    if (resetWalk) resetWalk.addEventListener('click', () => saveDailyRoutinePatch(parent.ParentID, { WalkMinutes: 0 }));
    box.querySelectorAll('[data-meal-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-meal-toggle');
        saveDailyRoutinePatch(parent.ParentID, { meals: { [key]: !meals[key] } });
      });
    });
    box.querySelectorAll('[data-sleep-set]').forEach((btn) => {
      btn.addEventListener('click', () => saveDailyRoutinePatch(parent.ParentID, { SleepQuality: btn.getAttribute('data-sleep-set') }));
    });
    box.querySelectorAll('[data-mood-set]').forEach((btn) => {
      btn.addEventListener('click', () => saveDailyRoutinePatch(parent.ParentID, { Mood: btn.getAttribute('data-mood-set') }));
    });
  }

  /* ---- VIEW 2: TODAY'S MEDICINE SCHEDULE ---- */
  function renderScheduleView() {
    document.getElementById('schedule-date-badge').textContent = state.data.today || new Date().toISOString().slice(0, 10);
    const checklist = filterByParent(state.data.todayChecklist || []);
    const taken = checklist.filter((c) => c.Status === 'TAKEN').length;
    const overdue = checklist.filter((c) => c.PAST_GRACE).length;
    const total = checklist.length;
    const pct = total > 0 ? Math.round((taken / total) * 100) : 0;

    document.getElementById('schedule-progress-label').textContent = `${taken} of ${total} doses logged`;
    document.getElementById('schedule-overdue-note').textContent = overdue > 0 ? `• ${overdue} Pending / Check-in Overdue` : '';
    document.getElementById('schedule-progress-pct').textContent = pct + '%';
    document.getElementById('schedule-progress-bar').style.width = pct + '%';

    const container = document.getElementById('schedule-groups-container');
    const slotsToShow = state.slotFilter === 'ALL' ? SLOT_ORDER : [state.slotFilter];

    // 1-Tap WhatsApp Overdue Follow-Up Banner (appears automatically when any dose is PAST_GRACE)
    const overdueItems = checklist.filter((c) => c.PAST_GRACE && c.Status === 'PENDING');
    let overdueBannerHtml = '';
    if (overdueItems.length > 0) {
      const waPhone = String((state.data.settings && state.data.settings.emergency_primary_phone) || '').replace(/[^0-9]/g, '');
      const summaryNames = overdueItems.slice(0, 4).map((i) => `${i.ParentLabel}: ${i.MedicineName} (${i.Slot})`).join(', ');
      const extra = overdueItems.length > 4 ? ` +${overdueItems.length - 4} more` : '';
      const waMsg = encodeURIComponent(
        `Gentle CareBridge reminder: ${overdueItems.length} scheduled medicine(s) are still pending past grace time — ${summaryNames}${extra}. Please mark them taken when done.`
      );
      const waHref = waPhone ? `https://wa.me/${waPhone}?text=${waMsg}` : `https://wa.me/?text=${waMsg}`;
      overdueBannerHtml = `
        <div class="pulse-banner is-nudge" style="margin-bottom:14px;">
          <div class="banner-lead">
            <span class="banner-icon-dot dot-nudge"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg></span>
            <div class="banner-copy">
              <strong>${overdueItems.length} dose${overdueItems.length === 1 ? '' : 's'} past grace time</strong>
              <span>${escapeHtml(summaryNames + extra)}</span>
            </div>
          </div>
          <div class="banner-actions">
            <a href="${waHref}" target="_blank" rel="noopener noreferrer" class="btn-emerald-sm">WhatsApp Reminder</a>
          </div>
        </div>`;
    }

    const groupsHtml = slotsToShow.map((slot) => {
      const items = checklist.filter((c) => c.Slot === slot);
      if (items.length === 0) return '';
      const slotTaken = items.filter((c) => c.Status === 'TAKEN').length;
      return `
        <div class="slot-group-card">
          <div class="slot-group-header">
            <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
              <h3>${escapeHtml(slot)}</h3>
              <span class="dual-tz-pill">${escapeHtml(formatDualTimeForHM(SLOT_SAMPLE_TIMES[slot] || '09:00'))}</span>
            </div>
            <span class="pill-tag">${slotTaken} / ${items.length} taken</span>
          </div>
          ${items.map((item) => {
            const statusClass = item.Status === 'TAKEN' ? 'is-taken' : (item.PAST_GRACE ? 'is-overdue' : '');
            const statusBadge = item.Status === 'TAKEN'
              ? `<span class="pill-tag badge-taken">Taken ${escapeHtml(item.ActionTime || '')}</span>`
              : item.Status === 'SKIPPED'
              ? `<span class="pill-tag badge-skipped">Skipped</span>`
              : item.PAST_GRACE
              ? `<span class="pill-tag badge-overdue">Pending / Check-in Overdue</span>`
              : `<span class="pill-tag badge-pending">Pending</span>`;
            return `
              <div class="dose-row ${statusClass}">
                <div class="dose-main">
                  <div class="pill-thumb">${renderMedicineThumbHtml(item)}</div>
                  <div class="dose-info">
                    <h4>${escapeHtml(item.MedicineName)}</h4>
                    <div class="dose-meta-row">
                      <span class="pill-tag">${escapeHtml(item.ParentLabel)}</span>
                      <span>${escapeHtml(item.DosageLabel)}</span>
                      <span>&bull; ${escapeHtml(item.MealTiming)}</span>
                      <span>&bull; <span class="pill-color-dot" style="background:${escapeHtml(item.PillColorHex)}"></span>${escapeHtml(item.PillColorName)} ${escapeHtml(item.PillShape)}</span>
                      ${statusBadge}
                    </div>
                  </div>
                </div>
                <div class="dose-actions">
                  ${item.Status !== 'TAKEN'
                    ? `<button type="button" class="btn-emerald-sm" data-dose-act="TAKEN" data-dose-key="${escapeHtml(item.key)}">Mark Taken &#10003;</button>`
                    : `<button type="button" class="btn-soft-sm" data-dose-act="PENDING" data-dose-key="${escapeHtml(item.key)}">Undo</button>`}
                  ${item.Status !== 'SKIPPED'
                    ? `<button type="button" class="btn-soft-sm" data-dose-act="SKIPPED" data-dose-key="${escapeHtml(item.key)}">Skip</button>`
                    : ''}
                </div>
              </div>`;
          }).join('')}
        </div>`;
    }).join('');

    container.innerHTML = overdueBannerHtml + (groupsHtml || `<div class="surface-card"><p class="helper-text">No medicines scheduled for this selection.</p></div>`);

    container.querySelectorAll('[data-dose-act]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-dose-key');
        const nextStatus = btn.getAttribute('data-dose-act');
        const item = (state.data.todayChecklist || []).find((c) => c.key === key);
        if (item) markDose(item, nextStatus);
      });
    });
  }

  async function markDose(item, newStatus) {
    const prevStatus = item.Status;
    // Optimistic UI update
    item.Status = newStatus;
    item.ActionTime = newStatus === 'PENDING' ? '' : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    item.PAST_GRACE = false;
    if (prevStatus !== 'TAKEN' && newStatus === 'TAKEN') item.StockQty = Math.max(0, Number(item.StockQty || 0) - 1);
    if (prevStatus === 'TAKEN' && newStatus !== 'TAKEN') item.StockQty = Number(item.StockQty || 0) + 1;

    saveJson_(STORAGE_KEYS.CACHE, state.data);
    broadcastSync('DOSE_UPDATE', { key: item.key, status: newStatus, actionTime: item.ActionTime, stockQty: item.StockQty });

    if (state.user.role === 'PARENT' || state.seniorPreviewMode) renderSeniorMode();
    else { renderDashboardView(); renderScheduleView(); }

    const payload = {
      date: item.Date || state.data.today,
      parentId: item.ParentID,
      medicineId: item.MedicineID,
      slot: item.Slot,
      status: newStatus
    };

    try {
      const res = await apiCall('mark_dose', payload);
      if (res && res.success) {
        if (res.medicine) {
          const idx = (state.data.medicines || []).findIndex((m) => m.MedicineID === res.medicine.MedicineID);
          if (idx !== -1) state.data.medicines[idx] = res.medicine;
        }
        saveJson_(STORAGE_KEYS.CACHE, state.data);
        broadcastSync('DOSE_UPDATE', { key: item.key, status: newStatus, actionTime: item.ActionTime, stockQty: item.StockQty, medicine: res.medicine || null });
        showToast(`${item.MedicineName} marked ${newStatus}.`, 'success');
        if (state.user.role === 'PARENT' || state.seniorPreviewMode) renderSeniorMode();
        else renderAllCaregiverViews();
      } else {
        throw new Error((res && res.error) || 'Failed to update dose');
      }
    } catch (err) {
      if (!navigator.onLine || /Failed to fetch|NetworkError/i.test(String(err.message))) {
        enqueueOfflineAction('mark_dose', payload);
        saveJson_(STORAGE_KEYS.CACHE, state.data);
        showToast('Saved offline. Will sync when connection returns.', 'warning');
      } else {
        item.Status = prevStatus;
        showToast(err.message, 'error');
        refreshBootstrap(true);
      }
    }
  }

  /* ---- VIEW 3: MEDICINES & REFILLS ---- */
  function renderMedicinesView() {
    const q = (document.getElementById('med-search-input').value || '').trim().toLowerCase();
    const filter = document.getElementById('med-refill-filter').value || 'ALL';
    const isAdmin = state.user && state.user.role === 'ADMIN';
    let meds = filterByParent(state.data.medicines || []);

    const lowAll = meds.filter((m) => m.refillStatus === 'REFILL_SOON' || m.refillStatus === 'OUT_OF_STOCK');
    const alertBanner = document.getElementById('medicines-refill-alert');
    if (lowAll.length > 0) {
      alertBanner.hidden = false;
      alertBanner.innerHTML = `<div><strong>${lowAll.length} medicine(s)</strong> need refill attention soon (threshold based on daily dose count).</div>
        <button type="button" class="btn-emerald-sm" id="med-banner-wa">Send WhatsApp Order</button>`;
      document.getElementById('med-banner-wa').addEventListener('click', openWhatsAppRefill);
    } else {
      alertBanner.hidden = true;
    }

    if (q) {
      meds = meds.filter((m) =>
        [m.MedicineName, m.PurposeTag, m.PillColorName, m.PillShape, m.PrescribedBy, m.GenericComposition]
          .some((f) => String(f || '').toLowerCase().includes(q))
      );
    }
    if (filter === 'REFILL_NEEDED') {
      meds = meds.filter((m) => m.refillStatus === 'REFILL_SOON' || m.refillStatus === 'OUT_OF_STOCK');
    } else if (filter === 'OK') {
      meds = meds.filter((m) => m.refillStatus === 'OK');
    }

    const grid = document.getElementById('medicines-grid');
    if (meds.length === 0) {
      grid.innerHTML = `<div class="surface-card"><p class="helper-text">No medicines match this filter.</p></div>`;
      return;
    }

    grid.innerHTML = meds.map((m) => {
      const p = getParentById(m.ParentID);
      const badge = m.refillStatus === 'OUT_OF_STOCK'
        ? `<span class="pill-tag badge-oos">Out of Stock</span>`
        : m.refillStatus === 'REFILL_SOON'
        ? `<span class="pill-tag badge-refill">Refill Soon (~${m.daysRemaining}d)</span>`
        : `<span class="pill-tag badge-taken">Stock OK (~${m.daysRemaining}d)</span>`;
      const barPct = Math.min(100, Math.round((m.daysRemaining / 30) * 100));
      const barColor = m.refillStatus === 'OUT_OF_STOCK' ? '#BE123C' : m.refillStatus === 'REFILL_SOON' ? '#D97706' : '#059669';
      return `
        <article class="med-card">
          <div class="med-card-top">
            <div class="med-card-visual">${renderMedicineThumbHtml(m)}</div>
            <div style="flex:1; min-width:0;">
              <h4>${escapeHtml(m.MedicineName)}</h4>
              <div class="helper-text">${escapeHtml(p ? p.RelationLabel : m.ParentID)} &middot; ${escapeHtml(m.DosageLabel)} &middot; ${escapeHtml(m.MealTiming)}</div>
              <div class="dose-meta-row" style="margin-top:6px;">
                <span class="pill-tag"><span class="pill-color-dot" style="background:${escapeHtml(m.PillColorHex)}"></span>${escapeHtml(m.PillColorName)} ${escapeHtml(m.PillShape)}</span>
                ${badge}
              </div>
            </div>
          </div>
          <div>
            <div class="helper-text"><strong>${m.StockQty} ${escapeHtml(m.StockUnit)}</strong> remaining &middot; Slots: ${escapeHtml((m.slots || []).join(', '))}</div>
            <div class="med-stock-bar"><span style="width:${barPct}%; background:${barColor};"></span></div>
          </div>
          ${m.Instructions ? `<p class="helper-text">${escapeHtml(m.Instructions)}</p>` : ''}
          <div class="med-card-actions">
            <button type="button" class="btn-emerald-sm" data-restock-id="${escapeHtml(m.MedicineID)}">+ Restock</button>
            ${isAdmin ? `<button type="button" class="btn-soft-sm" data-edit-med="${escapeHtml(m.MedicineID)}">Edit</button>
              <button type="button" class="btn-danger-sm" data-del-med="${escapeHtml(m.MedicineID)}">Archive</button>` : ''}
          </div>
        </article>`;
    }).join('');

    grid.querySelectorAll('[data-restock-id]').forEach((btn) => {
      btn.addEventListener('click', () => openRestockModal(btn.getAttribute('data-restock-id')));
    });
    grid.querySelectorAll('[data-edit-med]').forEach((btn) => {
      btn.addEventListener('click', () => openMedicineModal(btn.getAttribute('data-edit-med')));
    });
    grid.querySelectorAll('[data-del-med]').forEach((btn) => {
      btn.addEventListener('click', () => archiveMedicine(btn.getAttribute('data-del-med')));
    });
  }

  function openWhatsAppRefill() {
    const low = filterByParent(state.data.medicines || []).filter(
      (m) => m.refillStatus === 'REFILL_SOON' || m.refillStatus === 'OUT_OF_STOCK'
    );
    const medsToOrder = low.length ? low : filterByParent(state.data.medicines || []).slice(0, 5);
    if (medsToOrder.length === 0) {
      showToast('No medicines available to include in refill message.', 'warning');
      return;
    }
    const phone = String((state.data.settings && state.data.settings.local_pharmacy_whatsapp) || '').replace(/[^0-9]/g, '');
    const pharmacy = (state.data.settings && state.data.settings.local_pharmacy_name) || 'Pharmacy';
    const lines = [
      `Hello ${pharmacy},`,
      `Please prepare a refill order for our family (${(state.data.settings && state.data.settings.family_name) || 'CareBridge'}):`,
      ''
    ];
    medsToOrder.forEach((m, i) => {
      const p = getParentById(m.ParentID);
      const suggest = Math.max(15, m.DosesPerDay * 30);
      lines.push(`${i + 1}. ${m.MedicineName} (${p ? p.FullName : ''}) — Qty needed: ${suggest} ${m.StockUnit} [Currently ${m.StockQty} left]`);
    });
    lines.push('', 'Thank you! Please confirm availability & total.');
    const url = `https://wa.me/${phone}?text=${encodeURIComponent(lines.join('\n'))}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  /* ---- VIEW 4: VITALS LOG & PURE-SVG TREND CHARTS ---- */
  function renderTargetBadge(flag) {
    if (flag === 'WITHIN_TARGET') return `<span class="pill-tag badge-within">Within Set Target</span>`;
    if (flag === 'ABOVE_TARGET') return `<span class="pill-tag badge-above">Above Set Target</span>`;
    return `<span class="pill-tag badge-none">No Target Set</span>`;
  }

  function getFilteredVitals(daysOverride) {
    const days = daysOverride || state.vitalsRangeDays || 14;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const cutoffStr = cutoff.toISOString().slice(0, 10);
    return filterByParent(state.data.vitals || []).filter((v) => String(v.Date) >= cutoffStr);
  }

  function renderVitalsView() {
    const vitals = getFilteredVitals();
    const isAdmin = state.user && state.user.role === 'ADMIN';
    const parent = state.activeParentId !== 'ALL' ? getParentById(state.activeParentId) : (state.data.parents || [])[0];

    // Summary KPIs
    const bpList = vitals.filter((v) => Number(v.SystolicBP) > 0);
    const sugList = vitals.filter((v) => Number(v.BloodSugar) > 0);
    const avg = (arr, key) => arr.length ? Math.round(arr.reduce((s, r) => s + Number(r[key] || 0), 0) / arr.length) : '--';
    const latestBp = bpList[0] ? `${bpList[0].SystolicBP}/${bpList[0].DiastolicBP}` : '--';
    const latestSug = sugList[0] ? `${sugList[0].BloodSugar} mg/dL` : '--';

    document.getElementById('vitals-summary-kpis').innerHTML = `
      <div class="mini-kpi-card"><div class="mini-kpi-label">Latest BP</div><div class="mini-kpi-val">${escapeHtml(latestBp)}</div><div class="mini-kpi-sub">${bpList[0] ? escapeHtml(bpList[0].Date) : 'No entries'}</div></div>
      <div class="mini-kpi-card"><div class="mini-kpi-label">Avg BP (${state.vitalsRangeDays}d)</div><div class="mini-kpi-val">${bpList.length ? avg(bpList, 'SystolicBP') + '/' + avg(bpList, 'DiastolicBP') : '--'}</div><div class="mini-kpi-sub">${bpList.length} reading(s)</div></div>
      <div class="mini-kpi-card"><div class="mini-kpi-label">Latest Sugar</div><div class="mini-kpi-val">${escapeHtml(latestSug)}</div><div class="mini-kpi-sub">${sugList[0] ? escapeHtml(sugList[0].SugarType || '') : 'No entries'}</div></div>
      <div class="mini-kpi-card"><div class="mini-kpi-label">Avg Sugar (${state.vitalsRangeDays}d)</div><div class="mini-kpi-val">${sugList.length ? avg(sugList, 'BloodSugar') : '--'}</div><div class="mini-kpi-sub">${sugList.length} reading(s)</div></div>
    `;

    // Pure SVG Charts
    if (parent) {
      document.getElementById('bp-target-caption').textContent =
        parent.BPTargetSysMax ? `Dashed line: Saved target max (${parent.BPTargetSysMax}/${parent.BPTargetDiaMax || '--'} mmHg) for ${parent.RelationLabel}` : 'No BP target set yet.';
      document.getElementById('sugar-target-caption').textContent =
        parent.FastingSugarMax ? `Dashed lines: Saved Fasting (${parent.FastingSugarMax}) / Post-Meal (${parent.PostMealSugarMax || '--'}) mg/dL` : 'No sugar target set yet.';
    }
    document.getElementById('bp-chart-container').innerHTML = buildBPChartSVG(vitals, parent);
    document.getElementById('sugar-chart-container').innerHTML = buildSugarChartSVG(vitals, parent);

    // Table
    const tbody = document.getElementById('vitals-table-body');
    tbody.innerHTML = vitals.length
      ? vitals.map((v) => {
          const p = getParentById(v.ParentID);
          return `<tr>
            <td>${escapeHtml(v.Date)}</td>
            <td><strong>${escapeHtml(p ? p.RelationLabel : v.ParentID)}</strong></td>
            <td>${v.SystolicBP ? escapeHtml(v.SystolicBP + '/' + v.DiastolicBP) : '--'}</td>
            <td>${v.PulseBPM ? escapeHtml(v.PulseBPM) : '--'}</td>
            <td>${v.BloodSugar ? escapeHtml(v.BloodSugar + ' (' + (v.SugarType || 'R') + ')') : '--'}</td>
            <td>${v.SpO2 ? escapeHtml(v.SpO2 + '%') : '--'}</td>
            <td>${v.TempF ? escapeHtml(v.TempF + '°F') : '--'}</td>
            <td>${v.WeightKg ? escapeHtml(v.WeightKg + ' kg') : '--'}</td>
            <td>${renderTargetBadge(v.CustomFlag)}</td>
            <td>${escapeHtml(v.Notes || '')}</td>
            ${isAdmin ? `<td><button type="button" class="btn-danger-sm" data-del-vital="${escapeHtml(v.VitalID)}">Del</button></td>` : ''}
          </tr>`;
        }).join('')
      : `<tr><td colspan="${isAdmin ? 11 : 10}" class="helper-text" style="text-align:center; padding:18px;">No vitals logged in this date range.</td></tr>`;

    tbody.querySelectorAll('[data-del-vital]').forEach((btn) => {
      btn.addEventListener('click', () => deleteVital(btn.getAttribute('data-del-vital')));
    });
  }

  function buildBPChartSVG(vitalsDesc, parent) {
    const pts = vitalsDesc.filter((v) => Number(v.SystolicBP) > 0 && Number(v.DiastolicBP) > 0).slice().reverse();
    if (pts.length === 0) return `<p class="helper-text">Log BP readings to view trend chart.</p>`;

    const W = 520, H = 210, padL = 40, padR = 18, padT = 18, padB = 30;
    const innerW = W - padL - padR, innerH = H - padT - padB;
    const targetSys = parent && Number(parent.BPTargetSysMax) > 0 ? Number(parent.BPTargetSysMax) : null;
    const vals = pts.flatMap((p) => [Number(p.SystolicBP), Number(p.DiastolicBP)]);
    if (targetSys) vals.push(targetSys);
    const minY = Math.max(40, Math.min(...vals) - 10);
    const maxY = Math.max(...vals) + 10;

    const xAt = (i) => pts.length === 1 ? padL + innerW / 2 : padL + (i / (pts.length - 1)) * innerW;
    const yAt = (v) => padT + innerH - ((v - minY) / Math.max(1, maxY - minY)) * innerH;

    const sysPath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(Number(p.SystolicBP)).toFixed(1)}`).join(' ');
    const diaPath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(Number(p.DiastolicBP)).toFixed(1)}`).join(' ');

    const gridLines = [minY, Math.round((minY + maxY) / 2), maxY].map((val) => {
      const y = yAt(val).toFixed(1);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#E5E0D8" stroke-width="1"/>
              <text x="${padL - 6}" y="${Number(y) + 4}" text-anchor="end" font-size="10" fill="#7C756C">${val}</text>`;
    }).join('');

    const targetLine = targetSys
      ? `<line x1="${padL}" y1="${yAt(targetSys).toFixed(1)}" x2="${W - padR}" y2="${yAt(targetSys).toFixed(1)}" stroke="#BE123C" stroke-width="1.3" stroke-dasharray="5 4"/>`
      : '';

    const dots = pts.map((p, i) => `
      <circle cx="${xAt(i).toFixed(1)}" cy="${yAt(Number(p.SystolicBP)).toFixed(1)}" r="3.5" fill="#0F172A"><title>${escapeHtml(p.Date)}: ${p.SystolicBP}/${p.DiastolicBP}</title></circle>
      <circle cx="${xAt(i).toFixed(1)}" cy="${yAt(Number(p.DiastolicBP)).toFixed(1)}" r="3.2" fill="#0F766E"><title>${escapeHtml(p.Date)}: ${p.SystolicBP}/${p.DiastolicBP}</title></circle>
    `).join('');

    const xLabels = `<text x="${padL}" y="${H - 8}" font-size="10" fill="#7C756C">${escapeHtml(pts[0].Date.slice(5))}</text>
      <text x="${W - padR}" y="${H - 8}" text-anchor="end" font-size="10" fill="#7C756C">${escapeHtml(pts[pts.length - 1].Date.slice(5))}</text>`;

    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Blood Pressure Trend Chart">
      ${gridLines}${targetLine}
      <path d="${sysPath}" fill="none" stroke="#0F172A" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="${diaPath}" fill="none" stroke="#0F766E" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      ${dots}${xLabels}
    </svg>`;
  }

  function buildSugarChartSVG(vitalsDesc, parent) {
    const pts = vitalsDesc.filter((v) => Number(v.BloodSugar) > 0).slice().reverse();
    if (pts.length === 0) return `<p class="helper-text">Log blood sugar readings to view trend chart.</p>`;

    const W = 520, H = 210, padL = 40, padR = 18, padT = 18, padB = 30;
    const innerW = W - padL - padR, innerH = H - padT - padB;
    const targetFast = parent && Number(parent.FastingSugarMax) > 0 ? Number(parent.FastingSugarMax) : null;
    const targetPost = parent && Number(parent.PostMealSugarMax) > 0 ? Number(parent.PostMealSugarMax) : null;
    const vals = pts.map((p) => Number(p.BloodSugar));
    if (targetFast) vals.push(targetFast);
    if (targetPost) vals.push(targetPost);
    const minY = Math.max(40, Math.min(...vals) - 12);
    const maxY = Math.max(...vals) + 14;

    const xAt = (i) => pts.length === 1 ? padL + innerW / 2 : padL + (i / (pts.length - 1)) * innerW;
    const yAt = (v) => padT + innerH - ((v - minY) / Math.max(1, maxY - minY)) * innerH;

    const gridLines = [minY, Math.round((minY + maxY) / 2), maxY].map((val) => {
      const y = yAt(val).toFixed(1);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#E5E0D8" stroke-width="1"/>
              <text x="${padL - 6}" y="${Number(y) + 4}" text-anchor="end" font-size="10" fill="#7C756C">${val}</text>`;
    }).join('');

    const fastLine = targetFast
      ? `<line x1="${padL}" y1="${yAt(targetFast).toFixed(1)}" x2="${W - padR}" y2="${yAt(targetFast).toFixed(1)}" stroke="#0F766E" stroke-width="1.2" stroke-dasharray="4 4"/>`
      : '';
    const postLine = targetPost
      ? `<line x1="${padL}" y1="${yAt(targetPost).toFixed(1)}" x2="${W - padR}" y2="${yAt(targetPost).toFixed(1)}" stroke="#D97706" stroke-width="1.2" stroke-dasharray="4 4"/>`
      : '';

    const linePath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(Number(p.BloodSugar)).toFixed(1)}`).join(' ');
    const dots = pts.map((p, i) => {
      const isPost = String(p.SugarType || '').toLowerCase().includes('post');
      const color = isPost ? '#D97706' : '#0F766E';
      return `<circle cx="${xAt(i).toFixed(1)}" cy="${yAt(Number(p.BloodSugar)).toFixed(1)}" r="4.2" fill="${color}" stroke="#FFFFFF" stroke-width="1.2">
        <title>${escapeHtml(p.Date)}: ${p.BloodSugar} mg/dL (${escapeHtml(p.SugarType || 'Random')})</title>
      </circle>`;
    }).join('');

    const xLabels = `<text x="${padL}" y="${H - 8}" font-size="10" fill="#7C756C">${escapeHtml(pts[0].Date.slice(5))}</text>
      <text x="${W - padR}" y="${H - 8}" text-anchor="end" font-size="10" fill="#7C756C">${escapeHtml(pts[pts.length - 1].Date.slice(5))}</text>`;

    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Blood Sugar Trend Chart">
      ${gridLines}${fastLine}${postLine}
      <path d="${linePath}" fill="none" stroke="#94A3B8" stroke-width="1.5" stroke-opacity="0.7"/>
      ${dots}${xLabels}
    </svg>`;
  }

  function csvSafeCell(val) {
    let str = String(val === undefined || val === null ? '' : val);
    if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
    return '"' + str.replace(/"/g, '""') + '"';
  }

  function exportVitalsCSV() {
    const vitals = getFilteredVitals();
    const headers = ['Date', 'Parent', 'SystolicBP', 'DiastolicBP', 'PulseBPM', 'BloodSugar', 'SugarType', 'SpO2', 'TempF', 'WeightKg', 'TargetStatus', 'Notes', 'LoggedBy'];
    const rows = [headers.join(',')];
    vitals.forEach((v) => {
      const p = getParentById(v.ParentID);
      const vals = [
        csvSafeCell(v.Date), csvSafeCell(p ? p.FullName : v.ParentID), csvSafeCell(v.SystolicBP),
        csvSafeCell(v.DiastolicBP), csvSafeCell(v.PulseBPM), csvSafeCell(v.BloodSugar),
        csvSafeCell(v.SugarType), csvSafeCell(v.SpO2), csvSafeCell(v.TempF),
        csvSafeCell(v.WeightKg), csvSafeCell(v.CustomFlag), csvSafeCell(v.Notes),
        csvSafeCell(v.LoggedBy)
      ];
      rows.push(vals.join(','));
    });
    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `carebridge-vitals-${state.data.today}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ---- VIEW 5: LAB REPORTS VAULT ---- */
  function renderReportsView() {
    const q = (document.getElementById('report-search-input').value || '').trim().toLowerCase();
    const cat = document.getElementById('report-category-filter').value || 'ALL';
    const isAdmin = state.user && state.user.role === 'ADMIN';
    let list = filterByParent(state.data.reports || []);

    if (cat !== 'ALL') list = list.filter((r) => r.Category === cat);
    if (q) {
      list = list.filter((r) =>
        [r.Title, r.LabOrDoctorName, r.SummaryNotes, (r.tags || []).join(' ')]
          .some((f) => String(f || '').toLowerCase().includes(q))
      );
    }

    const container = document.getElementById('reports-timeline');
    if (list.length === 0) {
      container.innerHTML = `<div class="surface-card"><p class="helper-text">No reports found in the vault for this filter.</p></div>`;
      return;
    }

    const grouped = {};
    list.forEach((r) => {
      const monthKey = String(r.Date || '').slice(0, 7) || 'Undated';
      if (!grouped[monthKey]) grouped[monthKey] = [];
      grouped[monthKey].push(r);
    });

    container.innerHTML = Object.keys(grouped).sort().reverse().map((mk) => {
      const label = mk === 'Undated' ? 'Undated' : new Date(mk + '-01T00:00:00').toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
      return `<div>
        <h3 class="month-group-title">${escapeHtml(label)}</h3>
        ${grouped[mk].map((r) => {
          const p = getParentById(r.ParentID);
          return `<div class="report-item">
            <div style="flex:1; min-width:220px;">
              <strong>${escapeHtml(r.Title)}</strong>
              <div class="helper-text">${escapeHtml(r.Date)} &middot; ${escapeHtml(p ? p.RelationLabel : r.ParentID)} &middot; ${escapeHtml(r.Category)} &middot; ${escapeHtml(r.LabOrDoctorName || 'Lab')} &middot; ${escapeHtml(r.FileSizeKB || 0)} KB</div>
              <div class="dose-meta-row" style="margin-top:5px;">
                ${(r.tags || []).map((t) => `<span class="pill-tag">${escapeHtml(t)}</span>`).join('')}
                ${r.DriveFileID === 'DEMO_SAMPLE' ? `<span class="pill-tag badge-refill">Sample Placeholder</span>` : `<span class="pill-tag badge-taken">Private Drive</span>`}
              </div>
            </div>
            <div class="btn-row">
              <button type="button" class="btn-teal-sm" data-view-report="${escapeHtml(r.ReportID)}">Preview</button>
              ${isAdmin ? `<button type="button" class="btn-danger-sm" data-del-report="${escapeHtml(r.ReportID)}">Delete</button>` : ''}
            </div>
          </div>`;
        }).join('')}
      </div>`;
    }).join('');

    container.querySelectorAll('[data-view-report]').forEach((btn) => {
      btn.addEventListener('click', () => openReportPreview(btn.getAttribute('data-view-report')));
    });
    container.querySelectorAll('[data-del-report]').forEach((btn) => {
      btn.addEventListener('click', () => deleteReport(btn.getAttribute('data-del-report')));
    });
  }

  async function openReportPreview(reportId) {
    const modal = document.getElementById('report-preview-modal');
    const titleEl = document.getElementById('preview-rep-title');
    const metaEl = document.getElementById('preview-rep-meta');
    const bodyEl = document.getElementById('report-preview-content');
    const dlBtn = document.getElementById('preview-download-btn');

    revokeActiveBlobUrls();
    dlBtn.hidden = true;
    titleEl.textContent = 'Loading private file...';
    metaEl.textContent = '';
    bodyEl.innerHTML = `<p class="helper-text">Fetching securely from Google Drive vault...</p>`;
    modal.showModal();

    try {
      const res = await apiCall('get_report_file', { reportId: reportId });
      if (!res || !res.success) {
        throw new Error((res && res.error) || 'Could not load report.');
      }
      const rep = res.report || {};
      titleEl.textContent = rep.Title || 'Report Preview';
      metaEl.textContent = `${rep.Date || ''} • ${rep.Category || ''} • ${rep.LabOrDoctorName || ''}`;

      if (res.isDemoSample) {
        bodyEl.innerHTML = `<div class="surface-card" style="max-width:520px; text-align:center;">
          <h3 style="margin-bottom:8px;">Sample Demo Report Placeholder</h3>
          <p class="helper-text" style="margin-bottom:12px;">${escapeHtml(rep.SummaryNotes || 'This is sample metadata created during Demo DB Setup.')}</p>
          <p class="helper-text">Upload a real PDF or phone photo in the <strong>Lab Reports Vault</strong> to preview actual private Google Drive files securely right inside this modal.</p>
        </div>`;
        return;
      }

      const binStr = atob(res.base64Data);
      const len = binStr.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = binStr.charCodeAt(i);
      const blob = new Blob([bytes], { type: res.mimeType });
      const blobUrl = URL.createObjectURL(blob);
      state.activeBlobUrls.push(blobUrl);

      dlBtn.href = blobUrl;
      dlBtn.download = res.fileName || 'carebridge-report';
      dlBtn.hidden = false;

      if (String(res.mimeType).startsWith('image/')) {
        bodyEl.innerHTML = `<img src="${blobUrl}" alt="${escapeHtml(rep.Title)}">`;
      } else {
        bodyEl.innerHTML = `<object data="${blobUrl}" type="${escapeHtml(res.mimeType)}">
          <iframe src="${blobUrl}" title="${escapeHtml(rep.Title)}"></iframe>
        </object>`;
      }
    } catch (err) {
      bodyEl.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
    }
  }

  function revokeActiveBlobUrls() {
    while (state.activeBlobUrls.length > 0) {
      URL.revokeObjectURL(state.activeBlobUrls.pop());
    }
  }

  /* ---- Client-side Image Compression for Report Uploads ---- */
  function fileToPreparedBase64(file) {
    return new Promise((resolve, reject) => {
      if (!file.type.startsWith('image/')) {
        const reader = new FileReader();
        reader.onload = () => {
          const b64 = String(reader.result).split(',')[1] || '';
          resolve({ base64Data: b64, mimeType: file.type, fileName: file.name, sizeKB: Math.round(file.size / 1024) });
        };
        reader.onerror = () => reject(new Error('Could not read file.'));
        reader.readAsDataURL(file);
        return;
      }

      const img = new Image();
      const reader = new FileReader();
      reader.onload = (ev) => { img.src = ev.target.result; };
      reader.onerror = () => reject(new Error('Could not read image.'));
      img.onload = () => {
        const maxW = 1600;
        let w = img.width, h = img.height;
        if (w > maxW) {
          h = Math.round((h * maxW) / w);
          w = maxW;
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
        const b64 = dataUrl.split(',')[1] || '';
        resolve({
          base64Data: b64,
          mimeType: 'image/jpeg',
          fileName: file.name.replace(/\.[^.]+$/, '') + '.jpg',
          sizeKB: Math.round((b64.length * 0.75) / 1024)
        });
      };
      reader.readAsDataURL(file);
    });
  }

  /* ---- VIEW 6: DOCTOR VISITS ---- */
  function renderAppointmentsView() {
    const isAdmin = state.user && state.user.role === 'ADMIN';
    const list = filterByParent(state.data.appointments || []);
    const container = document.getElementById('appointments-list');

    if (list.length === 0) {
      container.innerHTML = `<div class="surface-card"><p class="helper-text">No doctor visits scheduled yet.</p></div>`;
      return;
    }

    container.innerHTML = list.map((a) => {
      const p = getParentById(a.ParentID);
      const daysDiff = Math.ceil((new Date(a.Date + 'T00:00:00') - new Date(state.data.today + 'T00:00:00')) / 86400000);
      const countdown = a.Status === 'UPCOMING'
        ? (daysDiff === 0 ? 'Today' : daysDiff > 0 ? `In ${daysDiff} day${daysDiff === 1 ? '' : 's'}` : `${Math.abs(daysDiff)}d ago`)
        : a.Status;
      const questions = String(a.QuestionsChecklist || '').split('\n').map((s) => s.trim()).filter(Boolean);
      return `<article class="appt-card">
        <div class="card-header-row" style="margin-bottom:0;">
          <span class="pill-tag ${a.Status === 'UPCOMING' ? 'badge-refill' : 'badge-taken'}">${escapeHtml(countdown)}</span>
          <span class="helper-text">${escapeHtml(a.Date)} &middot; ${escapeHtml(formatDualTimeForHM(a.Time || '10:00'))}</span>
        </div>
        <div>
          <h4 style="margin:0 0 2px; font-size:16px;">${escapeHtml(a.DoctorName)}</h4>
          <div class="helper-text">${escapeHtml(p ? p.RelationLabel : a.ParentID)} &middot; ${escapeHtml(a.Specialty || 'Consultation')} &middot; ${escapeHtml(a.ClinicHospital || '')}</div>
        </div>
        ${a.Purpose ? `<p style="margin:0; font-size:13px;"><strong>Purpose:</strong> ${escapeHtml(a.Purpose)}</p>` : ''}
        ${questions.length ? `<ul class="checklist-preview">${questions.map((q) => `<li>${escapeHtml(q)}</li>`).join('')}</ul>` : ''}
        ${a.PostVisitNotes ? `<div class="helper-text"><strong>Post-Visit Notes:</strong> ${escapeHtml(a.PostVisitNotes)}</div>` : ''}
        <div class="btn-row" style="margin-top:auto;">
          <button type="button" class="btn-soft-sm" data-edit-appt="${escapeHtml(a.ApptID)}">Edit / Notes</button>
          ${isAdmin ? `<button type="button" class="btn-danger-sm" data-del-appt="${escapeHtml(a.ApptID)}">Delete</button>` : ''}
        </div>
      </article>`;
    }).join('');

    container.querySelectorAll('[data-edit-appt]').forEach((btn) => {
      btn.addEventListener('click', () => openApptModal(btn.getAttribute('data-edit-appt')));
    });
    container.querySelectorAll('[data-del-appt]').forEach((btn) => {
      btn.addEventListener('click', () => deleteAppt(btn.getAttribute('data-del-appt')));
    });
  }

  /* ---- VIEW 7: EMERGENCY HEALTH CARD & PRINT RENDERERS ---- */
  function renderEmergencyCardsView() {
    const parents = filterByParent(state.data.parents || []);
    const s = state.data.settings || {};
    const container = document.getElementById('emergency-cards-preview');

    container.innerHTML = parents.map((p) => {
      const meds = (state.data.medicines || []).filter((m) => m.ParentID === p.ParentID);
      return `<article class="emergency-card">
        <div class="card-header-row" style="margin-bottom:0;">
          <div>
            <h3 style="font-family:var(--font-serif); font-size:24px;">${escapeHtml(p.FullName)}</h3>
            <div class="helper-text">${escapeHtml(p.RelationLabel)} &middot; Age ${escapeHtml(p.Age || '--')} &middot; ${escapeHtml(p.Gender || '')}</div>
          </div>
          <span class="pill-tag badge-oos" style="font-size:13px;">${escapeHtml(p.BloodGroup || 'BG --')}</span>
        </div>
        <div class="allergy-callout">Allergies: ${escapeHtml(p.Allergies || 'None documented')}</div>
        <div class="helper-text"><strong>Doctor:</strong> ${escapeHtml(p.PrimaryDoctorName || '--')} (${escapeHtml(p.PrimaryDoctorPhone || '--')})</div>
        <div class="helper-text"><strong>Hospital:</strong> ${escapeHtml(p.HospitalName || '--')}</div>
        <div class="helper-text"><strong>Emergency Contact:</strong> ${escapeHtml(s.emergency_primary_name || '--')} (${escapeHtml(s.emergency_primary_phone || '--')})</div>
        <div class="helper-text"><strong>Active Medicines (${meds.length}):</strong> ${meds.map((m) => escapeHtml(m.MedicineName)).join(', ') || 'None'}</div>
        ${p.EmergencyNote ? `<div class="helper-text"><strong>Note:</strong> ${escapeHtml(p.EmergencyNote)}</div>` : ''}
      </article>`;
    }).join('');
  }

  function printEmergencyCard() {
    const parents = filterByParent(state.data.parents || []);
    const s = state.data.settings || {};
    const target = document.getElementById('print-emergency-card');
    target.innerHTML = parents.map((p) => {
      const meds = (state.data.medicines || []).filter((m) => m.ParentID === p.ParentID);
      return `<div class="print-section" style="page-break-after:always;">
        <div class="print-header">
          <div>
            <h1>EMERGENCY HEALTH CARD &mdash; ${escapeHtml(p.FullName)}</h1>
            <div>${escapeHtml(s.family_name || 'CareBridge Family Health Hub')} &middot; Relation: ${escapeHtml(p.RelationLabel)} &middot; Age: ${escapeHtml(p.Age || '--')} &middot; Blood Group: <strong>${escapeHtml(p.BloodGroup || '--')}</strong></div>
          </div>
          <div style="text-align:right; font-size:9.5pt;">Generated: ${escapeHtml(state.data.today)}</div>
        </div>
        <div class="print-section">
          <div class="print-allergy">ALLERGIES: ${escapeHtml(p.Allergies || 'None documented')}</div>
        </div>
        <div class="print-section print-grid-2">
          <div class="print-box"><strong>Primary Emergency Contact</strong><br>${escapeHtml(s.emergency_primary_name || '--')}<br>${escapeHtml(s.emergency_primary_phone || '--')}</div>
          <div class="print-box"><strong>Primary Doctor &amp; Hospital</strong><br>${escapeHtml(p.PrimaryDoctorName || '--')} (${escapeHtml(p.PrimaryDoctorPhone || '--')})<br>${escapeHtml(p.HospitalName || '--')}</div>
        </div>
        <div class="print-section">
          <h2>Current Medicines (${meds.length})</h2>
          <table class="print-table">
            <thead><tr><th>Medicine</th><th>Dosage</th><th>Timing &amp; Slots</th><th>Visual ID</th></tr></thead>
            <tbody>
              ${meds.map((m) => `<tr>
                <td><strong>${escapeHtml(m.MedicineName)}</strong><br><small>${escapeHtml(m.GenericComposition || '')}</small></td>
                <td>${escapeHtml(m.DosageLabel)}</td>
                <td>${escapeHtml(m.MealTiming)} &middot; ${escapeHtml((m.slots || []).join(', '))}</td>
                <td>${escapeHtml(m.PillColorName)} ${escapeHtml(m.PillShape)}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <div class="print-section print-box"><strong>Emergency Note:</strong> ${escapeHtml(p.EmergencyNote || 'Keep this card accessible.')}</div>
        <div class="print-footer">Personal organizer &amp; reminder summary only &mdash; not a substitute for professional medical advice.</div>
      </div>`;
    }).join('');

    triggerPrintContainer('print-emergency-card');
  }

  function printDoctorSummary() {
    const parent = state.activeParentId !== 'ALL' ? getParentById(state.activeParentId) : (state.data.parents || [])[0];
    if (!parent) { showToast('No parent profile selected.', 'warning'); return; }
    const meds = (state.data.medicines || []).filter((m) => m.ParentID === parent.ParentID);
    const vitals = (state.data.vitals || []).filter((v) => v.ParentID === parent.ParentID).slice(0, 30);
    const target = document.getElementById('print-doctor-summary');

    target.innerHTML = `
      <div class="print-header">
        <div>
          <h1>30-DAY DOCTOR SUMMARY &mdash; ${escapeHtml(parent.FullName)}</h1>
          <div>Age: ${escapeHtml(parent.Age || '--')} &middot; Blood Group: ${escapeHtml(parent.BloodGroup || '--')} &middot; Doctor: ${escapeHtml(parent.PrimaryDoctorName || '--')}</div>
        </div>
        <div style="text-align:right; font-size:9.5pt;">Date: ${escapeHtml(state.data.today)}</div>
      </div>
      <div class="print-section print-allergy">Allergies: ${escapeHtml(parent.Allergies || 'None documented')}</div>
      <div class="print-section print-grid-2">
        <div class="print-box"><strong>Blood Pressure Trend</strong>${buildBPChartSVG(vitals, parent)}</div>
        <div class="print-box"><strong>Blood Sugar Trend</strong>${buildSugarChartSVG(vitals, parent)}</div>
      </div>
      <div class="print-section">
        <h2>Active Medicines (${meds.length})</h2>
        <table class="print-table">
          <thead><tr><th>Medicine</th><th>Dosage</th><th>Timing</th><th>Slots</th><th>Stock</th></tr></thead>
          <tbody>
            ${meds.map((m) => `<tr><td>${escapeHtml(m.MedicineName)}</td><td>${escapeHtml(m.DosageLabel)}</td><td>${escapeHtml(m.MealTiming)}</td><td>${escapeHtml((m.slots || []).join(', '))}</td><td>${m.StockQty} ${escapeHtml(m.StockUnit)}</td></tr>`).join('')}
          </tbody>
        </table>
      </div>
      <div class="print-section">
        <h2>Recent Logged Vitals (Up to 30 entries)</h2>
        <table class="print-table">
          <thead><tr><th>Date</th><th>BP (mmHg)</th><th>Pulse</th><th>Sugar</th><th>SpO2</th><th>Weight</th><th>Notes</th></tr></thead>
          <tbody>
            ${vitals.map((v) => `<tr><td>${escapeHtml(v.Date)}</td><td>${v.SystolicBP ? v.SystolicBP + '/' + v.DiastolicBP : '--'}</td><td>${v.PulseBPM || '--'}</td><td>${v.BloodSugar ? v.BloodSugar + ' (' + v.SugarType + ')' : '--'}</td><td>${v.SpO2 || '--'}</td><td>${v.WeightKg || '--'}</td><td>${escapeHtml(v.Notes || '')}</td></tr>`).join('')}
          </tbody>
        </table>
      </div>
      <div class="print-footer">Organizer &amp; reminder logbook only &mdash; values shown against user-entered targets. Not a medical diagnosis.</div>
    `;
    triggerPrintContainer('print-doctor-summary');
  }

  function triggerPrintContainer(id) {
    document.querySelectorAll('.print-sheet').forEach((el) => el.classList.remove('active-print'));
    const target = document.getElementById(id);
    target.classList.add('active-print');
    setTimeout(() => {
      window.print();
      setTimeout(() => target.classList.remove('active-print'), 500);
    }, 120);
  }

  /* ---- VIEW 8: USERS, RBAC & AUDIT LOGS ---- */
  async function loadUsersAndAudits() {
    try {
      const res = await apiCall('get_users', {});
      if (res && res.success) {
        state.familyInfo = res.family || null;
        state.usersCache = res.users || [];
        state.auditCache = res.auditLogs || [];
        renderUsersTable();
      }
    } catch (err) {
      showToast('Failed to load users: ' + err.message, 'error');
    }
  }

  function renderUsersTable() {
    const codeBadge = document.getElementById('family-join-code-badge');
    const famCode = (state.familyInfo && state.familyInfo.joinCode) ||
      (state.data.settings && state.data.settings.family_join_code) || 'CB-DEMO';
    if (codeBadge) codeBadge.textContent = famCode;
    const tbody = document.getElementById('users-table-body');
    tbody.innerHTML = state.usersCache.map((u) => {
      const statusBadgeClass = u.Status === 'ACTIVE' ? 'badge-taken' : (u.Status === 'PENDING' ? 'badge-refill' : 'badge-oos');
      return `<tr>
        <td><strong>${escapeHtml(u.Username)}</strong></td>
        <td>${escapeHtml(u.FullName)}</td>
        <td>${escapeHtml(u.Email || '--')}</td>
        <td><span class="role-badge ${escapeHtml(getRoleBadgeClass(u.Role))}">${escapeHtml(getRoleLabel(u.Role))}</span></td>
        <td>${escapeHtml(u.LinkedParentIDs)}</td>
        <td><span class="pill-tag ${statusBadgeClass}">${escapeHtml(u.Status)}</span></td>
        <td>${u.LastLogin ? escapeHtml(formatRelativeTime(u.LastLogin)) : 'Never'}</td>
        <td>
          <div class="btn-row">
            ${u.Status === 'PENDING' ? `<button type="button" class="btn-emerald-sm" data-approve-user="${escapeHtml(u.UserID)}">Approve</button>` : ''}
            <button type="button" class="btn-soft-sm" data-edit-user="${escapeHtml(u.UserID)}">Edit / PIN</button>
          </div>
        </td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('[data-edit-user]').forEach((btn) => {
      btn.addEventListener('click', () => openUserModal(btn.getAttribute('data-edit-user')));
    });
    tbody.querySelectorAll('[data-approve-user]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const u = state.usersCache.find((x) => x.UserID === btn.getAttribute('data-approve-user'));
        if (!u) return;
        const linkedDefault = (state.data.parents || []).map((p) => p.ParentID).join(',') || 'ALL';
        try {
          const res = await apiCall('save_user', {
            user: {
              UserID: u.UserID, Username: u.Username, FullName: u.FullName,
              Email: u.Email || '', Role: u.Role, Status: 'ACTIVE',
              LinkedParentIDs: u.LinkedParentIDs && u.LinkedParentIDs !== 'NONE' ? u.LinkedParentIDs : linkedDefault
            }
          });
          if (res && res.success) { showToast(`Approved ${u.Username}!`, 'success'); loadUsersAndAudits(); }
          else throw new Error(res.error);
        } catch (err) { showToast(err.message, 'error'); }
      });
    });

    const auditBody = document.getElementById('audit-table-body');
    auditBody.innerHTML = state.auditCache.map((l) => `<tr>
      <td>${escapeHtml(String(l.Timestamp || '').replace('T', ' ').slice(0, 19))}</td>
      <td>${escapeHtml(l.Username)}</td>
      <td>${escapeHtml(l.Role)}</td>
      <td><strong>${escapeHtml(l.Action)}</strong></td>
      <td>${escapeHtml(l.Details)}</td>
    </tr>`).join('');
  }

  /* ---- VIEW 9: SETTINGS & PARENTS ---- */
  function renderSettingsView() {
    const s = state.data.settings || {};
    const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val !== undefined ? val : ''; };
    setVal('set-family-name', s.family_name);
    setVal('set-emerg-name', s.emergency_primary_name);
    setVal('set-emerg-phone', s.emergency_primary_phone);
    setVal('set-pharmacy-name', s.local_pharmacy_name);
    setVal('set-pharmacy-wa', s.local_pharmacy_whatsapp);
    setVal('set-refill-days', s.default_refill_alert_days || 5);
    setVal('set-grace-mins', s.missed_dose_grace_mins || 90);
    setVal('set-parents-city', state.parentsCity || 'Pune');
    setVal('set-caregiver-tz', s.caregiver_timezone || s.timezone || 'Asia/Kolkata');
    setVal('set-digest-email', s.digest_email || '');
    setVal('set-pulse-hour', s.morning_pulse_hour || 10);
    setVal('set-pulse-email', s.morning_pulse_email || s.digest_email || '');
    setVal('set-missed-email', s.missed_dose_alert_email || s.morning_pulse_email || s.digest_email || '');

    const dNote = document.getElementById('digest-status-note');
    if (dNote) dNote.textContent = s.enable_email_digest ? 'Status: Daily evening digest is ENABLED.' : 'Status: Currently disabled.';
    const pNote = document.getElementById('pulse-status-note');
    if (pNote) pNote.textContent = s.enable_morning_pulse
      ? `Status: Morning Pulse check ENABLED daily at ${s.morning_pulse_hour || 10}:00.`
      : 'Status: Currently disabled.';
    const mNote = document.getElementById('missed-status-note');
    if (mNote) {
      const graceVal = s.missed_dose_grace_mins || 90;
      mNote.textContent = s.enable_missed_dose_alerts
        ? `Status: ENABLED (every 30 mins, grace ${graceVal}m).` + (s.missed_dose_last_sent ? ` Last alert: ${s.missed_dose_last_sent}` : '')
        : `Status: Currently disabled (uses ${graceVal}m grace period from Hub Settings).`;
    }

    const sheetBtn = document.getElementById('open-family-sheet-btn');
    if (sheetBtn) {
      if (s.family_sheet_url) {
        sheetBtn.href = s.family_sheet_url;
        sheetBtn.hidden = false;
      } else {
        sheetBtn.hidden = true;
      }
    }

    const pContainer = document.getElementById('settings-parents-list');
    if (pContainer) {
      const famParents = getOnlyParents(state.data.parents || []);
      if (famParents.length === 0) {
        const jCode = (state.data.settings && state.data.settings.family_join_code) || '';
        pContainer.innerHTML = `<div class="helper-text" style="padding:12px 4px; grid-column:1 / -1;">
          No parent profiles in this family yet. Click <strong>Add Parent Profile</strong> above, or share your Family Join Code${jCode ? ' (<strong>' + escapeHtml(jCode) + '</strong>)' : ''} so a parent can sign up and appear here automatically.
        </div>`;
      } else {
        pContainer.innerHTML = famParents.map((p) => {
          const cleanRel = getMemberDisplayLabel(p);
          const memberRole = getMemberRole(p);
          const roleLabel = getRoleLabel(memberRole);
          const dupTitle = String(p.FullName || '').toLowerCase().includes(String(cleanRel || '').toLowerCase());
          const displayTitle = dupTitle ? p.FullName : `${p.FullName} (${cleanRel})`;
          return `
          <div class="appt-card">
            <div class="profile-card-head">
              <div>
                <h4 style="margin:0 0 2px; font-size:15.5px;">${escapeHtml(displayTitle)}</h4>
                <div class="helper-text">Age ${escapeHtml(p.Age || '--')} &middot; BG ${escapeHtml(p.BloodGroup || '--')}</div>
              </div>
              <span class="role-badge ${escapeHtml(getRoleBadgeClass(memberRole))}">${escapeHtml(roleLabel)}</span>
            </div>
            <div class="helper-text"><strong>Targets:</strong> BP ≤ ${escapeHtml(p.BPTargetSysMax || '--')}/${escapeHtml(p.BPTargetDiaMax || '--')} &middot; Fasting ≤ ${escapeHtml(p.FastingSugarMax || '--')} &middot; Post-Meal ≤ ${escapeHtml(p.PostMealSugarMax || '--')}</div>
            <div class="helper-text"><strong>Doctor:</strong> ${escapeHtml(p.PrimaryDoctorName || '--')}</div>
            <div class="btn-row" style="margin-top:auto; padding-top:10px; border-top:1px solid var(--border-hairline); justify-content:flex-end;">
              <button type="button" class="btn-soft-sm" data-edit-parent="${escapeHtml(p.ParentID)}">Edit</button>
              <button type="button" class="btn-danger-sm" data-remove-parent="${escapeHtml(p.ParentID)}">Remove</button>
            </div>
          </div>`;
        }).join('');
        pContainer.querySelectorAll('[data-edit-parent]').forEach((btn) => {
          btn.addEventListener('click', () => openParentModal(btn.getAttribute('data-edit-parent')));
        });
        pContainer.querySelectorAll('[data-remove-parent]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const p = getParentById(btn.getAttribute('data-remove-parent'));
            if (!p || !confirm(`Remove "${p.FullName}" from tracked profiles & Top Bar?`)) return;
            try {
              const res = await apiCall('save_parent', { parent: Object.assign({}, p, { Status: 'INACTIVE' }) });
              if (res && res.success) {
                showToast('Removed ' + p.RelationLabel + ' from tracked profiles.', 'success');
                refreshBootstrap(true, true);
              } else throw new Error(res.error);
            } catch (err) { showToast(err.message, 'error'); }
          });
        });
      }
    }

    // Auto-populated Family Care Team (Admin, Parents, Co-Caregivers, Attendants)
    const teamContainer = document.getElementById('settings-team-list');
    if (teamContainer) {
      const members = state.data.familyMembers || [];
      if (members.length === 0) {
        teamContainer.innerHTML = `<div class="helper-text" style="padding:10px 4px; grid-column:1 / -1;">No family team members loaded yet. Click Sync Now to refresh.</div>`;
      } else {
        teamContainer.innerHTML = members.map((m) => {
          const roleClass = getRoleBadgeClass(m.Role);
          const roleLabel = getRoleLabel(m.Role);
          const statusClass = m.Status === 'ACTIVE' ? 'badge-taken' : (m.Status === 'PENDING' ? 'badge-refill' : 'badge-oos');
          return `
            <div class="appt-card">
              <div class="card-header-row" style="margin-bottom:0;">
                <div>
                  <h4 style="margin:0; font-size:14px;">${escapeHtml(m.FullName || m.Username)}</h4>
                  <div class="helper-text">@${escapeHtml(m.Username)}${m.Email ? ' &middot; ' + escapeHtml(m.Email) : ''}</div>
                </div>
                <span class="role-badge ${escapeHtml(roleClass)}">${escapeHtml(roleLabel)}</span>
              </div>
              <div class="dose-meta-row" style="margin-top:4px;">
                <span class="pill-tag ${statusClass}">${escapeHtml(m.Status)}</span>
                <span class="helper-text">Access: ${escapeHtml(m.LinkedParentIDs || 'ALL')}</span>
                <span class="helper-text">${m.LastLogin ? 'Last seen ' + escapeHtml(formatRelativeTime(m.LastLogin)) : 'Never logged in'}</span>
              </div>
            </div>`;
        }).join('');
      }
    }
  }

  /* ==========================================================================
     7. DEDICATED SENIOR PARENT MODE RENDERER
     ========================================================================== */
  function renderSeniorMode() {
    const parents = state.data.parents || [];
    if (!state.seniorParentId && parents[0]) state.seniorParentId = parents[0].ParentID;
    const parent = getParentById(state.seniorParentId) || parents[0];

    const hr = new Date().getHours();
    const greet = hr < 12 ? 'Good Morning' : hr < 17 ? 'Good Afternoon' : 'Good Evening';
    document.getElementById('senior-greeting').textContent = greet;
    document.getElementById('senior-parent-heading').textContent = parent ? `${getMemberDisplayLabel(parent)}'s Medicines Today` : 'Daily Medicines';

    const tabsEl = document.getElementById('senior-parent-tabs');
    tabsEl.innerHTML = parents.length > 1
      ? parents.map((p) => `<button type="button" class="senior-tab-btn ${p.ParentID === state.seniorParentId ? 'active' : ''}" data-sen-parent="${escapeHtml(p.ParentID)}">${escapeHtml(getMemberDisplayLabel(p))}</button>`).join('')
      : '';
    tabsEl.querySelectorAll('[data-sen-parent]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.seniorParentId = btn.getAttribute('data-sen-parent');
        renderSeniorMode();
      });
    });

    const lastChk = document.getElementById('senior-last-checkin');
    if (parent && parent.LastCheckInAt) {
      lastChk.textContent = 'Last confirmed: ' + formatRelativeTime(parent.LastCheckInAt);
    } else {
      lastChk.textContent = 'Tap to let your family know you are doing well.';
    }

    const medsToday = (state.data.todayChecklist || []).filter((c) => !parent || c.ParentID === parent.ParentID);
    const medsEl = document.getElementById('senior-medicines-list');
    let html = '';
    SLOT_ORDER.forEach((slot) => {
      const items = medsToday.filter((c) => c.Slot === slot);
      if (items.length === 0) return;
      html += `<h2 class="senior-slot-heading">${escapeHtml(slot)}</h2>`;
      items.forEach((item) => {
        const isTaken = item.Status === 'TAKEN';
        html += `<div class="senior-med-card ${isTaken ? 'taken' : ''}">
          <div class="senior-med-visual">${renderMedicineThumbHtml(item)}</div>
          <div class="senior-med-info">
            <h3>${escapeHtml(item.MedicineName)}</h3>
            <div class="senior-med-meta">
              <span><strong>${escapeHtml(item.DosageLabel)}</strong></span>
              <span>&bull; ${escapeHtml(item.MealTiming)}</span>
              <span>&bull; <span class="pill-color-dot" style="background:${escapeHtml(item.PillColorHex)}"></span>${escapeHtml(item.PillColorName)} ${escapeHtml(item.PillShape)}</span>
            </div>
          </div>
          <div class="senior-card-actions">
            <button type="button" class="senior-taken-btn ${isTaken ? 'is-taken' : ''}" data-sen-take="${escapeHtml(item.key)}">
              ${isTaken ? 'Taken &#10003;' : 'Mark Taken'}
            </button>
          </div>
        </div>`;
      });
    });
    medsEl.innerHTML = html || `<div class="senior-card"><p>No medicines scheduled today.</p></div>`;
    medsEl.querySelectorAll('[data-sen-take]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = (state.data.todayChecklist || []).find((c) => c.key === btn.getAttribute('data-sen-take'));
        if (item) markDose(item, item.Status === 'TAKEN' ? 'PENDING' : 'TAKEN');
      });
    });

    // Read-only reports
    const reps = (state.data.reports || []).filter((r) => !parent || r.ParentID === parent.ParentID).slice(0, 5);
    const repsEl = document.getElementById('senior-reports-list');
    repsEl.innerHTML = reps.length
      ? reps.map((r) => `<button type="button" class="senior-report-btn" data-sen-rep="${escapeHtml(r.ReportID)}">
          <span>${escapeHtml(r.Title)}</span><span>View &rarr;</span>
        </button>`).join('')
      : `<p class="helper-text" style="font-size:16px;">No reports saved yet.</p>`;
    repsEl.querySelectorAll('[data-sen-rep]').forEach((btn) => {
      btn.addEventListener('click', () => openReportPreview(btn.getAttribute('data-sen-rep')));
    });

    // Call buttons
    const s = state.data.settings || {};
    document.getElementById('sen-call-admin').href = 'tel:' + (s.emergency_primary_phone || '');
    document.getElementById('sen-call-doctor').href = 'tel:' + ((parent && parent.PrimaryDoctorPhone) || '');

    // Render Daily Routine & Wellness (Water, Walk, Meals, Sleep & Mood)
    renderSeniorRoutine(parent);
    renderWeatherWidgets();
    fetchParentsWeather();
  }

  /* ==========================================================================
     8. MODAL HELPERS & CRUD SUBMIT HANDLERS
     ========================================================================== */
  function openMedicineModal(medId) {
    populateParentSelects();
    const form = document.getElementById('medicine-form');
    form.reset();
    document.getElementById('med-id').value = '';
    document.getElementById('medicine-modal-title').textContent = medId ? 'Edit Medicine' : 'Add Medicine';

    if (medId) {
      const m = (state.data.medicines || []).find((x) => x.MedicineID === medId);
      if (m) {
        document.getElementById('med-id').value = m.MedicineID;
        document.getElementById('med-parent').value = m.ParentID;
        document.getElementById('med-name').value = m.MedicineName;
        document.getElementById('med-generic').value = m.GenericComposition || '';
        document.getElementById('med-dosage').value = m.DosageLabel || '';
        document.getElementById('med-purpose').value = m.PurposeTag || '';
        document.getElementById('med-timing').value = m.MealTiming || 'After Food';
        document.getElementById('med-shape').value = m.PillShape || 'round';
        document.getElementById('med-color-hex').value = m.PillColorHex || '#60A5FA';
        document.getElementById('med-color-name').value = m.PillColorName || 'Sky Blue';
        document.getElementById('med-image-url').value = m.ImageURL || '';
        document.getElementById('med-stock').value = m.StockQty;
        document.getElementById('med-unit').value = m.StockUnit || 'Tablets';
        document.getElementById('med-alert-days').value = m.RefillAlertDays || 5;
        document.getElementById('med-doctor').value = m.PrescribedBy || '';
        document.getElementById('med-instructions').value = m.Instructions || '';
        document.querySelectorAll('input[name="med-slot"]').forEach((chk) => {
          chk.checked = (m.slots || []).includes(chk.value);
        });
      }
    }
    updateMedModalPreview();
    document.getElementById('medicine-modal').showModal();
  }

  function updateMedModalPreview() {
    const mock = {
      MedicineName: document.getElementById('med-name').value || 'Medicine',
      PillShape: document.getElementById('med-shape').value,
      PillColorHex: document.getElementById('med-color-hex').value,
      PillColorName: document.getElementById('med-color-name').value,
      ImageURL: document.getElementById('med-image-url').value
    };
    document.getElementById('med-modal-visual-preview').innerHTML = renderMedicineThumbHtml(mock);
    document.getElementById('med-modal-preview-label').textContent = `${mock.PillColorName || 'Custom'} ${mock.PillShape}`;
  }

  function openRestockModal(medId) {
    const m = (state.data.medicines || []).find((x) => x.MedicineID === medId);
    if (!m) return;
    document.getElementById('restock-med-id').value = m.MedicineID;
    document.getElementById('restock-med-summary').textContent = `${m.MedicineName} — currently ${m.StockQty} ${m.StockUnit} left (~${m.daysRemaining}d).`;
    document.getElementById('restock-qty').value = 30;
    document.getElementById('restock-modal').showModal();
  }

  async function archiveMedicine(medId) {
    if (!confirm('Archive this medicine? Historical dose logs will be kept safely.')) return;
    try {
      const res = await apiCall('delete_medicine', { medicineId: medId });
      if (res && res.success) {
        showToast('Medicine archived.', 'success');
        refreshBootstrap(true);
      } else throw new Error(res.error);
    } catch (err) { showToast(err.message, 'error'); }
  }

  async function deleteVital(vitalId) {
    if (!confirm('Delete this logged vital entry?')) return;
    try {
      const res = await apiCall('delete_vital', { vitalId: vitalId });
      if (res && res.success) { showToast('Vital entry deleted.', 'success'); refreshBootstrap(true); }
      else throw new Error(res.error);
    } catch (err) { showToast(err.message, 'error'); }
  }

  async function deleteReport(reportId) {
    if (!confirm('Delete this report and move its Drive file to Trash?')) return;
    try {
      const res = await apiCall('delete_report', { reportId: reportId });
      if (res && res.success) { showToast('Report removed.', 'success'); refreshBootstrap(true); }
      else throw new Error(res.error);
    } catch (err) { showToast(err.message, 'error'); }
  }

  function openApptModal(apptId) {
    populateParentSelects();
    document.getElementById('appt-form').reset();
    document.getElementById('appt-id').value = '';
    document.getElementById('appt-date').value = state.data.today;
    document.getElementById('appt-modal-title').textContent = apptId ? 'Edit Doctor Visit' : 'Schedule Doctor Visit';
    if (apptId) {
      const a = (state.data.appointments || []).find((x) => x.ApptID === apptId);
      if (a) {
        document.getElementById('appt-id').value = a.ApptID;
        document.getElementById('appt-parent').value = a.ParentID;
        document.getElementById('appt-status').value = a.Status;
        document.getElementById('appt-date').value = a.Date;
        document.getElementById('appt-time').value = a.Time || '10:30';
        document.getElementById('appt-doctor').value = a.DoctorName;
        document.getElementById('appt-specialty').value = a.Specialty || '';
        document.getElementById('appt-clinic').value = a.ClinicHospital || '';
        document.getElementById('appt-purpose').value = a.Purpose || '';
        document.getElementById('appt-questions').value = a.QuestionsChecklist || '';
        document.getElementById('appt-notes').value = a.PostVisitNotes || '';
      }
    }
    document.getElementById('appt-modal').showModal();
  }

  async function deleteAppt(apptId) {
    if (!confirm('Delete this appointment?')) return;
    try {
      const res = await apiCall('delete_appointment', { apptId: apptId });
      if (res && res.success) { showToast('Appointment deleted.', 'success'); refreshBootstrap(true); }
      else throw new Error(res.error);
    } catch (err) { showToast(err.message, 'error'); }
  }

  function openParentModal(parentId) {
    document.getElementById('parent-form').reset();
    document.getElementById('par-id').value = '';
    document.getElementById('parent-modal-title').textContent = parentId ? 'Edit Parent Profile & Targets' : 'Add Parent Profile';
    if (parentId) {
      const p = getParentById(parentId);
      if (p) {
        document.getElementById('par-id').value = p.ParentID;
        document.getElementById('par-name').value = p.FullName;
        document.getElementById('par-relation').value = p.RelationLabel;
        document.getElementById('par-age').value = p.Age || '';
        document.getElementById('par-gender').value = p.Gender || 'Male';
        document.getElementById('par-blood').value = p.BloodGroup || '';
        document.getElementById('par-allergies').value = p.Allergies || '';
        document.getElementById('par-doc-name').value = p.PrimaryDoctorName || '';
        document.getElementById('par-doc-phone').value = p.PrimaryDoctorPhone || '';
        document.getElementById('par-hospital').value = p.HospitalName || '';
        document.getElementById('par-conditions').value = p.ConditionsNote || '';
        document.getElementById('par-emerg-note').value = p.EmergencyNote || '';
        document.getElementById('par-bp-sys').value = p.BPTargetSysMax || '';
        document.getElementById('par-bp-dia').value = p.BPTargetDiaMax || '';
        document.getElementById('par-sug-fast').value = p.FastingSugarMax || '';
        document.getElementById('par-sug-post').value = p.PostMealSugarMax || '';
      }
    }
    document.getElementById('parent-modal').showModal();
  }

  function openUserModal(userId) {
    document.getElementById('user-form').reset();
    document.getElementById('usr-id').value = '';
    document.getElementById('user-modal-title').textContent = userId ? 'Edit User Account' : 'Add User Account';
    if (userId) {
      const u = state.usersCache.find((x) => x.UserID === userId);
      if (u) {
        document.getElementById('usr-id').value = u.UserID;
        document.getElementById('usr-username').value = u.Username;
        document.getElementById('usr-fullname').value = u.FullName;
        document.getElementById('usr-email').value = u.Email || '';
        document.getElementById('usr-role').value = u.Role;
        document.getElementById('usr-status').value = u.Status;
        document.getElementById('usr-linked').value = u.LinkedParentIDs || 'ALL';
      }
    }
    document.getElementById('user-modal').showModal();
  }

  /* ---- Festival / Travel Pill-Box Packer ---- */
  function openTravelPackerModal() {
    const sel = document.getElementById('tp-parent');
    const parents = state.data.parents || [];
    sel.innerHTML = `<option value="ALL">${escapeHtml(getSwitcherAllLabel(parents))}</option>` + parents.map((p) =>
      `<option value="${escapeHtml(p.ParentID)}">${escapeHtml(getMemberDisplayLabel(p))} — ${escapeHtml(p.FullName)}</option>`
    ).join('');
    if (state.activeParentId !== 'ALL') sel.value = state.activeParentId;
    renderTravelPacker();
    document.getElementById('travel-packer-modal').showModal();
  }

  function renderTravelPacker() {
    const pid = document.getElementById('tp-parent').value || 'ALL';
    const days = Math.max(1, Math.min(60, Number(document.getElementById('tp-days').value || 3)));
    const label = (document.getElementById('tp-label').value || `${days}-Day Trip`).trim();
    const meds = (state.data.medicines || []).filter((m) => pid === 'ALL' || m.ParentID === pid);
    const out = document.getElementById('tp-summary-output');

    if (meds.length === 0) {
      out.innerHTML = `<p class="helper-text">No active medicines found to pack.</p>`;
      return;
    }

    const rows = meds.map((m) => {
      const p = getParentById(m.ParentID);
      const needed = Math.max(1, Number(m.DosesPerDay || 1)) * days;
      const short = needed - Number(m.StockQty || 0);
      return {
        m, parentLabel: p ? p.RelationLabel : m.ParentID,
        needed, stock: Number(m.StockQty || 0), short: short > 0 ? short : 0
      };
    });

    const shortCount = rows.filter((r) => r.short > 0).length;
    out.innerHTML = `
      <div class="card-header-row" style="margin-bottom:8px;">
        <strong>Packing list for: ${escapeHtml(label)} (${days} day${days === 1 ? '' : 's'})</strong>
        ${shortCount > 0 ? `<span class="pill-tag badge-oos">${shortCount} item(s) short in stock</span>` : `<span class="pill-tag badge-taken">Enough stock for trip</span>`}
      </div>
      <div class="table-scroll">
        <table class="data-table compact">
          <thead><tr><th>&#10003;</th><th>Medicine</th><th>Parent</th><th>Slots</th><th>Pack Qty</th><th>Current Stock</th></tr></thead>
          <tbody>
            ${rows.map((r) => `<tr>
              <td>&#9744;</td>
              <td><strong>${escapeHtml(r.m.MedicineName)}</strong><br><small>${escapeHtml(r.m.PillColorName)} ${escapeHtml(r.m.PillShape)} &middot; ${escapeHtml(r.m.MealTiming)}</small></td>
              <td>${escapeHtml(r.parentLabel)}</td>
              <td>${escapeHtml((r.m.slots || []).join(', '))}</td>
              <td><strong>${r.needed} ${escapeHtml(r.m.StockUnit)}</strong></td>
              <td>${r.short > 0 ? `<span class="pill-tag badge-oos">Have ${r.stock} (buy +${r.short})</span>` : `<span class="pill-tag badge-taken">${r.stock} available</span>`}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>`;
  }

  function printTravelPacker() {
    renderTravelPacker();
    const pid = document.getElementById('tp-parent').value || 'ALL';
    const days = Math.max(1, Math.min(60, Number(document.getElementById('tp-days').value || 3)));
    const label = (document.getElementById('tp-label').value || `${days}-Day Travel`).trim();
    const meds = (state.data.medicines || []).filter((m) => pid === 'ALL' || m.ParentID === pid);
    const target = document.getElementById('print-travel-packer');

    target.innerHTML = `
      <div class="print-header">
        <div>
          <h1>TRAVEL PILL-BOX PACKING CHECKLIST</h1>
          <div>${escapeHtml(label)} &middot; Duration: <strong>${days} Day(s)</strong></div>
        </div>
        <div style="text-align:right; font-size:9.5pt;">Printed: ${escapeHtml(state.data.today)}</div>
      </div>
      <div class="print-section">
        <table class="print-table">
          <thead><tr><th style="width:32px;">&#10003;</th><th>Medicine &amp; Visual ID</th><th>Parent</th><th>Slots &amp; Timing</th><th>Pack Qty</th><th>Stock Check</th></tr></thead>
          <tbody>
            ${meds.map((m) => {
              const p = getParentById(m.ParentID);
              const needed = Math.max(1, Number(m.DosesPerDay || 1)) * days;
              const short = Math.max(0, needed - Number(m.StockQty || 0));
              return `<tr>
                <td style="text-align:center;">&#9744;</td>
                <td><strong>${escapeHtml(m.MedicineName)}</strong><br><small>${escapeHtml(m.PillColorName)} ${escapeHtml(m.PillShape)}</small></td>
                <td>${escapeHtml(p ? p.RelationLabel : m.ParentID)}</td>
                <td>${escapeHtml((m.slots || []).join(', '))} &middot; ${escapeHtml(m.MealTiming)}</td>
                <td><strong>${needed} ${escapeHtml(m.StockUnit)}</strong></td>
                <td>${short > 0 ? 'Short by ' + short : 'OK (' + m.StockQty + ')'}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
      <div class="print-footer">Tip: Keep medicines in original strips &amp; carry copies of prescriptions while traveling.</div>`;
    triggerPrintContainer('print-travel-packer');
  }

  /* ==========================================================================
     9. EVENT BINDINGS & INITIALIZATION
     ========================================================================== */
  function bindEvents() {
    // Dual-Timezone live clock
    const tickClock = () => {
      const el = document.getElementById('top-live-clock');
      if (el) el.textContent = formatDualClock();
    };
    tickClock();
    setInterval(tickClock, 30000);

    // Online / offline sync listeners
    window.addEventListener('online', () => { state.isOnline = true; updateSyncStatusUI(); flushOfflineQueue(); });
    window.addEventListener('offline', () => { state.isOnline = false; updateSyncStatusUI(); });
    document.getElementById('pending-sync-pill').addEventListener('click', flushOfflineQueue);

    // Bind API Setup listeners only if present (removed from public UI)
    const apiToggleBtn = document.getElementById('toggle-api-config-btn');
    if (apiToggleBtn) {
      apiToggleBtn.addEventListener('click', (e) => {
        const drawer = document.getElementById('api-config-drawer');
        if (!drawer) return;
        drawer.hidden = !drawer.hidden;
        e.currentTarget.setAttribute('aria-expanded', String(!drawer.hidden));
      });
    }
    const saveApiBtn = document.getElementById('save-api-url-btn');
    if (saveApiBtn) {
      saveApiBtn.addEventListener('click', () => {
        const val = document.getElementById('api-url-input').value.trim();
        state.apiUrl = val;
        localStorage.setItem(STORAGE_KEYS.API_URL, val);
        document.getElementById('api-config-status').textContent = val ? 'Web App URL saved locally.' : 'Cleared API URL.';
        showToast('API URL saved.', 'success');
      });
    }
    const testApiBtn = document.getElementById('test-api-btn');
    if (testApiBtn) {
      testApiBtn.addEventListener('click', async () => {
        try {
          const res = await apiCall('health', {}, { ignoreAuthExpiry: true });
          document.getElementById('api-config-status').textContent =
            `Connected! (${state.lastLatencyMs}ms) • Initialized: ${res.initialized ? 'Yes' : 'Needs Setup'}`;
        } catch (err) {
          document.getElementById('api-config-status').textContent = 'Error: ' + err.message;
        }
      });
    }
    const setupLoginBtn = document.getElementById('setup-db-login-btn');
    if (setupLoginBtn) {
      setupLoginBtn.addEventListener('click', async () => {
        try {
          const res = await apiCall('setup', {}, { ignoreAuthExpiry: true });
          if (res && res.success) {
            document.getElementById('api-config-status').textContent = 'Setup complete! Demo accounts are ready.';
            showToast('Demo DB initialized in Google Sheets!', 'success');
          } else throw new Error(res.error);
        } catch (err) {
          document.getElementById('api-config-status').textContent = 'Setup note: ' + err.message;
          showToast(err.message, 'error');
        }
      });
    }

    // Demo role chips
    document.querySelectorAll('.role-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        document.getElementById('login-username').value = chip.getAttribute('data-demo-user');
        document.getElementById('login-pin').value = chip.getAttribute('data-demo-pin');
      });
    });

    // PIN Pad
    document.querySelectorAll('[data-pin-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = document.getElementById('login-pin');
        if (input.value.length < 12) input.value += btn.getAttribute('data-pin-key');
      });
    });
    document.querySelectorAll('[data-pin-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = document.getElementById('login-pin');
        if (btn.getAttribute('data-pin-action') === 'clear') input.value = '';
        else input.value = input.value.slice(0, -1);
      });
    });

    // Auth Tabs (Sign In / Sign Up / Forgot PIN)
    const switchAuthTab = (tab) => {
      const titles = { signin: 'Sign In', signup: 'Sign Up', forgot: 'Reset PIN' };
      document.getElementById('auth-panel-title').textContent = titles[tab] || 'Sign In';
      document.querySelectorAll('.auth-tab').forEach((btn) => {
        const active = btn.getAttribute('data-auth-tab') === tab;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      });
      document.getElementById('login-form').hidden = tab !== 'signin';
      document.getElementById('signup-panel').hidden = tab !== 'signup';
      document.getElementById('forgot-panel').hidden = tab !== 'forgot';
      ['login-error', 'signup-error', 'signup-success', 'forgot-error', 'forgot-success'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.hidden = true;
      });
    };
    document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchAuthTab(btn.getAttribute('data-auth-tab')));
    });

    // Sign Up: Create New Family vs Join Existing Family toggle
    const suModeSel = document.getElementById('su-family-mode');
    if (suModeSel) {
      suModeSel.addEventListener('change', () => {
        const isJoin = suModeSel.value === 'join';
        document.getElementById('su-family-name-group').hidden = isJoin;
        document.getElementById('su-join-code-group').hidden = !isJoin;
        document.getElementById('su-role-group').hidden = !isJoin;
      });
    }

    // Sign Up Step 1: Send 6-digit email verification code
    let pendingSignupEmail = '';
    document.getElementById('signup-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('signup-error');
      const okEl = document.getElementById('signup-success');
      errEl.hidden = true; okEl.hidden = true;
      const submitBtn = document.getElementById('signup-submit-btn');
      submitBtn.disabled = true;
      try {
        const emailVal = document.getElementById('su-email').value.trim().toLowerCase();
        const modeVal = document.getElementById('su-family-mode').value || 'create';
        const res = await apiCall('signup', {
          familyMode: modeVal,
          familyName: document.getElementById('su-family-name').value.trim(),
          joinCode: document.getElementById('su-join-code').value.trim().toUpperCase(),
          fullName: document.getElementById('su-fullname').value.trim(),
          username: document.getElementById('su-username').value.trim(),
          email: emailVal,
          requestedRole: modeVal === 'join' ? document.getElementById('su-role').value : 'ADMIN',
          pin: document.getElementById('su-pin').value.trim()
        }, { ignoreAuthExpiry: true });
        if (!res || !res.success) throw new Error((res && res.error) || 'Sign up failed.');
        pendingSignupEmail = emailVal;
        okEl.textContent = res.message;
        okEl.hidden = false;
        document.getElementById('signup-verify-form').hidden = false;
        document.getElementById('su-otp').focus();
        showToast('Verification code sent to your email!', 'success');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        submitBtn.disabled = false;
      }
    });

    // Sign Up Step 2: Verify 6-digit OTP -> create PENDING account & notify Admin
    document.getElementById('signup-verify-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('signup-error');
      const okEl = document.getElementById('signup-success');
      errEl.hidden = true; okEl.hidden = true;
      const btn = document.getElementById('su-verify-btn');
      btn.disabled = true;
      try {
        const emailVal = pendingSignupEmail || document.getElementById('su-email').value.trim().toLowerCase();
        const res = await apiCall('verify_signup_otp', {
          email: emailVal,
          otp: document.getElementById('su-otp').value.trim()
        }, { ignoreAuthExpiry: true });
        if (!res || !res.success) throw new Error((res && res.error) || 'Verification failed.');
        okEl.textContent = res.message;
        okEl.hidden = false;
        const verifiedUser = res.username || document.getElementById('su-username').value.trim().toLowerCase();
        document.getElementById('signup-form').reset();
        document.getElementById('signup-verify-form').reset();
        document.getElementById('signup-verify-form').hidden = true;
        pendingSignupEmail = '';

        // Auto-approved + auto-login straight into the app!
        if (res.token && res.user) {
          state.token = res.token;
          state.user = res.user;
          state.seniorPreviewMode = false;
          saveJson_(STORAGE_KEYS.SESSION, { token: res.token, user: res.user });
          if (res.bootstrap && res.bootstrap.success && !res.bootstrap.notModified) {
            state.data = res.bootstrap;
            saveJson_(STORAGE_KEYS.CACHE, res.bootstrap);
            const parentIds = (res.bootstrap.parents || []).map((p) => p.ParentID);
            state.activeParentId = 'ALL';
            state.seniorParentId = parentIds[0] || '';
          }
          showToast('Email verified! Welcome to CareBridge.', 'success');
          enterAuthenticatedUI();
          return;
        }

        showToast('Account activated! Ready to sign in.', 'success');
        if (res.autoApproved) {
          setTimeout(() => {
            switchAuthTab('signin');
            document.getElementById('login-username').value = verifiedUser;
            document.getElementById('login-pin').focus();
          }, 900);
        }
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });

    // Forgot PIN Step 1: Request 6-digit email OTP
    document.getElementById('forgot-request-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('forgot-error');
      const okEl = document.getElementById('forgot-success');
      errEl.hidden = true; okEl.hidden = true;
      const btn = document.getElementById('fp-send-btn');
      btn.disabled = true;
      try {
        const res = await apiCall('request_pin_reset', {
          identifier: document.getElementById('fp-identifier').value.trim()
        }, { ignoreAuthExpiry: true });
        if (!res || !res.success) throw new Error((res && res.error) || 'Could not send reset code.');
        okEl.textContent = res.message;
        okEl.hidden = false;
        showToast('Check your email for the 6-digit code.', 'success');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });

    // Forgot PIN Step 2: Confirm OTP & set new PIN
    document.getElementById('forgot-confirm-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('forgot-error');
      const okEl = document.getElementById('forgot-success');
      errEl.hidden = true; okEl.hidden = true;
      const btn = document.getElementById('fp-confirm-btn');
      btn.disabled = true;
      try {
        const res = await apiCall('confirm_pin_reset', {
          identifier: document.getElementById('fp-identifier').value.trim(),
          otp: document.getElementById('fp-otp').value.trim(),
          newPin: document.getElementById('fp-new-pin').value.trim()
        }, { ignoreAuthExpiry: true });
        if (!res || !res.success) throw new Error((res && res.error) || 'PIN reset failed.');
        okEl.textContent = res.message;
        okEl.hidden = false;
        document.getElementById('fp-otp').value = '';
        document.getElementById('fp-new-pin').value = '';
        showToast('PIN reset! You can now sign in.', 'success');
        setTimeout(() => switchAuthTab('signin'), 1400);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });

    // Login form
    document.getElementById('login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('login-error');
      errEl.hidden = true;
      const username = document.getElementById('login-username').value.trim();
      const pin = document.getElementById('login-pin').value.trim();
      const submitBtn = document.getElementById('login-submit-btn');
      submitBtn.disabled = true;

      try {
        const res = await apiCall('login', { username: username, pin: pin }, { ignoreAuthExpiry: true });
        if (!res || !res.success) {
          throw new Error((res && res.error) || 'Sign in failed.');
        }
        state.token = res.token;
        state.user = res.user;
        state.seniorPreviewMode = false;
        saveJson_(STORAGE_KEYS.SESSION, { token: res.token, user: res.user });

        // Fast path: use bootstrap snapshot bundled in login response (1 round-trip instead of 2!)
        if (res.bootstrap && res.bootstrap.success && !res.bootstrap.notModified) {
          state.data = res.bootstrap;
          saveJson_(STORAGE_KEYS.CACHE, res.bootstrap);
          const parentIds = (res.bootstrap.parents || []).map((p) => p.ParentID);
          state.activeParentId = 'ALL';
          state.seniorParentId = parentIds[0] || '';
          enterAuthenticatedUI();
        } else {
          enterAuthenticatedUI();
          await refreshBootstrap(true);
        }
        flushOfflineQueue();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        submitBtn.disabled = false;
      }
    });

    // Navigation & logout
    document.querySelectorAll('.rail-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.getAttribute('data-view')));
    });
    document.body.addEventListener('click', (e) => {
      const gotoBtn = e.target.closest('[data-goto]');
      if (gotoBtn) {
        switchView(gotoBtn.getAttribute('data-goto'));
      }
      const openBtn = e.target.closest('[data-open-modal]');
      if (openBtn) {
        const id = openBtn.getAttribute('data-open-modal');
        populateParentSelects();
        if (id === 'vital-modal') document.getElementById('vit-date').value = state.data.today;
        if (id === 'report-modal') document.getElementById('rep-date').value = state.data.today;
        document.getElementById(id).showModal();
      }
      const closeBtn = e.target.closest('[data-close-modal]');
      if (closeBtn) {
        const id = closeBtn.getAttribute('data-close-modal');
        if (id === 'report-preview-modal') revokeActiveBlobUrls();
        document.getElementById(id).close();
      }
    });

    // Close modals on backdrop click & always revoke Blob URLs when preview dialog closes (incl. Esc key)
    document.querySelectorAll('dialog.cb-modal').forEach((dlg) => {
      dlg.addEventListener('click', (e) => {
        if (e.target === dlg) dlg.close();
      });
    });
    const previewDlg = document.getElementById('report-preview-modal');
    if (previewDlg) {
      previewDlg.addEventListener('close', revokeActiveBlobUrls);
    }

    // Mobile drawer & bottom navigation bar
    const toggleDrawer = () => {
      const rail = document.getElementById('sidebar-rail');
      const open = rail.classList.toggle('open');
      document.getElementById('mobile-drawer-backdrop').hidden = !open;
      document.getElementById('mobile-menu-btn').setAttribute('aria-expanded', String(open));
    };
    document.getElementById('mobile-menu-btn').addEventListener('click', toggleDrawer);
    const mbMoreBtn = document.getElementById('mb-more-btn');
    if (mbMoreBtn) mbMoreBtn.addEventListener('click', toggleDrawer);
    document.querySelectorAll('.mb-nav-btn[data-mb-view]').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.getAttribute('data-mb-view')));
    });
    document.getElementById('mobile-drawer-backdrop').addEventListener('click', closeMobileDrawer);

    document.getElementById('logout-btn').addEventListener('click', handleLogout);
    document.getElementById('senior-logout-btn').addEventListener('click', handleLogout);
    document.getElementById('rail-refresh-btn').addEventListener('click', () => refreshBootstrap(false, true));
    document.getElementById('schedule-refresh-btn').addEventListener('click', () => refreshBootstrap(false, true));

    // Senior Mode preview toggle
    document.getElementById('senior-preview-btn').addEventListener('click', () => {
      state.seniorPreviewMode = true;
      enterAuthenticatedUI();
    });
    document.getElementById('senior-back-admin-btn').addEventListener('click', () => {
      state.seniorPreviewMode = false;
      enterAuthenticatedUI();
    });

    // Featured card arrows
    document.getElementById('featured-prev-btn').addEventListener('click', () => {
      const len = filterByParent(state.data.medicines || []).length;
      if (len > 0) { state.featuredIndex = (state.featuredIndex - 1 + len) % len; renderDashboardView(); }
    });
    document.getElementById('featured-next-btn').addEventListener('click', () => {
      const len = filterByParent(state.data.medicines || []).length;
      if (len > 0) { state.featuredIndex = (state.featuredIndex + 1) % len; renderDashboardView(); }
    });

    // Schedule slot filters
    document.querySelectorAll('#schedule-slot-filters .slot-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        document.querySelectorAll('#schedule-slot-filters .slot-chip').forEach((c) => c.classList.remove('active'));
        chip.classList.add('active');
        state.slotFilter = chip.getAttribute('data-slot-filter');
        renderScheduleView();
      });
    });

    // Medicines controls
    document.getElementById('add-medicine-btn').addEventListener('click', () => openMedicineModal(null));
    document.getElementById('whatsapp-refill-btn').addEventListener('click', openWhatsAppRefill);
    document.getElementById('med-search-input').addEventListener('input', renderMedicinesView);
    document.getElementById('med-refill-filter').addEventListener('change', renderMedicinesView);

    // Live pill preview & color presets
    const presetsEl = document.getElementById('med-color-presets');
    presetsEl.innerHTML = PILL_COLOR_PRESETS.map((c) =>
      `<button type="button" class="color-preset-swatch" style="background:${c.hex}" title="${escapeHtml(c.name)}" data-preset-hex="${c.hex}" data-preset-name="${escapeHtml(c.name)}"></button>`
    ).join('');
    presetsEl.querySelectorAll('[data-preset-hex]').forEach((sw) => {
      sw.addEventListener('click', () => {
        document.getElementById('med-color-hex').value = sw.getAttribute('data-preset-hex');
        document.getElementById('med-color-name').value = sw.getAttribute('data-preset-name');
        updateMedModalPreview();
      });
    });
    ['med-name', 'med-shape', 'med-color-hex', 'med-color-name', 'med-image-url'].forEach((id) => {
      document.getElementById(id).addEventListener('input', updateMedModalPreview);
    });

    // Restock quick chips
    document.querySelectorAll('[data-add-qty]').forEach((chip) => {
      chip.addEventListener('click', () => {
        document.getElementById('restock-qty').value = chip.getAttribute('data-add-qty');
      });
    });

    // Vitals range pills & CSV
    document.querySelectorAll('#vitals-range-pills .range-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        document.querySelectorAll('#vitals-range-pills .range-pill').forEach((p) => p.classList.remove('active'));
        pill.classList.add('active');
        state.vitalsRangeDays = Number(pill.getAttribute('data-range'));
        renderVitalsView();
      });
    });
    document.getElementById('export-vitals-csv-btn').addEventListener('click', exportVitalsCSV);

    // Reports filters
    document.getElementById('report-search-input').addEventListener('input', renderReportsView);
    document.getElementById('report-category-filter').addEventListener('change', renderReportsView);

    // Appointments, Emergency print, Users, Parents, Settings
    document.getElementById('add-appt-btn').addEventListener('click', () => openApptModal(null));
    document.getElementById('print-emergency-btn').addEventListener('click', printEmergencyCard);
    document.getElementById('print-doctor-summary-btn').addEventListener('click', printDoctorSummary);
    document.getElementById('add-user-btn').addEventListener('click', () => openUserModal(null));
    const copyJoinBtn = document.getElementById('copy-join-code-btn');
    if (copyJoinBtn) {
      copyJoinBtn.addEventListener('click', async () => {
        const code = document.getElementById('family-join-code-badge').textContent.trim();
        try {
          await navigator.clipboard.writeText(code);
          showToast('Copied Family Join Code: ' + code, 'success');
        } catch (e) {
          showToast('Family Join Code: ' + code, 'info');
        }
      });
    }
    document.getElementById('add-parent-btn').addEventListener('click', () => openParentModal(null));

    // Senior Mode buttons
    document.getElementById('senior-checkin-btn').addEventListener('click', async () => {
      if (!state.seniorParentId) return;
      try {
        const res = await apiCall('parent_checkin', { parentId: state.seniorParentId });
        if (res && res.success) {
          showToast('Thank you! Your family can see you checked in.', 'success');
          refreshBootstrap(true);
        }
      } catch (err) { showToast(err.message, 'error'); }
    });
    document.getElementById('sen-emergency-card-btn').addEventListener('click', () => {
      state.activeParentId = state.seniorParentId || 'ALL';
      printEmergencyCard();
    });

    // Forms: Medicine
    document.getElementById('medicine-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const slots = Array.from(document.querySelectorAll('input[name="med-slot"]:checked')).map((c) => c.value);
      if (slots.length === 0) { showToast('Select at least one time slot.', 'warning'); return; }
      const med = {
        MedicineID: document.getElementById('med-id').value,
        ParentID: document.getElementById('med-parent').value,
        MedicineName: document.getElementById('med-name').value.trim(),
        GenericComposition: document.getElementById('med-generic').value.trim(),
        DosageLabel: document.getElementById('med-dosage').value.trim(),
        PurposeTag: document.getElementById('med-purpose').value.trim(),
        MealTiming: document.getElementById('med-timing').value,
        slots: slots,
        DosesPerDay: slots.length,
        PillShape: document.getElementById('med-shape').value,
        PillColorHex: document.getElementById('med-color-hex').value,
        PillColorName: document.getElementById('med-color-name').value.trim(),
        ImageURL: document.getElementById('med-image-url').value.trim(),
        StockQty: Number(document.getElementById('med-stock').value || 0),
        StockUnit: document.getElementById('med-unit').value,
        RefillAlertDays: Number(document.getElementById('med-alert-days').value || 5),
        PrescribedBy: document.getElementById('med-doctor').value.trim(),
        Instructions: document.getElementById('med-instructions').value.trim()
      };
      try {
        const res = await apiCall('save_medicine', { medicine: med });
        if (res && res.success) {
          document.getElementById('medicine-modal').close();
          showToast('Medicine saved.', 'success');
          refreshBootstrap(true);
        } else throw new Error(res.error);
      } catch (err) { showToast(err.message, 'error'); }
    });

    // Form: Restock
    document.getElementById('restock-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await apiCall('restock_medicine', {
          medicineId: document.getElementById('restock-med-id').value,
          addQty: Number(document.getElementById('restock-qty').value)
        });
        if (res && res.success) {
          document.getElementById('restock-modal').close();
          showToast('Stock updated!', 'success');
          refreshBootstrap(true);
        } else throw new Error(res.error);
      } catch (err) { showToast(err.message, 'error'); }
    });

    // Form: Vital (Caregiver modal)
    document.getElementById('vital-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const vital = {
        ParentID: document.getElementById('vit-parent').value,
        Date: document.getElementById('vit-date').value,
        SystolicBP: document.getElementById('vit-sys').value,
        DiastolicBP: document.getElementById('vit-dia').value,
        PulseBPM: document.getElementById('vit-pulse').value,
        SpO2: document.getElementById('vit-spo2').value,
        BloodSugar: document.getElementById('vit-sugar').value,
        SugarType: document.getElementById('vit-sugar-type').value,
        TempF: document.getElementById('vit-temp').value,
        WeightKg: document.getElementById('vit-weight').value,
        Notes: document.getElementById('vit-notes').value.trim()
      };
      try {
        const res = await apiCall('save_vital', { vital: vital });
        if (res && res.success) {
          document.getElementById('vital-modal').close();
          document.getElementById('vital-form').reset();
          showToast('Vital reading saved.', 'success');
          refreshBootstrap(true);
        } else throw new Error(res.error);
      } catch (err) {
        if (!navigator.onLine || /Failed to fetch|NetworkError/i.test(String(err.message))) {
          enqueueOfflineAction('save_vital', { vital: vital });
          document.getElementById('vital-modal').close();
          showToast('Reading queued offline.', 'warning');
        } else showToast(err.message, 'error');
      }
    });

    // Form: Senior quick vital
    document.getElementById('senior-vital-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const vital = {
        ParentID: state.seniorParentId,
        Date: state.data.today,
        SystolicBP: document.getElementById('sen-sys').value,
        DiastolicBP: document.getElementById('sen-dia').value,
        BloodSugar: document.getElementById('sen-sugar').value,
        SugarType: document.getElementById('sen-sugar-type').value,
        Notes: 'Logged via Senior Parent Mode'
      };
      try {
        const res = await apiCall('save_vital', { vital: vital });
        if (res && res.success) {
          e.target.reset();
          showToast('Reading saved! Thank you.', 'success');
          refreshBootstrap(true);
        } else throw new Error(res.error);
      } catch (err) { showToast(err.message, 'error'); }
    });

    // Form: Report upload (with client-side compression)
    document.getElementById('report-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fileInput = document.getElementById('rep-file');
      const file = fileInput.files && fileInput.files[0];
      if (!file) { showToast('Please choose a PDF or image.', 'warning'); return; }
      const submitBtn = document.getElementById('rep-upload-submit');
      submitBtn.disabled = true;

      try {
        document.getElementById('rep-file-status').textContent = 'Preparing file for private upload...';
        const prepared = await fileToPreparedBase64(file);
        if (prepared.sizeKB > 4600) {
          throw new Error('File is still larger than 4.5 MB. Please upload a smaller scan.');
        }
        const reportMeta = {
          ParentID: document.getElementById('rep-parent').value,
          Date: document.getElementById('rep-date').value,
          Title: document.getElementById('rep-title').value.trim(),
          Category: document.getElementById('rep-category').value,
          LabOrDoctorName: document.getElementById('rep-lab').value.trim(),
          Tags: document.getElementById('rep-tags').value.trim(),
          SummaryNotes: document.getElementById('rep-notes').value.trim()
        };
        const res = await apiCall('upload_report', {
          report: reportMeta,
          base64Data: prepared.base64Data,
          mimeType: prepared.mimeType,
          fileName: prepared.fileName
        });
        if (res && res.success) {
          document.getElementById('report-modal').close();
          document.getElementById('report-form').reset();
          document.getElementById('rep-file-status').textContent = 'Choose a PDF or image (max ~4.5 MB after compression).';
          showToast('Report uploaded to private Drive vault!', 'success');
          refreshBootstrap(true);
        } else throw new Error(res.error);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        submitBtn.disabled = false;
      }
    });

    // Form: Appointment
    document.getElementById('appt-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const appt = {
        ApptID: document.getElementById('appt-id').value,
        ParentID: document.getElementById('appt-parent').value,
        Status: document.getElementById('appt-status').value,
        Date: document.getElementById('appt-date').value,
        Time: document.getElementById('appt-time').value,
        DoctorName: document.getElementById('appt-doctor').value.trim(),
        Specialty: document.getElementById('appt-specialty').value.trim(),
        ClinicHospital: document.getElementById('appt-clinic').value.trim(),
        Purpose: document.getElementById('appt-purpose').value.trim(),
        QuestionsChecklist: document.getElementById('appt-questions').value.trim(),
        PostVisitNotes: document.getElementById('appt-notes').value.trim()
      };
      try {
        const res = await apiCall('save_appointment', { appointment: appt });
        if (res && res.success) {
          document.getElementById('appt-modal').close();
          showToast('Doctor visit saved.', 'success');
          refreshBootstrap(true);
        } else throw new Error(res.error);
      } catch (err) { showToast(err.message, 'error'); }
    });

    // Form: Parent Profile & Thresholds
    document.getElementById('parent-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const parent = {
        ParentID: document.getElementById('par-id').value,
        FullName: document.getElementById('par-name').value.trim(),
        RelationLabel: document.getElementById('par-relation').value.trim(),
        Age: document.getElementById('par-age').value,
        Gender: document.getElementById('par-gender').value,
        BloodGroup: document.getElementById('par-blood').value.trim(),
        Allergies: document.getElementById('par-allergies').value.trim(),
        PrimaryDoctorName: document.getElementById('par-doc-name').value.trim(),
        PrimaryDoctorPhone: document.getElementById('par-doc-phone').value.trim(),
        HospitalName: document.getElementById('par-hospital').value.trim(),
        ConditionsNote: document.getElementById('par-conditions').value.trim(),
        EmergencyNote: document.getElementById('par-emerg-note').value.trim(),
        BPTargetSysMax: document.getElementById('par-bp-sys').value,
        BPTargetDiaMax: document.getElementById('par-bp-dia').value,
        FastingSugarMax: document.getElementById('par-sug-fast').value,
        PostMealSugarMax: document.getElementById('par-sug-post').value
      };
      try {
        const res = await apiCall('save_parent', { parent: parent });
        if (res && res.success) {
          document.getElementById('parent-modal').close();
          showToast('Parent profile & targets saved.', 'success');
          refreshBootstrap(true);
        } else throw new Error(res.error);
      } catch (err) { showToast(err.message, 'error'); }
    });

    // Form: User RBAC
    document.getElementById('user-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const userObj = {
        UserID: document.getElementById('usr-id').value,
        Username: document.getElementById('usr-username').value.trim(),
        FullName: document.getElementById('usr-fullname').value.trim(),
        Role: document.getElementById('usr-role').value,
        Email: document.getElementById('usr-email').value.trim(),
        Status: document.getElementById('usr-status').value,
        LinkedParentIDs: document.getElementById('usr-linked').value.trim() || 'ALL',
        Pin: document.getElementById('usr-pin').value.trim()
      };
      try {
        const res = await apiCall('save_user', { user: userObj });
        if (res && res.success) {
          document.getElementById('user-modal').close();
          showToast(res.message || 'Account saved.', 'success');
          loadUsersAndAudits();
        } else throw new Error(res.error);
      } catch (err) { showToast(err.message, 'error'); }
    });

    // Travel Pill-Box Packer bindings
    document.querySelectorAll('.open-travel-packer-btn').forEach((btn) => {
      btn.addEventListener('click', openTravelPackerModal);
    });
    ['tp-parent', 'tp-days', 'tp-label'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('input', renderTravelPacker);
    });
    document.querySelectorAll('.tp-day-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        document.getElementById('tp-days').value = chip.getAttribute('data-tp-days');
        renderTravelPacker();
      });
    });
    document.getElementById('tp-print-btn').addEventListener('click', printTravelPacker);

    // Auto Missed-Dose Follow-Up trigger buttons
    const enableMissedBtn = document.getElementById('enable-missed-btn');
    if (enableMissedBtn) {
      enableMissedBtn.addEventListener('click', async () => {
        try {
          const res = await apiCall('manage_missed_dose_trigger', {
            enable: true,
            email: document.getElementById('set-missed-email').value.trim()
          });
          if (res && res.success) { showToast(res.message, 'success'); refreshBootstrap(true, true); }
          else throw new Error(res.error);
        } catch (err) { showToast(err.message, 'error'); }
      });
    }
    const testMissedBtn = document.getElementById('test-missed-btn');
    if (testMissedBtn) {
      testMissedBtn.addEventListener('click', async () => {
        testMissedBtn.disabled = true;
        try {
          const res = await apiCall('run_missed_dose_check_now', {});
          if (res && res.success) {
            showToast(res.message || 'Check complete.', res.sent ? 'success' : 'info');
            refreshBootstrap(true, true);
          } else throw new Error((res && res.error) || 'Check failed.');
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          testMissedBtn.disabled = false;
        }
      });
    }
    const disableMissedBtn = document.getElementById('disable-missed-btn');
    if (disableMissedBtn) {
      disableMissedBtn.addEventListener('click', async () => {
        try {
          const res = await apiCall('manage_missed_dose_trigger', { enable: false });
          if (res && res.success) { showToast(res.message, 'success'); refreshBootstrap(true, true); }
          else throw new Error(res.error);
        } catch (err) { showToast(err.message, 'error'); }
      });
    }

    // Morning Pulse Auto-Alert trigger buttons
    document.getElementById('enable-pulse-btn').addEventListener('click', async () => {
      try {
        const res = await apiCall('manage_morning_pulse_trigger', {
          enable: true,
          hour: Number(document.getElementById('set-pulse-hour').value || 10),
          email: document.getElementById('set-pulse-email').value.trim()
        });
        if (res && res.success) { showToast(res.message, 'success'); refreshBootstrap(true); }
        else throw new Error(res.error);
      } catch (err) { showToast(err.message, 'error'); }
    });
    document.getElementById('disable-pulse-btn').addEventListener('click', async () => {
      try {
        const res = await apiCall('manage_morning_pulse_trigger', { enable: false });
        if (res && res.success) { showToast(res.message, 'success'); refreshBootstrap(true); }
        else throw new Error(res.error);
      } catch (err) { showToast(err.message, 'error'); }
    });

    // Quick city change when clicking Dashboard weather pill
    const wPill = document.getElementById('dashboard-weather-pill');
    if (wPill) {
      wPill.addEventListener('click', () => {
        const nextCity = prompt('Enter Parents\' City for Live Weather (Open-Meteo):', state.parentsCity || 'Pune');
        if (nextCity && nextCity.trim()) {
          state.parentsCity = nextCity.trim();
          localStorage.setItem(STORAGE_KEYS.CITY, state.parentsCity);
          fetchParentsWeather(state.parentsCity);
          showToast('Updating weather for ' + state.parentsCity + '...', 'info');
        }
      });
    }

    // Form: Settings
    document.getElementById('settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const cityVal = (document.getElementById('set-parents-city').value || '').trim();
      if (cityVal) {
        state.parentsCity = cityVal;
        localStorage.setItem(STORAGE_KEYS.CITY, cityVal);
        fetchParentsWeather(cityVal);
      }
      try {
        const res = await apiCall('update_settings', {
          settings: {
            family_name: document.getElementById('set-family-name').value.trim(),
            emergency_primary_name: document.getElementById('set-emerg-name').value.trim(),
            emergency_primary_phone: document.getElementById('set-emerg-phone').value.trim(),
            local_pharmacy_name: document.getElementById('set-pharmacy-name').value.trim(),
            local_pharmacy_whatsapp: document.getElementById('set-pharmacy-wa').value.trim(),
            default_refill_alert_days: document.getElementById('set-refill-days').value,
            missed_dose_grace_mins: document.getElementById('set-grace-mins').value,
            caregiver_timezone: document.getElementById('set-caregiver-tz').value
          }
        });
        if (res && res.success) {
          showToast('Settings saved.', 'success');
          refreshBootstrap(true);
        } else throw new Error(res.error);
      } catch (err) { showToast(err.message, 'error'); }
    });

    // Digest trigger toggle
    document.getElementById('enable-digest-btn').addEventListener('click', async () => {
      const email = document.getElementById('set-digest-email').value.trim();
      try {
        const res = await apiCall('manage_digest_trigger', { enable: true, email: email });
        if (res && res.success) { showToast(res.message, 'success'); refreshBootstrap(true); }
        else throw new Error(res.error);
      } catch (err) { showToast(err.message, 'error'); }
    });
    document.getElementById('disable-digest-btn').addEventListener('click', async () => {
      try {
        const res = await apiCall('manage_digest_trigger', { enable: false });
        if (res && res.success) { showToast(res.message, 'success'); refreshBootstrap(true); }
        else throw new Error(res.error);
      } catch (err) { showToast(err.message, 'error'); }
    });

    // Backup & Demo DB setup inside settings
    document.getElementById('export-backup-btn').addEventListener('click', async () => {
      try {
        const res = await apiCall('export_backup_json', {});
        if (res && res.success) {
          const blob = new Blob([JSON.stringify(res.backup, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `carebridge-backup-${state.data.today}.json`;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          showToast('JSON backup downloaded.', 'success');
        } else throw new Error(res.error);
      } catch (err) { showToast(err.message, 'error'); }
    });
    document.getElementById('setup-db-settings-btn').addEventListener('click', async () => {
      try {
        const res = await apiCall('setup', {});
        if (res && res.success) { showToast(res.message, 'success'); refreshBootstrap(true); }
        else throw new Error(res.error);
      } catch (err) { showToast(err.message, 'error'); }
    });
  }

  /* ==========================================================================
     10. PWA INSTALL PROMPT & SERVICE WORKER REGISTRATION
     ========================================================================== */
  function isStandaloneMode() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }

  function isIOSDevice() {
    return /iphone|ipad|ipod/i.test(window.navigator.userAgent);
  }

  function setInstallButtonsVisible(visible) {
    document.querySelectorAll('.pwa-install-btn').forEach((btn) => {
      btn.hidden = !visible;
    });
  }

  function setupPWA() {
    // Register Service Worker safely when served over http/https
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.protocol === 'http:')) {
      navigator.serviceWorker.register('./sw.js').catch(() => { /* ignore registration issues in local dev */ });
    }

    if (isStandaloneMode()) {
      setInstallButtonsVisible(false);
      return;
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      setInstallButtonsVisible(true);
    });

    window.addEventListener('appinstalled', () => {
      state.deferredInstallPrompt = null;
      setInstallButtonsVisible(false);
      showToast('CareBridge installed on your device!', 'success');
    });

    // Show manual instructions button for iOS Safari users
    if (isIOSDevice() && !isStandaloneMode()) {
      setInstallButtonsVisible(true);
    }

    document.querySelectorAll('.pwa-install-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (state.deferredInstallPrompt) {
          state.deferredInstallPrompt.prompt();
          const choice = await state.deferredInstallPrompt.userChoice;
          if (choice && choice.outcome === 'accepted') {
            setInstallButtonsVisible(false);
          }
          state.deferredInstallPrompt = null;
        } else if (isIOSDevice()) {
          document.getElementById('ios-install-modal').showModal();
        } else {
          showToast('Use your browser menu to "Install App" or "Add to Home Screen".', 'info');
        }
      });
    });
  }

  function applyInitialHashView() {
    const hash = (window.location.hash || '').replace('#', '').trim();
    if (hash && document.getElementById('view-' + hash)) {
      state.activeView = hash;
    }
  }

  // Silent background cold-start warm-up: wakes Google Apps Script container while user types PIN
  function warmupApiOnLoad() {
    if (!state.apiUrl || !navigator.onLine) return;
    fetch(state.apiUrl + '?action=health', { method: 'GET', cache: 'no-store' })
      .then(() => { /* container is now warm! */ })
      .catch(() => { /* ignore silently */ });
  }

  document.addEventListener('DOMContentLoaded', () => {
    applyInitialHashView();
    bindEvents();
    restoreSession();
    // Defer non-critical background work so initial paint completes in milliseconds
    setTimeout(() => {
      setupPWA();
      warmupApiOnLoad();
      fetchParentsWeather();
    }, 0);
  });
})();
