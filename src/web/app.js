"use strict";

/* ===================== Language ===================== */

const I18N = window.NOBETCI_I18N;
const LANG_KEY = "nobetci.lang";
const LOCALES = ["en", "tr"];

function initialLocale() {
  const saved = localStorage.getItem(LANG_KEY);
  if (LOCALES.includes(saved)) return saved;
  const nav = (navigator.language || "en").slice(0, 2).toLowerCase();
  return LOCALES.includes(nav) ? nav : "en";
}

let locale = initialLocale();

/** T("alerts.title") or T("alerts.pager", 1, 50, 120): plain strings or functions returning strings. */
function T(key, ...args) {
  const get = (dict) => key.split(".").reduce((o, k) => (o == null ? undefined : o[k]), dict);
  const v = get(I18N[locale]) ?? get(I18N.en);
  if (typeof v === "function") return v(...args);
  return v ?? key;
}

function setLocale(next, { persist = true } = {}) {
  if (!LOCALES.includes(next)) return;
  locale = next;
  document.documentElement.lang = next;
  if (persist) localStorage.setItem(LANG_KEY, next);
  document.cookie = `nobetci_lang=${next}; Path=/; Max-Age=31536000; SameSite=Lax`;
}

/* ===================== Helpers ===================== */

const $ = (sel, root = document) => root.querySelector(sel);

/** Safe DOM builder: text is always inserted as text nodes. */
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k === "value") el.value = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const intlLocale = () => (locale === "tr" ? "tr-TR" : "en-GB");
const fmtNumber = (n) => (n === null || n === undefined ? "–" : new Intl.NumberFormat(locale === "tr" ? "tr-TR" : "en-US").format(n));
const fmtTime = (iso) => (iso ? new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "medium" }).format(new Date(iso)) : "–");
const fmtClock = (iso) => new Intl.DateTimeFormat(intlLocale(), { timeStyle: "short" }).format(new Date(iso));
const fmtUtc = (iso) => (iso ? `${iso.replace("T", " ").slice(0, 19)} UTC` : "–");
const secondsSince = (iso) => Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
const ago = (iso) => (iso ? T("time.ago", secondsSince(iso)) : "–");
const shortAddr = (a) => (a && a.length > 16 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a || "");

function timeEl(iso) {
  return h("time", { datetime: iso, title: fmtUtc(iso), class: "nowrap" }, fmtTime(iso));
}

function sevBadge(sev) {
  return h("span", { class: `sev sev-${sev}` }, T(`severity.${sev}`));
}

function extLink(href, text, cls) {
  return h("a", { href, target: "_blank", rel: "noopener noreferrer", class: cls || null }, text);
}

function emptyRow(colspan, text) {
  return h("tr", {}, h("td", { colspan, class: "empty" }, text));
}

let toastTimer = null;
function toast(message, isError = false) {
  const el = $("#toast");
  el.textContent = message;
  el.className = isError ? "toast toast-error" : "toast";
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 4000);
}

function legacyCopy(text) {
  const ta = h("textarea", { readonly: true, class: "visually-hidden" });
  ta.value = text;
  document.body.append(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    ta.remove();
  }
  return ok;
}

async function copyText(text, returnFocus) {
  let ok = false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = false;
    }
  }
  if (!ok) ok = legacyCopy(text);
  if (returnFocus) returnFocus.focus();
  toast(ok ? T("common.copied") : T("common.copyFailed"), !ok);
}

function copyButton(text) {
  return h(
    "button",
    { type: "button", class: "btn btn-sm", "aria-label": `${T("common.copy")}: ${text}`, onclick: (e) => copyText(text, e.currentTarget) },
    T("common.copy"),
  );
}

/* ===================== API ===================== */

class ApiError extends Error {
  constructor(message, status, field) {
    super(message);
    this.status = status;
    this.field = field || null;
  }
}

async function api(path, { method = "GET", body } = {}) {
  const headers = { accept: "application/json" };
  if (method !== "GET") {
    headers["content-type"] = "application/json";
    headers["x-nobetci-request"] = "1";
  }
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? (method === "GET" ? undefined : "{}") : JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    throw new ApiError(T("errors.network"), 0);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.status === 401 && state.user && !path.startsWith("/api/auth/")) {
    state.user = null;
    navigate("/login", { replace: true });
    toast(T("errors.sessionExpired"), true);
    throw new ApiError(T("errors.sessionExpired"), 401);
  }
  if (!res.ok) throw new ApiError((data && data.error) || T("errors.generic"), res.status, data && data.field);
  return data;
}

/* ===================== State and routing ===================== */

const state = {
  meta: null,
  user: null,
  route: "/overview",
  refreshTimer: null,
  alerts: { filters: { q: "", severity: "", contract: "", source: "" }, offset: 0, pageSize: 50, data: { total: 0, items: [] } },
  contracts: [],
  channels: [],
  serviceHealthy: null,
};

const PROTECTED = ["/overview", "/alerts", "/contracts", "/channels", "/billing", "/support", "/admin", "/settings"];
const PUBLIC = ["/login", "/register", "/forgot-password", "/reset-password", "/verify-email"];
/** Pages that stay reachable while signed in (links opened from email). */
const ALWAYS_OPEN = ["/reset-password", "/verify-email"];

function navigate(path, { replace = false } = {}) {
  const url = new URL(path, location.origin);
  if (replace) history.replaceState(null, "", url.pathname + url.search);
  else history.pushState(null, "", url.pathname + url.search);
  render();
}

/** In-app link: switches views without a full page load. */
function link(path, content, cls) {
  return h(
    "a",
    {
      href: path,
      class: cls || null,
      onclick: (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        navigate(path);
      },
    },
    content,
  );
}

function stopRefresh() {
  clearInterval(state.refreshTimer);
  state.refreshTimer = null;
}

function startRefresh(fn, ms = 15_000) {
  stopRefresh();
  state.refreshTimer = setInterval(() => {
    if (document.visibilityState === "visible" && !document.querySelector("dialog[open]")) fn();
  }, ms);
}

function closeDialogs() {
  for (const d of document.querySelectorAll("dialog[open]")) d.close();
}

async function render() {
  stopRefresh();
  closeDialogs();
  let path = location.pathname;
  const home = state.user ? "/overview" : "/";
  if ((path === "/" && state.user) || (!PROTECTED.includes(path) && !PUBLIC.includes(path) && !SITE.includes(path))) {
    history.replaceState(null, "", home);
    path = home;
  }
  if (PROTECTED.includes(path) && !state.user) {
    history.replaceState(null, "", "/login");
    path = "/login";
  }
  if (PUBLIC.includes(path) && state.user && !ALWAYS_OPEN.includes(path)) {
    history.replaceState(null, "", "/overview");
    path = "/overview";
  }
  state.route = path;
  const app = $("#app");
  app.setAttribute("aria-busy", "false");

  if (SITE.includes(path)) {
    const view = siteView(path);
    document.title = path === "/" ? view.title : `${view.title} · Nöbetçi`;
    app.replaceChildren(view.el);
    window.scrollTo(0, 0);
    return;
  }

  if (PUBLIC.includes(path)) {
    const view =
      path === "/forgot-password"
        ? forgotView()
        : path === "/reset-password"
          ? resetView()
          : path === "/verify-email"
            ? verifyView()
            : authView(path === "/register");
    document.title = `${view.title} · Nöbetçi`;
    app.replaceChildren(view.el);
    $("input:not([type=hidden])", app)?.focus();
    return;
  }

  const views = {
    "/overview": overviewView,
    "/alerts": alertsView,
    "/contracts": contractsView,
    "/channels": channelsView,
    "/billing": billingView,
    "/support": supportView,
    "/admin": adminView,
    "/settings": settingsView,
  };
  if (path === "/admin" && !isAdmin()) {
    history.replaceState(null, "", "/overview");
    return render();
  }
  if (path === "/billing" && !billingEnabled()) {
    history.replaceState(null, "", "/overview");
    return render();
  }
  const main = h("main", { class: "page", id: "main", tabindex: "-1" });
  app.replaceChildren(shell(), main, siteFooter());
  const vBanner = verifyBanner();
  if (vBanner) main.append(vBanner);
  const banner = billingBanner(path);
  if (banner) main.append(banner);
  markCurrentTab();
  document.title = `${T(`nav.${path.slice(1)}`)} · Nöbetçi`;
  await views[path](main);
}

window.addEventListener("popstate", () => render());

/* ===================== Shell ===================== */

function languageSelect(onChange) {
  return h(
    "select",
    { class: "lang-select", "aria-label": T("common.language"), onchange: (e) => onChange(e.target.value) },
    h("option", { value: "en", selected: locale === "en" || null }, "English"),
    h("option", { value: "tr", selected: locale === "tr" || null }, "Türkçe"),
  );
}

function shell() {
  const tabs = ["overview", "alerts", "contracts", "channels", ...(billingEnabled() ? ["billing"] : []), "support", "settings", ...(isAdmin() ? ["admin"] : [])];
  const healthy = state.serviceHealthy;
  const statusEl = h(
    "span",
    { id: "service-status", class: `status ${healthy === null ? "status-unknown" : healthy ? "status-ok" : "status-down"}` },
    healthy === null ? T("service.checking") : healthy ? T("service.ok") : T("service.down"),
  );
  return h(
    "header",
    { class: "topbar" },
    h("a", { href: "#main", class: "skip-link" }, T("common.skip")),
    h(
      "div",
      { class: "topbar-inner" },
      link("/overview", [h("img", { src: "/assets/logo.svg", alt: "", width: 22, height: 22 }), h("span", { class: "brand-name" }, "Nöbetçi")], "brand"),
      h(
        "div",
        { class: "topbar-status" },
        h("span", { class: "tag", title: T("service.network") }, T(`network.${state.meta?.network || "testnet"}`)),
        statusEl,
      ),
      h(
        "div",
        { class: "topbar-actions" },
        languageSelect(async (next) => {
          setLocale(next);
          try {
            const r = await api("/api/me", { method: "PATCH", body: { locale: next } });
            state.user = r.user;
          } catch (e) {
            toast(e.message, true);
          }
          render();
        }),
        h("span", { class: "user-name", title: state.user.email }, state.user.name),
        h("button", { type: "button", class: "btn btn-sm", onclick: logout }, T("auth.signOut")),
      ),
    ),
    h(
      "nav",
      { class: "tabs", "aria-label": T("nav.label") },
      tabs.map((tab) => link(`/${tab}`, T(`nav.${tab}`), "tab")),
    ),
  );
}

function markCurrentTab() {
  for (const a of document.querySelectorAll(".tab")) {
    if (a.getAttribute("href") === state.route) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
}

function setServiceStatus(service) {
  state.serviceHealthy = service.healthy;
  const el = $("#service-status");
  if (!el) return;
  el.className = `status ${service.healthy ? "status-ok" : "status-down"}`;
  el.textContent = service.healthy ? T("service.ok") : T("service.down");
  el.title = service.lastSuccessAt ? T("service.lastRead", ago(service.lastSuccessAt)) : "";
}

async function refreshServiceStatus() {
  try {
    const r = await fetch("/health", { cache: "no-store" });
    const body = await r.json();
    setServiceStatus({ healthy: Boolean(body.ok), lastSuccessAt: body.lastSuccessAt ?? null });
  } catch {
    /* Status stays as it was. */
  }
}

async function logout() {
  try {
    await api("/api/auth/logout", { method: "POST" });
  } catch {
    /* The session may already be gone. */
  }
  state.user = null;
  navigate("/login", { replace: true });
}

function pageHead(title, desc, ...actions) {
  const acts = actions.filter(Boolean);
  return h(
    "div",
    { class: "page-head" },
    h("div", {}, h("h1", {}, title), desc ? h("p", { class: "page-desc" }, desc) : null),
    acts.length ? h("div", { class: "page-actions" }, acts) : null,
  );
}

function errorPanel(err, retry) {
  return h(
    "div",
    { class: "panel panel-pad" },
    h("p", { class: "text-bad" }, err.message),
    retry ? h("button", { type: "button", class: "btn", onclick: retry }, T("common.retry")) : null,
  );
}

/* ===================== Forms ===================== */

let fieldSeq = 0;

function field({ label, name, type = "text", value = "", hint, required, placeholder, autocomplete, attrs = {}, options }) {
  const id = `f-${name}-${++fieldSeq}`;
  let control;
  if (options) {
    control = h(
      "select",
      { id, name, required: required || null, ...attrs },
      options.map(([v, text]) => h("option", { value: v, selected: String(v) === String(value) || null }, text)),
    );
  } else if (type === "textarea") {
    control = h("textarea", { id, name, rows: 3, placeholder: placeholder || null, required: required || null, ...attrs });
    control.value = value ?? "";
  } else {
    control = h("input", {
      id,
      name,
      type,
      value: value ?? "",
      placeholder: placeholder || null,
      required: required || null,
      autocomplete: autocomplete || null,
      ...attrs,
    });
  }
  return h(
    "div",
    { class: "form-field", dataset: { field: name } },
    h("label", { for: id }, label, required ? null : h("span", { class: "optional" }, ` ${T("common.optional")}`)),
    control,
    hint ? h("div", { class: "hint" }, hint) : null,
    h("div", { class: "field-error", role: "alert" }),
  );
}

function checkbox({ label, name, checked, hint }) {
  const id = `f-${name}-${++fieldSeq}`;
  return h(
    "div",
    { class: "form-field form-check", dataset: { field: name } },
    h("input", { type: "checkbox", id, name, checked: checked || null }),
    h("label", { for: id }, label),
    hint ? h("div", { class: "hint" }, hint) : null,
  );
}

function formValues(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name || el.disabled) continue;
    if (el.type === "radio") {
      if (el.checked) out[el.name] = el.value;
    } else out[el.name] = el.type === "checkbox" ? el.checked : el.value;
  }
  return out;
}

function clearErrors(form) {
  for (const el of form.querySelectorAll(".field-error")) el.textContent = "";
  for (const el of form.querySelectorAll("[aria-invalid]")) el.removeAttribute("aria-invalid");
  const g = form.querySelector(".form-error");
  if (g) {
    g.textContent = "";
    g.hidden = true;
  }
}

function showError(form, err) {
  const target = err.field ? form.querySelector(`[data-field="${CSS.escape(err.field)}"]`) : null;
  if (target && !target.closest("[hidden]")) {
    const slot = target.querySelector(".field-error");
    if (slot) slot.textContent = err.message;
    const input = target.querySelector("input, select, textarea");
    if (input) {
      input.setAttribute("aria-invalid", "true");
      input.focus();
    }
    if (slot) return;
  }
  const g = form.querySelector(".form-error");
  if (g) {
    g.textContent = err.message;
    g.hidden = false;
  } else toast(err.message, true);
}

/** Locks the submit button while sending and shows errors under the matching field. */
function bindSubmit(form, handler) {
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearErrors(form);
    const btn = form.querySelector('[type="submit"]');
    if (btn) btn.disabled = true;
    try {
      await handler(formValues(form));
    } catch (err) {
      showError(form, err);
    } finally {
      if (btn && document.contains(btn)) btn.disabled = false;
    }
  });
}

/* ===================== Dialogs ===================== */

let dialogSeq = 0;

function openDialog({ title, body, wide = false, onClose }) {
  const titleId = `dlg-title-${++dialogSeq}`;
  const dialog = h("dialog", { class: `dialog${wide ? " dialog-wide" : ""}`, "aria-labelledby": titleId });
  const close = () => dialog.open && dialog.close();
  dialog.append(
    h(
      "div",
      { class: "dialog-head" },
      h("h2", { id: titleId }, title),
      h("button", { type: "button", class: "btn btn-icon", "aria-label": T("common.close"), title: T("common.close"), onclick: close }, "×"),
    ),
    h("div", { class: "dialog-body" }, body),
  );
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (onClose) onClose();
  });
  let downOnBackdrop = false;
  dialog.addEventListener("mousedown", (e) => (downOnBackdrop = e.target === dialog));
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog && downOnBackdrop) close();
  });
  document.body.append(dialog);
  dialog.showModal();
  const first = dialog.querySelector(".dialog-body input:not([type=hidden]):not([readonly]), .dialog-body select, .dialog-body textarea, .dialog-body button");
  if (first) first.focus();
  return { dialog, close };
}

function formActions(submitLabel, close, danger = false) {
  return h(
    "div",
    { class: "form-actions" },
    h("div", { class: "form-error", role: "alert", hidden: true }),
    h("button", { type: "button", class: "btn", onclick: close }, T("common.cancel")),
    h("button", { type: "submit", class: danger ? "btn btn-danger" : "btn btn-primary" }, submitLabel),
  );
}

