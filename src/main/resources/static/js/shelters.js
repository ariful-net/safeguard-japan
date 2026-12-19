/* =========================================================
   SafeGuard Japan — shelters.js
   避難所検索（/api/shelters）・地図表示（Leaflet + OSM）・
   徒歩ナビゲーション（ルート + 現在地追跡 + 到着判定）
   処理順は詳細設計書 9.1 に準拠:
   GPS取得 → API → ピンと一覧を描画 → LocalStorage にキャッシュ（オフライン用）
   ========================================================= */
(function () {
  'use strict';
  const SG = window.SG;
  const t = SG.t;

  const CACHE_KEY = 'sg_shelters_last';
  // 徒歩ルート: FOSSGIS の公開 OSRM サーバー（学習・小規模利用向け。本番は自前サーバー推奨）
  const ROUTE_URL = 'https://routing.openstreetmap.de/routed-foot/route/v1/driving/';
  const WALK_M_PER_MIN = 80;        // 詳細設計書: 分速80m
  const ARRIVE_M = 40;              // 到着判定
  const OFF_ROUTE_M = 60;           // ルート外れ判定
  const REROUTE_INTERVAL_MS = 20000;

  const $ = (id) => document.getElementById(id);
  const state = {
    map: null, youMarker: null, markers: new Map(), routeLine: null,
    pos: null, results: [], activeId: null,
    nav: null, watchId: null, wakeLock: null, lastReroute: 0
  };

  /* ================= 地図 ================= */
  function initMap() {
    if (typeof L === 'undefined') return;
    const c = SG.defaultLocation;
    state.map = L.map('map', { zoomControl: true, attributionControl: true }).setView([c.lat, c.lon], 14);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
        + ' | 避難所: <a href="https://www.gsi.go.jp/bousaichiri/hinanbasho.html">国土地理院</a>'
    }).addTo(state.map);
    // GPS が使えない人・別の場所を調べたい人のために、タップした地点の周辺を探す（全国どこでも）
    state.map.on('click', (e) => {
      if (state.nav) return;
      state.pos = { lat: e.latlng.lat, lon: e.latlng.lng, isDefault: true, isPicked: true };
      search({ refreshPosition: false });
    });
    // 地図を手で動かしたら「この地域で探す」を出す
    state.map.on('dragend', () => { if (!state.nav) $('shHere').hidden = false; });
  }

  /* ================= 場所で探す（日本全国） =================
     日本語の地名・駅名・住所 → 国土地理院 住所検索 API（キー不要）
     英語・ローマ字 → OpenStreetMap Nominatim（日本国内に限定）
     どちらも見つからなければ、もう一方でも試す */
  const GSI_SEARCH = 'https://msearch.gsi.go.jp/address-search/AddressSearch?q=';
  const NOMINATIM = 'https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=jp&limit=6&q=';
  const hasJapanese = (q) => /[\u3040-\u30ff\u3400-\u9fff]/.test(q);

  async function fetchWithTimeout(url, ms = 9000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'Accept': 'application/json' } });
      if (!res.ok) throw new Error('geocode ' + res.status);
      return await res.json();
    } finally { clearTimeout(timer); }
  }
  async function geocodeGsi(q) {
    const json = await fetchWithTimeout(GSI_SEARCH + encodeURIComponent(q));
    return (json || []).slice(0, 6).map((r) => ({ name: r.properties.title, lat: r.geometry.coordinates[1], lon: r.geometry.coordinates[0] }));
  }
  async function geocodeOsm(q) {
    const json = await fetchWithTimeout(NOMINATIM + encodeURIComponent(q) + '&accept-language=' + encodeURIComponent(SG.lang || 'ja'));
    return (json || []).map((r) => ({ name: r.display_name.split(',').slice(0, 3).join(','), lat: parseFloat(r.lat), lon: parseFloat(r.lon) }));
  }
  async function geocode(q) {
    const order = hasJapanese(q) ? [geocodeGsi, geocodeOsm] : [geocodeOsm, geocodeGsi];
    let lastErr = null;
    const norm = (x) => String(x || '').replace(/\s+/g, '').toLowerCase();
    const nq = norm(q);
    const score = (p) => { const n = norm(p.name); return n === nq ? 0 : n.startsWith(nq) ? 1 : n.includes(nq) ? 2 : 3; };
    for (const fn of order) {
      try {
        const r = await fn(q);
        if (r.length) return r.map((p, i) => ({ p, i })).sort((a, b) => score(a.p) - score(b.p) || a.i - b.i).map((x) => x.p);
      } catch (e) { lastErr = e; }
    }
    if (lastErr) throw lastErr;
    return [];
  }

  function goToPlace(place) {
    $('shPlaceList').hidden = true;
    $('shHere').hidden = true;
    state.pos = { lat: place.lat, lon: place.lon, isDefault: true, isPicked: true, placeName: place.name };
    if (state.map) state.map.setView([place.lat, place.lon], 14);
    search({ refreshPosition: false });
  }

  async function placeSearch() {
    const input = $('shPlace');
    const q = input.value.trim();
    const list = $('shPlaceList');
    if (!q) { input.focus(); return; }
    if (state.nav) stopNav(false);
    setStatus(t('sh.placeSearching'));
    $('shPlaceBtn').disabled = true;
    try {
      const found = await geocode(q);
      if (!found.length) { list.hidden = true; setStatus(t('sh.placeNone'), 'warn'); return; }
      if (found.length === 1) { goToPlace(found[0]); return; }
      // 候補が複数: 一番上の候補ですぐ探し、ほかの候補も選べるようにする
      list.replaceChildren(...found.map((p, i) => SG.el('li', {},
        SG.el('button', { type: 'button', class: 'sh-place-opt' + (i === 0 ? ' is-active' : ''), onclick: () => {
          list.querySelectorAll('.sh-place-opt').forEach((b) => b.classList.remove('is-active'));
          list.children[i].firstChild.classList.add('is-active');
          goToPlace(p); list.hidden = false;
        }, text: p.name }))));
      goToPlace(found[0]);
      list.hidden = false;
    } catch (e) {
      setStatus(t('sh.placeError'), 'error');
    } finally {
      $('shPlaceBtn').disabled = false;
    }
  }

  function setYou(pos) {
    if (!state.map) return;
    const icon = L.divIcon({ className: '', html: '<div class="you-dot' + (pos.isDefault ? ' is-default' : '') + '"></div>', iconSize: [18, 18], iconAnchor: [9, 9] });
    if (!state.youMarker) {
      // 青い点はドラッグできる: 位置がずれていたら、正しい場所まで動かして探し直せる
      state.youMarker = L.marker([pos.lat, pos.lon], { icon, zIndexOffset: 1000, keyboard: false, draggable: true }).addTo(state.map);
      state.youMarker.bindTooltip(t('sh.dragHint'));
      state.youMarker.on('dragend', () => {
        if (state.nav) return;
        const ll = state.youMarker.getLatLng();
        state.pos = { lat: ll.lat, lon: ll.lng, isDefault: false, isManual: true };
        search({ refreshPosition: false });
      });
    } else {
      state.youMarker.setLatLng([pos.lat, pos.lon]).setIcon(icon);
    }
    // 位置の精度（スマホの GPS は数 m、パソコンの Wi-Fi 推定は数百 m〜数 km ずれることがある）
    if (state.accCircle) { state.accCircle.remove(); state.accCircle = null; }
    if (pos.accuracy && !pos.isDefault && !pos.isManual) {
      state.accCircle = L.circle([pos.lat, pos.lon], { radius: pos.accuracy, color: '#4aa3ff', weight: 1, opacity: .6, fillOpacity: .08, interactive: false }).addTo(state.map);
    }
  }

  function gpsStatus() {
    const p = state.pos;
    if (!p || p.isDefault) return;
    if (p.isManual) return setStatus(t('sh.moved'));
    const acc = Math.round(p.accuracy || 0);
    if (acc > 300) setStatus(t('sh.accuracyLow', acc.toLocaleString()), 'warn');
    else if (acc) setStatus(t('sh.accuracy', acc.toLocaleString()));
    else setStatus('');
  }

  /* 現在地を追い続ける: 画面を開いたまま移動したら、青い点を動かして探し直す
     （地図をタップした・場所の名前で探した・青い点を動かしたときは追わない） */
  function startTracking() {
    if (state.trackId != null || !('geolocation' in navigator)) return;
    state.trackId = navigator.geolocation.watchPosition((g) => {
      if (state.nav) return;                                   // 案内中は案内側で追跡する
      const p = state.pos;
      if (!p || p.isPicked || p.isManual) return;
      const next = { lat: g.coords.latitude, lon: g.coords.longitude, accuracy: g.coords.accuracy, isDefault: false };
      const moved = p.isDefault ? Infinity : SG.distance(p, next);
      const better = !p.accuracy || next.accuracy < p.accuracy * .6;
      if (moved > Math.max(80, (next.accuracy || 0) * .5) || (better && moved > 30) || p.isDefault) {
        state.pos = next;
        clearTimeout(state.trackTimer);
        state.trackTimer = setTimeout(() => search({ refreshPosition: false }), 600);
      }
    }, () => { /* 取れないときは今の位置のまま */ }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  }

  function pinIcon(n, active) {
    return L.divIcon({
      className: '',
      html: '<div class="pin' + (n === 1 ? ' is-first' : '') + (active ? ' is-active' : '') + '"><span>' + n + '</span></div>',
      iconSize: [30, 30], iconAnchor: [15, 30], popupAnchor: [0, -28]
    });
  }

  function popupNode(s) {
    return SG.el('div', {},
      SG.el('b', { text: s.name }), SG.el('br'),
      SG.el('span', { text: SG.formatDistance(s.distanceM) + ' · ' + t('sh.walk', s.walkMinutes) }), SG.el('br'),
      SG.el('a', { href: '#', onclick: (e) => { e.preventDefault(); startNav(s); }, text: t('sh.navigate') + ' →' })
    );
  }

  function drawMarkers() {
    if (!state.map) return;
    state.markers.forEach((m) => m.remove());
    state.markers.clear();
    const bounds = [];
    state.results.forEach((s, i) => {
      const m = L.marker([s.lat, s.lon], { icon: pinIcon(i + 1, false), title: s.name }).addTo(state.map);
      m.bindPopup(() => popupNode(s));
      m.on('click', () => selectItem(s.id, false));
      state.markers.set(s.id, m);
      bounds.push([s.lat, s.lon]);
    });
    if (state.pos) bounds.push([state.pos.lat, state.pos.lon]);
    if (bounds.length > 1) state.map.fitBounds(bounds, { padding: [40, 40], maxZoom: 16 });
    else if (state.pos) state.map.setView([state.pos.lat, state.pos.lon], 15);
  }

  /* ================= 一覧 ================= */
  function typeChips(s) {
    const chips = [];
    if (s.earthquake) chips.push(SG.el('span', { class: 'chip', text: t('type.earthquake') }));
    if (s.tsunami) chips.push(SG.el('span', { class: 'chip', text: t('type.tsunami') }));
    if (s.flood) chips.push(SG.el('span', { class: 'chip', text: t('type.flood') }));
    return chips;
  }

  // Google マップにも「このアプリが使っている出発地点」を渡す。
  // 渡さないと Google は自分で推定した現在地から計算するため、距離や時間がアプリと食い違う。
  function gmapsUrl(s) {
    let u = 'https://www.google.com/maps/dir/?api=1&travelmode=walking&destination=' + s.lat + ',' + s.lon;
    const p = state.pos;
    if (p && (!p.isDefault || p.isPicked)) u += '&origin=' + p.lat.toFixed(6) + ',' + p.lon.toFixed(6);
    return u;
  }

  function renderList(fromCache) {
    const list = $('shList');
    list.replaceChildren();
    $('shResults').hidden = false;
    $('shCount').textContent = String(state.results.length);

    if (!state.results.length) {
      setStatus(t('sh.none'), 'warn');
      return;
    }
    state.results.forEach((s, i) => {
      const li = SG.el('li', { class: 'sh-item', 'data-id': s.id, tabindex: '0' },
        SG.el('span', { class: 'sh-idx', text: String(i + 1) }),
        SG.el('div', {},
          SG.el('div', { class: 'sh-name' }, s.name, s.nameJa && s.nameJa !== s.name ? SG.el('span', { class: 'sh-name-ja', text: s.nameJa }) : null),
          SG.el('div', { class: 'sh-addr', text: s.address }),
          SG.el('div', { class: 'sh-meta' },
            SG.el('span', { class: 'sh-dist' }, SG.el('small', { class: 'sh-dist-k', text: t('sh.straight') }), SG.formatDistance(s.distanceM)),
            SG.el('span', { class: 'sh-walk', text: t('sh.walk', s.walkMinutes) }),
            SG.el('span', { class: 'muted', text: s.capacity ? t('sh.capacity', s.capacity.toLocaleString()) : t('sh.capacityUnknown') })
          ),
          SG.el('div', { class: 'sh-tags' }, typeChips(s)),
          SG.el('div', { class: 'sh-item-actions' },
            SG.el('button', { type: 'button', class: 'btn btn-sm btn-primary', onclick: (e) => { e.stopPropagation(); startNav(s); }, text: t('sh.navigate') }),
            SG.el('a', { class: 'btn btn-sm', href: gmapsUrl(s), target: '_blank', rel: 'noopener', onclick: (e) => e.stopPropagation(), text: t('sh.gmaps') })
          )
        )
      );
      li.addEventListener('click', () => selectItem(s.id, true));
      li.addEventListener('keydown', (e) => { if (e.key === 'Enter') selectItem(s.id, true); });
      list.append(li);
    });
    if (fromCache) setStatus(t('sh.offlineCached'), 'warn');
  }

  function selectItem(id, fly) {
    state.activeId = id;
    document.querySelectorAll('.sh-item').forEach((el) => el.classList.toggle('is-active', String(el.dataset.id) === String(id)));
    const idx = state.results.findIndex((s) => s.id === id);
    state.markers.forEach((m, mid) => m.setIcon(pinIcon(state.results.findIndex((s) => s.id === mid) + 1, mid === id)));
    const m = state.markers.get(id);
    if (m && fly) { state.map.flyTo(m.getLatLng(), Math.max(state.map.getZoom(), 15), { duration: .6 }); m.openPopup(); }
    const item = document.querySelector('.sh-item[data-id="' + id + '"]');
    if (item && !fly) item.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    return idx;
  }

  function setStatus(msg, kind) {
    const el = $('shStatus');
    el.textContent = msg || '';
    el.className = 'sh-status' + (kind ? ' is-' + kind : '');
  }

  /* ================= 検索 ================= */
  function formParams() {
    const f = $('shForm');
    return {
      radius: parseInt(f.radius.value, 10) || 3,
      type: (f.querySelector('input[name="type"]:checked') || {}).value || ''
    };
  }

  async function search({ refreshPosition = true } = {}) {
    const btn = $('shGps');
    const my = (state.seq = (state.seq || 0) + 1); // 後から始めた検索だけを表示する
    btn.disabled = true;
    $('shResults').classList.add('is-loading');
    try {
      if (refreshPosition || !state.pos) {
        setStatus(t('sh.gpsLocating'));
        state.pos = await SG.getPosition();
      }
      setYou(state.pos);
      const p = formParams();
      if (state.pos.placeName) setStatus(t('sh.placeFound', state.pos.placeName));
      else if (state.pos.isArea) setStatus(t('sh.area'));
      else if (state.pos.isPicked) setStatus(t('sh.picked'));
      else if (state.pos.isDefault) setStatus(t('sh.gpsDenied'), 'warn');
      else gpsStatus();

      const url = SG.withLang('/api/shelters', { lat: state.pos.lat.toFixed(6), lon: state.pos.lon.toFixed(6), radius: p.radius, type: p.type });
      // 初めての地域は国土地理院からの取得に数秒かかることがある
      const label = $('shStatus').textContent;
      setStatus((label ? label + ' ' : '') + t('sh.loading'));
      const data = await SG.fetchJSON(url, { timeout: 20000 });
      if (my !== state.seq) return; // 途中で別の場所が選ばれた
      setStatus(label);
      state.results = data.shelters || [];
      SG.store.set(CACHE_KEY, { at: Date.now(), params: p, shelters: state.results });
      renderList(false);
      drawMarkers();
      if (data.source === 'sample') setStatus(t('sh.fallbackSample'), 'warn');
      else if (state.results.length && !state.pos.isDefault && !state.pos.isPicked) gpsStatus();
      else if (!state.results.length) setStatus(t('sh.none'), 'warn');
    } catch (e) {
      if (e.status === 400 && e.body && e.body.errors) {
        setStatus(e.body.errors.join(' '), 'error');
      } else {
        loadCached() || setStatus(t('sh.error'), 'error');
      }
    } finally {
      if (my === state.seq) { btn.disabled = false; $('shResults').classList.remove('is-loading'); }
    }
  }

  /** オフライン時: 前回の結果を、今の位置からの距離で並べ直して表示 */
  function loadCached() {
    const c = SG.store.get(CACHE_KEY);
    if (!c || !c.shelters || !c.shelters.length) return false;
    state.results = c.shelters.map((s) => {
      if (!state.pos) return s;
      const d = SG.distance(state.pos, s);
      return { ...s, distanceM: Math.round(d), walkMinutes: Math.ceil(d / WALK_M_PER_MIN) };
    }).sort((a, b) => a.distanceM - b.distanceM);
    renderList(true);
    drawMarkers();
    return true;
  }

  /* ================= ナビゲーション ================= */
  function maneuverText(step) {
    const m = step.maneuver || {};
    if (m.type === 'depart') return t('nav.depart');
    if (m.type === 'arrive') return t('nav.arrive');
    const map = {
      left: 'nav.turn.left', right: 'nav.turn.right',
      'slight left': 'nav.turn.slightLeft', 'slight right': 'nav.turn.slightRight',
      'sharp left': 'nav.turn.sharpLeft', 'sharp right': 'nav.turn.sharpRight',
      straight: 'nav.turn.straight', uturn: 'nav.turn.uturn'
    };
    const verb = t(map[m.modifier] || 'nav.turn.straight');
    return step.name ? verb + ' — ' + step.name : verb + ' — ' + t('nav.unnamedRoad');
  }

  async function fetchRoute(from, to) {
    const url = ROUTE_URL + from.lon + ',' + from.lat + ';' + to.lon + ',' + to.lat + '?overview=full&geometries=geojson&steps=true';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error('route ' + res.status);
      const json = await res.json();
      const r = json.routes && json.routes[0];
      if (!r) throw new Error('no route');
      return {
        coords: r.geometry.coordinates.map(([lon, lat]) => ({ lat, lon })),
        steps: (r.legs[0] && r.legs[0].steps) || [],
        distance: r.distance
      };
    } finally {
      clearTimeout(timer);
    }
  }

  function drawRoute(coords, dashed) {
    if (!state.map) return;
    if (state.routeLine) state.routeLine.remove();
    state.routeLine = L.polyline(coords.map((c) => [c.lat, c.lon]), {
      color: '#e8334a', weight: 5, opacity: .95, dashArray: dashed ? '8 10' : null, lineCap: 'round'
    }).addTo(state.map);
    state.map.fitBounds(state.routeLine.getBounds(), { padding: [50, 50], maxZoom: 17 });
  }

  function renderSteps(steps, nextIdx) {
    const ol = $('navSteps');
    ol.replaceChildren();
    steps.forEach((s, i) => {
      ol.append(SG.el('li', { class: i === nextIdx ? 'is-next' : '' },
        SG.el('span', { text: maneuverText(s) }),
        SG.el('span', { class: 'd', text: s.distance ? SG.formatDistance(s.distance) : '' })));
    });
  }

  /** ルート上の残り距離（最寄り頂点から終点まで + 現在地から最寄り頂点まで） */
  function remainingOnRoute(pos, coords) {
    let best = Infinity, bi = 0;
    coords.forEach((c, i) => { const d = SG.distance(pos, c); if (d < best) { best = d; bi = i; } });
    let rest = 0;
    for (let i = bi; i < coords.length - 1; i++) rest += SG.distance(coords[i], coords[i + 1]);
    return { remaining: rest + best, offRoute: best, nearestIdx: bi };
  }

  function updateNavUI(pos) {
    const nav = state.nav;
    if (!nav) return;
    const dest = nav.dest;
    const straight = SG.distance(pos, dest);
    const brg = SG.bearing(pos, dest);
    $('navArrow').style.transform = 'rotate(' + brg + 'deg)';
    $('navDir').textContent = SG.compass(brg);

    let remaining = straight;
    if (nav.route) {
      const r = remainingOnRoute(pos, nav.route.coords);
      remaining = r.remaining;
      // ルートから外れたら再計算（間隔を空ける）
      if (r.offRoute > OFF_ROUTE_M && Date.now() - state.lastReroute > REROUTE_INTERVAL_MS) {
        state.lastReroute = Date.now();
        buildRoute(pos, dest, true);
      }
      // 次の曲がり角を強調
      let acc = 0, nextIdx = 0;
      const total = nav.route.distance;
      const done = Math.max(0, total - remaining);
      nav.route.steps.forEach((s, i) => { if (acc <= done) nextIdx = i; acc += s.distance || 0; });
      renderSteps(nav.route.steps, Math.min(nextIdx + 1, nav.route.steps.length - 1));
    }
    $('navRemain').textContent = SG.formatDistance(remaining);
    $('navEta').textContent = t('nav.eta', Math.max(1, Math.ceil(remaining / WALK_M_PER_MIN)));

    if (straight <= ARRIVE_M) arrived();
  }

  async function buildRoute(from, dest, silent) {
    const msg = $('navMsg');
    if (!silent) { msg.className = 'sh-nav-msg'; msg.textContent = t('nav.routing'); }
    try {
      const route = await fetchRoute(from, dest);
      state.nav.route = route;
      drawRoute(route.coords, false);
      renderSteps(route.steps, 1);
      msg.textContent = state.watchId != null ? t('nav.tracking') : '';
    } catch (e) {
      // オフライン・ルートサーバー停止時: 直線と方角で案内
      state.nav.route = null;
      drawRoute([from, dest], true);
      $('navSteps').replaceChildren();
      msg.className = 'sh-nav-msg';
      msg.textContent = t('nav.fallback') + ' (' + t('nav.straight') + ': ' + SG.formatDistance(SG.distance(from, dest)) + ')';
    }
    updateNavUI(from);
  }

  async function startNav(s) {
    stopNav(false);
    selectItem(s.id, false);
    state.nav = { dest: { lat: s.lat, lon: s.lon }, shelter: s, route: null };
    $('shNav').hidden = false;
    $('shResults').hidden = true;
    $('navDest').textContent = s.name;
    $('navGmaps').href = gmapsUrl(s);
    $('navSafety').hidden = true;
    try { sessionStorage.setItem('sg_safety_place', s.name); } catch (e) { /* noop */ }
    $('shNav').scrollIntoView({ block: 'start', behavior: 'smooth' });

    const from = state.pos || await SG.getPosition();
    await buildRoute(from, state.nav.dest, false);

    // 現在地の追跡（デフォルト位置のときは追跡しない）
    if (!from.isDefault && 'geolocation' in navigator) {
      state.watchId = navigator.geolocation.watchPosition(
        (p) => {
          state.pos = { lat: p.coords.latitude, lon: p.coords.longitude, isDefault: false };
          setYou(state.pos);
          updateNavUI(state.pos);
          if (state.nav && state.nav.dest) $('navGmaps').href = gmapsUrl(state.nav.dest);
        },
        () => { /* 追跡失敗時は最後の位置のまま */ },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
      );
      if (state.nav && state.nav.route) $('navMsg').textContent = t('nav.tracking');
    }
    // 案内中は画面を消さない（対応端末のみ）
    try { if ('wakeLock' in navigator) state.wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* noop */ }
  }

  function arrived() {
    if (!state.nav || state.nav.arrived) return;
    state.nav.arrived = true;
    if (state.watchId != null) { navigator.geolocation.clearWatch(state.watchId); state.watchId = null; }
    const msg = $('navMsg');
    msg.className = 'sh-nav-msg is-ok';
    msg.textContent = t('nav.arrived');
    $('navSafety').hidden = false;
    if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
  }

  function stopNav(showList = true) {
    if (state.watchId != null) { navigator.geolocation.clearWatch(state.watchId); state.watchId = null; }
    if (state.wakeLock) { state.wakeLock.release().catch(() => {}); state.wakeLock = null; }
    if (state.routeLine) { state.routeLine.remove(); state.routeLine = null; }
    state.nav = null;
    $('shNav').hidden = true;
    if (showList) {
      $('shResults').hidden = false;
      drawMarkers();
    }
  }

  /* ================= 初期化 ================= */
  document.addEventListener('DOMContentLoaded', () => {
    initMap();
    const form = $('shForm');
    const out = $('shRadiusOut');
    form.radius.addEventListener('input', () => { out.textContent = form.radius.value + ' km'; });
    form.radius.addEventListener('change', () => search({ refreshPosition: false }));
    form.querySelectorAll('input[name="type"]').forEach((r) => r.addEventListener('change', () => search({ refreshPosition: false })));
    form.addEventListener('submit', (e) => { e.preventDefault(); search({ refreshPosition: true }); });
    // 場所で探す: Enter でも検索（フォーム送信＝現在地検索にはしない）
    $('shPlace').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); placeSearch(); } });
    $('shPlaceBtn').addEventListener('click', placeSearch);
    // 地図の中心の周辺を探す
    $('shHere').addEventListener('click', () => {
      if (!state.map) return;
      const c = state.map.getCenter();
      $('shHere').hidden = true;
      state.pos = { lat: c.lat, lon: c.lng, isDefault: true, isPicked: true, isArea: true };
      search({ refreshPosition: false });
    });
    $('navStop').addEventListener('click', () => stopNav(true));

    // 警報詳細から来たときは災害種別を引き継ぐ（/shelters?type=tsunami）
    const qType = new URLSearchParams(location.search).get('type');
    const preset = qType && form.querySelector('input[name="type"][value="' + CSS.escape(qType) + '"]');
    if (preset) preset.checked = true;

    // 画面を開いたらすぐ検索（災害時は操作を1つでも減らす）し、その後も現在地を追う
    search({ refreshPosition: true }).then(startTracking);
  });
})();
