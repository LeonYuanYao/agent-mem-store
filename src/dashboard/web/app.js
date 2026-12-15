// 记忆宫殿·Dashboard shell: sidebar, top bar, theme, hash routing and lazy page loading.

import * as api from "./lib/api.js";
import { h, mount } from "./lib/dom.js";
import { href, matchRoute, navigate, parseHash } from "./lib/router.js";
import { errorBox, icon, loading, toast } from "./lib/ui.js";

/** Every page: pattern → module in ./pages/, and the nav entry that should light up. */
const ROUTES = [
  { pattern: "/overview", page: "overview", nav: "overview", title: "总览" },
  { pattern: "/map", page: "map", nav: "map", title: "宫殿地图" },
  { pattern: "/memories", page: "memories", nav: "memories", title: "记忆库" },
  { pattern: "/memory/:ref", page: "memory", nav: "memories", title: "记忆" },
  { pattern: "/search", page: "search", nav: "search", title: "搜索" },
  { pattern: "/remember", page: "remember", nav: "remember", title: "新建记忆" },
  { pattern: "/injections", page: "injections", nav: "injections", title: "注入记录" },
  { pattern: "/injection/:id", page: "injection", nav: "injections", title: "一次注入" },
  { pattern: "/dreams", page: "dreams", nav: "dreams", title: "Dreaming" },
  { pattern: "/dream/:id", page: "dream", nav: "dreams", title: "Dreaming 运行" },
  { pattern: "/projects", page: "projects", nav: "projects", title: "项目" },
  { pattern: "/project/:id", page: "project", nav: "projects", title: "项目" },
  { pattern: "/inbox", page: "inbox", nav: "inbox", title: "待处理" },
  { pattern: "/system", page: "system", nav: "system", title: "系统状态" }
];

const NAV = [
  { heading: "宫殿", items: [
    { key: "overview", label: "总览", icon: "hall", path: "/overview" },
    { key: "map", label: "宫殿地图", icon: "plan", path: "/map" }
  ] },
  { heading: "记忆", items: [
    { key: "memories", label: "记忆库", icon: "library", path: "/memories" },
    { key: "search", label: "搜索", icon: "search", path: "/search" },
    { key: "remember", label: "新建记忆", icon: "plus", path: "/remember" }
  ] },
  { heading: "运行", items: [
    { key: "injections", label: "注入记录", icon: "inject", path: "/injections" },
    { key: "dreams", label: "Dreaming", icon: "moon", path: "/dreams" },
    { key: "projects", label: "项目", icon: "folder", path: "/projects" }
  ] },
  { heading: "维护", items: [
    { key: "inbox", label: "待处理", icon: "inbox", path: "/inbox" },
    { key: "system", label: "系统状态", icon: "pulse", path: "/system" }
  ] }
];

const THEME_KEY = "memstore-dashboard-theme";

function applyTheme(theme) {
  const resolved = theme === "dark" || (theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches) ? "dark" : "light";
  document.documentElement.dataset.theme = resolved;
  return resolved;
}

function brandMark() {
  const image = h("img", { class: "brand__mark", src: "/favicon.svg", alt: "" });
  return image;
}

const state = {
  meta: { categories: [], projects: [], vaultName: "" },
  cleanup: undefined,
  renderToken: 0,
  navLinks: new Map(),
  inboxCount: undefined,
  navOpen: false
};

const titleNode = h("h1", { class: "topbar__title" });
const subtitleNode = h("span", { class: "topbar__subtitle" });
const toolsNode = h("div", { class: "topbar__tools" });
const pageNode = h("main", { class: "page", id: "page", tabindex: "-1" });
const liveDot = h("span", { class: "live-dot", title: "Dashboard 服务" });
const vaultNode = h("span", null, "");
let shellNode;
let menuButton;
let navBackdrop;

function setNavOpen(open) {
  state.navOpen = Boolean(open);
  shellNode?.classList.toggle("is-nav-open", state.navOpen);
  menuButton?.setAttribute("aria-expanded", String(state.navOpen));
  if (navBackdrop) navBackdrop.hidden = !state.navOpen;
}

const searchInput = h("input", {
  class: "input input--search",
  type: "search",
  placeholder: "搜索记忆（按 / 聚焦）",
  "aria-label": "搜索记忆",
  onKeydown: (event) => {
    if (event.key === "Enter" && searchInput.value.trim()) {
      navigate(href("/search", { q: searchInput.value.trim() }));
    }
  }
});

/** API the pages receive as `ctx.app`. */
const app = {
  api,
  get meta() { return state.meta; },
  setTitle(title, subtitle) {
    titleNode.textContent = title ?? "";
    subtitleNode.textContent = subtitle ?? "";
    document.title = title ? `${title} · 记忆宫殿` : "记忆宫殿·Dashboard";
  },
  /** Extra buttons in the top bar for the current page; cleared on navigation. */
  setTools(...nodes) {
    mount(toolsNode, ...nodes, searchInput, refreshButton);
  },
  navigate,
  href,
  toast,
  async refreshMeta() {
    try {
      state.meta = await api.get("/api/meta");
      vaultNode.textContent = `Vault：${state.meta.vaultName}`;
    } catch {
      // The page that needs meta reports its own error.
    }
    return state.meta;
  },
  async refreshInbox() {
    try {
      const summary = await api.get("/api/inbox/summary");
      setInboxCount(summary.total ?? 0);
    } catch {
      setInboxCount(undefined);
    }
  },
  rerender() {
    void render();
  }
};