function confirmDialog({ title, message, confirmLabel, danger = true }) {
  return new Promise((resolve) => {
    let result = false;
    const form = h("form", { class: "form" }, h("p", {}, message));
    const { close } = openDialog({ title, body: form, onClose: () => resolve(result) });
    form.append(formActions(confirmLabel, close, danger));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      result = true;
      close();
    });
    form.querySelector('[type="submit"]').focus();
  });
}

/* ===================== Sign in / sign up ===================== */

function authView(isRegister) {
  const form = h("form", { class: "form", novalidate: true });
  const minPw = state.meta?.limits?.passwordMin ?? 10;
  if (isRegister) {
    form.append(
      field({ label: T("auth.name"), name: "name", required: true, autocomplete: "name", attrs: { maxlength: 80 } }),
      field({ label: T("auth.email"), name: "email", type: "email", required: true, autocomplete: "email" }),
      field({
        label: T("auth.password"),
        name: "password",
        type: "password",
        required: true,
        autocomplete: "new-password",
        hint: T("auth.passwordHint", minPw),
        attrs: { minlength: minPw },
      }),
      checkbox({
        name: "acceptTerms",
        label: [
          T("auth.acceptA"),
          h("a", { href: "/terms", target: "_blank", rel: "noopener" }, T("site.terms")),
          T("auth.acceptB"),
          h("a", { href: "/privacy", target: "_blank", rel: "noopener" }, T("site.privacy")),
          T("auth.acceptC"),
        ],
      }),
    );
  } else {
    form.append(
      field({ label: T("auth.email"), name: "email", type: "email", required: true, autocomplete: "username" }),
      field({ label: T("auth.password"), name: "password", type: "password", required: true, autocomplete: "current-password" }),
    );
    if (state.meta?.passwordReset) form.append(h("p", { class: "auth-forgot" }, link("/forgot-password", T("auth.forgotLink"))));
  }
  form.append(
    h("div", { class: "form-error", role: "alert", hidden: true }),
    h("button", { type: "submit", class: "btn btn-primary btn-block" }, isRegister ? T("auth.signUp") : T("auth.signIn")),
  );
  bindSubmit(form, async (v) => {
    const r = isRegister
      ? await api("/api/auth/register", { method: "POST", body: { name: v.name, email: v.email, password: v.password, acceptTerms: v.acceptTerms === true, locale } })
      : await api("/api/auth/login", { method: "POST", body: { email: v.email, password: v.password } });
    state.user = r.user;
    setLocale(r.user.locale);
    navigate(isRegister ? "/overview" : "/overview", { replace: true });
    if (isRegister) toast(r.user.emailVerified === false ? T("verify.sentAfterSignup", r.user.email) : T("auth.welcome", r.user.name));
  });

  const signupClosed = isRegister && state.meta && !state.meta.signupEnabled;
  const title = isRegister ? T("auth.signUpTitle") : T("auth.signInTitle");
  return {
    title,
    el: authShell(
      title,
      isRegister ? T("auth.signUpLead") : T("auth.signInLead"),
      signupClosed ? h("p", { class: "banner banner-info" }, T("auth.signupClosed")) : form,
      h(
        "p",
        { class: "auth-switch" },
        isRegister ? T("auth.haveAccount") : T("auth.noAccount"),
        " ",
        link(isRegister ? "/login" : "/register", isRegister ? T("auth.signIn") : T("auth.signUp")),
      ),
    ),
  };
}

/** Card layout shared by the sign-in, sign-up and password reset pages. */
function authShell(title, lead, ...content) {
  return h(
    "div",
    { class: "auth" },
    h(
      "div",
      { class: "auth-card" },
      h("div", { class: "auth-brand" }, h("img", { src: "/assets/logo.svg", alt: "", width: 32, height: 32 }), h("span", {}, "Nöbetçi")),
      h("h1", {}, title),
      lead ? h("p", { class: "muted" }, lead) : null,
      ...content,
    ),
    h(
      "div",
      { class: "auth-foot" },
      languageSelect((next) => {
        setLocale(next);
        render();
      }),
      h("span", { class: "muted small" }, T(`network.${state.meta?.network || "testnet"}`)),
      link("/", T("site.backHome"), "small"),
      link("/contact", T("site.contact"), "small"),
    ),
  );
}

const backToSignIn = () => h("p", { class: "auth-switch" }, link("/login", T("auth.backToSignIn")));

function forgotView() {
  const title = T("auth.forgotTitle");
  if (state.meta && !state.meta.passwordReset) {
    return { title, el: authShell(title, null, h("p", { class: "banner banner-info" }, T("auth.resetUnavailable")), backToSignIn()) };
  }
  const box = h("div");
  const form = h(
    "form",
    { class: "form", novalidate: true },
    field({ label: T("auth.email"), name: "email", type: "email", required: true, autocomplete: "email" }),
    h("div", { class: "form-error", role: "alert", hidden: true }),
    h("button", { type: "submit", class: "btn btn-primary btn-block" }, T("auth.forgotSubmit")),
  );
  bindSubmit(form, async (v) => {
    await api("/api/auth/forgot", { method: "POST", body: { email: v.email } });
    box.replaceChildren(
      h("p", { class: "banner banner-info", role: "status" }, T("auth.forgotSent", v.email.trim())),
      h("p", { class: "muted small" }, T("auth.forgotSentHint")),
    );
  });
  box.append(form);
  return { title, el: authShell(title, T("auth.forgotLead"), box, backToSignIn()) };
}

function resetView() {
  const title = T("auth.resetTitle");
  // Take the token out of the address bar so it doesn't stay in history or get shared by accident.
  const fromUrl = new URLSearchParams(location.search).get("token");
  if (fromUrl) {
    state.resetToken = fromUrl;
    history.replaceState(null, "", "/reset-password");
  }
  const token = state.resetToken || "";
  const box = h("div", {}, h("p", { class: "muted" }, T("common.loading")));
  const invalid = (msg) =>
    box.replaceChildren(
      h("p", { class: "banner", role: "alert" }, msg || T("auth.resetInvalid")),
      h("p", {}, link("/forgot-password", T("auth.requestNewLink"), "btn btn-primary btn-block")),
    );

  const minPw = state.meta?.limits?.passwordMin ?? 10;
  const form = h(
    "form",
    { class: "form", novalidate: true },
    field({
      label: T("auth.newPassword"),
      name: "password",
      type: "password",
      required: true,
      autocomplete: "new-password",
      hint: T("auth.passwordHint", minPw),
      attrs: { minlength: minPw },
    }),
    field({ label: T("auth.confirmPassword"), name: "confirm", type: "password", required: true, autocomplete: "new-password" }),
    h("div", { class: "form-error", role: "alert", hidden: true }),
    h("button", { type: "submit", class: "btn btn-primary btn-block" }, T("auth.resetSubmit")),
  );
  bindSubmit(form, async (v) => {
    if (v.password !== v.confirm) throw new ApiError(T("settings.passwordMismatch"), 400, "confirm");
    try {
      const r = await api("/api/auth/reset", { method: "POST", body: { token, password: v.password } });
      state.resetToken = null;
      state.user = r.user;
      setLocale(r.user.locale);
      navigate("/overview", { replace: true });
      toast(T("auth.resetDone"));
    } catch (err) {
      if (err.field === "token") return invalid(err.message);
      throw err;
    }
  });

  if (!token) invalid();
  else {
    api("/api/auth/reset/check", { method: "POST", body: { token } }).then(
      () => {
        box.replaceChildren(form);
        $("input", form)?.focus();
      },
      (err) => invalid(err.status === 400 ? err.message : null),
    );
  }
  return { title, el: authShell(title, T("auth.resetLead"), box, backToSignIn()) };
}

/* ===================== Email verification ===================== */

function verifyView() {
  const title = T("verify.title");
  // Take the token out of the address bar, like the reset link.
  const fromUrl = new URLSearchParams(location.search).get("token");
  if (fromUrl) {
    state.verifyToken = fromUrl;
    history.replaceState(null, "", "/verify-email");
  }
  const token = state.verifyToken || "";
  const box = h("div", {}, h("p", { class: "muted", role: "status" }, T("verify.checking")));
  const next = () => (state.user ? link("/overview", T("verify.toApp"), "btn btn-primary btn-block") : link("/login", T("auth.signIn"), "btn btn-primary btn-block"));
  const fail = (msg) =>
    box.replaceChildren(
      h("p", { class: "banner", role: "alert" }, msg || T("verify.invalid")),
      h("p", { class: "muted small" }, state.user ? T("verify.invalidSignedIn") : T("verify.invalidSignedOut")),
      h("p", {}, next()),
    );
  if (!token) fail();
  else {
    api("/api/auth/verify", { method: "POST", body: { token } }).then(
      (r) => {
        state.verifyToken = null;
        if (r.user) state.user = r.user;
        box.replaceChildren(h("p", { class: "banner banner-ok", role: "status" }, T("verify.done")), h("p", {}, next()));
      },
      (err) => fail(err.status === 400 ? err.message : null),
    );
  }
  return { title, el: authShell(title, null, box) };
}

/** Shown on every page until the address is verified. */
function verifyBanner() {
  if (!state.user || state.user.emailVerified !== false) return null;
  const btn = h("button", { type: "button", class: "btn btn-sm" }, T("verify.resend"));
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      const r = await api("/api/auth/verify/resend", { method: "POST" });
      if (r.alreadyVerified) {
        const me = await api("/api/me");
        state.user = me.user;
        return render();
      }
      toast(T("verify.resent", state.user.email));
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });
  return h("div", { class: "banner billing-banner", role: "alert" }, h("span", {}, T("verify.banner", state.user.email)), btn);
}

/* ===================== Public site: landing, contact, legal ===================== */

const SITE = ["/", "/contact", "/terms", "/privacy", "/refunds"];

function legalFacts() {
  const m = state.meta || {};
  const op = m.operator || { name: "Nöbetçi", email: null, address: null, country: "Türkiye" };
  const b = m.billing?.enabled ? m.billing : null;
  return {
    name: op.name,
    address: op.address,
    country: op.country,
    contact: op.email ? `${op.email} ${T("site.orContactForm")}` : T("site.theContactForm"),
    trialDays: b?.trialDays ?? 3,
    monthly: b?.plans?.monthly?.price ?? "19",
    yearly: b?.plans?.yearly?.price ?? "190",
    asset: b?.assetCode ?? "USDC",
  };
}

function siteHeader() {
  return h(
    "header",
    { class: "site-head" },
    h("a", { href: "#main", class: "skip-link" }, T("common.skip")),
    h(
      "div",
      { class: "site-inner site-head-inner" },
      link(state.user ? "/overview" : "/", [h("img", { src: "/assets/logo.svg", alt: "", width: 24, height: 24 }), h("span", { class: "brand-name" }, "Nöbetçi")], "brand"),
      h(
        "nav",
        { class: "site-nav", "aria-label": T("nav.label") },
        state.meta?.billing?.enabled ? h("a", { href: "/#pricing", class: "site-link", onclick: (e) => goToPricing(e) }, T("site.pricing")) : null,
        link("/contact", T("site.contact"), "site-link"),
        languageSelect((next) => {
          setLocale(next);
          render();
        }),
        state.user
          ? link("/overview", T("site.openApp"), "btn btn-primary btn-sm")
          : [link("/login", T("auth.signIn"), "btn btn-sm"), state.meta?.signupEnabled !== false ? link("/register", T("site.startTrial"), "btn btn-primary btn-sm") : null],
      ),
    ),
  );
}

function goToPricing(e) {
  if (location.pathname === "/") {
    e.preventDefault();
    document.getElementById("pricing")?.scrollIntoView({ behavior: "smooth" });
    return;
  }
  e.preventDefault();
  history.pushState(null, "", "/");
  render().then(() => document.getElementById("pricing")?.scrollIntoView());
}

function siteFooter() {
  const op = state.meta?.operator;
  return h(
    "footer",
    { class: "site-foot" },
    h(
      "div",
      { class: "site-inner site-foot-inner" },
      h("span", { class: "muted small" }, `© ${new Date().getFullYear()} ${op?.name || "Nöbetçi"}`),
      h(
        "nav",
        { class: "site-foot-links", "aria-label": T("site.footerNav") },
        link("/terms", T("site.terms")),
        link("/privacy", T("site.privacy")),
        link("/refunds", T("site.refunds")),
        link("/contact", T("site.contact")),
      ),
    ),
  );
}

function siteView(path) {
  const main = h("main", { class: "site-main", id: "main", tabindex: "-1" });
  let title;
  if (path === "/") title = landing(main);
  else if (path === "/contact") title = contactPage(main);
  else title = legalPage(main, path.slice(1));
  return { title, el: h("div", { class: "site" }, siteHeader(), main, siteFooter()) };
}

function landing(main) {
  const b = state.meta?.billing?.enabled ? state.meta.billing : null;
  const cta = () =>
    h(
      "div",
      { class: "hero-actions" },
      state.user ? link("/overview", T("site.openApp"), "btn btn-primary") : link("/register", T("site.startTrial"), "btn btn-primary"),
      state.user ? null : link("/login", T("auth.signIn"), "btn"),
    );
  const feature = (key) => h("div", { class: "feature" }, h("h3", {}, T(`site.f_${key}`)), h("p", {}, T(`site.f_${key}_text`)));
  const step = (n) => h("li", {}, h("strong", {}, T(`site.step${n}`)), h("span", {}, T(`site.step${n}_text`)));
  const plan = (id, price, note) =>
    h(
      "div",
      { class: "plan" },
      h("h3", {}, T(id === "yearly" ? "billing.yearlyPro" : "billing.monthlyPro")),
      h("p", { class: "plan-price" }, h("span", {}, price), ` ${b.assetCode}`, h("span", { class: "muted" }, ` / ${T(id === "yearly" ? "site.perYear" : "site.perMonth")}`)),
      note ? h("p", { class: "muted small" }, note) : null,
      h("ul", { class: "plan-list" }, ["p1", "p2", "p3", "p4"].map((k) => h("li", {}, T(`site.plan_${k}`, state.meta.limits)))),
    );
  main.append(
    h(
      "section",
      { class: "hero" },
      h("div", { class: "site-inner" }, h("p", { class: "eyebrow" }, T("site.eyebrow")), h("h1", {}, T("site.heroTitle")), h("p", { class: "hero-lead" }, T("site.heroLead")), cta(), b ? h("p", { class: "muted small" }, T("site.trialNote", b.trialDays)) : null),
    ),
    h(
      "section",
      { class: "site-section", "aria-labelledby": "s-features" },
      h("div", { class: "site-inner" }, h("h2", { id: "s-features" }, T("site.featuresTitle")), h("div", { class: "features" }, ["rules", "channels", "history", "readonly", "telegram", "lang"].map(feature))),
    ),
    h(
      "section",
      { class: "site-section site-section-alt", "aria-labelledby": "s-how" },
      h("div", { class: "site-inner" }, h("h2", { id: "s-how" }, T("site.howTitle")), h("ol", { class: "steps" }, [1, 2, 3].map(step))),
    ),
    b
      ? h(
          "section",
          { class: "site-section", id: "pricing", "aria-labelledby": "s-pricing" },
          h(
            "div",
            { class: "site-inner" },
            h("h2", { id: "s-pricing" }, T("site.pricingTitle")),
            h("p", { class: "muted" }, T("site.pricingLead", b.trialDays, b.assetCode)),
            h("div", { class: "plans" }, plan("monthly", b.plans.monthly.price), plan("yearly", b.plans.yearly.price, T("site.yearlyNote"))),
            h("p", { class: "muted small" }, T("site.pricingFoot"), " ", link("/refunds", T("site.refunds"))),
          ),
        )
      : null,
    h(
      "section",
      { class: "site-section site-section-alt", "aria-labelledby": "s-faq" },
      h(
        "div",
        { class: "site-inner" },
        h("h2", { id: "s-faq" }, T("site.faqTitle")),
        h("div", { class: "faq faq-site" }, [1, 2, 3, 4, 5].map((n) => h("details", { class: "faq-item" }, h("summary", {}, T(`site.q${n}`)), h("div", { class: "faq-answer" }, T(`site.a${n}`))))),
      ),
    ),
    h("section", { class: "site-section cta-band" }, h("div", { class: "site-inner" }, h("h2", {}, T("site.ctaTitle")), cta())),
  );
  return `Nöbetçi · ${T("site.heroTitle")}`;
}

