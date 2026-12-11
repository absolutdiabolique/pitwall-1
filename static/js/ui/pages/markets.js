// /markets : prediction markets on fake coins, priced by an LMSR market maker (idea from PR #1). Each market opens
// at the model's odds, then every trade moves the price: buying a car makes it dearer, selling makes it cheaper, so
// prices are whatever the traders make them. A share pays 1 coin if its car wins. The house backs each market with a
// fixed pool (liquidity b), so it can never lose more than b·ln(cars) in one market (markets/engine.py, book.py).
import { S, on } from "../../store.js";
import { api, want } from "../../net.js";
import * as C from "../components.js";
import { esc, carParts, at, until } from "../../fmt.js";
import { page } from "./common.js";
import { openLogin } from "../account.js";

const MOBILE = matchMedia("(max-width: 760px)");
const ROWS = 8;                         // outcome rows shown before "show all"
const CHART_CARS = 5;
const fmtC = (n) => Math.round(n).toLocaleString();
const cents = (p) => { const c = p * 100; return c < 9.95 && c > 0 ? c.toFixed(1) : String(Math.round(c)); };
const chance = (p) => (p >= 0.995 && p < 1 ? ">99" : p > 0 && p < 0.005 ? "<1" : String(Math.round(p * 100)));
const label = (car) => { const [o, n] = carParts(car); return `${esc(o)}${n ? ` <span class="muted">${esc(n)}</span>` : ""}`; };
const plain = (car) => { const [o, n] = carParts(car); return `${o}${n ? " " + n : ""}`; };
const ago = (t) => { const s = Math.max(0, Date.now() / 1000 - t); return s < 60 ? "just now" : s < 3600 ? Math.round(s / 60) + " min ago" : Math.round(s / 3600) + " h ago"; };
const r1 = (x) => Math.round(x * 10) / 10;
const pct = (x) => (Math.round(x * 1000) / 10) + "%";
const outc = (m, car) => m.outcomes.find((o) => o.car === car) || {};

// LMSR maths for one car at price pi with liquidity b (mirrors markets/book.py). Prices of the other cars scale
// together, so one car's price is all a quote needs.
const lmsr = {
  cost(pi, d, b) { const x = d / b; return x > 0 ? b * (x + Math.log(pi + (1 - pi) * Math.exp(-x))) : b * Math.log(1 - pi + pi * Math.exp(x)); },
  shares(pi, c, b) { if (c <= 0 || pi <= 0) return 0; const y = c / b; return b * (y + Math.log((1 - Math.exp(-y) * (1 - pi)) / pi)); },
  after(pi, d, b) { const e = pi * Math.exp(d / b); return e / (e + 1 - pi); },
};
/** Coins you'd get selling `sh` shares now (closed or pre-LMSR markets: last price). */
const sellValue = (m, pi, sh) => (m.liquidity && m.status === "open" ? -lmsr.cost(pi, -sh, m.liquidity) : sh * pi);