const refreshButton = h("button", {
  class: "btn btn--ghost", type: "button", title: "刷新本页", "aria-label": "刷新本页",
  onClick: () => { void app.refreshInbox(); void render(); }
}, icon("refresh", "btn__icon"));

function setInboxCount(count) {
  state.inboxCount = count;
  const labelText = count ? (count > 99 ? "99+" : String(count)) : "";
  const link = state.navLinks.get("inbox");
  if (link) {
    link.querySelector(".nav__count")?.remove();
    if (count) link.appendChild(h("span", { class: "nav__count", title: `${count} 项待处理` }, labelText));
  }
  if (menuButton) {
    menuButton.querySelector(".nav-toggle__badge")?.remove();
    if (count) menuButton.appendChild(h("span", { class: "nav-toggle__badge", "aria-hidden": "true" }, labelText));
  }
}

function buildShell() {
  const nav = h("nav", { class: "nav", "aria-label": "主导航" }, NAV.map((group) => h("div", { class: "nav__group" },
    h("span", { class: "nav__heading" }, group.heading),
    group.items.map((item) => {
      const link = h("a", { class: "nav__link", href: href(item.path), onClick: () => setNavOpen(false) }, icon(item.icon), item.label);
      state.navLinks.set(item.key, link);
      return link;
    }))));
  const themeButton = h("button", {
    class: "btn btn--ghost btn--small", type: "button",
    onClick: () => {
      const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      localStorage.setItem(THEME_KEY, next);
      applyTheme(next);
      themeButton.lastChild.textContent = next === "dark" ? "浅色" : "深色";
      void render();
    }
  }, icon("sun", "btn__icon"), h("span", null, document.documentElement.dataset.theme === "dark" ? "浅色" : "深色"));
  const closeNavButton = h("button", {
    class: "btn btn--ghost nav-close", type: "button", title: "收起导航", "aria-label": "收起导航",
    onClick: () => {
      setNavOpen(false);
      menuButton?.focus();
    }
  }, icon("x", "btn__icon"));
  const sidebar = h("aside", { class: "sidebar", id: "sidebar-nav" },
    h("div", { class: "sidebar__head" },
      h("a", { class: "brand", href: href("/overview"), onClick: () => setNavOpen(false) },
        brandMark(),
        h("span", null, h("span", { class: "brand__name" }, "记忆宫殿"), h("br"), h("span", { class: "brand__sub" }, "MemStore Dashboard"))),
      closeNavButton),
    nav,
    h("div", { class: "sidebar__foot" },
      h("span", { class: "sidebar__row" }, liveDot, vaultNode),
      h("span", { class: "sidebar__row" }, themeButton)));
  menuButton = h("button", {
    class: "btn btn--ghost nav-toggle", type: "button", title: "打开导航", "aria-label": "打开导航",
    "aria-controls": "sidebar-nav", "aria-expanded": "false",
    onClick: () => setNavOpen(!state.navOpen)
  }, icon("menu", "btn__icon"));
  navBackdrop = h("div", { class: "nav-backdrop", hidden: true, onClick: () => setNavOpen(false) });
  const topbar = h("header", { class: "topbar" },
    menuButton,
    h("div", { class: "topbar__titles" }, titleNode, subtitleNode),
    toolsNode);
  shellNode = h("div", { class: "shell" }, sidebar, navBackdrop, h("div", { class: "main" }, topbar, pageNode));
  mount(document.getElementById("app"), shellNode);
  const desktopMedia = matchMedia("(min-width: 901px)");
  desktopMedia.addEventListener("change", (event) => {
    if (event.matches) setNavOpen(false);
  });
}

async function render() {
  const token = ++state.renderToken;
  const { path, query } = parseHash(location.hash);
  const matched = matchRoute(ROUTES, path);
  if (typeof state.cleanup === "function") {
    try { state.cleanup(); } catch { /* a page's cleanup must not block navigation */ }
  }
  state.cleanup = undefined;
  for (const [key, link] of state.navLinks) {
    if (matched && matched.route.nav === key) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (!matched) {
    navigate(href("/overview"), { replace: true });
    return;
  }
  app.setTitle(matched.route.title, "");
  app.setTools();
  const container = h("div", { class: "stack page__content" });
  mount(pageNode, loading());
  try {
    const module = await import(`./pages/${matched.route.page}.js`);
    if (token !== state.renderToken) return;
    mount(pageNode, container);
    const cleanup = await module.default({ root: container, params: matched.params, query, app });
    if (token !== state.renderToken) {
      if (typeof cleanup === "function") cleanup();
      return;
    }
    state.cleanup = cleanup;
  } catch (error) {
    if (token !== state.renderToken) return;
    console.error(error);
    mount(pageNode, errorBox(error, () => void render()));
  }
}

async function heartbeat() {
  try {
    await api.get("/api/health");
    liveDot.dataset.state = "up";
    liveDot.title = "Dashboard 服务运行中";
  } catch {
    liveDot.dataset.state = "down";
    liveDot.title = "连不上 Dashboard 服务";
  }
}

async function start() {
  applyTheme(localStorage.getItem(THEME_KEY) ?? "auto");
  buildShell();
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.navOpen) {
      setNavOpen(false);
      menuButton?.focus();
      return;
    }
    const target = event.target;
    const typing = target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
    if (event.key === "/" && !typing && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      searchInput.focus();
    }
  });
  window.addEventListener("hashchange", () => {
    setNavOpen(false);
    void render();
    window.scrollTo({ top: 0 });
  });
  mount(pageNode, loading());
  await app.refreshMeta();
  void app.refreshInbox();
  void heartbeat();
  setInterval(heartbeat, 30_000);
  await render();
}

void start();