function contactPage(main) {
  const box = h("div", {});
  const user = state.user;
  const form = h(
    "form",
    { class: "form", novalidate: true },
    field({ label: T("contact.name"), name: "name", required: true, autocomplete: "name", value: user?.name || "", attrs: { maxlength: 80 } }),
    field({ label: T("auth.email"), name: "email", type: "email", required: true, autocomplete: "email", value: user?.email || "" }),
    field({
      label: T("contact.topic"),
      name: "topic",
      value: "support",
      options: ["sales", "support", "account", "billing", "privacy", "other"].map((t) => [t, T(`contact.t_${t}`)]),
    }),
    field({ label: T("contact.message"), name: "message", type: "textarea", required: true, attrs: { rows: 6, maxlength: 4000 } }),
    // Hidden from people; bots tend to fill it.
    h("div", { class: "hp", "aria-hidden": "true" }, h("label", {}, "Website", h("input", { type: "text", name: "website", tabindex: "-1", autocomplete: "off" }))),
    h("div", { class: "form-actions" }, h("div", { class: "form-error", role: "alert", hidden: true }), h("button", { type: "submit", class: "btn btn-primary" }, T("contact.send"))),
  );
  bindSubmit(form, async (v) => {
    await api("/api/contact", { method: "POST", body: { name: v.name, email: v.email, topic: v.topic, message: v.message, website: v.website } });
    box.replaceChildren(h("p", { class: "banner banner-ok", role: "status" }, T("contact.sent", v.email.trim())));
  });
  box.append(form);
  const op = state.meta?.operator;
  main.append(
    h(
      "div",
      { class: "site-inner site-narrow" },
      h("h1", {}, T("contact.title")),
      h("p", { class: "muted" }, T("contact.lead")),
      user ? h("p", { class: "banner banner-info" }, T("contact.supportHint"), " ", link("/support", T("nav.support"))) : null,
      h("div", { class: "panel panel-pad" }, box),
      op?.email ? h("p", { class: "muted small" }, T("contact.direct"), " ", h("a", { href: `mailto:${op.email}` }, op.email)) : null,
    ),
  );
  return T("contact.title");
}

function legalPage(main, which) {
  const L = window.NOBETCI_LEGAL;
  const doc = (L[locale] || L.en)[which](legalFacts());
  main.append(
    h(
      "article",
      { class: "site-inner site-narrow legal" },
      h("h1", {}, doc.title),
      h("p", { class: "muted small" }, (L[locale] || L.en).updated(L.updated)),
      doc.sections.map((s) => h("section", {}, h("h2", {}, s.h), s.p.map((p) => h("p", {}, p)))),
      h("p", { class: "muted small" }, T("site.questions"), " ", link("/contact", T("site.contact"))),
    ),
  );
  return doc.title;
}

/* ===================== Admin: contact messages ===================== */

function adminContactPanel() {
  const st = { filter: "open", offset: 0, limit: 10 };
  const filter = h(
    "select",
    { id: "adm-contact-filter", "aria-label": T("admin.colStatus") },
    h("option", { value: "open" }, T("contact.filterOpen")),
    h("option", { value: "all" }, T("common.all")),
  );
  const list = h("div", { class: "contact-list" });
  const info = h("span", { class: "muted", role: "status" });
  const prev = h("button", { type: "button", class: "btn btn-sm" }, T("common.previous"));
  const next = h("button", { type: "button", class: "btn btn-sm" }, T("common.next"));
  const panel = h(
    "section",
    { class: "panel", "aria-labelledby": "adm-contact" },
    h("div", { class: "panel-head" }, h("h2", { id: "adm-contact" }, T("contact.inboxTitle")), h("div", { class: "panel-head-actions" }, filter)),
    list,
    h("div", { class: "pager" }, info, h("div", { class: "pager-controls" }, prev, next)),
  );

  async function load() {
    let r;
    try {
      r = await api(`/api/admin/contact?${new URLSearchParams({ filter: st.filter, limit: String(st.limit), offset: String(st.offset) })}`);
    } catch (err) {
      list.replaceChildren(errorPanel(err, load));
      return;
    }
    list.replaceChildren(
      ...(r.items.length
        ? r.items.map((m) => {
            const toggle = h("button", { type: "button", class: "btn btn-sm" }, m.handledAt ? T("contact.reopen") : T("contact.markHandled"));
            toggle.addEventListener("click", async () => {
              toggle.disabled = true;
              try {
                await api(`/api/admin/contact/${m.id}`, { method: "POST", body: { handled: !m.handledAt } });
                await load();
              } catch (err) {
                toast(err.message, true);
                toggle.disabled = false;
              }
            });
            const subject = `Re: ${T(`contact.t_${m.topic}`)} – Nöbetçi`;
            return h(
              "article",
              { class: `contact-item${m.handledAt ? " is-handled" : ""}` },
              h(
                "div",
                { class: "contact-meta" },
                h("strong", {}, m.name),
                h("span", { class: "muted" }, ` <${m.email}>`),
                h("span", { class: "badge badge-neutral" }, T(`contact.t_${m.topic}`)),
                m.handledAt ? h("span", { class: "badge badge-ok" }, T("contact.handled")) : null,
                h("span", { class: "muted small contact-date" }, fmtDate(m.createdAt)),
              ),
              h("p", { class: "contact-body" }, m.message),
              h(
                "div",
                { class: "panel-actions" },
                h("a", { class: "btn btn-sm btn-primary", href: `mailto:${m.email}?subject=${encodeURIComponent(subject)}` }, T("contact.reply")),
                toggle,
              ),
            );
          })
        : [h("p", { class: "muted panel-pad" }, T("contact.inboxEmpty"))]),
    );
    info.textContent = r.total ? T("admin.range", r.offset + 1, r.offset + r.items.length, r.total) : "";
    prev.disabled = r.offset === 0;
    next.disabled = r.offset + r.items.length >= r.total;
  }
  filter.addEventListener("change", () => {
    st.filter = filter.value;
    st.offset = 0;
    load();
  });
  prev.addEventListener("click", () => {
    st.offset = Math.max(0, st.offset - st.limit);
    load();
  });
  next.addEventListener("click", () => {
    st.offset += st.limit;
    load();
  });
  return { panel, load };
}

/* ===================== Billing ===================== */

const billingEnabled = () => Boolean(state.meta?.billing?.enabled);
const fmtDate = (iso) => (iso ? new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)) : "–");

/** "2 days 5 hours" / "3 hours 10 minutes" / "12 minutes" */
function fmtRemaining(iso) {
  const ms = Math.max(0, Date.parse(iso) - Date.now());
  const d = Math.floor(ms / 86_400_000);
  const h = Math.floor((ms % 86_400_000) / 3_600_000);
  const m = Math.max(1, Math.floor((ms % 3_600_000) / 60_000));
  if (d > 0) return T("billing.durDH", d, h);
  if (h > 0) return T("billing.durHM", h, m);
  return T("billing.durM", m);
}

const planName = (plan) => T(plan === "yearly" ? "billing.yearlyPro" : "billing.monthlyPro");

/** Strip shown above every page while the trial runs, near the end of a subscription, or after it ends. */
function billingBanner(path) {
  if (!billingEnabled() || path === "/billing") return null;
  const b = state.user?.billing;
  if (!b) return null;
  const action = (label) => link("/billing", label, "btn btn-sm");
  if (b.status === "expired") {
    return h("div", { class: "banner billing-banner", role: "alert" }, h("span", {}, T("billing.bannerExpired")), action(T("billing.bannerExpiredAction")));
  }
  if (b.status === "trial") {
    return h("div", { class: "banner banner-info billing-banner" }, h("span", {}, T("billing.bannerTrial", fmtRemaining(b.trialEndsAt))), action(T("billing.bannerTrialAction")));
  }
  if (b.status === "active" && Date.parse(b.paidUntil) - Date.now() < 3 * 86_400_000) {
    return h("div", { class: "banner banner-info billing-banner" }, h("span", {}, T("billing.bannerEnding", fmtDate(b.paidUntil))), action(T("billing.bannerEndingAction")));
  }
  return null;
}

function statusBadge(status) {
  const cls = { trial: "badge-info", active: "badge-ok", expired: "badge-critical", pending: "badge-warning", paid: "badge-ok", cancelled: "badge-neutral" }[status] || "badge-neutral";
  return h("span", { class: `badge ${cls}` }, T(`billing.st_${status}`));
}

async function billingView(main) {
  main.append(pageHead(T("billing.title"), T("billing.lead")));
  const body = h("div", { class: "stack" });
  main.append(body);
  let current = null; // the invoice whose payment panel is open

  async function load() {
    let b;
    try {
      b = await api("/api/billing");
    } catch (err) {
      body.replaceChildren(errorPanel(err, load));
      return;
    }
    current = current ? b.invoices.find((i) => i.id === current.id) || current : b.invoices.find((i) => i.status === "pending") || null;
    draw(b);
  }

  function draw(b) {
    const out = [];
    if (b.network === "testnet") out.push(h("p", { class: "banner banner-info" }, T("billing.testnetNote")));
    if (b.status === "expired") out.push(h("p", { class: "banner", role: "alert" }, T("billing.bannerExpired")));

    const end = b.status === "active" ? b.paidUntil : b.status === "trial" ? b.trialEndsAt : b.accessUntil;
    out.push(
      h(
        "section",
        { class: "panel" },
        h("div", { class: "panel-head" }, h("h2", {}, T("billing.statusTitle"))),
        h(
          "div",
          { class: "panel-pad" },
          kv([
            [T("billing.currentPlan"), h("span", {}, statusBadge(b.status), " ", b.status === "trial" ? T("billing.trialLength", b.trialDays) : b.status === "active" ? "Pro" : "")],
            [
              b.status === "trial" ? T("billing.trialEnds") : b.status === "active" ? T("billing.validUntil") : T("billing.endedOn"),
              h("span", {}, fmtDate(end), b.status !== "expired" ? h("span", { class: "muted" }, ` · ${T("billing.left", fmtRemaining(end))}`) : null),
            ],
          ]),
        ),
      ),
    );

    out.push(plansPanel(b));
    if (current) out.push(paymentPanel(b, current));
    out.push(historyPanel(b));
    body.replaceChildren(...out);
  }

  function plansPanel(b) {
    const limits = state.meta?.limits || {};
    const features = [T("billing.featContracts", limits.contracts ?? 25), T("billing.featChannels", limits.channels ?? 10), T("billing.featRules"), T("billing.featAlerts")];
    const asset = b.payment.assetCode;
    const planCard = (p) => {
      const choose = h("button", { type: "button", class: `btn ${p.id === "yearly" ? "btn-primary" : ""} btn-block` }, T("billing.choose", asset));
      choose.addEventListener("click", async () => {
        choose.disabled = true;
        try {
          const r = await api("/api/billing/invoices", { method: "POST", body: { plan: p.id } });
          current = r.invoice;
          await load();
          $("#pay-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
          $("#pay-panel h2")?.focus();
        } catch (err) {
          toast(err.message, true);
        } finally {
          choose.disabled = false;
        }
      });
      return h(
        "div",
        { class: `plan${p.id === "yearly" ? " plan-featured" : ""}` },
        h("div", { class: "plan-head" }, h("h3", {}, planName(p.id)), p.id === "yearly" ? h("span", { class: "badge badge-ok" }, T("billing.yearlySave")) : null),
        h("div", { class: "plan-price" }, h("span", { class: "plan-amount" }, `${p.price} ${asset}`), h("span", { class: "muted" }, ` ${T(p.id === "yearly" ? "billing.perYear" : "billing.perMonth")}`)),
        h("p", { class: "muted small" }, T("billing.days", p.days)),
        h("ul", { class: "plan-features" }, features.map((f) => h("li", {}, f))),
        choose,
      );
    };
    return h(
      "section",
      { class: "panel" },
      h("div", { class: "panel-head" }, h("h2", {}, T("billing.plansTitle"))),
      h("div", { class: "panel-pad" }, h("div", { class: "plans" }, b.plans.map(planCard)), h("p", { class: "muted small plans-note" }, T("billing.extendNote"))),
    );
  }

  function paymentPanel(b, inv) {
    const head = h("h2", { tabindex: "-1" }, T("billing.payTitle", planName(inv.plan)));
    if (inv.status === "paid") {
      return h(
        "section",
        { class: "panel", id: "pay-panel" },
        h("div", { class: "panel-head" }, head),
        h("div", { class: "panel-pad" }, h("p", { class: "banner banner-ok", role: "status" }, T("billing.paidText", fmtDate(inv.periodEnd)))),
      );
    }
    const partial = Number(inv.received) > 0;
    const checked = h("span", { class: "muted small" }, b.lastCheckAt ? T("billing.lastChecked", ago(b.lastCheckAt)) : "");
    const checkBtn = h("button", { type: "button", class: "btn btn-sm" }, T("billing.checkNow"));
    checkBtn.addEventListener("click", async () => {
      checkBtn.disabled = true;
      try {
        await poll(true);
      } finally {
        if (document.contains(checkBtn)) checkBtn.disabled = false;
      }
    });
    return h(
      "section",
      { class: "panel", id: "pay-panel" },
      h("div", { class: "panel-head" }, head),
      h(
        "div",
        { class: "panel-pad pay" },
        h(
          "div",
          { class: "pay-details" },
          h("p", {}, T("billing.payIntro")),
          partial ? h("p", { class: "banner banner-warning" }, T("billing.partial", inv.received, inv.amount, inv.assetCode)) : null,
          kv([
            [T("billing.amount"), valueWithCopy(`${inv.due} ${inv.assetCode}`, inv.due)],
            [T("billing.address"), valueWithCopy(inv.destination, inv.destination)],
            [T("billing.memo"), valueWithCopy(inv.memo, inv.memo)],
            [T("billing.asset"), h("span", {}, `${inv.assetCode} · `, h("span", { class: "mono", title: inv.assetIssuer }, shortAddr(inv.assetIssuer)))],
          ]),
          h("p", { class: "banner banner-warning" }, T("billing.memoWarning")),
          h("div", { class: "pay-status", role: "status" }, h("span", { class: "spinner", "aria-hidden": "true" }), h("span", {}, T("billing.waiting")), checked, checkBtn),
        ),
        h(
          "div",
          { class: "pay-qr" },
          h("img", { src: `${inv.qrUrl}?v=${inv.received}`, width: 184, height: 184, alt: T("billing.qrAlt") }),
          h("p", { class: "muted small" }, T("billing.scanQr")),
          h("a", { href: inv.payUri, class: "btn btn-sm" }, T("billing.openWallet")),
        ),
      ),
    );
  }

  function historyPanel(b) {
    const ex = (inv) => inv.payments.map((p) => extLink(p.url, shortAddr(p.txHash), "mono"));
    return h(
      "section",
      { class: "panel" },
      h("div", { class: "panel-head" }, h("h2", {}, T("billing.historyTitle"))),
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "table" },
          h(
            "thead",
            {},
            h("tr", {}, [T("billing.colDate"), T("billing.colPlan"), T("billing.colAmount"), T("billing.colStatus"), T("billing.colPeriod"), T("billing.colTx")].map((c) => h("th", { scope: "col" }, c))),
          ),
          h(
            "tbody",
            {},
            b.invoices.length
              ? b.invoices.map((inv) =>
                  h(
                    "tr",
                    {},
                    h("td", {}, fmtDate(inv.paidAt || inv.createdAt)),
                    h("td", {}, planName(inv.plan)),
                    h("td", { class: "num" }, `${inv.status === "paid" ? inv.received : inv.amount} ${inv.assetCode}`),
                    h("td", {}, statusBadge(inv.status)),
                    h("td", {}, inv.periodEnd ? fmtDate(inv.periodEnd) : "–"),
                    h("td", {}, inv.payments.length ? h("div", { class: "badges" }, ex(inv)) : "–"),
                  ),
                )
              : emptyRow(6, T("billing.noInvoices")),
          ),
        ),
      ),
    );
  }

  async function poll(check = false) {
    if (!current || current.status !== "pending") return;
    try {
      const r = await api(`/api/billing/invoices/${current.id}${check ? "?check=1" : ""}`);
      const wasPending = current.status === "pending";
      current = r.invoice;
      state.user = r.user;
      if (wasPending && r.invoice.status === "paid") {
        toast(T("billing.paidToast"));
        await load();
        return;
      }
      if (check || Number(r.invoice.received) > 0) await load();
      else {
        const el = $("#pay-panel .pay-status .muted");
        if (el && r.lastCheckAt) el.textContent = T("billing.lastChecked", ago(r.lastCheckAt));
      }
    } catch (err) {
      if (check) toast(err.message, true);
    }
  }

  await load();
  startRefresh(() => poll(false), 5_000);
}

/* ===================== Support ===================== */

function ticketBadge(status) {
  const cls = { pending_ai: "badge-info", answered: "badge-ok", needs_human: "badge-warning", closed: "badge-neutral" }[status] || "badge-neutral";
  return h("span", { class: `badge ${cls}` }, T(`support.st_${status}`));
}

const supportCategory = (c) => T(`support.cat_${c}`);

