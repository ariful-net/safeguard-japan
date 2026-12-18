/* =========================================================
   SafeGuard Japan — ride.js
   ホームのスクロール・ライド。
   スクロール量 → 0〜10 の時間軸 t に変換し、毎フレーム少し遅れて追いかける。
   t から 写真レイヤー（不透明度・拡大・移動）、カウンター、レール、タグ、
   警戒レベルのタイムライン、最後の見出しを決める。
   ========================================================= */
(function () {
  'use strict';

  const T_END = 10;
  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');

  /* 各写真のキー: [t, 不透明度, 拡大率, 横移動(画面幅比), 縦移動(画面高比), 回転(度)] */
  const KEYS = [
    [[0, 1, 1, 0, 0, 0], [1.4, 1, 1.06, 0, 0, 0], [2.2, 1, 1.32, 0, -0.1, 0], [2.6, 0, 1.5, 0, -0.16, 0]],
    [[2.2, 0, 1.25, 0, 0.08, 0], [2.6, 1, 1.12, 0, 0, 0], [4.1, 1, 1.0, 0, 0, 0], [4.6, 0, 1.28, 0, -0.08, 0]],
    [[4.2, 0, 1.25, 0, 0.06, 0], [4.6, 1, 1.1, 0, 0, 0], [6.1, 1, 1.0, 0, 0, 0], [6.6, 0, 1.28, 0, -0.08, 0]],
    [[6.2, 0, 1.4, 0, 0, -6], [6.6, 1, 1.22, 0, 0, -3], [8.1, 1, 1.08, 0, 0, 4], [8.6, 0, 1.2, 0, 0, 8]],
    [[8.2, 0, 1.15, 0, 0, 0], [8.6, 1, 1.08, 0, 0, 0], [10, 1, 1.0, 0, 0, 0]]
  ];
  /* 場面の切り替わり（カウンター・レール・「まずやること」） */
  const sceneAt = (t) => (t < 2.4 ? 0 : t < 4.4 ? 1 : t < 6.4 ? 2 : t < 8.4 ? 3 : 4);

  const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
  const ease = (x) => (x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2);

  function sample(keys, t) {
    const first = keys[0], last = keys[keys.length - 1];
    if (t <= first[0]) return { o: first[0] === 0 ? first[1] : 0, s: first[2], x: first[3], y: first[4], r: first[5] };
    if (t >= last[0]) return { o: last[0] === T_END ? last[1] : 0, s: last[2], x: last[3], y: last[4], r: last[5] };
    for (let i = 0; i < keys.length - 1; i++) {
      const a = keys[i], b = keys[i + 1];
      if (t >= a[0] && t <= b[0]) {
        const e = ease((t - a[0]) / (b[0] - a[0]));
        const m = (j) => a[j] + (b[j] - a[j]) * e;
        return { o: m(1), s: m(2), x: m(3), y: m(4), r: m(5) };
      }
    }
    return { o: 0, s: 1, x: 0, y: 0, r: 0 };
  }

  document.addEventListener('DOMContentLoaded', () => {
    const ride = document.querySelector('.ride');
    const stage = document.getElementById('rideStage');
    if (!ride || !stage) return;

    const layers = Array.from(stage.querySelectorAll('.ride-layer'));
    const imgs = layers.map((l) => l.querySelector('img'));
    const hero = document.getElementById('rideHero');
    const card = document.getElementById('alertCard');
    const counter = document.getElementById('rideCounter');
    const num = document.getElementById('rideNum');
    const railTop = document.getElementById('rideRailTop');
    const act = document.getElementById('rideAct');
    const dashes = Array.from(document.querySelectorAll('#rideDashes i'));
    const dashWrap = document.getElementById('rideDashes');
    const tl = document.getElementById('rideTl');
    const fin = document.getElementById('rideFin');
    const trace = document.getElementById('rideTrace');
    const tags = Array.from(stage.querySelectorAll('.ride-tag')).map((el) => ({
      el, k: +el.dataset.k, u: +el.dataset.u, v: +el.dataset.v, a: +el.dataset.in, b: +el.dataset.out
    }));
    const groups = {
      rl: Array.from(stage.querySelectorAll('.rl')),
      cw: Array.from(stage.querySelectorAll('.cw')),
      ra: Array.from(stage.querySelectorAll('.ra')),
      rc: Array.from(stage.querySelectorAll('.rc')),
      lv: Array.from(stage.querySelectorAll('.lv'))
    };

    let W = 0, H = 0, cur = 0, target = 0, raf = 0;
    const sizes = imgs.map(() => ({ iw: 0, ih: 0 }));

    /* 写真を画面いっぱいに（はみ出しはするが、端は見せない）置くサイズ */
    function measure() {
      W = stage.clientWidth;
      H = stage.clientHeight;
      imgs.forEach((img, i) => {
        const ar = (img.naturalWidth && img.naturalHeight) ? img.naturalWidth / img.naturalHeight : 16 / 9;
        const iw = W / H > ar ? W : H * ar;
        const ih = W / H > ar ? W / ar : H;
        sizes[i] = { iw: Math.ceil(iw), ih: Math.ceil(ih) };
        img.style.setProperty('--iw', sizes[i].iw + 'px');
        img.style.setProperty('--ih', sizes[i].ih + 'px');
      });
    }

    function progressTarget() {
      const rect = ride.getBoundingClientRect();
      const stick = parseFloat(getComputedStyle(stage).top) || 0;   // 天気バーの高さ分、舞台は下で止まる
      const total = ride.offsetHeight - stage.offsetHeight;
      return clamp((stick - rect.top) / (total * 0.96)) * T_END;
    }

    /* 前・今・後の状態を付ける（ラベルが上下に流れる） */
    function setState(list, key, value) {
      list.forEach((el) => {
        const v = +el.dataset[key];
        el.dataset.state = v === value ? 'cur' : v < value ? 'prev' : 'next';
      });
    }

    let shownNum = null;
    function rollNumber(n) {
      const text = String(n).padStart(2, '0');
      if (shownNum === text) return;
      const up = shownNum === null || +text > +shownNum;
      const old = num.querySelector('span:last-child');
      const span = document.createElement('span');
      span.textContent = text;
      span.style.transform = 'translateY(' + (up ? '100%' : '-100%') + ')';
      span.style.opacity = '0';
      num.append(span);
      requestAnimationFrame(() => requestAnimationFrame(() => { span.style.transform = 'none'; span.style.opacity = '1'; }));
      if (old) {
        old.style.transform = 'translateY(' + (up ? '-100%' : '100%') + ')';
        old.style.opacity = '0';
        setTimeout(() => old.remove(), 320);
      }
      shownNum = text;
    }

    const layerState = layers.map(() => ({ o: 0, s: 1, x: 0, y: 0, r: 0 }));

    function render(t) {
      /* 写真 */
      layers.forEach((layer, i) => {
        const st = sample(KEYS[i], t);
        const { iw, ih } = sizes[i];
        const sc = Math.max(st.s, 1);
        const mx = Math.max(0, (iw * sc - W) / 2 / W);
        const my = Math.max(0, (ih * sc - H) / 2 / H);
        st.x = clamp(st.x, -mx, mx);
        st.y = clamp(st.y, -my, my);
        layerState[i] = st;
        layer.style.opacity = st.o.toFixed(3);
        layer.style.visibility = st.o <= 0.001 ? 'hidden' : 'visible';
        layer.style.transform = 'translate(' + (st.x * W).toFixed(1) + 'px,' + (st.y * H).toFixed(1) + 'px) scale(' + st.s.toFixed(4) + ') rotate(' + st.r.toFixed(2) + 'deg)';
      });

      const k = sceneAt(t);

      /* 最初の見出しとカード */
      const hk = clamp((t - 0.6) / 0.6);
      if (hero) {
        hero.style.opacity = (1 - hk).toFixed(3);
        hero.style.filter = hk > 0 ? 'blur(' + (8 * hk).toFixed(1) + 'px)' : '';
        hero.style.transform = 'translateY(' + (-30 * hk).toFixed(1) + 'px)';
        hero.style.visibility = hk >= 1 ? 'hidden' : 'visible';
      }
      if (card) {
        const ck = clamp((t - 0.8) / 0.6);
        card.style.opacity = (1 - ck).toFixed(3);
        card.style.transform = 'translateY(' + (20 * ck).toFixed(1) + 'px)';
        card.style.visibility = ck >= 1 ? 'hidden' : 'visible';
      }

      /* カウンター・レール・まずやること */
      counter.classList.toggle('big-on', t >= 1.2 && t < 8.6);
      setState(groups.cw, 'k', Math.min(k, 3));
      rollNumber(Math.min(k, 3) + 1);
      setState(groups.rl, 'k', k);
      setState(groups.rc, 'k', k);
      railTop.textContent = String(k + 1).padStart(2, '0');
      stage.style.setProperty('--rail', (10 + 85 * clamp(t / T_END)).toFixed(1) + '%');
      act.classList.toggle('show', t >= 1.2 && t < 8.6);
      setState(groups.ra, 'k', Math.min(k, 3));
      dashWrap.classList.toggle('show', t >= 1.2 && t < 9.2);
      dashes.forEach((d, i) => d.classList.toggle('on', i === k));

      /* 大雨の場面: 警戒レベル 1→5 */
      const tlOn = t >= 4.6 && t < 6.2;
      tl.classList.toggle('show', tlOn);
      const f = clamp((t - 4.7) / 1.3);
      tl.style.setProperty('--f', (f * 100).toFixed(1) + '%');
      setState(groups.lv, 'lv', Math.min(5, 1 + Math.floor(f * 4.999)));

      /* タグ: 写真の (u, v) を画面の座標に */
      tags.forEach((g) => {
        const st = layerState[g.k];
        const on = t >= g.a && t < g.b && st.o > 0.4;
        g.el.classList.toggle('show', on);
        if (!on) return;
        const { iw, ih } = sizes[g.k];
        const x0 = (W - iw) / 2 + g.u * iw;
        const y0 = (H - ih) / 2 + g.v * ih;
        let x = W / 2 + (x0 - W / 2) * st.s + st.x * W;
        const y = H / 2 + (y0 - H / 2) * st.s + st.y * H;
        const half = g.el.offsetWidth / 2;
        x = clamp(x, half + 8, W - half - 8);
        g.el.style.left = x.toFixed(1) + 'px';
        g.el.style.top = y.toFixed(1) + 'px';
      });

      /* 最後 */
      fin.classList.toggle('fin-on', t >= 9.15);
      const tk = clamp((t - 9.3) / 0.6);
      if (layerState[4].o > 0.5) {
        const { iw, ih } = sizes[4];
        const st = layerState[4];
        const pt = (u, v) => ({
          x: W / 2 + ((W - iw) / 2 + u * iw - W / 2) * st.s + st.x * W,
          y: H / 2 + ((H - ih) / 2 + v * ih - H / 2) * st.s + st.y * H
        });
        const a = pt(0.43, 0.94), b = pt(0.43, 0.5);
        trace.style.left = a.x.toFixed(1) + 'px';
        let top = b.y;
        const box = fin.querySelector('.container');
        if (box) {
          const r = box.getBoundingClientRect();
          // 文字やボタンに線が重ならないよう、本文の下から伸ばす
          if (a.x > r.left - 12 && a.x < r.right + 12 && top < r.bottom + 24) top = r.bottom + 24;
        }
        const bottom = Math.min(a.y, H);
        trace.style.top = top.toFixed(1) + 'px';
        trace.style.height = Math.max(0, bottom - top).toFixed(1) + 'px';
        trace.style.transform = 'scaleY(' + ease(tk).toFixed(3) + ')';
        trace.style.opacity = Math.min(1, 3 * tk).toFixed(3);
      } else {
        trace.style.opacity = '0';
      }
    }

    function frame() {
      raf = 0;
      if (reduce && reduce.matches) cur = target;
      else cur += (target - cur) * 0.085;
      if (Math.abs(target - cur) < 0.0005) cur = target;
      render(cur);
      if (cur !== target) raf = requestAnimationFrame(frame);
    }
    const kick = () => { target = progressTarget(); if (!raf) raf = requestAnimationFrame(frame); };

    imgs.forEach((img) => img.addEventListener('load', () => { measure(); render(cur); }));
    window.addEventListener('resize', () => { measure(); kick(); });
    window.addEventListener('scroll', kick, { passive: true });

    measure();
    target = cur = progressTarget();
    render(cur);

    /* 読み込み時の登場（写真が出てから） */
    const intro = () => {
      if (ride.classList.contains('ready')) return;
      ride.classList.add('ready');
      if (reduce && reduce.matches) return;
      const anim = (sel, delay, y, blur) => {
        const el = typeof sel === 'string' ? document.querySelector(sel) : sel;
        if (!el || !el.animate) return;
        el.animate([
          { opacity: 0, transform: 'translateY(' + y + 'px)', filter: blur ? 'blur(10px)' : 'none' },
          { opacity: 1, transform: 'none', filter: 'none' }
        ], { duration: 1000, delay, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' });
      };
      anim('.page-home .site-header .header-inner', 50, -14, false);
      anim('#rideHero .container', 180, 28, true);
      anim('#rideRail', 350, 0, false);
      anim('#rideCounter', 550, 16, false);
      anim('#alertCard', 650, 16, false);
    };
    const first = imgs[0];
    if (first && first.complete) intro(); else if (first) first.addEventListener('load', intro);
    setTimeout(intro, 2500);
  });
})();
