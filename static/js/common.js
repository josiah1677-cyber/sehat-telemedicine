// Shared helpers for both the patient site and the staff portal.

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const AVATAR_COLORS = [
  ["#e3f2ee", "#0a6355"],
  ["#fdeee4", "#9a521f"],
  ["#e8eefc", "#33549a"],
  ["#f3e8fb", "#6b3a94"],
  ["#e7f6f2", "#17695a"],
  ["#fdf0e7", "#a4511b"],
  ["#e9f1f6", "#2f5a70"],
  ["#fbeef0", "#9c3548"],
];

export function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function initials(name) {
  const cleaned = String(name || "").replace(/^dr\.?\s+/i, "").trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (!parts.length) return "DR";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function avatarStyle(name) {
  let hash = 0;
  const text = String(name || "x");
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) | 0;
  const pair = AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
  return `background:${pair[0]};color:${pair[1]};border-color:${pair[1]}22`;
}

const moneyCache = new Map();

export function money(amount, currency) {
  const key = `${amount}|${currency}`;
  if (moneyCache.has(key)) return moneyCache.get(key);
  let value;
  try {
    const decimals = Number.isInteger(Number(amount)) ? 0 : 2;
    value = new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
      minimumFractionDigits: decimals,
      maximumFractionDigits: 2,
    }).format(Number(amount));
  } catch (err) {
    value = `${currency} ${amount}`;
  }
  moneyCache.set(key, value);
  return value;
}

export async function api(path, options = {}) {
  const init = {
    method: options.method || "GET",
    credentials: "same-origin",
    headers: {},
  };
  if (options.body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  if (options.signal) init.signal = options.signal;

  let response;
  try {
    response = await fetch(path, init);
  } catch (err) {
    if (err.name === "AbortError") throw err;
    throw new Error("Network problem — check your connection and try again.");
  }

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (err) {
      data = { error: text.slice(0, 300) };
    }
  }
  if (!response.ok) {
    const error = new Error((data && data.error) || `Request failed (${response.status})`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

export function toast(message, kind = "info", ms = 4500) {
  const stack = document.getElementById("toasts");
  if (!stack) return;
  const node = document.createElement("div");
  node.className = `toast ${kind === "error" ? "error" : kind === "ok" ? "ok" : ""}`;
  node.textContent = message;
  stack.appendChild(node);
  window.setTimeout(() => {
    node.style.opacity = "0";
    node.style.transition = "opacity .25s";
    window.setTimeout(() => node.remove(), 260);
  }, ms);
}

export function formatDate(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, {
    day: "numeric", month: "short", hour: "numeric", minute: "2-digit",
  });
}

export function formatDay(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export function clock(seconds) {
  const safe = Math.max(0, Math.floor(seconds || 0));
  const m = Math.floor(safe / 60).toString().padStart(2, "0");
  const s = (safe % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

export function sleep(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export function stored(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (err) {
    return fallback;
  }
}

export function store(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    /* storage may be disabled */
  }
}

export function detectCountry(codes) {
  const tag = navigator.language || "";
  const region = tag.split("-")[1];
  if (region && (!codes || codes.includes(region.toUpperCase()))) return region.toUpperCase();
  return null;
}

export function timezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch (err) {
    return "";
  }
}

/* ------------------------------------------------------------------ modal */

export function openModal(html, onMount) {
  const root = document.getElementById("modalRoot");
  if (!root) return null;
  root.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
  root.hidden = false;
  document.body.style.overflow = "hidden";

  const close = () => closeModal();
  root.querySelectorAll("[data-modal-close]").forEach((btn) => btn.addEventListener("click", close));
  root.addEventListener("click", (event) => {
    if (event.target === root) close();
  });
  const onKey = (event) => {
    if (event.key === "Escape") {
      close();
      document.removeEventListener("keydown", onKey);
    }
  };
  document.addEventListener("keydown", onKey);

  if (onMount) onMount(root.querySelector(".modal"), { close });
  return { root, close };
}

export function closeModal() {
  const root = document.getElementById("modalRoot");
  if (!root) return;
  root.hidden = true;
  root.innerHTML = "";
  document.body.style.overflow = "";
}

export function confirmDialog({ title, message, confirmLabel = "Confirm", danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      closeModal();
      resolve(value);
    };
    openModal(
      `<div class="modal-head"><h3>${escapeHtml(title)}</h3>
        <button class="icon-btn" type="button" data-modal-close aria-label="Close">
          <svg class="icon"><use href="#i-x"/></svg></button></div>
       <div class="modal-body"><p>${escapeHtml(message)}</p></div>
       <div class="modal-foot">
         <button class="btn btn-ghost" type="button" data-cancel>Cancel</button>
         <button class="btn ${danger ? "btn-danger" : "btn-primary"}" type="button" data-confirm>${escapeHtml(confirmLabel)}</button>
       </div>`,
      (modal, helpers) => {
        modal.querySelector("[data-confirm]").addEventListener("click", () => finish(true));
        modal.querySelector("[data-cancel]").addEventListener("click", () => finish(false));
        modal.querySelectorAll("[data-modal-close]").forEach((btn) => btn.addEventListener("click", () => finish(false)));
        const root = document.getElementById("modalRoot");
        root.addEventListener("click", (event) => {
          if (event.target === root) finish(false);
        });
        void helpers;
      },
    );
  });
}