/** One conversation, used by both the customer page and the admin dialog. */
let supportAssistant = "off";
const assistantTag = () => (supportAssistant === "claude" ? T("support.aiTag") : T("support.autoTag"));

function ticketThread(tk, { admin = false } = {}) {
  const who = (m) =>
    m.author === "user"
      ? admin
        ? tk.user?.email || T("support.customer")
        : T("support.you")
      : m.author === "ai"
        ? T("support.assistant")
        : m.author === "admin"
          ? admin && m.authorEmail
            ? `${T("support.team")} · ${m.authorEmail}`
            : T("support.team")
          : T("support.statusNote");
  const list = h(
    "ol",
    { class: "thread", "aria-label": T("support.conversation") },
    tk.messages.map((m) =>
      h(
        "li",
        { class: `msg msg-${m.author}` },
        h(
          "div",
          { class: "msg-head" },
          h("span", { class: "msg-who" }, who(m)),
          m.author === "ai" ? h("span", { class: "badge badge-neutral msg-tag" }, assistantTag()) : null,
          h("span", { class: "muted small" }, fmtDate(m.createdAt)),
        ),
        h("div", { class: "msg-body" }, m.body),
      ),
    ),
  );
  if (tk.status === "pending_ai") {
    list.append(h("li", { class: "msg msg-ai msg-pending", role: "status" }, h("div", { class: "msg-head" }, h("span", { class: "msg-who" }, T("support.assistant"))), h("div", { class: "msg-body muted" }, T("support.typing"))));
  }
  return list;
}

async function supportView(main) {
  const params = new URLSearchParams(location.search);
  const openId = Number(params.get("ticket")) || null;
  const body = h("div", { class: "stack" });
  const newBtn = h("button", { type: "button", class: "btn btn-primary" }, T("support.new"));
  newBtn.addEventListener("click", () => newTicketDialog());
  main.append(pageHead(T("support.title"), T("support.lead"), newBtn), body);
  let meta = { aiEnabled: false, categories: ["billing", "account", "technical", "other"] };

  const show = (id) => {
    history.replaceState(null, "", id ? `/support?ticket=${id}` : "/support");
    stopRefresh();
    return id ? loadTicket(id) : loadList();
  };

  function aiNote() {
    if (meta.assistant === "claude") return h("p", { class: "banner banner-info" }, T("support.aiNote"));
    if (meta.assistant === "faq") return h("p", { class: "banner banner-info" }, T("support.faqNote"));
    return null;
  }

  function faqPanel() {
    if (!meta.faq?.length) return null;
    return h(
      "section",
      { class: "panel", "aria-labelledby": "sup-faq" },
      h("div", { class: "panel-head" }, h("h2", { id: "sup-faq" }, T("support.faqTitle"))),
      h(
        "div",
        { class: "faq" },
        meta.faq.map((q) => h("details", { class: "faq-item" }, h("summary", {}, q.question), h("div", { class: "faq-answer" }, q.answer))),
      ),
    );
  }

  async function loadList() {
    let r;
    try {
      r = await api("/api/support");
    } catch (err) {
      body.replaceChildren(errorPanel(err, loadList));
      return;
    }
    meta = r;
    supportAssistant = r.assistant || "off";
    const rows = r.tickets.map((tk) => {
      const open = h("a", { href: `/support?ticket=${tk.id}` }, tk.subject);
      open.addEventListener("click", (e) => {
        e.preventDefault();
        show(tk.id);
      });
      return h(
        "tr",
        {},
        h("td", { class: "num muted" }, `#${tk.id}`),
        h("td", {}, open),
        h("td", {}, supportCategory(tk.category)),
        h("td", {}, ticketBadge(tk.status)),
        h("td", {}, fmtDate(tk.updatedAt)),
      );
    });
    body.replaceChildren(
      ...[aiNote()].filter(Boolean),
      ...[faqPanel()].filter(Boolean),
      h(
        "section",
        { class: "panel", "aria-labelledby": "sup-list" },
        h("div", { class: "panel-head" }, h("h2", { id: "sup-list" }, T("support.listTitle"))),
        h(
          "div",
          { class: "table-wrap" },
          h(
            "table",
            { class: "table" },
            h("thead", {}, h("tr", {}, ["#", T("support.colSubject"), T("support.colCategory"), T("support.colStatus"), T("support.colUpdated")].map((c) => h("th", { scope: "col" }, c)))),
            h("tbody", {}, rows.length ? rows : emptyRow(5, T("support.empty"))),
          ),
        ),
      ),
    );
  }

  async function loadTicket(id) {
    let r;
    try {
      r = await api(`/api/support/tickets/${id}`);
      if (!meta.categories || meta.tickets === undefined) meta = { ...meta, ...(await api("/api/support")) };
      supportAssistant = meta.assistant || "off";
    } catch (err) {
      body.replaceChildren(errorPanel(err, () => loadTicket(id)));
      return;
    }
    drawTicket(r.ticket);
  }

  function drawTicket(tk) {
    const back = h("a", { href: "/support", class: "back-link" }, `← ${T("support.back")}`);
    back.addEventListener("click", (e) => {
      e.preventDefault();
      show(null);
    });

    const actions = h("div", { class: "panel-actions" });
    if (meta.aiEnabled && tk.status !== "needs_human" && tk.status !== "closed" && !tk.aiPaused) {
      const human = h("button", { type: "button", class: "btn btn-sm" }, T("support.askHuman"));
      human.addEventListener("click", async () => {
        human.disabled = true;
        try {
          drawTicket((await api(`/api/support/tickets/${tk.id}/escalate`, { method: "POST" })).ticket);
          toast(T("support.escalated"));
        } catch (err) {
          toast(err.message, true);
          human.disabled = false;
        }
      });
      actions.append(human);
    }
    if (tk.status !== "closed") {
      const close = h("button", { type: "button", class: "btn btn-sm" }, T("support.close"));
      close.addEventListener("click", async () => {
        try {
          drawTicket((await api(`/api/support/tickets/${tk.id}/close`, { method: "POST" })).ticket);
          toast(T("support.closed"));
        } catch (err) {
          toast(err.message, true);
        }
      });
      actions.append(close);
    }

    const form = h(
      "form",
      { class: "form reply-form", novalidate: true },
      field({ label: tk.status === "closed" ? T("support.reopenLabel") : T("support.replyLabel"), name: "message", type: "textarea", required: true, attrs: { maxlength: 4000, rows: 4 } }),
      h(
        "div",
        { class: "form-actions" },
        h("div", { class: "form-error", role: "alert", hidden: true }),
        h("button", { type: "submit", class: "btn btn-primary", disabled: tk.status === "pending_ai" || null }, T("support.send")),
      ),
    );
    bindSubmit(form, async (v) => {
      const r = await api(`/api/support/tickets/${tk.id}/messages`, { method: "POST", body: { message: v.message } });
      drawTicket(r.ticket);
    });

    body.replaceChildren(
      back,
      ...[aiNote()].filter(Boolean),
      h(
        "section",
        { class: "panel", "aria-labelledby": "sup-ticket" },
        h(
          "div",
          { class: "panel-head panel-head-wrap" },
          h("div", {}, h("h2", { id: "sup-ticket" }, `#${tk.id} · ${tk.subject}`), h("div", { class: "muted small" }, supportCategory(tk.category), " · ", ticketBadge(tk.status))),
          actions,
        ),
        h("div", { class: "panel-pad" }, ticketThread(tk), tk.status === "needs_human" ? h("p", { class: "muted small" }, T("support.waitingTeam")) : null, form),
      ),
    );
    const last = body.querySelector(".thread li:last-child");
    if (last && typeof last.scrollIntoView === "function") last.scrollIntoView({ block: "nearest" });

    // While the assistant is writing, check every 2 seconds; otherwise every 20 seconds for a team reply.
    stopRefresh();
    const seen = tk.messages.length;
    const status = tk.status;
    startRefresh(async () => {
      try {
        const r = await api(`/api/support/tickets/${tk.id}`);
        if (r.ticket.messages.length !== seen || r.ticket.status !== status) {
          const typed = body.querySelector(".reply-form textarea")?.value || "";
          drawTicket(r.ticket);
          const ta = body.querySelector(".reply-form textarea");
          if (ta && typed) ta.value = typed;
        }
      } catch {
        /* keep the page as it is */
      }
    }, tk.status === "pending_ai" ? 2_000 : 20_000);
  }

  function newTicketDialog() {
    const cats = meta.categories || ["billing", "account", "technical", "other"];
    const form = h(
      "form",
      { class: "form", novalidate: true },
      field({ label: T("support.colCategory"), name: "category", options: cats.map((c) => [c, supportCategory(c)]), required: true, value: "technical" }),
      field({ label: T("support.colSubject"), name: "subject", required: true, attrs: { maxlength: 120 } }),
      field({ label: T("support.message"), name: "message", type: "textarea", required: true, hint: T("support.messageHint"), attrs: { maxlength: 4000, rows: 6 } }),
      meta.assistant === "claude" ? h("p", { class: "muted small" }, T("support.aiNoteShort")) : meta.assistant === "faq" ? h("p", { class: "muted small" }, T("support.faqNoteShort")) : null,
    );
    const { close } = openDialog({ title: T("support.new"), body: form, wide: true });
    form.append(formActions(T("support.send"), close));
    bindSubmit(form, async (v) => {
      const r = await api("/api/support/tickets", { method: "POST", body: { category: v.category, subject: v.subject, message: v.message } });
      close();
      await show(r.ticket.id);
    });
  }

  await show(openId);
}

/** Admin: support inbox panel inside the Admin page. */
function adminSupportPanel() {
  const st = { status: "", offset: 0, limit: 15 };
  const filter = h(
    "select",
    { id: "adm-sup-filter", "aria-label": T("support.colStatus") },
    h("option", { value: "" }, T("support.filterOpen")),
    ["needs_human", "pending_ai", "answered", "closed", "all"].map((s) => h("option", { value: s }, s === "all" ? T("common.all") : T(`support.st_${s}`))),
  );
  const tbody = h("tbody", {});
  const info = h("span", { class: "muted", role: "status" });
  const prev = h("button", { type: "button", class: "btn btn-sm" }, T("common.previous"));
  const next = h("button", { type: "button", class: "btn btn-sm" }, T("common.next"));
  const aiState = h("span", { class: "muted small" });
  const panel = h(
    "section",
    { class: "panel", "aria-labelledby": "adm-sup" },
    h("div", { class: "panel-head" }, h("div", {}, h("h2", { id: "adm-sup" }, T("support.inboxTitle")), aiState), h("div", { class: "panel-head-actions" }, filter)),
    h(
      "div",
      { class: "table-wrap" },
      h(
        "table",
        { class: "table table-hover" },
        h("thead", {}, h("tr", {}, ["#", T("support.colSubject"), T("admin.colUser"), T("support.colCategory"), T("support.colStatus"), T("support.colUpdated")].map((c) => h("th", { scope: "col" }, c)))),
        tbody,
      ),
    ),
    h("div", { class: "pager" }, info, h("div", { class: "pager-controls" }, prev, next)),
  );

  async function load() {
    const p = new URLSearchParams({ limit: String(st.limit), offset: String(st.offset) });
    if (st.status) p.set("status", st.status);
    let r;
    try {
      r = await api(`/api/admin/support?${p}`);
    } catch (err) {
      tbody.replaceChildren(h("tr", {}, h("td", { colspan: 6 }, errorPanel(err, load))));
      return;
    }
    supportAssistant = r.assistant || "off";
    aiState.textContent = `${T(`support.assistant_${supportAssistant}`)} · ${T("support.waitingCount", r.counts.needs_human)}`;
    tbody.replaceChildren(
      ...(r.items.length
        ? r.items.map((tk) => {
            const tr = h(
              "tr",
              { class: "clickable", tabindex: "0" },
              h("td", { class: "num muted" }, `#${tk.id}`),
              h("td", {}, tk.subject),
              h("td", {}, tk.user.email),
              h("td", {}, supportCategory(tk.category)),
              h("td", {}, ticketBadge(tk.status)),
              h("td", {}, fmtDate(tk.updatedAt)),
            );
            const open = () => openAdminTicket(tk.id, load);
            tr.addEventListener("click", open);
            tr.addEventListener("keydown", (e) => {
              if (e.key === "Enter") open();
            });
            return tr;
          })
        : [emptyRow(6, T("support.inboxEmpty"))]),
    );
    info.textContent = r.total ? T("admin.range", r.offset + 1, r.offset + r.items.length, r.total) : "";
    prev.disabled = r.offset === 0;
    next.disabled = r.offset + r.items.length >= r.total;
  }

  filter.addEventListener("change", () => {
    st.status = filter.value;
    st.offset = 0;
    load();
  });
  prev.addEventListener("click", () => {
    st.offset = Math.max(0, st.offset - st.limit);
    load();
  });
  next.addEventListener("click", () => {
    st.offset += st.limit;
    load();
  });
  return { panel, load };
}

async function openAdminTicket(id, reload) {
  let r;
  try {
    r = await api(`/api/admin/support/${id}`);
  } catch (err) {
    toast(err.message, true);
    return;
  }
  const tk = r.ticket;
  const reply = h(
    "form",
    { class: "form", novalidate: true },
    field({ label: T("support.adminReplyLabel"), name: "message", type: "textarea", required: true, hint: T("support.adminReplyHint"), attrs: { maxlength: 4000, rows: 5 } }),
  );
  const body = h(
    "div",
    { class: "stack" },
    h("div", { class: "muted small" }, `${tk.user.name} · ${tk.user.email} · ${supportCategory(tk.category)} · `, ticketBadge(tk.status)),
    tk.handoff ? h("p", { class: "banner banner-warning" }, T("support.handoffReason", tk.handoff)) : null,
    h("details", { class: "account-summary" }, h("summary", {}, T("support.accountSummary")), h("pre", {}, r.account)),
    ticketThread(tk, { admin: true }),
    reply,
  );
  const { close } = openDialog({ title: `#${tk.id} · ${tk.subject}`, body, wide: true, onClose: () => history.replaceState(null, "", "/admin") });
  history.replaceState(null, "", `/admin?ticket=${tk.id}`);
  let closeAfter = false;
  const sendClose = h("button", { type: "submit", class: "btn" }, T("support.replyAndClose"));
  sendClose.addEventListener("click", () => (closeAfter = true));
  const closeOnly = h("button", { type: "button", class: "btn" }, tk.status === "closed" ? T("support.reopen") : T("support.close"));
  closeOnly.addEventListener("click", async () => {
    try {
      await api(`/api/admin/support/${tk.id}/status`, { method: "POST", body: { status: tk.status === "closed" ? "needs_human" : "closed" } });
      close();
      await reload();
    } catch (err) {
      toast(err.message, true);
    }
  });
  reply.append(
    h(
      "div",
      { class: "form-actions" },
      h("div", { class: "form-error", role: "alert", hidden: true }),
      closeOnly,
      sendClose,
      h("button", { type: "submit", class: "btn btn-primary", onclick: () => (closeAfter = false) }, T("support.sendReply")),
    ),
  );
  bindSubmit(reply, async (v) => {
    await api(`/api/admin/support/${tk.id}/reply`, { method: "POST", body: { message: v.message, close: closeAfter } });
    close();
    toast(T("support.replied", tk.user.email));
    await reload();
  });
}

/* ===================== Admin ===================== */

const isAdmin = () => Boolean(state.user?.isAdmin);

function adminStatusBadge(u) {
  if (u.suspendedAt) return h("span", { class: "badge badge-critical" }, T("admin.st_suspended"));
  if (u.billing.status === "unlimited") return h("span", { class: "badge badge-neutral" }, T("admin.st_unlimited"));
  return statusBadge(u.billing.status);
}