export async function mount(el) {
  const release = want();               // the live state (the race moves on; prices come from the server)
  const main = page(el, `<div class="empty"><div class="skeleton" style="height:16px;width:200px;margin:0 auto"></div></div>`);
  let d = null, book = null, slip = null, howOpen = localStorage.getItem("pw_mk_how") !== "seen";
  const hist = new Map();               // market id -> {t: [], p: {car: []}} (server history + live points)
  const showAll = new Set();
  const subs = [];

  // ---------------------------------------------------------------- data
  async function load() {
    try { [d, book] = await Promise.all([api("/api/markets"), api("/api/book").catch(() => book)]); }
    catch (e) { if (!d) main.innerHTML = `<div class="empty">Couldn't load the markets: ${esc(e.message)}</div>`; return; }
    await Promise.all(d.markets.filter((m) => !hist.has(m.id)).map(async (m) => {
      try { const full = await api("/api/markets/" + encodeURIComponent(m.id)); hist.set(m.id, full.hist || { t: [], p: {} }); }
      catch { hist.set(m.id, { t: [], p: {} }); }
    }));
    render();
  }

  /** Each car's price, as traders last left it (cars that are out of the race: 0). */
  const probs = (m) => Object.fromEntries(m.outcomes.map((o) => [o.car, o.out ? 0 : o.p]));

  // ---------------------------------------------------------------- render (whole page; live() repaints the moving parts)
  function render() {
    if (!d) return;
    const me = S.auth.user, w = d.wallet;
    const rank = me ? d.leaderboard.findIndex((r) => r.user === me) + 1 : 0;
    main.innerHTML = `
      <div class="title mk-title"><h1>Markets</h1><span class="muted">Back the car you think wins. The price is its live chance.</span>
        <span class="sp"></span><button class="btn btn--ghost btn--sm" data-a="how">${howOpen ? "Hide" : "How it works"}</button></div>
      ${howOpen ? how() : ""}
      <div class="mk-wallet" data-wallet>${wallet(w, rank)}</div>
      <div class="mk-grid">
        <div class="stack" data-markets>${d.markets.length ? d.markets.map(card).join("") : empty()}</div>
        <aside class="stack mk-side">
          ${me ? `<section class="card"><h2 class="card__h">Your bets<small>${w && w.open.length ? w.open.length + " open" : ""}</small></h2><div data-mine>${mine()}</div></section>` : ""}
          <section class="card"><h2 class="card__h">Leaderboard<small>net worth</small></h2>${board()}</section>
          ${me && w ? `<section class="card"><h2 class="card__h">Send coins<small>to another player</small></h2>${send()}</section>` : ""}
          ${book && book.hall && book.hall.length ? `<section class="card"><h2 class="card__h">Hall of fame<small>season ${book.hall[0].season}</small></h2>${hall()}</section>` : ""}
          <section class="card"><h2 class="card__h">Latest trades</h2>${trades()}</section>
          ${d.settled.length ? `<section class="card"><h2 class="card__h">Results</h2>${results()}</section>` : ""}
        </aside>
      </div>`;
    live();
    if (slip) paintSlip(!!host.querySelector("[data-sum]"));
  }

  const how = () => `<section class="card mk-how"><ol>
      <li><b>Pick a car.</b> Its price is its chance of winning: 34¢ means 34%. Each share pays 1 coin if that car wins, nothing if it doesn't. Sell any time before the market closes.</li>
      <li><b>Traders set the prices.</b> A market opens at a rough first guess, then every buy pushes that car's price up and every sell pushes it down. If you think a car is underpriced, buy it; the crowd's bets are the odds.</li>
      <li><b>Big bets cost more per share</b> because the price climbs as your bet fills. That's what stops anyone printing coins on a mispriced car: the house can lose at most a fixed amount per market.</li>
    </ol><p class="muted">Everyone started with ${fmtC(d.start)} coins. Under ${fmtC(d.reset_to)}? Reset to ${fmtC(d.reset_to)} whenever you like. You can also send coins to any other player.</p></section>`;

  function wallet(w, rank) {
    if (!S.auth.user) return `<div class="card mk-cta"><div><b>Everyone starts with ${fmtC(d.start)} coins.</b><span class="muted">Log in or enter a bot to trade.</span></div>
      <div class="row"><button class="btn btn--sm" data-a="login">Log in</button><button class="btn btn--primary btn--sm" data-a="signup">Sign up</button></div></div>`;
    if (!w) return "";
    const inBets = w.worth - w.cash;
    return `<div class="mk-stats">
      <div class="stat"><small>Cash</small><b>${fmtC(w.cash)}</b></div>
      <div class="stat"><small>In bets</small><b data-inbets>${fmtC(inBets)}</b></div>
      <div class="stat"><small>Net worth</small><b data-worth>${fmtC(w.worth)}</b></div>
      ${rank ? `<div class="stat"><small>Rank</small><b>#${rank}</b></div>` : ""}
      ${w.can_reset ? `<button class="btn btn--primary btn--sm mk-reset" data-a="reset">Reset to ${fmtC(w.reset_to)} coins</button>` : ""}</div>`;
  }

  function empty() {
    const nx = d.next, now = d.now;
    const opens = nx && nx.reveal_at && nx.reveal_at > now ? nx.reveal_at : null;
    return `<section class="card mk-empty"><div class="mk-empty__ic">%</div><b>No markets open right now</b>
      <span class="muted">${nx ? `${nx.name ? esc(nx.name) : "The next race"}'s markets open ${opens ? `at ${at(opens)} (${until(opens - now)})` : "when its track is revealed"}, ahead of qualifying at ${at(nx.quali_at)}.` : "Racing's done for today. Markets open with tomorrow's first track."}</span></section>`;
  }

  function status(m) {
    if (m.status === "open") return `<span class="chip chip--live">LIVE</span>`;
    if (m.status === "closed") return `<span class="chip chip--ghost">CLOSED</span>`;
    if (m.status === "void") return `<span class="chip chip--ghost">VOID</span>`;
    return `<span class="chip chip--good">SETTLED</span>`;
  }

  function card(m) {
    const kind = m.kind === "race_b" ? `Race B · ${m.info.laps || 50} laps · teams outside the top 11` : m.kind === "race" ? `Race · ${m.info.laps || 50} laps${m.info.type ? " · " + esc(m.info.type) : ""}` : "Qualifying · each team's #1 car";
    const note = m.status === "closed" ? (m.kind !== "pole" ? "Trading's closed. Waiting for the result." : "Trading's closed. The grid decides it.")
      : "";
    return `<section class="card mk-card" data-m="${esc(m.id)}">
      <header class="mk-card__h">${status(m)}<h2>${esc(m.title)}</h2><span class="sp"></span><span class="muted mk-vol">${fmtC(m.volume)} coins traded</span></header>
      <div class="mk-card__meta muted">${kind}${note ? ` · <b>${note}</b>` : ""}</div>
      <div class="mk-chart" data-chart></div>
      <div class="mk-rows" data-rows></div>
    </section>`;
  }

  // ---------------------------------------------------------------- live parts (every state, ~1 Hz)
  function live() {
    if (!d) return;
    const now = Date.now() / 1000;
    for (const m of d.markets) {
      const box = main.querySelector(`[data-m="${CSS.escape(m.id)}"]`);
      if (!box) continue;
      const p = probs(m);
      m._p = p;
      const h = hist.get(m.id);
      if (h && m.status === "open" && (!h.t.length || now - h.t[h.t.length - 1] >= 5)) {   // extend the chart with live points
        const n = h.t.length;
        h.t.push(now);
        for (const o of m.outcomes) (h.p[o.car] ||= Array(n).fill(null)).push(p[o.car] ?? null);
        if (h.t.length > 600) { h.t.shift(); for (const k in h.p) h.p[k].shift(); }
      }
      paintRows(box.querySelector("[data-rows]"), m, p);
      paintChart(box.querySelector("[data-chart]"), m, p);
    }
    const w = d.wallet;
    if (w) {   // net worth at live prices
      let val = 0;
      for (const o of w.open) {
        const m = d.markets.find((x) => x.id === o.market);
        const p = m && m._p ? m._p[o.car] ?? o.p : o.p;
        o._value = m && m.status === "open" ? sellValue(m, p, o.shares) : o.value;
        o._p = p;
        val += o._value;
      }
      const ib = main.querySelector("[data-inbets]"), nw = main.querySelector("[data-worth]");
      if (ib) ib.textContent = fmtC(val);
      if (nw) nw.textContent = fmtC(w.cash + val);
      const mineEl = main.querySelector("[data-mine]");
      if (mineEl) { const html = mine(); if (mineEl._h !== html) { mineEl.innerHTML = html; mineEl._h = html; } }
    }
    if (slip) paintSlip(true);
  }

  function paintRows(el, m, p) {
    const rows = [...m.outcomes].sort((a, b) => (p[b.car] || 0) - (p[a.car] || 0));
    const all = showAll.has(m.id) || rows.length <= ROWS + 2;
    const h = hist.get(m.id);
    const open = m.status === "open";
    const html = rows.slice(0, all ? rows.length : ROWS).map((o) => {
      const pp = p[o.car] || 0, mine = m.mine && m.mine[o.car];
      const delta = o.p0 != null ? Math.round((pp - o.p0) * 100) : 0;
      const won = m.winner === o.car;
      const series = h && h.p[o.car] ? h.p[o.car].filter((v) => v != null).slice(-80) : [];
      const out = open && o.out;
      return `<div class="mk-row${won ? " mk-row--won" : ""}${out ? " mk-row--out" : ""}" style="${C.teamStyle(o.color)}">
        <i class="tick"></i>
        <div class="mk-row__n"><b>${label(o.car)}</b>${mine ? `<small>You: ${mine.sh.toFixed(1)} shares</small>` : out ? `<small>Out of the race</small>` : ""}</div>
        <div class="mk-row__spark">${C.sparkline(series, { w: 72, h: 22, min: 0, area: false })}</div>
        <div class="mk-row__p"><b>${won ? "Won" : m.status === "settled" ? "—" : chance(pp) + "%"}</b>${delta && m.status !== "settled" ? `<small class="${delta > 0 ? "good" : "bad"}">${delta > 0 ? "▲" : "▼"}${Math.abs(delta)}</small>` : ""}</div>
        ${open ? `<button class="btn btn--sm mk-buy" data-buy="${esc(o.car)}" data-mid="${esc(m.id)}" ${out ? "disabled" : ""}>Buy ${cents(pp)}¢</button>`
          : `<span class="mk-row__end">${won ? `<span class="chip chip--good">WINNER</span>` : ""}</span>`}
      </div>`;
    }).join("") + (rows.length > ROWS + 2 ? `<button class="mk-more" data-more="${esc(m.id)}">${all ? "Show fewer" : `Show all ${rows.length} cars`}</button>` : "");
    if (el._h !== html) { el.innerHTML = html; el._h = html; }
  }

  function paintChart(el, m, p) {
    const h = hist.get(m.id);
    if (!h || h.t.length < 2) { if (el._h !== "") { el.innerHTML = ""; el._h = ""; } return; }
    const W = 640, H = MOBILE.matches ? 150 : 190, padL = 4, padR = 44, padT = 10, padB = 18;
    const t0 = h.t[0], t1 = h.t[h.t.length - 1], span = t1 - t0 || 1;
    const top = [...m.outcomes].sort((a, b) => (p[b.car] || 0) - (p[a.car] || 0)).slice(0, CHART_CARS);
    const hi = Math.max(0.1, ...top.map((o) => Math.max(...(h.p[o.car] || [0]).filter((v) => v != null)))) * 1.08;
    const ymax = Math.min(1, Math.ceil(hi * 10) / 10);
    const X = (t) => padL + ((t - t0) / span) * (W - padL - padR), Y = (v) => padT + (1 - v / ymax) * (H - padT - padB);
    const step = ymax <= 0.2 ? 0.05 : ymax <= 0.5 ? 0.1 : 0.25;
    const ticks = []; for (let v = step; v <= ymax + 1e-9; v += step) ticks.push(v);
    const grid = ticks.map((v) => `<line class="mk-gl" x1="${padL}" x2="${W - padR}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}"/><text class="mk-ax" x="${W - padR + 6}" y="${(Y(v) + 4).toFixed(1)}">${Math.round(v * 100)}%</text>`).join("");
    const lines = top.map((o) => {
      const vs = h.p[o.car] || [];
      let dpath = "";
      vs.forEach((v, i) => { if (v == null) return; dpath += (dpath ? "L" : "M") + X(h.t[i]).toFixed(1) + " " + Y(v).toFixed(1); });
      const num = +(carParts(o.car)[1] || "1").replace(/\D/g, "") || 1;
      return `<path class="mk-line" style="${C.teamStyle(o.color)}" stroke-dasharray="${num === 2 ? "6 4" : num === 3 ? "2 3" : ""}" d="${dpath}"/>`;
    }).join("");
    const legend = top.map((o) => `<span style="${C.teamStyle(o.color)}"><i class="tick"></i>${esc(plain(o.car))} <b>${chance(p[o.car] || 0)}%</b></span>`).join("");
    const html = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Chance of winning over time, top ${top.length} cars">${grid}${lines}</svg>
      <div class="mk-legend">${legend}<span class="muted">since ${at(t0)}</span></div>`;
    if (el._h !== html) { el.innerHTML = html; el._h = html; }
  }

  function mine() {
    const w = d.wallet;
    if (!w) return "";
    const open = w.open.map((o) => {
      const m = d.markets.find((x) => x.id === o.market);
      const val = o._value ?? o.value, pl = val - o.cost;
      return `<div class="mk-pos" style="${C.teamStyle(o.color)}"><i class="tick"></i>
        <div class="mk-pos__n"><b>${label(o.car)}</b><small>${esc(o.title)}</small><small>${o.shares.toFixed(1)} shares · pays ${fmtC(o.if_wins)} if it ${o.kind === "pole" ? "takes pole" : "wins"}</small></div>
        <div class="mk-pos__v"><b>${fmtC(val)}</b><small class="${pl >= 0 ? "good" : "bad"}">${pl >= 0 ? "+" : "−"}${fmtC(Math.abs(pl))}</small></div>
        ${m && m.status === "open" ? `<button class="btn btn--sm" data-sell="${esc(o.car)}" data-mid="${esc(o.market)}">Sell</button>` : `<span class="muted mk-pos__wait">waiting</span>`}</div>`;
    }).join("");
    const done = w.settled.slice(0, 6).map((o) => `<div class="mk-pos mk-pos--done" style="${C.teamStyle(o.color)}"><i class="tick"></i>
      <div class="mk-pos__n"><b>${label(o.car)}</b><small>${esc(o.title)}</small></div>
      <div class="mk-pos__v"><small class="${o.result > 0 ? "good" : o.result < 0 ? "bad" : "muted"}">${o.status === "void" ? "refunded" : (o.result >= 0 ? "+" : "−") + fmtC(Math.abs(o.result))}</small></div></div>`).join("");
    if (!open && !done) return `<div class="empty mk-small">No bets yet. Tap <b>Buy</b> on a car to place one.</div>`;
    return open + (done ? `<div class="mk-sub">Settled</div>${done}` : "");
  }

  const board = () => `<ol class="mk-board">${d.leaderboard.slice(0, 10).map((r, i) => `<li class="${r.user === S.auth.user ? "own" : ""}"><span class="mk-board__r">${i + 1}</span><span>${esc(r.user)}</span><b>${fmtC(r.worth)}</b></li>`).join("")}</ol>`;
  const trades = () => d.recent.length
    ? `<ul class="mk-feed">${d.recent.slice(0, 8).map((t) => `<li><b>${esc(t.user)}</b> ${t.side === "buy" ? "bought" : "sold"} ${t.shares >= 10 ? Math.round(t.shares) : t.shares.toFixed(1)} of ${esc(plain(t.car))} at ${cents(t.price)}¢<small>${ago(t.t)}</small></li>`).join("")}</ul>`
    : `<div class="empty mk-small">No trades yet. Be the first.</div>`;
  const results = () => `<ul class="mk-feed">${d.settled.map((m) => `<li>${esc(m.title)}<small>${m.status === "void" ? "void: everyone refunded" : `${esc(plain(m.winner || ""))} ${m.kind === "pole" ? "took pole" : "won"}`}${m.my_pnl != null ? ` · you ${m.my_pnl >= 0 ? "+" : "−"}${fmtC(Math.abs(m.my_pnl))}` : ""}</small></li>`).join("")}</ul>`;

  const hall = () => {
    const seasons = [...new Set(book.hall.map((h) => h.season))].sort((a, b) => b - a);
    return seasons.map((sn) => {
      const rows = book.hall.filter((h) => h.season === sn).sort((a, b) => a.rank - b.rank);
      return `<p class="muted mk-note">Season ${sn} ended ${esc(rows[0].ended)}, before prices moved with the bets. Everyone restarted on ${fmtC(d.start)}.</p>
        <ol class="mk-board">${rows.slice(0, 8).map((h) => `<li class="${h.user === S.auth.user ? "own" : ""}"><span class="mk-board__r">${h.rank === 1 ? "🏆" : h.rank}</span><span>${esc(h.user)}</span><b>${fmtC(h.worth)}</b></li>`).join("")}</ol>`;
    }).join("");
  };

  // ---------------------------------------------------------------- send coins
  const send = () => `<div class="mk-maker mk-send"><div class="row"><input class="input" placeholder="player" autocomplete="off" data-send-to>
      <input class="input" type="number" min="1" step="1" placeholder="coins" data-send-coins></div>
    <button class="btn btn--sm btn--block" data-a="send">Send</button>
    <p class="muted" style="font-size:12px;margin:6px 0 0">Up to 2,000 coins a day. Accounts can send once they're 3 days old and verified with Google, and not after a reset this season.</p></div>`;

  async function sendCoins() {
    const to = (main.querySelector("[data-send-to]") || {}).value?.trim().toLowerCase();
    const coins = Number((main.querySelector("[data-send-coins]") || {}).value);
    if (!to || !(coins > 0)) return C.toast("Enter a player and how many coins");
    try {
      await api("/api/wallet/transfer", { to, coins });
      C.toast(`Sent ${fmtC(coins)} coins to ${to}`);
      await load();
    } catch (x) { C.toastErr(x); }
  }

  // ---------------------------------------------------------------- bet slip
  const host = document.createElement("div");
  host.className = "mk-slip glass";
  host.hidden = true;
  document.body.append(host);

  function openSlip(mid, car, side) {
    if (!S.auth.user) { C.toast(`Log in to trade. You start with ${fmtC(d.start)} coins.`); return openLogin(false); }
    const m = d.markets.find((x) => x.id === mid);
    if (!m || m.status !== "open") return;
    const held = m.mine && m.mine[car] ? m.mine[car].sh : 0;
    slip = { mid, car, side: side || "buy", amount: side === "sell" ? r1(held) : Math.min(100, Math.floor(d.wallet.cash)), err: "" };
    host.hidden = false;
    paintSlip();
    const inp = host.querySelector("input");
    if (inp && !MOBILE.matches) inp.focus();
  }
  function closeSlip() { slip = null; host.hidden = true; host.innerHTML = ""; }

  function paintSlip(liveOnly = false) {
    const m = d && slip && d.markets.find((x) => x.id === slip.mid);
    if (!m) return closeSlip();
    const o = m.outcomes.find((x) => x.car === slip.car);
    const p = (m._p || {})[slip.car] ?? o.p;
    const held = m.mine && m.mine[slip.car] ? m.mine[slip.car].sh : 0, cost = m.mine && m.mine[slip.car] ? m.mine[slip.car].cost : 0;
    const cash = d.wallet.cash, a = Number(slip.amount) || 0;
    const who = plain(slip.car), what = m.kind === "pole" ? "takes pole" : "wins";
    let sum, cta, ok;
    if (slip.side === "buy") {
      const b = m.liquidity, sh = b ? lmsr.shares(p, a, b) : 0, pr = sh > 0 ? a / sh : p, nxt = b && sh > 0 ? lmsr.after(p, sh, b) : p;
      ok = a >= 1 && a <= cash + 1e-9 && p > 0 && m.status === "open" && !!b;
      sum = `<div class="mk-sum__line"><span>Average price</span><b>${cents(pr)}¢ a share</b></div>
        <div class="mk-sum__line"><span>You get</span><b>${sh.toFixed(1)} shares</b></div>
        <div class="mk-sum__big">If ${esc(who)} ${what}: <b class="good">${fmtC(sh)} coins</b>${a > 0 ? ` <span class="good">(+${fmtC(sh - a)})</span>` : ""}</div>
        <div class="mk-sum__line muted"><span>If not</span><span>you lose ${fmtC(a)}</span></div>
        <div class="mk-sum__line muted"><span>Price after</span><span>${chance(nxt)}% (${a > 0 ? "your bet moves it" : "—"})</span></div>`;
      cta = a > 0 ? `Buy ${esc(who)} for ${fmtC(a)} coin${a === 1 ? "" : "s"}` : "Enter an amount";
    } else {
      const sh = a >= held - 0.05 ? held : Math.min(a, held), get = sellValue(m, p, sh), pr = sh > 0 ? get / sh : p, basis = held ? cost * sh / held : 0;
      ok = sh > 0 && m.status === "open";
      sum = `<div class="mk-sum__line"><span>Average price</span><b>${cents(pr)}¢ a share</b></div>
        <div class="mk-sum__big">You get <b>${fmtC(get)} coins</b> now <span class="${get - basis >= 0 ? "good" : "bad"}">(${get - basis >= 0 ? "+" : "−"}${fmtC(Math.abs(get - basis))} on what you paid)</span></div>`;
      cta = sh > 0 ? `Sell ${sh.toFixed(1)} shares for ${fmtC(get)}` : "Enter shares";
    }
    const sumEl = host.querySelector("[data-sum]");
    if (liveOnly && sumEl) {   // keep the input (and its focus) as the price moves
      sumEl.innerHTML = sum;
      host.querySelector("[data-chance]").textContent = chance(p) + "%";
      const b = host.querySelector("[data-go]"); b.disabled = !ok || slip.busy; b.textContent = slip.busy ? "…" : cta.replace(/&amp;/g, "&");
      return;
    }
    const chips = slip.side === "buy"
      ? [10, 50, 100, 250].filter((v) => v <= cash).map((v) => `<button class="chip-btn" data-amt="${v}">${v}</button>`).join("") + `<button class="chip-btn" data-amt="${Math.floor(cash * 100) / 100}">Max</button>`
      : [[0.25, "25%"], [0.5, "50%"], [1, "All"]].map(([f, n]) => `<button class="chip-btn" data-amt="${r1(held * f)}">${n}</button>`).join("");
    host.innerHTML = `<div class="mk-slip__h" style="${C.teamStyle(o.color)}"><i class="tick tick--lg"></i><div><b>${label(slip.car)}</b><small>${esc(m.title)}</small></div>
        <span class="sp"></span><div class="mk-slip__p"><b data-chance>${chance(p)}%</b><small>chance</small></div><button class="btn btn--icon" data-a="close" aria-label="Close">${C.icon.close}</button></div>
      <div class="seg mk-slip__side" role="tablist"><button data-side="buy" class="${slip.side === "buy" ? "on" : ""}">Buy</button><button data-side="sell" class="${slip.side === "sell" ? "on" : ""}" ${held > 0 ? "" : "disabled title=\"You don't hold this car\""}>Sell${held > 0 ? ` (${held.toFixed(1)})` : ""}</button></div>
      <label class="mk-amt"><span>${slip.side === "buy" ? `Coins <small class="muted">· ${fmtC(cash)} available</small>` : "Shares"}</span>
        <input class="input" type="number" inputmode="decimal" min="0" step="${slip.side === "buy" ? 1 : 0.1}" value="${slip.amount || ""}" data-input></label>
      <div class="mk-chips">${chips}</div>
      <div class="mk-sum" data-sum>${sum}</div>
      ${slip.err ? `<p class="err">${esc(slip.err)}</p>` : ""}
      <button class="btn btn--primary btn--block mk-go" data-go ${ok && !slip.busy ? "" : "disabled"}>${slip.busy ? "…" : cta}</button>
      <p class="mk-slip__foot muted">Your bet moves the price, so big bets average higher. If someone trades first, the fill can differ a little.</p>`;
  }

  async function submit() {
    const m = d.markets.find((x) => x.id === slip.mid);
    const body = { market: slip.mid, car: slip.car, side: slip.side };
    if (slip.side === "buy") Object.assign(body, { coins: Number(slip.amount) });
    else {
      const held = m.mine && m.mine[slip.car] ? m.mine[slip.car].sh : 0;
      Object.assign(body, { shares: Number(slip.amount) >= held - 0.05 ? "all" : Number(slip.amount) });
    }
    slip.busy = true; slip.err = ""; paintSlip(true);
    try {
      const r = await api("/api/markets/trade", body);
      const t = r.trade;
      C.toast(t.side === "buy" ? `Bought ${t.shares.toFixed(1)} shares of ${plain(t.car)} at ${cents(t.price)}¢` : `Sold ${t.shares.toFixed(1)} shares for ${fmtC(t.coins)} coins`);
      closeSlip();
      await load();
    } catch (e) {
      if (slip) { slip.busy = false; slip.err = e.message; paintSlip(); }
    }
  }

  host.addEventListener("click", (e) => {
    const a = e.target.closest("[data-a=close]"); if (a) return closeSlip();
    const s = e.target.closest("[data-side]");
    if (s && !s.disabled) {
      const m = d.markets.find((x) => x.id === slip.mid);
      const held = m.mine && m.mine[slip.car] ? m.mine[slip.car].sh : 0;
      slip.side = s.dataset.side; slip.amount = slip.side === "sell" ? r1(held) : Math.min(100, Math.floor(d.wallet.cash)); slip.err = "";
      return paintSlip();
    }
    const c = e.target.closest("[data-amt]"); if (c) { slip.amount = Number(c.dataset.amt); slip.err = ""; return paintSlip(); }
    if (e.target.closest("[data-go]")) submit();
  });
  host.addEventListener("input", (e) => { if (e.target.matches("[data-input]")) { slip.amount = e.target.value; paintSlip(true); } });
  host.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("[data-input]")) { e.preventDefault(); const b = host.querySelector("[data-go]"); if (b && !b.disabled) submit(); } if (e.key === "Escape") closeSlip(); });

  main.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-buy]"); if (b) return openSlip(b.dataset.mid, b.dataset.buy, "buy");
    const s = e.target.closest("[data-sell]"); if (s) return openSlip(s.dataset.mid, s.dataset.sell, "sell");
    const more = e.target.closest("[data-more]");
    if (more) { showAll.has(more.dataset.more) ? showAll.delete(more.dataset.more) : showAll.add(more.dataset.more); return live(); }
    const a = e.target.closest("[data-a]"); if (!a) return;
    if (a.dataset.a === "how") { howOpen = !howOpen; localStorage.setItem("pw_mk_how", "seen"); return render(); }
    if (a.dataset.a === "send") return sendCoins();
    if (a.dataset.a === "login") return openLogin(false);
    if (a.dataset.a === "signup") return openLogin(true);
    if (a.dataset.a === "reset") {
      try { await api("/api/wallet/reset", {}); C.toast(`Fresh start: ${fmtC(d.reset_to)} coins`); await load(); } catch (x) { C.toastErr(x); }
    }
  });

  let t1 = 0;
  subs.push(on("state", () => { const n = performance.now(); if (n - t1 > 900) { t1 = n; live(); } }));
  subs.push(on("auth", () => load()));
  let lastLoad = 0;
  const iv = setInterval(() => {     // prices come from the server: every 3 s while a market is open
    const typing = document.activeElement && main.contains(document.activeElement) && document.activeElement.matches("input, textarea");
    const every = d && d.markets.some((m) => m.status === "open") ? 3000 : 15000;
    if (document.hidden || (slip && slip.busy) || typing || performance.now() - lastLoad < every) return;
    lastLoad = performance.now();
    load();
  }, 1000);
  await load();
  return () => { release(); subs.forEach((f) => f()); clearInterval(iv); host.remove(); };
}
