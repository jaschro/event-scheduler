/* Event Scheduler page. Plain JS, no build step.
 *
 * Safety: every piece of scraped text goes in with textContent, never innerHTML,
 * and only http/https links are rendered (SPEC.md section 6, Safety).
 *
 * Google: the access token lives only in this tab's memory (SPEC.md section 7).
 */
(function () {
  "use strict";

  const CFG = window.APP_CONFIG;
  const STORE_CITY = "es.city";
  const STORE_GCAL = "es.gcal";      // "you were signed in before" flag (no token), localStorage
  const SESSION_TOKEN = "es.gtoken"; // only when CFG.keepTokenInTab: token + expiry, sessionStorage
  const DAY_MIN = 24 * 60;
  const SCOPE = "https://www.googleapis.com/auth/calendar.events";
  const CAL_API = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
  const PRIVATE_KEY = "eventSchedulerId"; // private extended property on events we add

  // Google Calendar's 11 event colours, by colorId.
  const GOOGLE_COLORS = {
    1: "#7986cb", 2: "#33b679", 3: "#8e24aa", 4: "#e67c73", 5: "#f6bf26", 6: "#f4511e",
    7: "#039be5", 8: "#616161", 9: "#3f51b5", 10: "#0b8043", 11: "#d50000",
  };

  // ---------- small helpers ----------

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  function safeHref(url) {
    return typeof url === "string" && /^https?:\/\/[^\s]+$/i.test(url) ? url : null;
  }

  function storeGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }

  function storeSet(key, value) {
    try { window.localStorage.setItem(key, value); } catch (e) { /* private mode etc. */ }
  }

  function storeRemove(key) {
    try { window.localStorage.removeItem(key); } catch (e) { /* ignore */ }
  }

  function sessionGet(key) {
    try { return window.sessionStorage.getItem(key); } catch (e) { return null; }
  }

  function sessionSet(key, value) {
    try {
      if (value == null) window.sessionStorage.removeItem(key);
      else window.sessionStorage.setItem(key, value);
    } catch (e) { /* ignore */ }
  }

  // Times are wall-clock ISO strings in the city's zone ("2026-11-04T18:30:00-05:00" or
  // without offset), so the date and minutes can be read straight off the string.
  function wall(iso) {
    return { date: iso.slice(0, 10), min: Number(iso.slice(11, 13)) * 60 + Number(iso.slice(14, 16)) };
  }

  // A moment -> wall-clock "YYYY-MM-DDTHH:MM:SS" in a zone.
  function wallIso(ms, tz) {
    return new Intl.DateTimeFormat("sv-SE", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).format(new Date(ms)).replace(" ", "T");
  }

  function addDays(dateStr, n) {
    const d = new Date(dateStr + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }

  function daysBetween(a, b) {
    return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
  }

  function todayIn(tz) {
    return wallIso(Date.now(), tz).slice(0, 10);
  }

  function fmtMin(min) {
    const m = ((min % DAY_MIN) + DAY_MIN) % DAY_MIN;
    const h = Math.floor(m / 60);
    const mm = m % 60;
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}${mm ? ":" + String(mm).padStart(2, "0") : ""} ${h < 12 ? "AM" : "PM"}`;
  }

  function fmtHour(h) {
    if (h === 0 || h === 24) return "12 AM";
    if (h === 12) return "Noon";
    return `${h % 12} ${h < 12 ? "AM" : "PM"}`;
  }

  function fmtDate(dateStr, opts) {
    return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...opts }).format(new Date(dateStr + "T12:00:00Z"));
  }

  function dayHeading(dateStr, today) {
    const diff = daysBetween(today, dateStr);
    const label = fmtDate(dateStr, { weekday: "long", month: "long", day: "numeric" });
    if (diff === 0) return ["Today", label];
    if (diff === 1) return ["Tomorrow", label];
    return [null, label];
  }

  function kindClass(kind) {
    return "kind-" + String(kind || "other").toLowerCase().replace(/[^a-z]+/g, "-");
  }

  function timeRange(ev) {
    const s = wall(ev.start);
    const short = { weekday: "short", month: "short", day: "numeric" };
    if (ev.all_day) {
      const lastDay = ev.end ? addDays(wall(ev.end).date, -1) : s.date;
      if (lastDay <= s.date) return fmtDate(s.date, short) + " · all day";
      return fmtDate(s.date, { month: "short", day: "numeric" }) + " – " + fmtDate(lastDay, { month: "short", day: "numeric" });
    }
    const day = fmtDate(s.date, short);
    if (!ev.end) return `${day} · ${fmtMin(s.min)}`;
    const e = wall(ev.end);
    if (e.date === s.date) return `${day} · ${fmtMin(s.min)} – ${fmtMin(e.min)}`;
    return `${day} ${fmtMin(s.min)} – ${fmtDate(e.date, short)} ${fmtMin(e.min)}`;
  }

  function priceText(price) {
    if (!price) return null;
    if (price.text) return price.text;
    if (price.free === true) return "Free";
    if (price.min != null) return price.min === 0 ? "Free" : `From $${price.min}`;
    return null;
  }

  // ---------- turning items into per-day pieces ----------
  //
  // An item is {start, end, all_day, startMs?, endMs?}: venue events as they come in
  // events.json, calendar events after toCalItem(). Returns Map(date -> {allDay, timed}),
  // each timed piece {ev, s, e} in minutes of that day.
  function piecesByDay(items, firstDay, lastDay, nowMs, hideEnded) {
    const days = new Map();
    const slot = (d) => {
      if (!days.has(d)) days.set(d, { allDay: [], timed: [] });
      return days.get(d);
    };
    const inRange = (d) => d >= firstDay && d <= lastDay;

    for (const ev of items) {
      const s = wall(ev.start);
      const startMs = ev.startMs != null ? ev.startMs : Date.parse(ev.start);
      const endMs = ev.endMs != null ? ev.endMs : ev.end ? Date.parse(ev.end)
        : startMs + (ev.all_day ? DAY_MIN : CFG.noEndDisplayMinutes) * 60000;
      // Hide venue events that have ended (the data file can be a few days old).
      if (hideEnded && endMs <= nowMs) continue;

      const e = ev.end ? wall(ev.end) : null;
      // Very long timed items (parties through the night, all-day passes) read better in the strip.
      const longTimed = !ev.all_day && ev.end && endMs - startMs >= (CFG.longEventHours || 10) * 3600000;

      if (ev.all_day || longTimed) {
        // All-day and multi-day items go in the strip of every day they cover.
        let last = e ? e.date : s.date;
        if (e && e.min === 0 && last > s.date) last = addDays(e.date, -1);
        for (let d = s.date; d <= last; d = addDays(d, 1)) {
          if (!inRange(d)) continue;
          // One chip per title per venue per day, even if a feed repeats a series.
          const strip = slot(d).allDay;
          if (ev.source && strip.some((p) => p.ev.source === ev.source && p.ev.title === ev.title)) continue;
          strip.push({ ev });
        }
        continue;
      }

      const endDate = e ? e.date : s.date;
      const endMin = e ? e.min : Math.min(DAY_MIN, s.min + CFG.noEndDisplayMinutes);
      if (endDate === s.date || (e && e.min === 0 && daysBetween(s.date, endDate) === 1)) {
        // Same day (an end at exactly midnight counts as the same day).
        const em = endDate === s.date ? endMin : DAY_MIN;
        if (inRange(s.date)) slot(s.date).timed.push({ ev, s: s.min, e: Math.max(em, s.min) });
      } else {
        // Crosses midnight: one piece per day.
        if (inRange(s.date)) slot(s.date).timed.push({ ev, s: s.min, e: DAY_MIN });
        if (inRange(endDate) && endMin > 0) slot(endDate).timed.push({ ev, s: 0, e: endMin, contStart: true });
      }
    }
    return days;
  }

  // ---------- Google-style overlap layout (shared by both columns) ----------
  //
  // Items that start within `sideBySideMinutes` of each other and overlap form a row and
  // split the width side by side. An item that starts later inside a longer one starts a
  // new row, indented from the item it sits in and drawn on top with a thin border.
  // Returns each item with {left, width, z, nested} (left/width as fractions of the column).
  function layoutColumn(items) {
    const minMinutes = CFG.minBlockPx / CFG.pxPerMinute;
    const sorted = items
      .map((it) => ({ ...it, ve: Math.max(it.e, it.s + minMinutes) }))
      .sort((a, b) => a.s - b.s || (b.e - b.s) - (a.e - a.s));

    const rows = [];
    for (const it of sorted) {
      let row = null;
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        if (it.s - r.start >= CFG.sideBySideMinutes) break;
        if (r.items.some((o) => o.ve > it.s)) { row = r; break; }
      }
      if (row) row.items.push(it);
      else rows.push({ start: it.s, items: [it] });
    }

    // Keep crowded times readable, like Google Calendar's "+N more": at most maxLanes side by
    // side and maxDepth levels of nesting; the rest go into one "+N" block that lists them.
    const maxLanes = CFG.maxLanes || 3;
    const maxDepth = CFG.maxDepth || 2;
    const overflow = (list, start) => {
      const evs = list.flatMap((x) => (x.overflow ? x.overflow : [x]));
      return { overflow: evs, s: start, e: start + 30, ve: start + Math.max(30, minMinutes) };
    };

    const placed = [];
    rows.forEach((row, idx) => {
      // The deepest already-placed item still running when this row starts is its parent.
      let parent = null;
      for (const p of placed) {
        if (p.s < row.start && p.ve > row.start && (!parent || p.left > parent.left || (p.left === parent.left && p.z > parent.z))) {
          parent = p;
        }
      }
      const depth = parent ? parent.depth + 1 : 0;
      let items = row.items;
      if (depth > maxDepth && items.length > 1) items = [overflow(items, row.start)];
      else if (items.length > maxLanes) items = items.slice(0, maxLanes - 1).concat([overflow(items.slice(maxLanes - 1), row.start)]);
      const base = parent ? Math.min(parent.left + CFG.nestIndent, 0.75) : 0;
      const width = (1 - base) / items.length;
      items.forEach((it, i) => {
        it.left = base + i * width;
        it.width = width;
        it.z = idx + 1;
        it.depth = depth;
        it.nested = !!parent;
        placed.push(it);
      });
    });
    return placed;
  }

  // ---------- card columns (venue events) ----------
  //
  // Each venue event is a fixed-height card at its start time (title + venue), not a block as
  // tall as its duration. Cards that would touch go into side-by-side columns: each card takes
  // the leftmost free column, and a run of touching cards shares the width equally. Beyond
  // maxCardColumns, the last column becomes "+N more" cards (merged while they touch).
  function layoutCards(items) {
    const h = CFG.cardMinutes || 44;
    const maxCols = Math.max(2, CFG.maxCardColumns || 4);
    const sorted = items
      .map((it) => ({ ...it, e: it.s + h, ve: it.s + h }))
      .sort((a, b) => a.s - b.s || a.ev.title.localeCompare(b.ev.title));

    // 1. Group into runs of touching cards, assigning each to its leftmost free column.
    const runs = [];
    let run = null;
    for (const it of sorted) {
      if (!run || it.s >= run.bottom) {
        run = { items: [], colBottoms: [], bottom: 0 };
        runs.push(run);
      }
      let col = run.colBottoms.findIndex((b) => b <= it.s);
      if (col === -1) {
        col = run.colBottoms.length;
        run.colBottoms.push(0);
      }
      run.colBottoms[col] = it.ve;
      run.bottom = Math.max(run.bottom, it.ve);
      it.col = col;
      run.items.push(it);
    }

    // 2. Size each run; fold extra columns into "+N more" cards in the last column.
    const placed = [];
    for (const r of runs) {
      const cols = Math.min(r.colBottoms.length, maxCols);
      const width = 1 / cols;
      let more = null;
      for (const it of r.items) {
        if (r.colBottoms.length > maxCols && it.col >= maxCols - 1) {
          if (!more || it.s >= more.ve) {
            more = { overflow: [], s: it.s, e: it.s + h, ve: it.s + h, left: (maxCols - 1) * width, width, z: 2 };
            placed.push(more);
          }
          more.overflow.push(it);
          more.e = more.ve = Math.max(more.ve, it.ve);
          continue;
        }
        it.left = it.col * width;
        it.width = width;
        it.z = 1;
        it.nested = false;
        placed.push(it);
      }
    }
    // A "+1 more" would hide a single card behind a click: show that card instead.
    return placed.map((p) => {
      if (!p.overflow || p.overflow.length !== 1) return p;
      return { ...p.overflow[0], left: p.left, width: p.width, z: 1, nested: false };
    });
  }

  // ---------- state ----------

  const state = {
    city: null,
    events: null,
    status: null,
    loadError: null,
    google: {
      token: null,       // access token, memory only
      expiresAt: 0,
      busy: false,
      error: null,
      cal: null,         // [calendar items] once loaded
      added: new Set(),  // venue event ids already on the calendar
    },
  };

  function knownCities() {
    const list = CFG.cities.slice();
    const fromData = (state.events && state.events.cities) || [];
    for (const c of fromData) {
      if (!list.some((x) => x.key === c.key)) list.push({ key: c.key, name: c.name, tz: c.tz });
    }
    return list;
  }

  function currentCity() {
    const list = knownCities();
    return list.find((c) => c.key === state.city) || list[0];
  }

  function signedIn() {
    return !!state.google.token && Date.now() < state.google.expiresAt;
  }

  // ---------- Google sign-in and Calendar ----------

  let tokenClient = null;

  function gisReady() {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      (function wait() {
        if (window.google && google.accounts && google.accounts.oauth2) return resolve();
        if (Date.now() - start > 10000) return reject(new Error("Google sign-in didn't load. Check your connection or ad blocker."));
        setTimeout(wait, 100);
      })();
    });
  }

  // Ask Google for a token. Must run from a click (Google opens its own window).
  // prompt "" = no consent screen if already granted; "consent" = ask again.
  async function requestToken(prompt) {
    await gisReady();
    if (!tokenClient) {
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: CFG.googleClientId,
        scope: SCOPE,
        login_hint: CFG.googleLoginHint || undefined,
        callback: () => {},
      });
    }
    return new Promise((resolve, reject) => {
      tokenClient.callback = (resp) => {
        if (resp.error) return reject(new Error(resp.error_description || resp.error));
        if (!google.accounts.oauth2.hasGrantedAllScopes(resp, SCOPE)) {
          return reject(new Error("Calendar access wasn't allowed. Sign in again and tick the calendar box."));
        }
        state.google.token = resp.access_token;
        // Treat it as expiring a minute early.
        state.google.expiresAt = Date.now() + (Number(resp.expires_in || 3600) - 60) * 1000;
        storeSet(STORE_GCAL, "1");
        if (CFG.keepTokenInTab) {
          sessionSet(SESSION_TOKEN, JSON.stringify({ t: state.google.token, e: state.google.expiresAt }));
        }
        resolve();
      };
      tokenClient.error_callback = (err) => reject(new Error(err && err.type === "popup_closed" ? "Sign-in window was closed." : (err && err.message) || "Sign-in failed."));
      tokenClient.requestAccessToken({ prompt });
    });
  }

  // Make sure a valid token exists; quietly re-asks when it has expired (call from a click).
  async function ensureToken() {
    if (signedIn()) return;
    await requestToken("");
  }

  async function gapi(url, options) {
    const resp = await fetch(url, {
      ...options,
      headers: { Authorization: `Bearer ${state.google.token}`, "Content-Type": "application/json", ...(options && options.headers) },
    });
    if (resp.status === 401) {
      state.google.token = null;
      state.google.expiresAt = 0;
      sessionSet(SESSION_TOKEN, null);
      throw new Error("Google sign-in expired. Sign in again.");
    }
    if (!resp.ok) {
      let msg = `Google Calendar error ${resp.status}`;
      try { msg = (await resp.json()).error.message || msg; } catch (e) { /* keep default */ }
      throw new Error(msg);
    }
    return resp.status === 204 ? null : resp.json();
  }

  function toCalItem(g, tz) {
    const allDay = !!(g.start && g.start.date);
    let start, end, startMs, endMs;
    if (allDay) {
      start = g.start.date + "T00:00:00";
      end = (g.end && g.end.date ? g.end.date : addDays(g.start.date, 1)) + "T00:00:00";
    } else {
      startMs = Date.parse(g.start.dateTime);
      endMs = g.end && g.end.dateTime ? Date.parse(g.end.dateTime) : startMs + 3600000;
      start = wallIso(startMs, tz);
      end = wallIso(endMs, tz);
    }
    const me = (g.attendees || []).find((a) => a.self);
    return {
      gcal: true,
      id: g.id,
      title: g.summary || "(No title)",
      start, end, startMs, endMs,
      all_day: allDay,
      location: g.location || null,
      color: GOOGLE_COLORS[g.colorId] || CFG.defaultCalendarColor,
      declined: !!(me && me.responseStatus === "declined"),
      link: g.htmlLink || null,
      scheduledId: ((g.extendedProperties || {}).private || {})[PRIVATE_KEY] || null,
    };
  }

  async function loadCalendar() {
    const tz = currentCity().tz;
    const now = Date.now();
    const params = new URLSearchParams({
      timeMin: new Date(now - 2 * 86400000).toISOString(),
      timeMax: new Date(now + ((CFG.daysAhead || 14) + 1) * 86400000).toISOString(),
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "2500",
      timeZone: tz,
    });
    const items = [];
    let pageToken = null;
    for (let i = 0; i < 10; i++) {
      if (pageToken) params.set("pageToken", pageToken);
      const data = await gapi(`${CAL_API}?${params}`);
      items.push(...(data.items || []));
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    }
    state.google.cal = items.filter((g) => g.status !== "cancelled").map((g) => toCalItem(g, tz));
    state.google.added = new Set(state.google.cal.map((c) => c.scheduledId).filter(Boolean));
  }

  async function signIn() {
    const g = state.google;
    g.busy = true;
    g.error = null;
    renderAuth();
    try {
      await requestToken(g.cal ? "" : "consent");
      await loadCalendar();
    } catch (e) {
      g.error = e.message;
    } finally {
      g.busy = false;
      render();
    }
  }

  function signOut() {
    const g = state.google;
    if (g.token && window.google && google.accounts && google.accounts.oauth2) {
      google.accounts.oauth2.revoke(g.token, () => {});
    }
    g.token = null;
    g.expiresAt = 0;
    g.cal = null;
    g.added = new Set();
    g.error = null;
    storeRemove(STORE_GCAL);
    sessionSet(SESSION_TOKEN, null);
    render();
  }

  // ---------- staying connected ----------
  //
  // Google's browser sign-in gives a pass that lasts about an hour and can't be renewed
  // in the background, and a reloaded tab (browsers unload idle tabs) starts with none.
  // If you were signed in before, the first click anywhere asks Google again quietly
  // (no consent screen; at most a brief flash of its window). Browsers only allow
  // Google's window to open from a click, so it can't happen with no click at all.

  let reconnectArmed = false;

  function wantsReconnect() {
    return storeGet(STORE_GCAL) === "1" && !signedIn() && !state.google.busy && !!CFG.googleClientId;
  }

  function armReconnect() {
    if (reconnectArmed || !wantsReconnect()) return;
    reconnectArmed = true;
    document.addEventListener("click", (e) => {
      reconnectArmed = false;
      if (e.target.closest && e.target.closest("#auth")) return; // the sign-in button does this itself
      if (wantsReconnect()) reconnect();
    }, { capture: true, once: true });
  }

  async function reconnect() {
    const g = state.google;
    g.busy = true;
    g.error = null;
    renderAuth();
    try {
      await requestToken("");
      await loadCalendar();
    } catch (e) {
      g.error = e.message;
    } finally {
      g.busy = false;
      render(true);
      armReconnect();
    }
  }

  function restoreTabToken() {
    if (!CFG.keepTokenInTab) return false;
    try {
      const saved = JSON.parse(sessionGet(SESSION_TOKEN) || "null");
      if (saved && saved.t && Date.now() < saved.e) {
        state.google.token = saved.t;
        state.google.expiresAt = saved.e;
        return true;
      }
    } catch (e) { /* ignore */ }
    sessionSet(SESSION_TOKEN, null);
    return false;
  }

  // Insert a venue event into the primary calendar.
  async function addToCalendar(ev) {
    const tz = currentCity().tz;
    const desc = [ev.description, ev.url].filter(Boolean).join("\n\n");
    const where = ev.location && ev.location !== ev.venue ? `${ev.venue}, ${ev.location}` : ev.venue;
    const body = {
      summary: ev.title,
      location: where,
      description: desc,
      reminders: { useDefault: false, overrides: [] },
      extendedProperties: { private: { [PRIVATE_KEY]: ev.id } },
      source: safeHref(ev.url) ? { title: ev.venue, url: ev.url } : undefined,
    };
    if (ev.all_day) {
      const s = ev.start.slice(0, 10);
      const e = ev.end ? ev.end.slice(0, 10) : addDays(s, 1);
      body.start = { date: s };
      body.end = { date: e > s ? e : addDays(s, 1) };
    } else {
      const startMs = Date.parse(ev.start);
      const endMs = ev.end ? Date.parse(ev.end) : startMs + CFG.addDefaultMinutes * 60000;
      body.start = { dateTime: new Date(startMs).toISOString(), timeZone: tz };
      body.end = { dateTime: new Date(endMs).toISOString(), timeZone: tz };
    }
    const created = await gapi(CAL_API, { method: "POST", body: JSON.stringify(body) });
    const item = toCalItem(created, tz);
    state.google.cal = (state.google.cal || []).concat(item);
    state.google.added.add(ev.id);
  }

  // ---------- rendering ----------

  function renderAuth() {
    const box = document.getElementById("auth");
    box.replaceChildren();
    const g = state.google;
    if (!CFG.googleClientId) return;

    if (g.busy) {
      box.appendChild(el("span", "auth-note", "Connecting…"));
      return;
    }
    if (g.cal && signedIn()) {
      const out = el("button", "signin", "Sign out");
      out.type = "button";
      out.addEventListener("click", signOut);
      box.appendChild(out);
      return;
    }
    const b = el("button", "signin", storeGet(STORE_GCAL) === "1" ? "Reconnect calendar" : "Sign in with Google");
    b.type = "button";
    b.addEventListener("click", signIn);
    box.appendChild(b);
  }

  function renderCityBanner() {
    const banner = document.getElementById("cal-banner");
    banner.replaceChildren();
    const g = state.google;
    if (!CFG.googleClientId) {
      banner.hidden = true;
      return;
    }
    let msg = null;
    if (g.error) msg = g.error;
    else if (storeGet(STORE_GCAL) === "1" && !signedIn()) msg = "Click anywhere on the page to reconnect your calendar.";
    else if (!g.cal) msg = "Sign in with Google to see your calendar and add events to it.";
    banner.hidden = !msg;
    if (msg) {
      banner.appendChild(el("span", null, msg));
      banner.classList.toggle("error", !!g.error);
    }
  }

  function renderCitySwitch() {
    const nav = document.getElementById("city-switch");
    nav.replaceChildren();
    for (const c of knownCities()) {
      const b = el("button", "city", c.name);
      b.type = "button";
      b.setAttribute("aria-pressed", String(c.key === state.city));
      b.addEventListener("click", () => {
        if (state.city === c.key) return;
        state.city = c.key;
        storeSet(STORE_CITY, c.key);
        render();
      });
      nav.appendChild(b);
    }
  }

  function placeBlock(b, piece, bandStartMin) {
    const px = CFG.pxPerMinute;
    const height = Math.max(CFG.minBlockPx, (piece.e - piece.s) * px);
    b.style.top = `${(piece.s - bandStartMin) * px}px`;
    b.style.height = `${height - 1}px`;
    b.style.left = `calc(${(piece.left * 100).toFixed(3)}% + 1px)`;
    b.style.width = `calc(${(piece.width * 100).toFixed(3)}% - 3px)`;
    b.style.zIndex = String(piece.z);
    if (piece.nested) b.classList.add("nested");
    if (height < 34) b.classList.add("short");
    return height;
  }

  function renderBlock(piece, bandStartMin) {
    const ev = piece.ev;
    const b = el("button", `block ${kindClass(ev.kind)}`);
    b.type = "button";
    const height = placeBlock(b, piece, bandStartMin);

    const line1 = el("span", "b-line1");
    line1.appendChild(el("span", "b-time", piece.contStart ? "cont." : fmtMin(piece.s)));
    line1.appendChild(el("span", "b-title", ev.title));
    b.appendChild(line1);
    if (height >= 40) b.appendChild(el("span", "b-venue", ev.venue));
    if (state.google.added.has(ev.id)) {
      b.classList.add("added");
      b.appendChild(el("span", "b-check", "✓"));
    }

    b.setAttribute("aria-label", `${ev.title}, ${timeRange(ev)}, ${ev.venue}`);
    b.addEventListener("click", (e) => { e.stopPropagation(); openPopover(ev, b); });
    return b;
  }

  function renderCalBlock(piece, bandStartMin) {
    const ev = piece.ev;
    const b = el("button", "block cal");
    b.type = "button";
    b.style.setProperty("--gc", ev.color);
    if (ev.declined) b.classList.add("declined");
    const height = placeBlock(b, piece, bandStartMin);

    const range = piece.contStart ? `until ${fmtMin(piece.e)}` : `${fmtMin(piece.s)} – ${fmtMin(wall(ev.end).min)}`;
    if (height < 40) {
      const line = el("span", "b-line1");
      line.appendChild(el("span", "b-title", ev.title));
      line.appendChild(el("span", "b-time-inline", range));
      b.appendChild(line);
    } else {
      b.appendChild(el("span", "b-title b-title-wrap", ev.title));
      b.appendChild(el("span", "b-venue", range));
      if (ev.location && height >= 56) b.appendChild(el("span", "b-venue", ev.location));
    }
    b.setAttribute("aria-label", `${ev.title}, ${timeRange(ev)}${ev.location ? ", " + ev.location : ""}`);
    b.addEventListener("click", (e) => { e.stopPropagation(); openCalPopover(ev, b); });
    return b;
  }

  function renderOverflow(piece, bandStartMin) {
    const b = el("button", "block more");
    b.type = "button";
    placeBlock(b, piece, bandStartMin);
    const n = piece.overflow.length;
    b.appendChild(el("span", "b-title", `+${n} more`));
    b.setAttribute("aria-label", `${n} more events around ${fmtMin(piece.s)}`);
    b.addEventListener("click", (e) => { e.stopPropagation(); openOverflowPopover(piece.overflow, b); });
    return b;
  }

  function renderAllDayChip(ev) {
    const b = el("button", `chip ${kindClass(ev.kind)}`);
    b.type = "button";
    b.appendChild(el("span", "b-title", ev.title));
    b.appendChild(el("span", "b-venue", ev.venue));
    if (state.google.added.has(ev.id)) b.appendChild(el("span", "b-check", "✓"));
    b.setAttribute("aria-label", `${ev.title}, ${timeRange(ev)}, ${ev.venue}`);
    b.addEventListener("click", (e) => { e.stopPropagation(); openPopover(ev, b); });
    return b;
  }

  function renderCalChip(ev) {
    const b = el("button", "chip cal");
    b.type = "button";
    b.style.setProperty("--gc", ev.color);
    if (ev.declined) b.classList.add("declined");
    b.appendChild(el("span", "b-title", ev.title));
    b.setAttribute("aria-label", `${ev.title}, ${timeRange(ev)}`);
    b.addEventListener("click", (e) => { e.stopPropagation(); openCalPopover(ev, b); });
    return b;
  }

  const EMPTY_DAY = { allDay: [], timed: [] };

  function renderBand(date, today, left, right, calOn) {
    const band = el("section", "band");
    band.dataset.date = date;

    const [rel, label] = dayHeading(date, today);
    const h = el("h2", "band-head");
    if (rel) h.appendChild(el("span", "band-rel", rel));
    h.appendChild(el("span", "band-date", label));
    band.appendChild(h);

    // All-day strip, each side on its own.
    if (left.allDay.length || right.allDay.length) {
      const strip = el("div", "strip");
      strip.appendChild(el("div", "gutter strip-label", "all day"));
      const l = el("div", "strip-col");
      left.allDay.forEach((p) => l.appendChild(renderAllDayChip(p.ev)));
      const r = el("div", "strip-col strip-cal");
      right.allDay.forEach((p) => r.appendChild(renderCalChip(p.ev)));
      strip.appendChild(l);
      strip.appendChild(r);
      band.appendChild(strip);
    }

    const leftCards = layoutCards(filters().group ? groupRepeats(left.timed) : left.timed);
    const timed = leftCards.concat(right.timed);
    if (timed.length) {
      let first = DAY_MIN;
      let last = 0;
      for (const p of timed) {
        first = Math.min(first, p.s);
        last = Math.max(last, p.e, p.s + CFG.minBlockPx / CFG.pxPerMinute);
      }
      const startH = Math.floor(first / 60);
      const endH = Math.min(24, Math.max(startH + 1, Math.ceil(last / 60)));
      const bandStart = startH * 60;

      const grid = el("div", "grid");
      grid.style.height = `${(endH - startH) * 60 * CFG.pxPerMinute}px`;
      grid.style.setProperty("--hour-px", `${60 * CFG.pxPerMinute}px`);

      const gutter = el("div", "gutter hours");
      for (let hr = startH; hr < endH; hr++) {
        const lab = el("span", "hour", fmtHour(hr));
        lab.style.top = `${(hr - startH) * 60 * CFG.pxPerMinute}px`;
        gutter.appendChild(lab);
      }
      grid.appendChild(gutter);

      const lc = el("div", "col col-events");
      for (const piece of leftCards) {
        lc.appendChild(piece.overflow ? renderOverflow(piece, bandStart)
          : piece.group ? renderGroupCard(piece, bandStart) : renderBlock(piece, bandStart));
      }
      grid.appendChild(lc);

      const rc = el("div", `col col-cal${calOn ? "" : " off"}`);
      for (const piece of layoutColumn(right.timed)) {
        rc.appendChild(piece.overflow ? renderOverflow(piece, bandStart) : renderCalBlock(piece, bandStart));
      }
      grid.appendChild(rc);

      if (date === today) {
        const nowMin = wall(wallIso(Date.now(), currentCity().tz)).min;
        if (nowMin >= bandStart && nowMin <= endH * 60) {
          const line = el("div", "now-line");
          line.style.top = `${(nowMin - bandStart) * CFG.pxPerMinute}px`;
          grid.appendChild(line);
        }
      }
      band.appendChild(grid);
    }
    return band;
  }

  // ---------- filters (venue events only; never my calendar) ----------
  //
  // Per city, remembered in this browser: hidden kinds, hidden venues, hidden titles, a text
  // search, and "group repeats" (one card per film/show per day, listing its times).

  const KIND_LABELS = {
    tech: "Tech", art: "Art & museums", film: "Film", stage: "Stage", music: "Music",
    talks: "Talks", "food and wine": "Food & wine", wellness: "Wellness",
    community: "Community", sports: "Sports", architecture: "Architecture",
  };

  function filterKey(city) {
    return `es.filters.${city}`;
  }

  function filters() {
    const city = currentCity().key;
    if (!state.filters || state.filters.city !== city) {
      let saved = {};
      try { saved = JSON.parse(storeGet(filterKey(city)) || "{}") || {}; } catch (e) { saved = {}; }
      state.filters = {
        city,
        kinds: saved.kinds || [],
        venues: saved.venues || [],
        titles: saved.titles || [],
        q: "",
        group: saved.group !== false,
      };
    }
    return state.filters;
  }

  function saveFilters() {
    const f = filters();
    storeSet(filterKey(f.city), JSON.stringify({ kinds: f.kinds, venues: f.venues, titles: f.titles, group: f.group }));
  }

  function normTitle(t) {
    return String(t || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  }

  function passesFilters(ev, f) {
    if (f.kinds.includes(ev.kind)) return false;
    if (f.venues.includes(ev.venue)) return false;
    if (f.titles.includes(normTitle(ev.title))) return false;
    if (f.q) {
      const hay = `${ev.title} ${ev.venue} ${ev.location || ""} ${ev.description || ""}`.toLowerCase();
      if (!f.q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w))) return false;
    }
    return true;
  }

  // One card per film/show per day: same title at the same venue becomes one piece listing its times.
  function groupRepeats(pieces) {
    const groups = new Map();
    const out = [];
    for (const p of pieces) {
      if (p.contStart) { out.push(p); continue; }
      const key = `${normTitle(p.ev.title)}|${p.ev.venue}`;
      if (!groups.has(key)) {
        groups.set(key, []);
        out.push({ groupKey: key });
      }
      groups.get(key).push(p);
    }
    return out.map((p) => {
      if (!p.groupKey) return p;
      const list = groups.get(p.groupKey).sort((a, b) => a.s - b.s);
      if (list.length === 1) return list[0];
      return { ...list[0], group: list };
    });
  }

  function renderFilters() {
    const bar = document.getElementById("filters");
    bar.replaceChildren();
    if (!state.events) return;
    const f = filters();
    const cityEvents = (state.events.events || []).filter((e) => e.city === f.city);
    const kinds = [...new Set(cityEvents.map((e) => e.kind))].sort((a, b) => (KIND_LABELS[a] || a).localeCompare(KIND_LABELS[b] || b));

    const chips = el("div", "chips");
    chips.setAttribute("role", "group");
    chips.setAttribute("aria-label", "Kinds of events");
    const setKinds = (hidden) => {
      f.kinds = hidden;
      saveFilters();
      renderFilters();
      renderDays();
    };
    const all = el("button", "chip-cmd", "All");
    all.type = "button";
    all.title = "Show every kind";
    all.addEventListener("click", () => setKinds([]));
    const none = el("button", "chip-cmd", "None");
    none.type = "button";
    none.title = "Hide every kind";
    none.addEventListener("click", () => setKinds(kinds.slice()));
    chips.appendChild(all);
    chips.appendChild(none);
    for (const k of kinds) {
      const on = !f.kinds.includes(k);
      const c = el("button", `chip-toggle ${kindClass(k)}${on ? " on" : ""}`, KIND_LABELS[k] || k);
      c.type = "button";
      c.setAttribute("aria-pressed", String(on));
      c.title = on ? `Hide ${KIND_LABELS[k] || k}` : `Show ${KIND_LABELS[k] || k}`;
      c.addEventListener("click", () => {
        f.kinds = on ? f.kinds.concat(k) : f.kinds.filter((x) => x !== k);
        saveFilters();
        renderFilters();
        renderDays();
      });
      const only = el("button", "chip-only", "only");
      only.type = "button";
      only.title = `Show only ${KIND_LABELS[k] || k}`;
      only.setAttribute("aria-label", `Show only ${KIND_LABELS[k] || k}`);
      only.addEventListener("click", (e) => { e.stopPropagation(); setKinds(kinds.filter((x) => x !== k)); });
      const wrap = el("span", "chip-wrap");
      wrap.appendChild(c);
      wrap.appendChild(only);
      chips.appendChild(wrap);
    }
    bar.appendChild(chips);

    const tools = el("div", "filter-tools");
    const search = el("input", "search");
    search.type = "search";
    search.placeholder = "Search events";
    search.value = f.q;
    search.setAttribute("aria-label", "Search events");
    search.addEventListener("input", () => { f.q = search.value; renderDays(); });
    tools.appendChild(search);

    const jump = el("label", "jump");
    jump.appendChild(el("span", null, "Jump to"));
    const date = el("input");
    date.type = "date";
    const today = todayIn(currentCity().tz);
    date.min = today;
    date.max = addDays(today, (CFG.daysAhead || 14) - 1);
    date.addEventListener("change", () => jumpTo(date.value));
    jump.appendChild(date);
    tools.appendChild(jump);

    const grp = el("label", "group-toggle");
    const box = el("input");
    box.type = "checkbox";
    box.checked = f.group;
    box.addEventListener("change", () => { f.group = box.checked; saveFilters(); renderDays(); });
    grp.appendChild(box);
    grp.appendChild(el("span", null, "One card per show per day"));
    tools.appendChild(grp);

    const hiddenCount = f.venues.length + f.titles.length;
    if (hiddenCount) {
      const h = el("button", "hidden-btn", `Hidden (${hiddenCount})`);
      h.type = "button";
      h.addEventListener("click", (e) => { e.stopPropagation(); openHiddenPopover(h); });
      tools.appendChild(h);
    }
    bar.appendChild(tools);
  }

  function jumpTo(dateStr) {
    if (!dateStr) return;
    const bands = [...document.querySelectorAll(".band")];
    const target = bands.find((b) => b.dataset.date >= dateStr);
    if (target) {
      const head = document.querySelector(".colheads");
      const y = target.getBoundingClientRect().top + window.scrollY - (head ? head.offsetHeight : 0) - 8;
      window.scrollTo({ top: y, behavior: "smooth" });
    }
  }

  function hide(kind, value) {
    const f = filters();
    if (!f[kind].includes(value)) f[kind] = f[kind].concat(value);
    saveFilters();
    closePopover();
    renderFilters();
    renderDays();
  }

  function openHiddenPopover(anchor) {
    const f = filters();
    const p = startPopover("hidden-pop");
    p.appendChild(el("h3", "pop-title", "Hidden"));
    const ul = el("ul", "hidden-list");
    const row = (label, kind, value) => {
      const li = el("li");
      li.appendChild(el("span", "hidden-label", label));
      const b = el("button", "unhide", "Show");
      b.type = "button";
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        f[kind] = f[kind].filter((x) => x !== value);
        saveFilters();
        renderFilters();
        renderDays(true);
        if (f.venues.length + f.titles.length) openHiddenPopover(document.querySelector(".hidden-btn") || anchor);
        else closePopover();
      });
      li.appendChild(b);
      ul.appendChild(li);
    };
    f.venues.forEach((v) => row(`Venue: ${v}`, "venues", v));
    f.titles.forEach((t) => row(`Title: ${t}`, "titles", t));
    p.appendChild(ul);
    showPopover(p, anchor);
  }

  function renderGroupCard(piece, bandStartMin) {
    const ev = piece.ev;
    const b = el("button", `block group ${kindClass(ev.kind)}`);
    b.type = "button";
    placeBlock(b, piece, bandStartMin);
    const line1 = el("span", "b-line1");
    line1.appendChild(el("span", "b-time", fmtMin(piece.group[0].s)));
    line1.appendChild(el("span", "b-title", ev.title));
    b.appendChild(line1);
    const times = piece.group.slice(1).map((g) => fmtMin(g.s)).join(" · ");
    b.appendChild(el("span", "b-venue", `${ev.venue} · also ${times}`));
    if (piece.group.some((g) => state.google.added.has(g.ev.id))) {
      b.classList.add("added");
      b.appendChild(el("span", "b-check", "✓"));
    }
    b.setAttribute("aria-label", `${ev.title}, ${piece.group.length} times today at ${ev.venue}`);
    b.addEventListener("click", (e) => { e.stopPropagation(); openGroupPopover(piece.group, b); });
    return b;
  }

  function openGroupPopover(list, anchor) {
    const ev = list[0].ev;
    const p = startPopover(`group-pop ${kindClass(ev.kind)}`);
    p.appendChild(el("h3", "pop-title", ev.title));
    p.appendChild(el("p", "pop-venue", ev.venue));
    p.appendChild(el("p", "pop-also", `${list.length} times this day. Pick one for details and +.`));
    const ul = el("ul", "more-list");
    for (const piece of list) {
      const li = el("li");
      const btn = el("button", `more-item ${kindClass(piece.ev.kind)}`);
      btn.type = "button";
      btn.appendChild(el("span", "b-time", fmtMin(piece.s)));
      btn.appendChild(el("span", "b-title", timeRange(piece.ev)));
      if (state.google.added.has(piece.ev.id)) btn.appendChild(el("span", "b-check", "✓"));
      btn.addEventListener("click", (e) => { e.stopPropagation(); openPopover(piece.ev, anchor); });
      li.appendChild(btn);
      ul.appendChild(li);
    }
    p.appendChild(ul);
    showPopover(p, anchor);
  }

  function renderDays(keepPopover) {
    const main = document.getElementById("days");
    main.replaceChildren();
    if (!keepPopover) closePopover();

    if (state.loadError) {
      main.appendChild(el("p", "notice", "Couldn't load events. " + state.loadError));
      return;
    }
    const city = currentCity();
    const f = filters();
    const cityEvents = (state.events.events || []).filter((e) => e.city === city.key);
    const venueEvents = cityEvents.filter((e) => passesFilters(e, f));
    const cal = state.google.cal || [];

    const today = todayIn(city.tz);
    const lastDay = addDays(today, (CFG.daysAhead || 14) - 1);
    const now = Date.now();
    const leftByDay = piecesByDay(venueEvents, today, lastDay, now, true);
    const rightByDay = piecesByDay(cal, today, lastDay, now, false);

    if (cityEvents.length && !venueEvents.length) {
      main.appendChild(el("p", "notice", "No events match the current filters."));
    }
    if (!cityEvents.length) {
      const msg = (state.events.cities || []).some((c) => c.key === city.key)
        ? `No upcoming events collected for ${city.name} yet.`
        : `${city.name} isn't collected yet. It will appear here once its venues are added.`;
      main.appendChild(el("p", "notice", msg));
    }

    let shown = 0;
    for (let d = today; d <= lastDay; d = addDays(d, 1)) {
      const left = leftByDay.get(d) || EMPTY_DAY;
      const right = rightByDay.get(d) || EMPTY_DAY;
      if (!left.allDay.length && !left.timed.length && !right.allDay.length && !right.timed.length) continue;
      main.appendChild(renderBand(d, today, left, right, !!state.google.cal));
      shown++;
    }
    if (!shown && venueEvents.length) {
      main.appendChild(el("p", "notice", `Nothing coming up in ${city.name} in the next ${CFG.daysAhead} days.`));
    }
  }

  function linkTo(url, text) {
    const href = safeHref(url);
    if (!href) return el("span", null, text);
    const a = el("a", null, text);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return a;
  }

  function fmtDay(iso) {
    if (!iso) return null;
    const d = String(iso).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(d) ? fmtDate(d, { month: "short", day: "numeric", year: "numeric" }) : null;
  }

  function footerSection(title, rows, cls) {
    const wrap = el("section", `foot-section ${cls}`);
    wrap.appendChild(el("h3", "foot-head", `${title} (${rows.length})`));
    const ul = el("ul");
    rows.forEach((r) => ul.appendChild(r));
    wrap.appendChild(ul);
    return wrap;
  }

  // Footer, for the city on screen: last update, failures, saved feed copies, and hosts we can't check.
  function renderFooter() {
    const f = document.getElementById("footer");
    f.replaceChildren();
    const gen = state.events && state.events.generated_at;
    const city = currentCity();
    const when = gen
      ? new Intl.DateTimeFormat("en-US", { timeZone: city.tz, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
          .format(new Date(gen))
      : "not yet";
    f.appendChild(el("p", "updated", `Last updated ${when}`));

    const all = Object.entries((state.status && state.status.sources) || {}).filter(([, s]) => !s.city || s.city === city.key);

    const failed = all.filter(([, s]) => s.result === "failed");
    if (failed.length) {
      f.appendChild(footerSection("Failed on the last run", failed.map(([key, s]) => {
        const li = el("li");
        li.appendChild(linkTo(s.page, s.name || key));
        if (s.error) li.appendChild(el("span", "err", ` — ${s.error}`));
        const last = fmtDay(s.last_success);
        li.appendChild(el("span", "foot-date", last ? ` · last worked ${last}` : " · hasn't worked yet"));
        return li;
      }), "failed"));
    }

    const manual = all.filter(([, s]) => s.manual);
    if (manual.length) {
      const sec = footerSection("Manual updates", manual.map(([key, s]) => {
        const li = el("li");
        li.appendChild(linkTo(s.page, s.name || key));
        const saved = fmtDay(s.manual.saved);
        li.appendChild(el("span", "foot-date", saved ? ` · saved copy from ${saved}` : " · saved copy"));
        if (s.manual.download) {
          li.appendChild(el("span", null, " · "));
          li.appendChild(linkTo(s.manual.download, "download a fresh copy"));
        }
        return li;
      }), "manual");
      sec.appendChild(el("p", "foot-note", "These sites block automated reading, so their calendars come from a copy downloaded in a browser. Download a fresh copy and replace the file in feeds/ to update."));
      f.appendChild(sec);
    }

    const blocked = all.filter(([, s]) => s.blocked);
    if (blocked.length) {
      const det = el("details", "foot-section blocked");
      const sum = el("summary", "foot-head", `Not able to check (${blocked.length})`);
      det.appendChild(sum);
      const ul = el("ul");
      for (const [key, s] of blocked.sort((a, b) => (a[1].name || a[0]).localeCompare(b[1].name || b[0]))) {
        const li = el("li");
        li.appendChild(linkTo(s.page, s.name || key));
        li.appendChild(el("span", "err", ` — ${s.blocked}`));
        ul.appendChild(li);
      }
      det.appendChild(ul);
      f.appendChild(det);
    }
  }

  function render(keepPopover) {
    renderCitySwitch();
    renderFilters();
    renderAuth();
    renderCityBanner();
    if (!state.events && !state.loadError) return;
    renderDays(keepPopover);
    renderFooter();
  }

  // ---------- popovers ----------

  const pop = () => document.getElementById("popover");

  function closePopover() {
    const p = pop();
    if (!p.hidden) {
      p.hidden = true;
      p.replaceChildren();
    }
  }

  function startPopover(cls) {
    const p = pop();
    p.replaceChildren();
    p.className = `popover ${cls}`;
    p.style.removeProperty("--gc");
    const close = el("button", "pop-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    close.addEventListener("click", closePopover);
    p.appendChild(close);
    return p;
  }

  function showPopover(p, anchor) {
    p.hidden = false;
    // Place next to the block, kept inside the viewport.
    const r = anchor.getBoundingClientRect();
    const pw = p.offsetWidth;
    const ph = p.offsetHeight;
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    let left = r.right + 8;
    if (left + pw > vw - 8) left = Math.max(8, r.left - pw - 8);
    if (left < 8 || vw < 640) left = Math.max(8, Math.min(vw - pw - 8, r.left));
    let top = r.top;
    if (vw < 640) top = r.bottom + 6;
    if (top + ph > vh - 8) top = Math.max(8, vh - ph - 8);
    // Absolute (page) coordinates, so the popover scrolls along with its block.
    p.style.left = `${left + window.scrollX}px`;
    p.style.top = `${top + window.scrollY}px`;
    p.querySelector(".pop-close").focus({ preventScroll: true });
  }

  function addButtonState(btn, ev) {
    const g = state.google;
    btn.classList.remove("done", "busy");
    btn.disabled = false;
    if (g.added.has(ev.id)) {
      btn.textContent = "✓";
      btn.classList.add("done");
      btn.disabled = true;
      btn.title = "On your calendar";
      btn.setAttribute("aria-label", "Already on your calendar");
    } else if (!g.cal) {
      btn.textContent = "+";
      btn.disabled = true;
      btn.title = "Sign in with Google to add this to your calendar";
      btn.setAttribute("aria-label", "Add to my calendar (sign in first)");
    } else {
      btn.textContent = "+";
      btn.title = "Add to my calendar";
      btn.setAttribute("aria-label", "Add to my calendar");
    }
  }

  function openPopover(ev, anchor) {
    const p = startPopover(kindClass(ev.kind));

    p.appendChild(el("h3", "pop-title", ev.title));
    p.appendChild(el("p", "pop-time", timeRange(ev)));
    const venue = el("p", "pop-venue", ev.venue);
    if (ev.location && ev.location !== ev.venue) venue.appendChild(el("span", "pop-loc", " · " + ev.location));
    p.appendChild(venue);
    const price = priceText(ev.price);
    if (price) p.appendChild(el("p", "pop-price", price));
    if (ev.description) p.appendChild(el("p", "pop-desc", ev.description));
    if (ev.also_listed_by && ev.also_listed_by.length) {
      p.appendChild(el("p", "pop-also", "Also listed by " + ev.also_listed_by.join(", ")));
    }

    const hides = el("div", "pop-hides");
    const hv = el("button", "hide-btn", "Hide this venue");
    hv.type = "button";
    hv.addEventListener("click", (e) => { e.stopPropagation(); hide("venues", ev.venue); });
    const ht = el("button", "hide-btn", "Hide this title");
    ht.type = "button";
    ht.addEventListener("click", (e) => { e.stopPropagation(); hide("titles", normTitle(ev.title)); });
    hides.appendChild(hv);
    hides.appendChild(ht);

    const actions = el("div", "pop-actions");
    const href = safeHref(ev.url);
    if (href) {
      const a = el("a", "pop-link", "Event page ↗");
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      actions.appendChild(a);
    } else {
      actions.appendChild(el("span"));
    }
    const msg = el("span", "pop-msg");
    actions.appendChild(msg);
    const add = el("button", "add");
    add.type = "button";
    addButtonState(add, ev);
    add.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (add.disabled || add.classList.contains("busy")) return;
      add.classList.add("busy");
      add.textContent = "…";
      msg.textContent = "";
      try {
        await ensureToken();
        // Re-check in case it was added from another tab since the page loaded.
        if (!state.google.added.has(ev.id)) await addToCalendar(ev);
        addButtonState(add, ev);
        msg.textContent = "Added";
        render(true);
      } catch (err) {
        addButtonState(add, ev);
        msg.textContent = err.message;
        msg.classList.add("error");
        renderAuth();
        renderCityBanner();
      }
    });
    actions.appendChild(add);
    p.appendChild(actions);
    p.appendChild(hides);
    showPopover(p, anchor);
  }

  function openOverflowPopover(pieces, anchor) {
    const p = startPopover("more-pop");
    p.appendChild(el("h3", "pop-title", `${pieces.length} more`));
    const ul = el("ul", "more-list");
    const sorted = pieces.slice().sort((a, b) => a.s - b.s || a.ev.title.localeCompare(b.ev.title));
    for (const piece of sorted) {
      const ev = piece.ev;
      const li = el("li");
      const btn = el("button", `more-item ${ev.gcal ? "cal" : kindClass(ev.kind)}`);
      btn.type = "button";
      if (ev.gcal) btn.style.setProperty("--gc", ev.color);
      btn.appendChild(el("span", "b-time", piece.contStart ? "cont." : fmtMin(piece.s)));
      btn.appendChild(el("span", "b-title", ev.title));
      btn.appendChild(el("span", "b-venue", ev.gcal ? ev.location || "" : ev.venue));
      if (!ev.gcal && state.google.added.has(ev.id)) btn.appendChild(el("span", "b-check", "✓"));
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (piece.group) openGroupPopover(piece.group, anchor);
        else if (ev.gcal) openCalPopover(ev, anchor);
        else openPopover(ev, anchor);
      });
      li.appendChild(btn);
      ul.appendChild(li);
    }
    p.appendChild(ul);
    showPopover(p, anchor);
  }

  function openCalPopover(ev, anchor) {
    const p = startPopover("cal-pop");
    p.style.setProperty("--gc", ev.color);
    p.appendChild(el("h3", "pop-title", ev.title));
    p.appendChild(el("p", "pop-time", timeRange(ev)));
    if (ev.location) p.appendChild(el("p", "pop-venue", ev.location));
    if (ev.declined) p.appendChild(el("p", "pop-also", "You declined this event."));
    const href = safeHref(ev.link);
    if (href) {
      const a = el("a", "pop-link", "Open in Google Calendar ↗");
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      p.appendChild(a);
    }
    showPopover(p, anchor);
  }

  document.addEventListener("click", (e) => {
    const p = pop();
    if (!p.hidden && !p.contains(e.target)) closePopover();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePopover(); });

  // ---------- data loading ----------

  async function fetchJson(name) {
    let lastErr = null;
    for (const base of CFG.dataBases) {
      try {
        const r = await fetch(base + name, { cache: "no-cache" });
        if (r.ok) return await r.json();
        lastErr = new Error(`${name}: HTTP ${r.status}`);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error(`${name} not found`);
  }

  async function init() {
    state.city = storeGet(STORE_CITY) || CFG.defaultCity;
    render();
    try {
      state.events = await fetchJson("events.json");
      // Merged categories: fold older names in data collected before the change.
      const alias = { museum: "art", science: "tech", outdoors: "wellness" };
      for (const ev of state.events.events || []) ev.kind = alias[ev.kind] || ev.kind;
    } catch (e) {
      state.loadError = e.message;
    }
    try {
      state.status = await fetchJson("status.json");
    } catch (e) {
      state.status = null;
    }
    if (!knownCities().some((c) => c.key === state.city)) state.city = CFG.defaultCity;
    render();
    if (restoreTabToken()) {
      try {
        await loadCalendar();
      } catch (e) {
        state.google.error = e.message;
      }
      render();
    }
    armReconnect();
    // Notice an expired pass while the page sits open, and reconnect on the next click.
    setInterval(() => {
      if (state.google.cal && !signedIn() && !state.google.busy) {
        renderAuth();
        renderCityBanner();
        armReconnect();
      }
    }, 60_000);
  }

  // Exposed for tests.
  window.__eventScheduler = { layoutColumn, piecesByDay, wall, toCalItem, state };

  init();
})();