async function adminView(main) {
  main.append(pageHead(T("admin.title"), T("admin.lead")));
  const summary = h("div", { class: "stack" });
  main.append(summary);
  const support = adminSupportPanel();
  main.append(support.panel);
  const contact = adminContactPanel();
  main.append(contact.panel);

  // ---- Users ----
  const us = { q: "", status: "", offset: 0, limit: 25 };
  const search = h("input", { type: "search", id: "adm-q", placeholder: T("admin.searchPlaceholder") });
  const statusSel = h(
    "select",
    { id: "adm-status" },
    h("option", { value: "" }, T("common.all")),
    ["trial", "active", "expired", "suspended"].map((s) => h("option", { value: s }, T(`admin.st_${s}`))),
  );
  const userBody = h("tbody", {});
  const userInfo = h("span", { class: "muted", role: "status" });
  const uPrev = h("button", { type: "button", class: "btn btn-sm" }, T("common.previous"));
  const uNext = h("button", { type: "button", class: "btn btn-sm" }, T("common.next"));
  const usersPanel = h(
    "section",
    { class: "panel", "aria-labelledby": "adm-users" },
    h("div", { class: "panel-head" }, h("h2", { id: "adm-users" }, T("admin.usersTitle"))),
    h(
      "form",
      { class: "filters", role: "search", autocomplete: "off" },
      h("div", { class: "filter filter-grow" }, h("label", { for: "adm-q" }, T("alerts.search")), search),
      h("div", { class: "filter" }, h("label", { for: "adm-status" }, T("admin.colStatus")), statusSel),
    ),
    h(
      "div",
      { class: "table-wrap" },
      h(
        "table",
        { class: "table" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            [T("admin.colUser"), T("admin.colStatus"), T("admin.colAccessUntil"), T("admin.colContracts"), T("admin.colLastSeen"), T("admin.colCreated"), ""].map((c) =>
              h("th", { scope: "col" }, c),
            ),
          ),
        ),
        userBody,
      ),
    ),
    h("div", { class: "pager" }, userInfo, h("div", { class: "pager-controls" }, uPrev, uNext)),
  );
  main.append(usersPanel);

  // ---- Payments ----
  const ps = { filter: "unmatched", offset: 0, limit: 25 };
  const payFilter = h(
    "select",
    { id: "adm-pay-filter" },
    h("option", { value: "unmatched" }, T("admin.payUnmatched")),
    h("option", { value: "all" }, T("admin.payAll")),
  );
  const payBody = h("tbody", {});
  const payInfo = h("span", { class: "muted", role: "status" });
  const pPrev = h("button", { type: "button", class: "btn btn-sm" }, T("common.previous"));
  const pNext = h("button", { type: "button", class: "btn btn-sm" }, T("common.next"));
  const paymentsPanel = h(
    "section",
    { class: "panel", "aria-labelledby": "adm-pay" },
    h(
      "div",
      { class: "panel-head" },
      h("h2", { id: "adm-pay" }, T("admin.paymentsTitle")),
      h("div", { class: "panel-head-actions" }, h("label", { for: "adm-pay-filter", class: "visually-hidden" }, T("admin.paymentsTitle")), payFilter),
    ),
    h("p", { class: "panel-pad muted small adm-note" }, T("admin.paymentsNote")),
    h(
      "div",
      { class: "table-wrap" },
      h(
        "table",
        { class: "table" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            [T("admin.colDate"), T("admin.colAmount"), T("admin.colMemo"), T("admin.colFrom"), T("admin.colAccount"), T("admin.colTx"), ""].map((c) => h("th", { scope: "col" }, c)),
          ),
        ),
        payBody,
      ),
    ),
    h("div", { class: "pager" }, payInfo, h("div", { class: "pager-controls" }, pPrev, pNext)),
  );
  if (billingEnabled()) main.append(paymentsPanel);

  // ---- Activity log ----
  const logBody = h("tbody", {});
  main.append(
    h(
      "section",
      { class: "panel", "aria-labelledby": "adm-log" },
      h("div", { class: "panel-head" }, h("h2", { id: "adm-log" }, T("admin.logTitle"))),
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "table" },
          h("thead", {}, h("tr", {}, [T("admin.colDate"), T("admin.colAdmin"), T("admin.colAction"), T("admin.colUser"), T("admin.colDetail")].map((c) => h("th", { scope: "col" }, c)))),
          logBody,
        ),
      ),
    ),
  );

  async function loadSummary() {
    let o;
    try {
      o = await api("/api/admin/overview");
    } catch (err) {
      summary.replaceChildren(errorPanel(err, loadSummary));
      return;
    }
    const revenue = o.revenue30d.length ? o.revenue30d.map((r) => `${r.amount} ${r.assetCode}`).join(" · ") : "0";
    const cards = [
      card(T("admin.cardUsers"), fmtNumber(o.users), T("admin.newUsers", o.newUsers7d)),
      card(T("admin.cardActive"), fmtNumber(o.active), T("admin.cardActiveNote"), o.active > 0 ? "text-ok" : ""),
      card(T("admin.cardTrial"), fmtNumber(o.trial), T("admin.cardTrialNote")),
      card(T("admin.cardExpired"), fmtNumber(o.expired), o.suspended ? T("admin.suspendedCount", o.suspended) : ""),
      card(T("admin.cardContracts"), fmtNumber(o.contracts), ""),
      card(T("support.cardWaiting"), fmtNumber(o.supportWaiting), T("support.cardWaitingNote"), o.supportWaiting > 0 ? "text-warn" : ""),
      card(T("contact.cardOpen"), fmtNumber(o.contactOpen), T("contact.cardOpenNote"), o.contactOpen > 0 ? "text-warn" : ""),
    ];
    if (o.billingEnabled) {
      cards.push(
        card(T("admin.cardRevenue"), revenue, T("admin.cardRevenueNote")),
        card(T("admin.cardUnmatched"), fmtNumber(o.unmatchedPayments), o.payments?.lastCheckAt ? T("billing.lastChecked", ago(o.payments.lastCheckAt)) : "", o.unmatchedPayments > 0 ? "text-warn" : ""),
      );
    }
    const out = [];
    if (o.payments?.lastError) out.push(h("p", { class: "banner", role: "alert" }, T("admin.paymentsError", o.payments.lastError)));
    out.push(h("div", { class: "cards" }, cards));
    summary.replaceChildren(...out);
    logBody.replaceChildren(
      ...(o.log.length
        ? o.log.map((l) =>
            h(
              "tr",
              {},
              h("td", {}, fmtDate(l.at)),
              h("td", {}, l.adminEmail),
              h("td", {}, T(`admin.act_${l.action}`)),
              h("td", {}, l.targetEmail || "–"),
              h("td", { class: "muted small" }, l.detail || "–"),
            ),
          )
        : [emptyRow(5, T("admin.noLog"))]),
    );
  }

  async function loadUsers() {
    const p = new URLSearchParams({ limit: String(us.limit), offset: String(us.offset) });
    if (us.q) p.set("q", us.q);
    if (us.status) p.set("status", us.status);
    let r;
    try {
      r = await api(`/api/admin/users?${p}`);
    } catch (err) {
      userBody.replaceChildren(h("tr", {}, h("td", { colspan: 7 }, errorPanel(err, loadUsers))));
      return;
    }
    userBody.replaceChildren(...(r.items.length ? r.items.map(userRow) : [emptyRow(7, T("admin.noUsers"))]));
    userInfo.textContent = r.total ? T("admin.range", r.offset + 1, r.offset + r.items.length, r.total) : "";
    uPrev.disabled = r.offset === 0;
    uNext.disabled = r.offset + r.items.length >= r.total;
  }

  function userRow(u) {
    const self = u.id === state.user.id;
    const actions = h("div", { class: "row-actions" });
    const extend = h("button", { type: "button", class: "btn btn-sm" }, T("admin.extend"));
    extend.addEventListener("click", () => extendDialog(u));
    actions.append(extend);
    if (!u.isAdmin) {
      const susp = h("button", { type: "button", class: u.suspendedAt ? "btn btn-sm" : "btn btn-sm btn-danger" }, u.suspendedAt ? T("admin.unsuspend") : T("admin.suspend"));
      susp.addEventListener("click", () => toggleSuspend(u));
      actions.append(susp);
    }
    return h(
      "tr",
      {},
      h(
        "td",
        {},
        h("div", {}, u.email, u.isAdmin ? h("span", { class: "badge badge-info adm-role" }, T("admin.roleAdmin")) : null, self ? h("span", { class: "muted small" }, ` (${T("admin.you")})`) : null),
        h("div", { class: "muted small" }, u.name),
      ),
      h("td", {}, adminStatusBadge(u)),
      h("td", {}, u.billing.accessUntil ? fmtDate(u.billing.accessUntil) : "–"),
      h("td", { class: "num" }, fmtNumber(u.contracts)),
      h("td", {}, u.lastSeenAt ? ago(u.lastSeenAt) : "–"),
      h("td", {}, fmtDate(u.createdAt)),
      h("td", {}, actions),
    );
  }

  function extendDialog(u) {
    const form = h(
      "form",
      { class: "form", novalidate: true },
      h("p", { class: "muted" }, T("admin.extendLead", u.email, u.billing.accessUntil ? fmtDate(u.billing.accessUntil) : "–")),
      field({ label: T("admin.days"), name: "days", type: "number", value: "30", required: true, hint: T("admin.daysHint"), attrs: { min: 1, max: 3650, step: 1, inputmode: "numeric" } }),
    );
    const { close } = openDialog({ title: T("admin.extendTitle"), body: form });
    form.append(formActions(T("admin.extend"), close));
    bindSubmit(form, async (v) => {
      await api(`/api/admin/users/${u.id}/extend`, { method: "POST", body: { days: Number(v.days) } });
      close();
      toast(T("admin.extended", u.email));
      if (u.id === state.user.id) state.user = (await api("/api/me")).user;
      await Promise.all([loadUsers(), loadSummary()]);
    });
  }

  async function toggleSuspend(u) {
    const suspend = !u.suspendedAt;
    const ok = await confirmDialog({
      title: suspend ? T("admin.suspendTitle") : T("admin.unsuspendTitle"),
      message: suspend ? T("admin.suspendMsg", u.email) : T("admin.unsuspendMsg", u.email),
      confirmLabel: suspend ? T("admin.suspend") : T("admin.unsuspend"),
      danger: suspend,
    });
    if (!ok) return;
    try {
      await api(`/api/admin/users/${u.id}/suspend`, { method: "POST", body: { suspended: suspend } });
      toast(suspend ? T("admin.suspended", u.email) : T("admin.unsuspended", u.email));
      await Promise.all([loadUsers(), loadSummary()]);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function loadPayments() {
    if (!billingEnabled()) return;
    const p = new URLSearchParams({ filter: ps.filter, limit: String(ps.limit), offset: String(ps.offset) });
    let r;
    try {
      r = await api(`/api/admin/payments?${p}`);
    } catch (err) {
      payBody.replaceChildren(h("tr", {}, h("td", { colspan: 7 }, errorPanel(err, loadPayments))));
      return;
    }
    payBody.replaceChildren(
      ...(r.items.length
        ? r.items.map((x) => {
            let action = null;
            if (!x.invoiceId) {
              action = h("button", { type: "button", class: "btn btn-sm btn-primary" }, T("admin.assign"));
              action.addEventListener("click", () => assignDialog(x));
            }
            return h(
              "tr",
              {},
              h("td", {}, fmtDate(x.paidAt)),
              h("td", { class: "num" }, `${x.amount} ${x.assetCode}`),
              h("td", { class: "mono" }, x.memo || h("span", { class: "muted" }, T("admin.noMemo"))),
              h("td", { class: "mono", title: x.from }, shortAddr(x.from)),
              h("td", {}, x.userEmail || h("span", { class: "badge badge-warning" }, T("admin.unmatched"))),
              h("td", {}, extLink(x.url, shortAddr(x.txHash), "mono")),
              h("td", {}, action),
            );
          })
        : [emptyRow(7, ps.filter === "unmatched" ? T("admin.noUnmatched") : T("admin.noPayments"))]),
    );
    payInfo.textContent = r.total ? T("admin.range", r.offset + 1, r.offset + r.items.length, r.total) : "";
    pPrev.disabled = r.offset === 0;
    pNext.disabled = r.offset + r.items.length >= r.total;
  }

  function assignDialog(x) {
    const plans = state.meta?.billing?.plans || {};
    const form = h(
      "form",
      { class: "form", novalidate: true },
      kv([
        [T("admin.colAmount"), `${x.amount} ${x.assetCode}`],
        [T("admin.colMemo"), x.memo || "–"],
        [T("admin.colFrom"), h("span", { class: "mono" }, x.from)],
      ]),
      field({ label: T("admin.assignEmail"), name: "email", type: "email", required: true, autocomplete: "off" }),
      field({
        label: T("billing.colPlan"),
        name: "plan",
        value: Number(x.amount) >= Number(plans.yearly?.price ?? Infinity) ? "yearly" : "monthly",
        options: ["monthly", "yearly"].map((id) => [id, `${planName(id)} · ${plans[id]?.price ?? "?"} ${x.assetCode}`]),
        required: true,
        hint: T("admin.assignHint"),
      }),
    );
    const { close } = openDialog({ title: T("admin.assignTitle"), body: form, wide: true });
    form.append(formActions(T("admin.assign"), close));
    bindSubmit(form, async (v) => {
      const email = String(v.email || "").trim().toLowerCase();
      const found = await api(`/api/admin/users?${new URLSearchParams({ q: email, limit: "20" })}`);
      const target = found.items.find((u) => u.email.toLowerCase() === email);
      if (!target) {
        const err = new Error(T("admin.userNotFound"));
        err.field = "email";
        throw err;
      }
      await api(`/api/admin/payments/${x.opId}/assign`, { method: "POST", body: { userId: target.id, plan: v.plan } });
      close();
      toast(T("admin.assigned", target.email));
      await Promise.all([loadPayments(), loadUsers(), loadSummary()]);
    });
  }

  // ---- Events ----
  let searchTimer = null;
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      us.q = search.value.trim();
      us.offset = 0;
      loadUsers();
    }, 250);
  });
  usersPanel.querySelector("form").addEventListener("submit", (e) => e.preventDefault());
  statusSel.addEventListener("change", () => {
    us.status = statusSel.value;
    us.offset = 0;
    loadUsers();
  });
  uPrev.addEventListener("click", () => {
    us.offset = Math.max(0, us.offset - us.limit);
    loadUsers();
  });
  uNext.addEventListener("click", () => {
    us.offset += us.limit;
    loadUsers();
  });
  payFilter.addEventListener("change", () => {
    ps.filter = payFilter.value;
    ps.offset = 0;
    loadPayments();
  });
  pPrev.addEventListener("click", () => {
    ps.offset = Math.max(0, ps.offset - ps.limit);
    loadPayments();
  });
  pNext.addEventListener("click", () => {
    ps.offset += ps.limit;
    loadPayments();
  });

  await Promise.all([loadSummary(), loadUsers(), loadPayments(), support.load(), contact.load()]);
  startRefresh(() => Promise.all([loadSummary(), support.load()]), 30_000);
  const ticket = Number(new URLSearchParams(location.search).get("ticket"));
  if (ticket) openAdminTicket(ticket, support.load);
}

/* ===================== Overview ===================== */

async function overviewView(main) {
  main.append(pageHead(T("overview.title"), T("overview.lead", state.user.name)));
  const body = h("div", { class: "stack" });
  main.append(body);

  const load = async () => {
    try {
      const o = await api("/api/overview");
      setServiceStatus(o.service);
      body.replaceChildren(...overviewContent(o));
    } catch (e) {
      if (e.status !== 401) body.replaceChildren(errorPanel(e, load));
    }
  };
  await load();
  startRefresh(load);
}

function card(label, value, note, cls = "") {
  return h(
    "div",
    { class: "card" },
    h("div", { class: "card-label" }, label),
    h("div", { class: `card-value ${cls}` }, value),
    h("div", { class: "card-note" }, note || ""),
  );
}

