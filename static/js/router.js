// Tiny history router. Routes map a path pattern to a lazily imported view module with
// mount(el, params) -> unmount(). Same-origin <a href="/..."> clicks navigate without a reload.
const routes = [];
let outlet = null, current = null, curPath = null;
// /practice and /race-b stream a different server feed than every other page: crossing between feeds is a full page load
const feedOf = (p) => /^\/practice\/?$/.test(p) ? "/practice" : /^\/race-b\/?$/.test(p) ? "/race-b" : /^\/rally(\/|$)/.test(p) ? "/rally" : "";   // /rally: its own page
const bootFeed = feedOf(location.pathname);

export function route(pattern, load, opts = {}) {
  const keys = [];
  const re = new RegExp("^" + pattern.replace(/\/:(\w+)/g, (_, k) => { keys.push(k); return "/([^/]+)"; }).replace(/\/$/, "") + "/?$");
  routes.push({ re, keys, load, opts });
}

export function navigate(path, { replace = false } = {}) {
  if (path === location.pathname + location.search) return render();
  history[replace ? "replaceState" : "pushState"](null, "", path);
  render();
}

export function currentRoute() { return curPath; }

async function render() {
  const path = location.pathname;
  if (feedOf(path) !== bootFeed) { location.reload(); return; }
  let hit = null, params = {};
  for (const r of routes) {
    const m = r.re.exec(path);
    if (m) { hit = r; r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); }); break; }
  }
  if (!hit) hit = routes.find((r) => r.opts.notFound);
  const token = {};
  render.token = token;
  const mod = await hit.load();
  if (render.token !== token) return;
  if (current) { try { current(); } catch (e) { console.error(e); } current = null; }
  outlet.innerHTML = "";
  curPath = path;
  document.body.dataset.route = hit.opts.name || "page";
  window.scrollTo(0, 0);
  current = (await mod.mount(outlet, params, new URLSearchParams(location.search))) || null;
  window.dispatchEvent(new CustomEvent("pw:route", { detail: { path, name: hit.opts.name } }));
}

export function startRouter(el) {
  outlet = el;
  window.addEventListener("popstate", render);
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest("a[href]");
    if (!a || a.target || a.hasAttribute("download") || a.dataset.external != null) return;
    const url = new URL(a.href, location.href);
    if (url.origin !== location.origin || url.pathname.startsWith("/design") || /\.\w+$/.test(url.pathname)) return;
    if (feedOf(url.pathname) !== bootFeed) return;   // let the browser load it
    e.preventDefault();
    navigate(url.pathname + url.search);
  });
  render();
}