function overviewContent(o) {
  const out = [];
  const s = o.service;
  if (!s.healthy && s.lastError) out.push(h("div", { class: "banner", role: "alert" }, T("service.errorBanner", s.lastError)));

  if (o.contracts === 0 || o.channels === 0 || o.deliveries.sent === 0) {
    const step = (done, title, desc, action) =>
      h(
        "li",
        { class: done ? "step step-done" : "step" },
        h("span", { class: "step-mark", "aria-hidden": "true" }, done ? "✓" : ""),
        h(
          "div",
          { class: "step-text" },
          h("div", { class: "step-title" }, title, done ? h("span", { class: "visually-hidden" }, ` (${T("onboarding.done")})`) : null),
          h("div", { class: "muted small" }, desc),
        ),
        done ? h("span", { class: "muted small" }, T("onboarding.done")) : action,
      );
    out.push(
      h(
        "section",
        { class: "panel", "aria-labelledby": "onb-title" },
        h("div", { class: "panel-head" }, h("h2", { id: "onb-title" }, T("onboarding.title"))),
        h(
          "ol",
          { class: "steps" },
          step(o.contracts > 0, T("onboarding.contractTitle"), T("onboarding.contractDesc"), link("/contracts?new=1", T("contracts.add"), "btn btn-primary btn-sm")),
          step(o.channels > 0, T("onboarding.channelTitle"), T("onboarding.channelDesc"), link("/channels?new=1", T("channels.add"), "btn btn-primary btn-sm")),
          step(o.deliveries.sent > 0, T("onboarding.testTitle"), T("onboarding.testDesc"), link("/channels", T("onboarding.testAction"), "btn btn-sm")),
        ),
      ),
    );
  }

  const r = o.alerts.recent;
  const last24 = r.critical + r.warning + r.info;
  let delivery;
  if (o.channels === 0) delivery = card(T("overview.delivery"), T("overview.noChannels"), T("overview.noChannelsNote"), "text-warn");
  else if (o.deliveries.failed > 0) delivery = card(T("overview.delivery"), T("overview.failed", o.deliveries.failed), T("overview.channelCount", o.activeChannels), "text-bad");
  else if (o.deliveries.pending > 0) delivery = card(T("overview.delivery"), T("overview.pending", o.deliveries.pending), T("overview.channelCount", o.activeChannels), "text-warn");
  else delivery = card(T("overview.delivery"), T("overview.allDelivered"), T("overview.channelCount", o.activeChannels), "text-ok");

  out.push(
    h(
      "div",
      { class: "cards" },
      card(T("overview.service"), s.healthy ? T("service.ok") : T("service.down"), s.lastSuccessAt ? T("service.lastRead", ago(s.lastSuccessAt)) : T("service.noReadYet"), s.healthy ? "text-ok" : "text-bad"),
      card(T("overview.contracts"), fmtNumber(o.contracts), T("overview.rulesActive", o.activeRules, o.rules)),
      card(T("overview.alerts24"), fmtNumber(last24), T("overview.alertsBreakdown", r.critical, r.warning, r.info), r.critical > 0 ? "text-bad" : ""),
      delivery,
      card(T("overview.ledger"), fmtNumber(s.latestLedger), T("overview.pollEvery", s.pollIntervalSeconds)),
    ),
  );

  out.push(
    h(
      "section",
      { class: "panel", "aria-labelledby": "recent-title" },
      h("div", { class: "panel-head" }, h("h2", { id: "recent-title" }, T("overview.recent")), link("/alerts", T("overview.allAlerts"), "btn btn-sm")),
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "table table-hover" },
          h(
            "thead",
            {},
            h("tr", {}, h("th", { class: "col-time" }, T("alerts.time")), h("th", { class: "col-sev" }, T("alerts.severity")), h("th", {}, T("alerts.alert")), h("th", {}, T("alerts.contract"))),
          ),
          h(
            "tbody",
            {},
            o.recent.length
              ? o.recent.map((a) => clickableRow(a, [h("td", {}, timeEl(a.at)), h("td", {}, sevBadge(a.severity)), h("td", {}, h("div", { class: "alert-title" }, a.title), h("div", { class: "alert-detail" }, a.detail)), h("td", {}, a.contractName)]))
              : [emptyRow(4, o.contracts === 0 ? T("overview.noAlertsNoContracts") : T("alerts.none"))],
          ),
        ),
      ),
    ),
  );
  return out;
}

/* ===================== Alerts ===================== */

async function alertsView(main) {
  const st = state.alerts;
  const params = new URLSearchParams(location.search);
  st.filters = { q: params.get("q") || "", severity: params.get("severity") || "", contract: params.get("contract") || "", source: params.get("source") || "" };
  st.offset = 0;

  const exportLink = h("a", { class: "btn", href: "/api/alerts.csv", download: true }, T("alerts.export"));
  main.append(pageHead(T("alerts.title"), T("alerts.lead"), exportLink));

  const contractSelect = h("select", { id: "f-contract", name: "contract" }, h("option", { value: "" }, T("common.all")));
  const search = h("input", { type: "search", id: "f-search", name: "q", placeholder: T("alerts.searchPlaceholder"), value: st.filters.q });
  const sevSelect = h(
    "select",
    { id: "f-severity", name: "severity" },
    h("option", { value: "" }, T("common.all")),
    ["critical", "warning", "info"].map((s) => h("option", { value: s, selected: st.filters.severity === s || null }, T(`severity.${s}`))),
  );
  const srcSelect = h(
    "select",
    { id: "f-source", name: "source" },
    h("option", { value: "" }, T("common.all")),
    h("option", { value: "rule", selected: st.filters.source === "rule" || null }, T("alerts.sourceRule")),
    h("option", { value: "system", selected: st.filters.source === "system" || null }, T("alerts.sourceSystem")),
  );
  const clearBtn = h("button", { type: "button", class: "btn" }, T("alerts.clearFilters"));
  const filters = h(
    "form",
    { class: "filters", role: "search", autocomplete: "off" },
    h("div", { class: "filter filter-grow" }, h("label", { for: "f-search" }, T("alerts.search")), search),
    h("div", { class: "filter" }, h("label", { for: "f-severity" }, T("alerts.severity")), sevSelect),
    h("div", { class: "filter" }, h("label", { for: "f-contract" }, T("alerts.contract")), contractSelect),
    h("div", { class: "filter" }, h("label", { for: "f-source" }, T("alerts.source")), srcSelect),
    h("div", { class: "filter filter-actions" }, clearBtn),
  );

  const tbody = h("tbody", {});
  const pagerInfo = h("span", { class: "muted", role: "status" });
  const prev = h("button", { type: "button", class: "btn btn-sm" }, T("common.previous"));
  const next = h("button", { type: "button", class: "btn btn-sm" }, T("common.next"));
  const pageSize = h(
    "select",
    { id: "page-size" },
    [25, 50, 100].map((n) => h("option", { value: n, selected: n === st.pageSize || null }, n)),
  );

  main.append(
    h(
      "section",
      { class: "panel" },
      filters,
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "table table-hover" },
          h(
            "thead",
            {},
            h(
              "tr",
              {},
              h("th", { class: "col-time" }, T("alerts.time")),
              h("th", { class: "col-sev" }, T("alerts.severity")),
              h("th", {}, T("alerts.alert")),
              h("th", {}, T("alerts.contractRule")),
              h("th", {}, T("alerts.delivery")),
            ),
          ),
          tbody,
        ),
      ),
      h(
        "div",
        { class: "pager" },
        pagerInfo,
        h("div", { class: "pager-controls" }, h("label", { for: "page-size", class: "muted small" }, T("alerts.pageSize")), pageSize, prev, next),
      ),
    ),
  );

  const query = () => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(st.filters)) if (v) p.set(k, v);
    return p;
  };

  const syncUrl = () => {
    const q = query().toString();
    history.replaceState(null, "", `/alerts${q ? `?${q}` : ""}`);
    exportLink.href = `/api/alerts.csv${q ? `?${q}` : ""}`;
  };

  const load = async () => {
    const p = query();
    p.set("limit", String(st.pageSize));
    p.set("offset", String(st.offset));
    try {
      const r = await api(`/api/alerts?${p}`);
      if (r.items.length === 0 && r.total > 0 && st.offset > 0) {
        st.offset = Math.max(0, Math.floor((r.total - 1) / st.pageSize) * st.pageSize);
        return load();
      }
      st.data = r;
      const filtered = Object.values(st.filters).some(Boolean);
      tbody.replaceChildren(...(r.items.length ? r.items.map(alertRow) : [emptyRow(5, filtered ? T("alerts.noneFiltered") : T("alerts.none"))]));
      const from = r.total === 0 ? 0 : st.offset + 1;
      const to = Math.min(st.offset + r.items.length, r.total);
      pagerInfo.textContent = r.total === 0 ? T("alerts.pagerEmpty") : T("alerts.pager", fmtNumber(from), fmtNumber(to), fmtNumber(r.total));
      prev.disabled = st.offset === 0;
      next.disabled = st.offset + r.items.length >= r.total;
      clearBtn.disabled = !filtered;
      exportLink.classList.toggle("is-disabled", r.total === 0);
      exportLink.setAttribute("aria-disabled", r.total === 0 ? "true" : "false");
    } catch (e) {
      if (e.status !== 401) tbody.replaceChildren(emptyRow(5, e.message));
    }
  };

  const onFilter = () => {
    st.filters = { q: search.value.trim(), severity: sevSelect.value, contract: contractSelect.value, source: srcSelect.value };
    st.offset = 0;
    syncUrl();
    load();
  };

  let timer = null;
  search.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(onFilter, 300);
  });
  filters.addEventListener("submit", (e) => {
    e.preventDefault();
    clearTimeout(timer);
    onFilter();
  });
  for (const s of [sevSelect, contractSelect, srcSelect]) s.addEventListener("change", onFilter);
  clearBtn.addEventListener("click", () => {
    search.value = "";
    sevSelect.value = "";
    contractSelect.value = "";
    srcSelect.value = "";
    onFilter();
    search.focus();
  });
  prev.addEventListener("click", () => {
    st.offset = Math.max(0, st.offset - st.pageSize);
    load();
  });
  next.addEventListener("click", () => {
    st.offset += st.pageSize;
    load();
  });
  pageSize.addEventListener("change", () => {
    st.pageSize = Number(pageSize.value);
    st.offset = 0;
    load();
  });
  exportLink.addEventListener("click", (e) => {
    if (st.data.total === 0) {
      e.preventDefault();
      toast(T("alerts.exportEmpty"), true);
    }
  });

  syncUrl();
  try {
    const c = await api("/api/contracts");
    state.contracts = c.items;
    contractSelect.append(...c.items.map((x) => h("option", { value: x.address, selected: st.filters.contract === x.address || null }, x.name)));
  } catch {
    /* Filters still work without the contract list. */
  }
  await load();
  startRefresh(load);
}

function deliveryBadges(list) {
  if (!list || list.length === 0) return h("span", { class: "muted small" }, T("alerts.noDeliveries"));
  return h(
    "div",
    { class: "badges" },
    list.map((d) =>
      h(
        "span",
        { class: `dlv dlv-${d.status}`, title: [T(`delivery.${d.status}`), T("delivery.attempts", d.attempts), d.lastError].filter(Boolean).join(" · ") },
        d.channel,
      ),
    ),
  );
}

/** A table row that opens the alert detail by click or keyboard. */
function clickableRow(a, cells) {
  const open = (e) => openAlert(a.id, e.currentTarget);
  return h(
    "tr",
    {
      class: "row-link",
      tabindex: "0",
      "aria-label": `${T(`severity.${a.severity}`)}: ${a.title}`,
      onclick: (e) => {
        if (!e.target.closest("a, button")) open(e);
      },
      onkeydown: (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open(e);
        }
      },
    },
    cells,
  );
}

function alertRow(a) {
  return clickableRow(a, [
    h("td", {}, timeEl(a.at)),
    h("td", {}, sevBadge(a.severity)),
    h("td", {}, h("div", { class: "alert-title" }, a.title), h("div", { class: "alert-detail" }, a.detail)),
    h("td", {}, a.contractName, h("div", { class: "small muted" }, a.source === "rule" ? a.ruleId : T("alerts.sourceSystem"))),
    h("td", {}, deliveryBadges(a.deliveries)),
  ]);
}

function kv(rows) {
  return h("dl", { class: "kv" }, rows.filter(Boolean).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
}

function valueWithCopy(display, copyValue, href) {
  return h("div", { class: "value-row" }, href ? extLink(href, display, "mono") : h("span", { class: "mono" }, display), copyButton(copyValue));
}

async function openAlert(id, returnFocus) {
  let a;
  try {
    a = await api(`/api/alerts/${id}`);
  } catch (e) {
    return toast(e.message, true);
  }
  const D = (k) => T(`detail.${k}`);
  const fields = a.fields.length
    ? kv(a.fields.map((f) => [f.label, f.url ? valueWithCopy(f.value, f.value, f.url) : f.value]))
    : h("p", {}, a.detail);
  const isRule = a.source === "rule";
  const summary = kv([
    [D("time"), `${fmtTime(a.at)} (${ago(a.at)})`],
    [D("timeUtc"), fmtUtc(a.at)],
    [D("source"), isRule ? T("alerts.sourceRule") : T("alerts.sourceSystem")],
    [D("contract"), a.contractName],
    isRule ? [D("contractId"), valueWithCopy(shortAddr(a.contractId), a.contractId, a.links.contract)] : null,
    isRule ? [D("rule"), a.ruleId] : null,
    isRule ? [D("ruleType"), T(`ruleTypes.${a.ruleType}`)] : null,
    a.ledger !== null ? [D("ledger"), fmtNumber(a.ledger)] : null,
    a.txHash ? [D("tx"), valueWithCopy(shortAddr(a.txHash), a.txHash, a.links.tx)] : null,
    [D("eventId"), valueWithCopy(a.eventId, a.eventId)],
  ]);
  const deliveries = a.deliveries.length
    ? h(
        "table",
        { class: "table table-compact" },
        h("thead", {}, h("tr", {}, h("th", {}, D("channel")), h("th", {}, D("status")), h("th", { class: "num" }, D("attempts")), h("th", {}, D("error")))),
        h(
          "tbody",
          {},
          a.deliveries.map((d) =>
            h(
              "tr",
              {},
              h("td", {}, d.channel),
              h("td", {}, h("span", { class: `dlv dlv-${d.status}` }, T(`delivery.${d.status}`))),
              h("td", { class: "num" }, d.attempts),
              h("td", { class: "small" }, d.lastError || "–"),
            ),
          ),
        ),
      )
    : h("p", { class: "muted" }, T("alerts.noDeliveriesLong"));
  const links = [a.links.tx ? extLink(a.links.tx, D("openTx"), "btn") : null, a.links.contract ? extLink(a.links.contract, D("openContract"), "btn") : null].filter(Boolean);

  openDialog({
    title: a.title,
    wide: true,
    onClose: () => returnFocus && document.contains(returnFocus) && returnFocus.focus(),
    body: [
      h("div", { class: "detail-sev" }, sevBadge(a.severity), h("span", { class: "muted" }, a.detail)),
      h("section", { class: "detail-section" }, h("h3", {}, D("fields")), fields),
      h("section", { class: "detail-section" }, h("h3", {}, D("summary")), summary),
      h("section", { class: "detail-section" }, h("h3", {}, D("deliveries")), deliveries),
      links.length ? h("section", { class: "detail-section" }, h("h3", {}, D("links")), h("div", { class: "link-row" }, links)) : null,
    ],
  });
}

/* ===================== Contracts and rules ===================== */

async function contractsView(main) {
  const limit = state.meta?.limits?.contracts ?? 10;
  const addBtn = h("button", { type: "button", class: "btn btn-primary", onclick: () => contractDialog() }, T("contracts.add"));
  main.append(pageHead(T("contracts.title"), T("contracts.lead"), addBtn));
  const list = h("div", { class: "stack" });
  main.append(list);

  const load = async () => {
    try {
      const r = await api("/api/contracts");
      state.contracts = r.items;
      addBtn.disabled = r.items.length >= limit;
      addBtn.title = addBtn.disabled ? T("contracts.limit", limit) : "";
      list.replaceChildren(
        ...(r.items.length
          ? r.items.map(contractPanel)
          : [
              h(
                "div",
                { class: "panel panel-pad empty-state" },
                h("h2", {}, T("contracts.emptyTitle")),
                h("p", { class: "muted" }, T("contracts.emptyDesc")),
                h("button", { type: "button", class: "btn btn-primary", onclick: () => contractDialog() }, T("contracts.add")),
              ),
            ]),
      );
    } catch (e) {
      if (e.status !== 401) list.replaceChildren(errorPanel(e, load));
    }
  };
  contractsView.reload = load;
  await load();
  startRefresh(load, 30_000);
  if (new URLSearchParams(location.search).get("new") === "1") {
    history.replaceState(null, "", "/contracts");
    if (!addBtn.disabled) contractDialog();
  }
}

function ruleSummary(r) {
  const p = r.params;
  switch (r.type) {
    case "large_transfer": {
      const amount = `≥ ${p.minAmount}${p.symbol ? ` ${p.symbol}` : ""}`;
      const parts = [T("rules.summaryTransfer", amount, p.eventNames.join(", "))];
      if (p.from && p.from.length) parts.push(T("rules.summaryFrom", p.from.length));
      if (p.to && p.to.length) parts.push(T("rules.summaryTo", p.to.length));
      return parts.join(" · ");
    }
    case "admin_change":
    case "event_watch":
      return T("rules.summaryEvents", p.eventNames.join(", "));
    case "volume_spike":
      return T("rules.summaryVolume", p.maxEvents, p.windowSeconds, p.eventNames && p.eventNames.length ? p.eventNames.join(", ") : T("rules.anyEvent"));
    default:
      return "";
  }
}

function toggleSwitch({ checked, label, onChange }) {
  const text = h("span", {}, checked ? T("common.on") : T("common.off"));
  return h(
    "label",
    { class: "switch" },
    h("input", {
      type: "checkbox",
      checked: checked || null,
      "aria-label": label,
      onchange: async (e) => {
        const box = e.currentTarget;
        box.disabled = true;
        try {
          await onChange(box.checked);
          text.textContent = box.checked ? T("common.on") : T("common.off");
        } catch (err) {
          box.checked = !box.checked;
          toast(err.message, true);
        } finally {
          box.disabled = false;
        }
      },
    }),
    h("span", { class: "switch-track", "aria-hidden": "true" }),
    text,
  );
}

function contractPanel(c) {
  const maxRules = state.meta?.limits?.rulesPerContract ?? 20;
  const reload = () => contractsView.reload();

  const rows = c.rules.length
    ? c.rules.map((r) =>
        h(
          "tr",
          { class: r.enabled ? null : "row-muted" },
          h("td", {}, h("div", { class: "alert-title" }, r.name), h("div", { class: "small muted" }, T(`ruleTypes.${r.type}`))),
          h("td", {}, ruleSummary(r), r.cooldownSeconds > 0 ? h("div", { class: "small muted" }, T("rules.cooldownSummary", r.cooldownSeconds)) : null),
          h("td", {}, sevBadge(r.severity)),
          h(
            "td",
            {},
            toggleSwitch({
              checked: r.enabled,
              label: T("rules.enabledFor", r.name),
              onChange: async (on) => {
                await api(`/api/rules/${r.id}`, { method: "PATCH", body: { enabled: on } });
                toast(on ? T("rules.enabledToast", r.name) : T("rules.disabledToast", r.name));
                reload();
              },
            }),
          ),
          h(
            "td",
            { class: "col-actions" },
            h("button", { type: "button", class: "btn btn-sm", onclick: () => ruleDialog(c, r) }, T("common.edit")),
            h(
              "button",
              {
                type: "button",
                class: "btn btn-sm btn-danger-ghost",
                onclick: async () => {
                  if (!(await confirmDialog({ title: T("rules.deleteTitle"), message: T("rules.deleteMessage", r.name), confirmLabel: T("common.delete") }))) return;
                  try {
                    await api(`/api/rules/${r.id}`, { method: "DELETE" });
                    toast(T("rules.deleted", r.name));
                    reload();
                  } catch (err) {
                    toast(err.message, true);
                  }
                },
              },
              T("common.delete"),
            ),
          ),
        ),
      )
    : [emptyRow(5, T("rules.none"))];

  const full = c.rules.length >= maxRules;
  const addRule = h(
    "button",
    { type: "button", class: "btn btn-sm", disabled: full || null, title: full ? T("rules.limit", maxRules) : null, onclick: () => ruleDialog(c) },
    T("rules.add"),
  );

  return h(
    "section",
    { class: "panel", "aria-label": c.name },
    h(
      "div",
      { class: "panel-head panel-head-wrap" },
      h(
        "div",
        { class: "contract-head" },
        h("h2", {}, c.name),
        h("div", { class: "value-row" }, extLink(c.url, c.address, "addr mono"), copyButton(c.address)),
        h("div", { class: "small muted" }, T("contracts.stats", fmtNumber(c.events), c.lastEventAt ? ago(c.lastEventAt) : T("contracts.noEvents"))),
      ),
      h(
        "div",
        { class: "panel-actions" },
        link(`/alerts?contract=${encodeURIComponent(c.address)}`, T("contracts.viewAlerts"), "btn btn-sm"),
        h("button", { type: "button", class: "btn btn-sm", onclick: () => renameDialog(c) }, T("contracts.rename")),
        h(
          "button",
          {
            type: "button",
            class: "btn btn-sm btn-danger-ghost",
            onclick: async () => {
              if (!(await confirmDialog({ title: T("contracts.deleteTitle"), message: T("contracts.deleteMessage", c.name), confirmLabel: T("contracts.deleteConfirm") }))) return;
              try {
                await api(`/api/contracts/${c.id}`, { method: "DELETE" });
                toast(T("contracts.deleted", c.name));
                reload();
              } catch (err) {
                toast(err.message, true);
              }
            },
          },
          T("common.delete"),
        ),
      ),
    ),
    h(
      "div",
      { class: "table-wrap" },
      h(
        "table",
        { class: "table" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            h("th", {}, T("rules.name")),
            h("th", {}, T("rules.condition")),
            h("th", { class: "col-sev" }, T("rules.severity")),
            h("th", {}, T("rules.status")),
            h("th", { class: "col-actions" }, h("span", { class: "visually-hidden" }, T("common.actions"))),
          ),
        ),
        h("tbody", {}, rows),
      ),
    ),
    h("div", { class: "panel-foot" }, addRule, h("span", { class: "muted small" }, T("rules.count", c.rules.length, maxRules))),
  );
}

function contractDialog() {
  const form = h("form", { class: "form", novalidate: true });
  const tokenFields = h(
    "div",
    { class: "form-group" },
    h(
      "div",
      { class: "form-row" },
      field({ label: T("contracts.threshold"), name: "minAmount", required: true, value: "10000", attrs: { inputmode: "decimal" }, hint: T("contracts.thresholdHint") }),
      field({ label: T("rules.decimals"), name: "decimals", type: "number", value: "7", required: true, attrs: { min: 0, max: 18 } }),
      field({ label: T("rules.symbol"), name: "symbol", placeholder: "USDC", attrs: { maxlength: 12 } }),
    ),
  );
  const templates = h(
    "fieldset",
    { class: "form-field radio-group" },
    h("legend", {}, T("contracts.starterRules")),
    [
      ["token", T("contracts.templateToken"), T("contracts.templateTokenDesc")],
      ["admin", T("contracts.templateAdmin"), T("contracts.templateAdminDesc")],
      ["none", T("contracts.templateNone"), T("contracts.templateNoneDesc")],
    ].map(([v, label, desc], i) =>
      h(
        "label",
        { class: "radio" },
        h("input", { type: "radio", name: "template", value: v, checked: i === 0 || null }),
        h("span", {}, h("strong", {}, label), h("span", { class: "muted small block" }, desc)),
      ),
    ),
  );
  form.append(
    field({
      label: T("contracts.address"),
      name: "address",
      required: true,
      placeholder: "C…",
      attrs: { maxlength: 56, spellcheck: "false", autocapitalize: "characters", class: "mono" },
      hint: T("contracts.addressHint"),
    }),
    field({ label: T("contracts.name"), name: "name", placeholder: T("contracts.namePlaceholder"), attrs: { maxlength: 80 } }),
    templates,
    tokenFields,
  );
  const syncTemplate = () => {
    const isToken = form.elements.template.value === "token";
    tokenFields.hidden = !isToken;
    for (const el of tokenFields.querySelectorAll("input")) el.disabled = !isToken;
  };
  templates.addEventListener("change", syncTemplate);
  syncTemplate();
  const { close } = openDialog({ title: T("contracts.addTitle"), body: form, wide: true });
  form.append(formActions(T("contracts.add"), close));
  bindSubmit(form, async (v) => {
    const body = { address: v.address.trim(), name: v.name, template: v.template === "admin" ? "default" : v.template };
    if (v.template === "token") body.token = { minAmount: v.minAmount, decimals: v.decimals, symbol: v.symbol };
    let r;
    try {
      r = await api("/api/contracts", { method: "POST", body });
    } catch (err) {
      if (err.field === "token.minAmount") err.field = "minAmount";
      else if (err.field === "token.decimals") err.field = "decimals";
      else if (err.field === "token.symbol") err.field = "symbol";
      throw err;
    }
    close();
    toast(T("contracts.added", r.item.name));
    contractsView.reload();
  });
}

function renameDialog(c) {
  const form = h("form", { class: "form", novalidate: true }, field({ label: T("contracts.name"), name: "name", value: c.name, required: true, attrs: { maxlength: 80 } }));
  const { close } = openDialog({ title: T("contracts.renameTitle"), body: form });
  form.append(formActions(T("common.save"), close));
  bindSubmit(form, async (v) => {
    await api(`/api/contracts/${c.id}`, { method: "PATCH", body: { name: v.name } });
    close();
    toast(T("common.saved"));
    contractsView.reload();
  });
}

const DEFAULT_ADMIN_EVENTS = "set_admin, admin_changed, set_owner, transfer_ownership, ownership_transferred, upgrade, upgraded";

function ruleDialog(contract, rule) {
  const editing = Boolean(rule);
  const p = rule?.params || {};
  const type = rule?.type || "large_transfer";
  const form = h("form", { class: "form", novalidate: true });
  const typeOptions = ["large_transfer", "admin_change", "event_watch", "volume_spike"].map((x) => [x, T(`ruleTypes.${x}`)]);
  const sevOptions = ["critical", "warning", "info"].map((x) => [x, T(`severity.${x}`)]);
  const list = (v) => (Array.isArray(v) ? v.join(", ") : "");
  const lines = (v) => (Array.isArray(v) ? v.join("\n") : "");
  const own = (t) => type === t;

  const groups = {
    large_transfer: h(
      "div",
      { class: "form-group" },
      h(
        "div",
        { class: "form-row" },
        field({ label: T("rules.minAmount"), name: "minAmount", required: true, value: own("large_transfer") ? p.minAmount : "10000", attrs: { inputmode: "decimal" } }),
        field({ label: T("rules.decimals"), name: "decimals", type: "number", required: true, value: own("large_transfer") ? p.decimals : 7, attrs: { min: 0, max: 18 } }),
        field({ label: T("rules.symbol"), name: "symbol", value: own("large_transfer") ? p.symbol || "" : "", attrs: { maxlength: 12 } }),
      ),
      field({ label: T("rules.eventNames"), name: "transferEvents", value: own("large_transfer") ? list(p.eventNames) : "transfer, burn, clawback", hint: T("rules.eventNamesHint") }),
      field({ label: T("rules.from"), name: "from", type: "textarea", value: own("large_transfer") ? lines(p.from) : "", hint: T("rules.fromHint") }),
      field({ label: T("rules.to"), name: "to", type: "textarea", value: own("large_transfer") ? lines(p.to) : "", hint: T("rules.toHint") }),
    ),
    admin_change: h(
      "div",
      { class: "form-group" },
      field({ label: T("rules.eventNames"), name: "adminEvents", value: own("admin_change") ? list(p.eventNames) : DEFAULT_ADMIN_EVENTS, hint: T("rules.adminEventsHint") }),
    ),
    event_watch: h(
      "div",
      { class: "form-group" },
      field({ label: T("rules.eventNames"), name: "watchEvents", required: true, value: own("event_watch") ? list(p.eventNames) : "", placeholder: "withdraw, liquidate", hint: T("rules.watchEventsHint") }),
    ),
    volume_spike: h(
      "div",
      { class: "form-group" },
      h(
        "div",
        { class: "form-row" },
        field({ label: T("rules.maxEvents"), name: "maxEvents", type: "number", required: true, value: own("volume_spike") ? p.maxEvents : 100, attrs: { min: 1, max: 100000 } }),
        field({ label: T("rules.windowSeconds"), name: "windowSeconds", type: "number", required: true, value: own("volume_spike") ? p.windowSeconds : 60, attrs: { min: 10, max: 86400 } }),
      ),
      field({ label: T("rules.eventNames"), name: "volumeEvents", value: own("volume_spike") ? list(p.eventNames) : "", hint: T("rules.volumeEventsHint") }),
    ),
  };

  const typeField = field({ label: T("rules.type"), name: "type", options: typeOptions, value: type, required: true });
  const typeDesc = h("p", { class: "hint type-desc" });
  form.append(
    h(
      "div",
      { class: "form-row" },
      field({
        label: T("rules.name"),
        name: "name",
        required: true,
        value: rule?.name ?? "",
        placeholder: "large-withdrawal",
        attrs: { maxlength: 60, spellcheck: "false" },
        hint: T("rules.nameHint"),
      }),
      typeField,
    ),
    typeDesc,
    ...Object.values(groups),
    h(
      "div",
      { class: "form-row" },
      field({ label: T("rules.severity"), name: "severity", options: sevOptions, value: rule?.severity ?? "critical", required: true }),
      field({
        label: T("rules.cooldown"),
        name: "cooldownSeconds",
        type: "number",
        value: rule?.cooldownSeconds ?? 0,
        required: true,
        attrs: { min: 0, max: 86400 },
        hint: T("rules.cooldownHint"),
      }),
    ),
    checkbox({ label: T("rules.enabled"), name: "enabled", checked: rule ? rule.enabled : true }),
  );
  const typeSelect = typeField.querySelector("select");
  const sync = () => {
    for (const [k, g] of Object.entries(groups)) {
      g.hidden = k !== typeSelect.value;
      for (const el of g.querySelectorAll("input, textarea")) el.disabled = g.hidden;
    }
    typeDesc.textContent = T(`ruleTypeDesc.${typeSelect.value}`);
  };
  typeSelect.addEventListener("change", sync);
  sync();
  if (editing) {
    typeSelect.disabled = true;
    typeField.querySelector(".hint")?.remove();
    typeField.append(h("div", { class: "hint" }, T("rules.typeLocked")));
  }

  const { close } = openDialog({ title: editing ? T("rules.editTitle", contract.name) : T("rules.addTitle", contract.name), body: form, wide: true });
  form.append(formActions(editing ? T("common.save") : T("rules.add"), close));
  bindSubmit(form, async (v) => {
    const t = editing ? rule.type : v.type;
    const params = {
      large_transfer: () => ({ minAmount: v.minAmount, decimals: v.decimals, symbol: v.symbol, eventNames: v.transferEvents, from: v.from, to: v.to }),
      admin_change: () => ({ eventNames: v.adminEvents }),
      event_watch: () => ({ eventNames: v.watchEvents }),
      volume_spike: () => ({ maxEvents: v.maxEvents, windowSeconds: v.windowSeconds, eventNames: v.volumeEvents }),
    }[t]();
    const body = { name: v.name, type: t, severity: v.severity, cooldownSeconds: v.cooldownSeconds, enabled: v.enabled, params };
    const eventsField = { large_transfer: "transferEvents", admin_change: "adminEvents", event_watch: "watchEvents", volume_spike: "volumeEvents" }[t];
    try {
      if (editing) await api(`/api/rules/${rule.id}`, { method: "PATCH", body });
      else await api(`/api/contracts/${contract.id}/rules`, { method: "POST", body });
    } catch (err) {
      if (err.field === "eventNames" || err.field === "params.eventNames") err.field = eventsField;
      else if (err.field && err.field.startsWith("params.")) err.field = err.field.slice(7);
      throw err;
    }
    close();
    toast(editing ? T("common.saved") : T("rules.added", v.name));
    contractsView.reload();
  });
}

/* ===================== Notification channels ===================== */

async function channelsView(main) {
  const limit = state.meta?.limits?.channels ?? 10;
  const tgEnabled = Boolean(state.meta?.telegram?.enabled);
  const addBtn = h("button", { type: "button", class: tgEnabled ? "btn" : "btn btn-primary", onclick: () => channelDialog() }, T("channels.add"));
  const tgBtn = tgEnabled ? h("button", { type: "button", class: "btn btn-primary", onclick: () => telegramDialog() }, T("channels.connectTelegram")) : null;
  const retryAll = h("button", { type: "button", class: "btn" }, T("channels.retryAll"));
  main.append(pageHead(T("channels.title"), T("channels.lead"), retryAll, addBtn, tgBtn));
  const panel = h("section", { class: "panel" });
  main.append(panel);
  if (!tgEnabled) main.append(h("p", { class: "muted small note" }, T("channels.telegramUnavailable")));

  const load = async () => {
    try {
      const r = await api("/api/channels");
      state.channels = r.items;
      const full = r.items.length >= limit;
      addBtn.disabled = full;
      if (tgBtn) tgBtn.disabled = full;
      addBtn.title = full ? T("channels.limit", limit) : "";
      const failed = r.items.reduce((n, c) => n + c.failed, 0);
      retryAll.disabled = failed === 0;
      retryAll.title = failed === 0 ? T("channels.nothingToRetry") : "";
      panel.replaceChildren(
        r.items.length
          ? h(
              "div",
              { class: "table-wrap" },
              h(
                "table",
                { class: "table" },
                h(
                  "thead",
                  {},
                  h(
                    "tr",
                    {},
                    h("th", {}, T("channels.channel")),
                    h("th", {}, T("channels.minSeverity")),
                    h("th", {}, T("channels.status")),
                    h("th", { class: "num" }, T("channels.sent")),
                    h("th", { class: "num" }, T("channels.pending")),
                    h("th", { class: "num" }, T("channels.failed")),
                    h("th", {}, T("channels.lastError")),
                    h("th", { class: "col-actions" }, h("span", { class: "visually-hidden" }, T("common.actions"))),
                  ),
                ),
                h("tbody", {}, r.items.map((c) => channelRow(c, load))),
              ),
            )
          : h(
              "div",
              { class: "panel-pad empty-state" },
              h("h2", {}, T("channels.emptyTitle")),
              h("p", { class: "muted" }, T("channels.emptyDesc")),
              h(
                "div",
                { class: "link-row center" },
                tgEnabled ? h("button", { type: "button", class: "btn btn-primary", onclick: () => telegramDialog() }, T("channels.connectTelegram")) : null,
                h("button", { type: "button", class: tgEnabled ? "btn" : "btn btn-primary", onclick: () => channelDialog() }, T("channels.add")),
              ),
            ),
      );
    } catch (e) {
      if (e.status !== 401) panel.replaceChildren(errorPanel(e, load));
    }
  };
  retryAll.addEventListener("click", () => retryDeliveries(undefined, retryAll, load));
  channelsView.reload = load;
  await load();
  startRefresh(load);
  if (new URLSearchParams(location.search).get("new") === "1") {
    history.replaceState(null, "", "/channels");
    if (!addBtn.disabled) (tgEnabled ? telegramDialog : channelDialog)();
  }
}

async function retryDeliveries(channelId, button, reload) {
  button.disabled = true;
  try {
    const r = await api("/api/deliveries/retry", { method: "POST", body: channelId ? { channelId } : {} });
    toast(T("channels.retried", r.requeued));
  } catch (e) {
    toast(e.message, true);
  } finally {
    await reload();
  }
}

function channelTarget(c) {
  const cfg = c.config;
  if (c.type === "telegram") return `${cfg.chatTitle || cfg.chatId}${cfg.threadId ? ` · ${T("channels.thread")} ${cfg.threadId}` : ""}`;
  if (c.type === "webhook") return `${cfg.target}${cfg.hasSecret ? ` · ${T("channels.signed")}` : ""}`;
  return cfg.target || "";
}

function channelRow(c, reload) {
  const testBtn = h(
    "button",
    {
      type: "button",
      class: "btn btn-sm",
      disabled: !c.enabled || null,
      title: c.enabled ? null : T("channels.enableFirst"),
      onclick: async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          await api(`/api/channels/${c.id}/test`, { method: "POST" });
          toast(T("channels.testSent", c.name));
        } catch (err) {
          toast(T("channels.testFailed", err.message), true);
        } finally {
          btn.disabled = false;
        }
      },
    },
    T("channels.test"),
  );
  return h(
    "tr",
    { class: c.enabled ? null : "row-muted" },
    h(
      "td",
      {},
      h("div", { class: "alert-title" }, c.name),
      h("div", { class: "small muted" }, `${T(`channelTypes.${c.type}`)} · ${channelTarget(c)}`),
      c.lastSentAt ? h("div", { class: "small muted" }, T("channels.lastSent", ago(c.lastSentAt))) : null,
    ),
    h("td", {}, T(`minSeverity.${c.minSeverity}`)),
    h(
      "td",
      {},
      toggleSwitch({
        checked: c.enabled,
        label: T("channels.enabledFor", c.name),
        onChange: async (on) => {
          await api(`/api/channels/${c.id}`, { method: "PATCH", body: { enabled: on } });
          toast(on ? T("channels.enabledToast", c.name) : T("channels.disabledToast", c.name));
          reload();
        },
      }),
    ),
    h("td", { class: "num" }, fmtNumber(c.sent)),
    h("td", { class: "num" }, fmtNumber(c.pending)),
    h("td", { class: `num ${c.failed > 0 ? "text-bad" : ""}` }, fmtNumber(c.failed)),
    h("td", { class: c.lastError ? "small text-bad wrap" : "muted" }, c.lastError || "–"),
    h(
      "td",
      { class: "col-actions" },
      testBtn,
      c.failed > 0 ? h("button", { type: "button", class: "btn btn-sm", onclick: (e) => retryDeliveries(c.id, e.currentTarget, reload) }, T("channels.retry")) : null,
      h("button", { type: "button", class: "btn btn-sm", onclick: () => channelDialog(c) }, T("common.edit")),
      h(
        "button",
        {
          type: "button",
          class: "btn btn-sm btn-danger-ghost",
          onclick: async () => {
            if (!(await confirmDialog({ title: T("channels.deleteTitle"), message: T("channels.deleteMessage", c.name), confirmLabel: T("common.delete") }))) return;
            try {
              await api(`/api/channels/${c.id}`, { method: "DELETE" });
              toast(T("channels.deleted", c.name));
              reload();
            } catch (err) {
              toast(err.message, true);
            }
          },
        },
        T("common.delete"),
      ),
    ),
  );
}

function channelDialog(channel) {
  const editing = Boolean(channel);
  const tgEnabled = Boolean(state.meta?.telegram?.enabled);
  const cfg = channel?.config || {};
  const emailEnabled = Boolean(state.meta?.emailAlerts);
  const types = [
    ...(emailEnabled || channel?.type === "email" ? ["email"] : []),
    "discord",
    "slack",
    "webhook",
    ...(tgEnabled || channel?.type === "telegram" ? ["telegram"] : []),
  ];
  const form = h("form", { class: "form", novalidate: true });
  const keepHint = editing ? T("channels.keepUrl") : null;

  const groups = {
    email: h("div", { class: "form-group" }, h("p", { class: "banner banner-info" }, T("channels.emailInfo", channel?.config?.target || state.user.email))),
    discord: h(
      "div",
      { class: "form-group" },
      field({
        label: T("channels.discordUrl"),
        name: "discordUrl",
        type: "url",
        required: !editing,
        placeholder: editing ? cfg.target : "https://discord.com/api/webhooks/…",
        hint: keepHint || T("channels.discordHint"),
      }),
      field({ label: T("channels.mention"), name: "criticalMention", value: cfg.criticalMention || "", placeholder: "@here", hint: T("channels.mentionHint") }),
    ),
    slack: h(
      "div",
      { class: "form-group" },
      field({
        label: T("channels.slackUrl"),
        name: "slackUrl",
        type: "url",
        required: !editing,
        placeholder: editing ? cfg.target : "https://hooks.slack.com/services/…",
        hint: keepHint || T("channels.slackHint"),
      }),
    ),
    webhook: h(
      "div",
      { class: "form-group" },
      field({
        label: T("channels.webhookUrl"),
        name: "webhookUrl",
        type: "url",
        required: !editing,
        placeholder: editing ? cfg.target : "https://example.com/hooks/nobetci",
        hint: keepHint || T("channels.webhookHint"),
      }),
      field({
        label: T("channels.secret"),
        name: "secret",
        type: "password",
        autocomplete: "new-password",
        placeholder: editing && cfg.hasSecret ? "••••••••" : "",
        hint: editing && cfg.hasSecret ? T("channels.secretKeepHint") : T("channels.secretHint"),
      }),
      editing && cfg.hasSecret ? checkbox({ label: T("channels.clearSecret"), name: "clearSecret", checked: false }) : null,
    ),
    telegram: h(
      "div",
      { class: "form-group" },
      field({
        label: T("channels.chatId"),
        name: "chatId",
        value: cfg.chatId || "",
        required: true,
        placeholder: "-1001234567890",
        hint: T("channels.chatIdHint", state.meta?.telegram?.username || ""),
      }),
      field({ label: T("channels.threadId"), name: "threadId", value: cfg.threadId || "", hint: T("channels.threadIdHint") }),
    ),
  };

  const typeField = field({
    label: T("channels.type"),
    name: "type",
    options: types.map((x) => [x, T(`channelTypes.${x}`)]),
    value: channel?.type || types[0],
    required: true,
  });
  form.append(
    h(
      "div",
      { class: "form-row" },
      typeField,
      field({ label: T("channels.name"), name: "name", value: channel?.name || "", placeholder: T("channels.namePlaceholder"), attrs: { maxlength: 60 } }),
    ),
    ...Object.values(groups),
    field({
      label: T("channels.minSeverity"),
      name: "minSeverity",
      options: ["info", "warning", "critical"].map((x) => [x, T(`minSeverity.${x}`)]),
      value: channel?.minSeverity || "info",
      required: true,
      hint: T("channels.minSeverityHint"),
    }),
    checkbox({ label: T("channels.enabled"), name: "enabled", checked: channel ? channel.enabled : true }),
  );
  const typeSelect = typeField.querySelector("select");
  const sync = () => {
    for (const [k, g] of Object.entries(groups)) {
      g.hidden = k !== typeSelect.value;
      for (const el of g.querySelectorAll("input, textarea")) el.disabled = g.hidden;
    }
  };
  typeSelect.addEventListener("change", sync);
  sync();
  if (editing) typeSelect.disabled = true;

  const { close } = openDialog({ title: editing ? T("channels.editTitle", channel.name) : T("channels.addTitle"), body: form, wide: true });
  form.append(formActions(editing ? T("common.save") : T("channels.add"), close));
  bindSubmit(form, async (v) => {
    const type = editing ? channel.type : v.type;
    const config = {
      discord: { webhookUrl: v.discordUrl, criticalMention: v.criticalMention },
      slack: { webhookUrl: v.slackUrl },
      webhook: { url: v.webhookUrl, secret: v.secret },
      telegram: { chatId: v.chatId, threadId: v.threadId },
      email: {},
    }[type];
    const body = { type, name: v.name, minSeverity: v.minSeverity, enabled: v.enabled, config, clearSecret: v.clearSecret === true };
    const fieldMap = { webhookUrl: { discord: "discordUrl", slack: "slackUrl" }[type], url: "webhookUrl" };
    let r;
    try {
      r = editing ? await api(`/api/channels/${channel.id}`, { method: "PATCH", body }) : await api("/api/channels", { method: "POST", body });
    } catch (err) {
      const f = err.field && err.field.startsWith("config.") ? err.field.slice(7) : err.field;
      err.field = (f && fieldMap[f]) || f;
      throw err;
    }
    close();
    toast(editing ? T("common.saved") : T("channels.added", r.item.name));
    channelsView.reload();
  });
}

async function telegramDialog() {
  let tg;
  try {
    tg = await api("/api/telegram/link", { method: "POST" });
  } catch (e) {
    return toast(e.message, true);
  }
  const before = new Map(state.channels.filter((c) => c.type === "telegram").map((c) => [c.id, c.config.chatId]));
  const status = h("p", { class: "status-line", role: "status", "aria-live": "polite" }, h("span", { class: "spinner", "aria-hidden": "true" }), T("telegram.waiting"));
  let poll = null;
  const { close } = openDialog({
    title: T("telegram.title"),
    onClose: () => {
      clearInterval(poll);
      channelsView.reload?.();
    },
    body: [
      h("p", {}, T("telegram.lead")),
      h("ol", { class: "plain-steps" }, h("li", {}, T("telegram.step1")), h("li", {}, T("telegram.step2")), h("li", {}, T("telegram.step3"))),
      h("div", { class: "link-row" }, extLink(tg.urls.chat, T("telegram.openChat"), "btn btn-primary"), extLink(tg.urls.group, T("telegram.addGroup"), "btn")),
      h("p", { class: "small muted" }, T("telegram.expires", fmtClock(tg.expiresAt))),
      status,
    ],
  });
  const expiresAt = Date.parse(tg.expiresAt);
  poll = setInterval(async () => {
    if (Date.now() > expiresAt) {
      clearInterval(poll);
      status.replaceChildren(T("telegram.expired"));
      return;
    }
    try {
      const r = await api("/api/channels");
      const added = r.items.find((c) => c.type === "telegram" && before.get(c.id) !== c.config.chatId);
      if (added) {
        clearInterval(poll);
        state.channels = r.items;
        close();
        toast(T("telegram.connected", added.name));
      }
    } catch {
      /* Try again on the next tick. */
    }
  }, 3000);
}

/* ===================== Settings ===================== */

async function settingsView(main) {
  main.append(pageHead(T("settings.title"), T("settings.lead")));
  const u = state.user;

  const profile = h(
    "form",
    { class: "form", novalidate: true },
    field({ label: T("auth.name"), name: "name", value: u.name, required: true, autocomplete: "name", attrs: { maxlength: 80 } }),
    field({ label: T("auth.email"), name: "email", value: u.email, required: true, attrs: { readonly: true }, hint: T("settings.emailHint") }),
    field({ label: T("settings.language"), name: "locale", options: [["en", "English"], ["tr", "Türkçe"]], value: u.locale, required: true, hint: T("settings.languageHint") }),
    h("div", { class: "form-actions" }, h("div", { class: "form-error", role: "alert", hidden: true }), h("button", { type: "submit", class: "btn btn-primary" }, T("common.save"))),
  );
  bindSubmit(profile, async (v) => {
    const r = await api("/api/me", { method: "PATCH", body: { name: v.name, locale: v.locale } });
    state.user = r.user;
    setLocale(r.user.locale);
    await render();
    toast(T("common.saved"));
  });

  const minPw = state.meta?.limits?.passwordMin ?? 10;
  const password = h(
    "form",
    { class: "form", novalidate: true },
    h("input", { type: "email", name: "username", value: u.email, autocomplete: "username", class: "visually-hidden", tabindex: "-1", "aria-hidden": "true", readonly: true }),
    field({ label: T("settings.currentPassword"), name: "currentPassword", type: "password", required: true, autocomplete: "current-password" }),
    field({ label: T("settings.newPassword"), name: "newPassword", type: "password", required: true, autocomplete: "new-password", hint: T("auth.passwordHint", minPw), attrs: { minlength: minPw } }),
    field({ label: T("settings.confirmPassword"), name: "confirmPassword", type: "password", required: true, autocomplete: "new-password" }),
    h("div", { class: "form-actions" }, h("div", { class: "form-error", role: "alert", hidden: true }), h("button", { type: "submit", class: "btn btn-primary" }, T("settings.changePassword"))),
  );
  bindSubmit(password, async (v) => {
    if (v.newPassword !== v.confirmPassword) throw new ApiError(T("settings.passwordMismatch"), 400, "confirmPassword");
    const r = await api("/api/me/password", { method: "POST", body: { currentPassword: v.currentPassword, newPassword: v.newPassword } });
    password.reset();
    toast(r.otherSessionsClosed > 0 ? T("settings.passwordChangedSessions", r.otherSessionsClosed) : T("settings.passwordChanged"));
  });

  const del = h(
    "form",
    { class: "form", novalidate: true },
    h("p", { class: "muted" }, T("settings.deleteDesc")),
    h("input", { type: "email", name: "username", value: u.email, autocomplete: "username", class: "visually-hidden", tabindex: "-1", "aria-hidden": "true", readonly: true }),
    field({ label: T("settings.confirmWithPassword"), name: "password", type: "password", required: true, autocomplete: "current-password" }),
    h("div", { class: "form-actions" }, h("div", { class: "form-error", role: "alert", hidden: true }), h("button", { type: "submit", class: "btn btn-danger" }, T("settings.deleteAccount"))),
  );
  bindSubmit(del, async (v) => {
    if (!v.password) throw new ApiError(T("settings.passwordRequired"), 400, "password");
    if (!(await confirmDialog({ title: T("settings.deleteTitle"), message: T("settings.deleteConfirm"), confirmLabel: T("settings.deleteAccount") }))) return;
    await api("/api/me/delete", { method: "POST", body: { password: v.password } });
    state.user = null;
    navigate("/login", { replace: true });
    toast(T("settings.deleted"));
  });

  main.append(
    h(
      "div",
      { class: "settings-grid" },
      h("section", { class: "panel" }, h("div", { class: "panel-head" }, h("h2", {}, T("settings.profile"))), h("div", { class: "panel-pad" }, profile)),
      h("section", { class: "panel" }, h("div", { class: "panel-head" }, h("h2", {}, T("settings.password"))), h("div", { class: "panel-pad" }, password)),
      h(
        "section",
        { class: "panel" },
        h("div", { class: "panel-head" }, h("h2", {}, T("settings.about"))),
        h(
          "div",
          { class: "panel-pad" },
          kv([
            [T("settings.version"), state.meta?.version || "–"],
            [T("service.network"), T(`network.${state.meta?.network || "testnet"}`)],
            [T("settings.memberSince"), fmtTime(u.createdAt)],
            [T("settings.limits"), T("settings.limitsValue", state.meta?.limits?.contracts ?? 10, state.meta?.limits?.rulesPerContract ?? 20, state.meta?.limits?.channels ?? 10)],
          ]),
        ),
      ),
      h("section", { class: "panel panel-danger" }, h("div", { class: "panel-head" }, h("h2", {}, T("settings.dangerZone"))), h("div", { class: "panel-pad" }, del)),
    ),
  );
}

/* ===================== Boot ===================== */

async function boot() {
  setLocale(locale, { persist: false });
  try {
    state.meta = await api("/api/meta");
  } catch {
    state.meta = null;
  }
  try {
    const r = await api("/api/me");
    state.user = r.user;
    setLocale(r.user.locale);
  } catch {
    state.user = null;
  }
  await render();
  setInterval(() => {
    if (state.user && document.visibilityState === "visible" && state.route !== "/overview") refreshServiceStatus();
  }, 30_000);
  if (state.user && state.route !== "/overview") refreshServiceStatus();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
else boot();
