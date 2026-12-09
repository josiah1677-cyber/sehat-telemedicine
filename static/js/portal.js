import {
  $, $$, api, avatarStyle, clock, escapeHtml, formatDate, formatDay,
  initials, money, openModal, closeModal, confirmDialog, toast,
} from "./common.js";
import { CallSession, mountCallUi } from "./call.js?v=2";

const BACKEND = "Sehat";

const state = {
  config: null,
  role: null,
  authRole: "doctor",
  adminConfigured: false,
  doctor: null,
  admin: null,
  doctorData: null,
  adminTab: "overview",
  apptFilter: "",
  pricing: null,
  callAppointment: null,
  callSession: null,
  callUi: null,
  pricingCountries: [],
  timers: [],
};

const STATUS_LABEL = {
  pending: "Awaiting payment",
  paid: "Waiting",
  in_progress: "In call",
  completed: "Completed",
  cancelled: "Cancelled",
};

function every(ms, fn) {
  const id = window.setInterval(fn, ms);
  state.timers.push(id);
  return id;
}

function clearTimers() {
  state.timers.forEach((id) => window.clearInterval(id));
  state.timers = [];
}

function badge(status) {
  const label = STATUS_LABEL[status] || status;
  return `<span class="badge badge-${escapeHtml(status)}">${escapeHtml(label)}</span>`;
}

function avatar(name, cls = "avatar") {
  return `<span class="${cls}" style="${avatarStyle(name)}">${initials(name)}</span>`;
}

function doctorName(name) {
  return `Dr. ${String(name || "").replace(/^dr\.?\s+/i, "")}`;
}

/* -------------------------------------------------------------------- boot */

async function init() {
  try {
    state.config = await api("/api/config");
  } catch (err) {
    showFatal("Could not reach the server. Please refresh the page.");
    return;
  }
  try {
    const adminState = await api("/api/admin/state");
    state.adminConfigured = Boolean(adminState.configured);
  } catch (err) {
    state.adminConfigured = true;
  }

  if (location.hash === "#admin") state.authRole = "admin";
  if (location.hash === "#doctor") state.authRole = "doctor";

  await detectSession();
}

async function detectSession() {
  try {
    const data = await api("/api/doctor/me");
    state.doctor = data.doctor;
    state.role = "doctor";
    renderDoctorShell();
    return;
  } catch (err) {
    if (err.status !== 401) console.warn(err);
  }
  try {
    const data = await api("/api/admin/me");
    state.admin = data.username;
    state.role = "admin";
    renderAdminShell();
    return;
  } catch (err) {
    if (err.status !== 401) console.warn(err);
  }
  state.role = null;
  renderAuth(state.authRole);
}

function showFatal(message) {
  const app = $("#portalApp");
  app.hidden = false;
  app.innerHTML = `<div class="auth-main"><div class="auth-card"><div class="auth-head">
    <h1>Something went wrong</h1><p>${escapeHtml(message)}</p></div>
    <button class="btn btn-primary btn-block" type="button" data-reload>Reload</button>
  </div></div>`;
}

function stopCall() {
  if (state.callUi) {
    try { state.callUi.destroy(); } catch (err) { /* ignore */ }
  }
  state.callUi = null;
  state.callSession = null;
  state.callAppointment = null;
  const stage = $("#callStage");
  if (stage) {
    stage.hidden = true;
    stage.classList.remove("ended");
    const ended = $("[data-call-ended]", stage);
    if (ended) ended.hidden = true;
    const videos = $(".call-videos", stage);
    if (videos) videos.classList.remove("has-remote");
  }
  document.body.classList.remove("call-active");
}

async function staffApi(path, options) {
  try {
    return await api(path, options);
  } catch (err) {
    if (err.status === 401) {
      const wasAdmin = Boolean(state.admin);
      clearTimers();
      stopCall();
      state.role = null;
      state.doctor = null;
      state.admin = null;
      state.authRole = wasAdmin ? "admin" : "doctor";
      renderAuth(state.authRole);
      toast("Your session expired. Please sign in again.", "error");
    }
    throw err;
  }
}

/* ------------------------------------------------------------------ sign in */

function renderAuth(role) {
  clearTimers();
  stopCall();
  state.authRole = role === "admin" ? "admin" : "doctor";
  const isAdmin = state.authRole === "admin";
  const app = $("#portalApp");
  app.hidden = false;
  const name = state.config?.platform?.name || BACKEND;

  const setup = isAdmin && !state.adminConfigured;
  const heading = setup ? "Create your admin account" : "Welcome back";
  const sub = setup
    ? "This is the owner account — it can add doctors, set prices and see every booking."
    : isAdmin
      ? "Sign in to manage doctors, pricing and consultations."
      : "Sign in to see your waiting room and start consultations.";

  app.innerHTML = `
  <div class="auth-shell">
    <aside class="auth-brand">
      <a class="brand" href="/">
        <span class="brand-mark"><svg class="icon"><use href="#i-spark"/></svg></span>
        <span class="brand-name">${escapeHtml(name)}</span>
      </a>
      <div class="auth-brand-copy">
        <h2>The staff side of better care.</h2>
        <p>Everything your clinic needs to run video consultations — a live waiting room,
          encrypted calls and simple local pricing.</p>
        <ul class="auth-brand-list">
          <li><svg class="icon"><use href="#i-video"/></svg><span>Browser-based WebRTC calls with no app installs</span></li>
          <li><svg class="icon"><use href="#i-rupee"/></svg><span>Country-specific prices anchored to a fair local rate</span></li>
          <li><svg class="icon"><use href="#i-shield"/></svg><span>Private rooms — only the booked patient and doctor join</span></li>
        </ul>
      </div>
      <div class="auth-foot">Not for medical emergencies. Call your local emergency number.</div>
    </aside>

    <div class="auth-main">
      <div class="auth-card">
        <div class="auth-tabs" role="tablist">
          <button class="auth-tab ${!isAdmin ? "active" : ""}" type="button" data-auth-tab="doctor">Doctor</button>
          <button class="auth-tab ${isAdmin ? "active" : ""}" type="button" data-auth-tab="admin">Admin</button>
        </div>
        <div class="auth-head">
          <h1>${heading}</h1>
          <p>${escapeHtml(sub)}</p>
        </div>
        <form class="form" id="authForm" novalidate>
          <div class="field">
            <label for="authUser">${isAdmin ? "Username" : "Email address"}</label>
            <input id="authUser" name="user" type="${isAdmin ? "text" : "email"}"
              autocomplete="${isAdmin ? "username" : "email"}"
              placeholder="${isAdmin ? "your username" : "you@clinic.com"}" required>
          </div>
          <div class="field">
            <label for="authPass">Password</label>
            <input id="authPass" name="password" type="password"
              autocomplete="${setup ? "new-password" : "current-password"}" placeholder="••••••••" required>
          </div>
          ${setup ? `<div class="field">
            <label for="authPass2">Confirm password</label>
            <input id="authPass2" name="confirm" type="password" autocomplete="new-password" placeholder="••••••••" required>
          </div>` : ""}
          <button class="btn btn-primary btn-block btn-lg" type="submit" id="authSubmit">
            ${setup ? "Create admin account" : "Sign in"}
          </button>
          <p class="form-error" id="authError" role="alert" hidden></p>
        </form>
        <p class="auth-note">
          ${isAdmin
            ? (setup ? "This screen appears once. Choose a strong password you will remember."
                     : "Only the admin account can add or remove doctors.")
            : "Doctor accounts are created by the admin."}
          <br><a href="/">← Back to the patient site</a>
        </p>
      </div>
    </div>
  </div>`;

  $$("[data-auth-tab]").forEach((tab) => {
    tab.addEventListener("click", () => {
      location.hash = tab.getAttribute("data-auth-tab") === "admin" ? "#admin" : "#doctor";
      renderAuth(tab.getAttribute("data-auth-tab"));
    });
  });

  $("#authForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const error = $("#authError");
    error.hidden = true;
    const user = $("#authUser").value.trim();
    const password = $("#authPass").value;
    const confirm = $("#authPass2")?.value;
    if (!user || !password) {
      error.textContent = "Enter your details to continue.";
      error.hidden = false;
      return;
    }
    if (setup && password !== confirm) {
      error.textContent = "Passwords do not match.";
      error.hidden = false;
      return;
    }
    const button = $("#authSubmit");
    button.disabled = true;
    button.textContent = "Please wait…";
    try {
      if (setup) {
        await api("/api/admin/setup", {
          method: "POST",
          body: { username: user, password, confirmPassword: confirm },
        });
        state.adminConfigured = true;
        state.admin = user.toLowerCase();
        state.role = "admin";
        toast("Admin account created. Welcome!", "ok");
        renderAdminShell();
      } else if (isAdmin) {
        const data = await api("/api/admin/login", { method: "POST", body: { username: user, password } });
        state.admin = data.username;
        state.role = "admin";
        renderAdminShell();
      } else {
        const data = await api("/api/doctor/login", { method: "POST", body: { email: user, password } });
        state.doctor = data.doctor;
        state.role = "doctor";
        renderDoctorShell();
      }
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    } finally {
      button.disabled = false;
      button.textContent = setup ? "Create admin account" : "Sign in";
    }
  });
}

/* ------------------------------------------------------------ doctor shell */

function renderDoctorShell() {
  clearTimers();
  const doctor = state.doctor;
  const name = doctor.name.replace(/^dr\.?\s+/i, "");
  const app = $("#portalApp");
  app.hidden = false;
  document.title = `${doctorName(doctor.name)} — ${BACKEND} Portal`;

  app.innerHTML = `
  <div class="portal-shell">
    <aside class="portal-side">
      <a class="brand" href="/">
        <span class="brand-mark"><svg class="icon"><use href="#i-spark"/></svg></span>
        <span class="brand-name">${escapeHtml(state.config?.platform?.name || BACKEND)}</span>
      </a>
      <nav class="portal-nav">
        <button class="active" type="button" data-dnav="queue">
          <svg class="icon"><use href="#i-users"/></svg> Waiting room</button>
        <button type="button" data-dnav="history">
          <svg class="icon"><use href="#i-calendar"/></svg> History</button>
        <button type="button" data-dnav="account">
          <svg class="icon"><use href="#i-lock"/></svg> Account</button>
      </nav>
      <div class="portal-side-foot">
        <div class="portal-user">
          ${avatar(doctor.name)}
          <div><strong>${escapeHtml(doctorName(doctor.name))}</strong><small>${escapeHtml(doctor.specialty)}</small></div>
        </div>
        <button class="portal-side-link" type="button" id="doctorLogout">
          <svg class="icon"><use href="#i-logout"/></svg> Sign out</button>
        <button class="portal-side-link" type="button" data-home>
          <svg class="icon"><use href="#i-arrow"/></svg> Patient site</button>
      </div>
    </aside>

    <main class="portal-main">
      <div class="portal-top">
        <div>
          <h1>Hello, ${escapeHtml(doctorName(name))}</h1>
          <p>${escapeHtml(doctor.specialty)} · ${escapeHtml(doctor.qualifications || "Verified doctor")}</p>
        </div>
        <div class="online-toggle">
          <span id="onlineLabel">${doctor.online ? "Available" : "Offline"}</span>
          <label class="switch" title="Show as available">
            <input type="checkbox" id="onlineSwitch" ${doctor.online ? "checked" : ""}>
            <span></span>
          </label>
        </div>
      </div>

      <div class="stat-grid" id="doctorStats"></div>

      <section class="pane active" data-dpane="queue">
        <div class="pane-head">
          <div><h2>Waiting room</h2><p>Paid patients appear here in the order they booked.</p></div>
          <button class="btn btn-ghost btn-sm" type="button" data-refresh-doctor>
            <svg class="icon"><use href="#i-clock"/></svg> Refresh</button>
        </div>
        <div class="queue-grid" id="queueGrid"></div>
      </section>

      <section class="pane" data-dpane="history">
        <div class="pane-head"><div><h2>Consultation history</h2><p>Your recent video visits and payments.</p></div></div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>When</th><th>Patient</th><th>Reason</th><th>Status</th><th>Fee</th></tr></thead>
            <tbody id="historyBody"></tbody>
          </table>
        </div>
      </section>

      <section class="pane" data-dpane="account">
        <div class="pane-head"><div><h2>Account</h2><p>Change the password for ${escapeHtml(doctor.email)}.</p></div></div>
        <form class="panel" id="doctorPasswordForm" style="max-width:520px">
          <div class="field"><label for="dpCurrent">Current password</label>
            <input id="dpCurrent" type="password" autocomplete="current-password" required></div>
          <div class="field"><label for="dpNew">New password</label>
            <input id="dpNew" type="password" autocomplete="new-password" minlength="8" required></div>
          <div class="field"><label for="dpConfirm">Confirm new password</label>
            <input id="dpConfirm" type="password" autocomplete="new-password" minlength="8" required></div>
          <button class="btn btn-primary" type="submit">Update password</button>
          <p class="form-error" id="dpError" hidden></p>
        </form>
      </section>
    </main>
  </div>`;

  $$("[data-dnav]").forEach((button) => {
    button.addEventListener("click", () => {
      $$("[data-dnav]").forEach((item) => item.classList.toggle("active", item === button));
      const pane = button.getAttribute("data-dnav");
      $$("[data-dpane]").forEach((item) => {
        item.classList.toggle("active", item.getAttribute("data-dpane") === pane);
      });
    });
  });

  $("#doctorLogout").addEventListener("click", async () => {
    try { await api("/api/doctor/logout", { method: "POST" }); } catch (err) { /* ignore */ }
    clearTimers();
    state.doctor = null;
    state.role = null;
    renderAuth("doctor");
  });

  $("#onlineSwitch").addEventListener("change", async (event) => {
    const online = event.target.checked;
    try {
      await staffApi("/api/doctor/status", { method: "POST", body: { online } });
      state.doctor.online = online;
      $("#onlineLabel").textContent = online ? "Available" : "Offline";
      toast(online ? "You're visible to patients." : "You're now offline.", "ok");
    } catch (err) {
      event.target.checked = !online;
      toast(err.message, "error");
    }
  });

  $("[data-refresh-doctor]").addEventListener("click", () => loadDoctorData());

  $("#doctorPasswordForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const error = $("#dpError");
    error.hidden = true;
    const currentPassword = $("#dpCurrent").value;
    const newPassword = $("#dpNew").value;
    if (newPassword !== $("#dpConfirm").value) {
      error.textContent = "New passwords do not match.";
      error.hidden = false;
      return;
    }
    try {
      await staffApi("/api/doctor/password", {
        method: "POST",
        body: { currentPassword, newPassword },
      });
      event.target.reset();
      toast("Password updated.", "ok");
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    }
  });

  loadDoctorData();
  every(8000, loadDoctorData);
}

async function loadDoctorData() {
  if (state.role !== "doctor") return;
  try {
    const data = await staffApi("/api/doctor/appointments");
    state.doctorData = data;
    renderDoctorStats(data);
    renderQueue(data.queue);
    renderHistory(data.history);
  } catch (err) {
    if (err.status !== 401) console.warn(err);
  }
}

function renderDoctorStats(data) {
  const grid = $("#doctorStats");
  if (!grid) return;
  const waiting = data.queue.filter((item) => item.status === "paid").length;
  const active = data.queue.filter((item) => item.status === "in_progress").length;
  const completedToday = data.completedToday || 0;
  const total = (data.history || []).filter((item) => item.status === "completed").length;
  grid.innerHTML = `
    <div class="stat-card"><div class="stat-label"><svg class="icon"><use href="#i-users"/></svg> Waiting</div>
      <div class="stat-value">${waiting}</div><div class="stat-sub">paid and ready</div></div>
    <div class="stat-card"><div class="stat-label"><svg class="icon"><use href="#i-video"/></svg> In call</div>
      <div class="stat-value">${active}</div><div class="stat-sub">live now</div></div>
    <div class="stat-card"><div class="stat-label"><svg class="icon"><use href="#i-check"/></svg> Completed today</div>
      <div class="stat-value">${completedToday}</div><div class="stat-sub">video visits</div></div>
    <div class="stat-card"><div class="stat-label"><svg class="icon"><use href="#i-calendar"/></svg> Recent total</div>
      <div class="stat-value">${total}</div><div class="stat-sub">in your history</div></div>`;
}

function renderQueue(queue) {
  const grid = $("#queueGrid");
  if (!grid) return;
  if (!queue.length) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1">
      <div class="empty-icon"><svg class="icon"><use href="#i-stethoscope"/></svg></div>
      <h3>No one is waiting</h3>
      <p>Paid patients will appear here. Keep this page open and make sure you are marked available.</p>
    </div>`;
    return;
  }
  grid.innerHTML = queue.map(queueCard).join("");
}

function queueCard(item) {
  const inProgress = item.status === "in_progress";
  return `<article class="queue-card ${inProgress ? "in-progress" : ""}">
    <div class="queue-top">
      <div>
        <h3>${escapeHtml(item.patientName)}</h3>
        <div class="queue-sub">${escapeHtml(item.patientPhone || "No phone shared")} · Paid ${formatDate(item.paidAt || item.createdAt)}</div>
      </div>
      ${badge(item.status)}
    </div>
    <div class="queue-reason">${escapeHtml(item.reason || "General consultation")}</div>
    <div class="queue-meta">
      <span><svg class="icon" style="width:13px;height:13px"><use href="#i-rupee"/></svg>${money(item.amount, item.currency)}</span>
      <span>Ref ${escapeHtml(item.id.slice(0, 8).toUpperCase())}</span>
    </div>
    <div class="queue-actions">
      <button class="btn btn-primary btn-sm" type="button" data-start="${item.internalId}" data-public="${escapeHtml(item.id)}">
        ${inProgress ? "Rejoin call" : "Start consultation"} <svg class="icon"><use href="#i-video"/></svg>
      </button>
      ${inProgress ? `<button class="btn btn-ghost btn-sm" type="button" data-complete="${item.internalId}">Mark complete</button>` : ""}
    </div>
  </article>`;
}

function renderHistory(history) {
  const body = $("#historyBody");
  if (!body) return;
  const rows = history.filter((item) => item.status !== "paid" && item.status !== "in_progress");
  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="5" class="table-empty">No consultations yet.</td></tr>`;
    return;
  }
  body.innerHTML = rows.map((item) => `<tr>
    <td class="muted">${formatDate(item.endedAt || item.createdAt)}</td>
    <td><strong>${escapeHtml(item.patientName)}</strong></td>
    <td class="muted">${escapeHtml((item.reason || "General consultation").slice(0, 60))}</td>
    <td>${badge(item.status)}</td>
    <td class="num">${money(item.amount, item.currency)}</td>
  </tr>`).join("");
}

/* ------------------------------------------------------------ doctor call */

async function joinDoctorCall(internalId, publicId) {
  try {
    const data = await staffApi(`/api/doctor/appointments/${internalId}/start`, { method: "POST" });
    const appointment = { ...data.appointment, internalId };
    state.callAppointment = appointment;
    state.callSession = null;

    const stage = $("#callStage");
    stage.hidden = false;
    document.body.classList.add("call-active");
    $("[data-call-name]", stage).textContent = appointment.patientName;
    $("[data-call-spec]", stage).textContent = `${appointment.reason || "Video consultation"} · ${money(appointment.amount, appointment.currency)} paid`;

    const session = new CallSession({
      appointmentId: appointment.id || publicId,
      token: "",
      role: "doctor",
      iceServers: state.config.rtc.iceServers,
    });
    const ui = mountCallUi(stage, session, {
      peerName: appointment.patientName,
      peerSpec: appointment.reason || "Video consultation",
      placeholderText: "Waiting for the patient to join…",
      avatarStyle: avatarStyle(appointment.patientName),
      onHangup: completeCurrentCall,
      onClose: () => {
        stopCall();
        loadDoctorData();
      },
      onEnded: () => {},
    });
    state.callSession = session;
    state.callUi = ui;
    await session.start();
    toast("You're live. The patient has been notified.", "ok");
  } catch (err) {
    toast(err.message || "Could not start the call.", "error");
    stopCall();
  }
}

async function completeCurrentCall() {
  const appointment = state.callAppointment;
  if (!appointment) return;
  try {
    await staffApi(`/api/doctor/appointments/${appointment.internalId}/complete`, { method: "POST" });
  } catch (err) {
    console.warn(err);
  }
}

/* ------------------------------------------------------------- admin shell */

function renderAdminShell() {
  clearTimers();
  stopCall();
  const app = $("#portalApp");
  app.hidden = false;
  document.title = `Admin — ${BACKEND}`;
  state.adminTab = "overview";

  app.innerHTML = `
  <div class="portal-shell">
    <aside class="portal-side">
      <a class="brand" href="/">
        <span class="brand-mark"><svg class="icon"><use href="#i-spark"/></svg></span>
        <span class="brand-name">${escapeHtml(state.config?.platform?.name || BACKEND)}</span>
      </a>
      <nav class="portal-nav">
        <button class="active" type="button" data-atab="overview">
          <svg class="icon"><use href="#i-spark"/></svg> Overview</button>
        <button type="button" data-atab="doctors">
          <svg class="icon"><use href="#i-users"/></svg> Doctors</button>
        <button type="button" data-atab="appointments">
          <svg class="icon"><use href="#i-calendar"/></svg> Appointments</button>
        <button type="button" data-atab="pricing">
          <svg class="icon"><use href="#i-rupee"/></svg> Pricing</button>
        <button type="button" data-atab="settings">
          <svg class="icon"><use href="#i-lock"/></svg> Settings</button>
      </nav>
      <div class="portal-side-foot">
        <div class="portal-user">
          <span class="avatar" style="background:rgba(255,255,255,.1);color:#d7e9e5">AD</span>
          <div><strong>${escapeHtml(state.admin || "admin")}</strong><small>Administrator</small></div>
        </div>
        <button class="portal-side-link" type="button" id="adminLogout">
          <svg class="icon"><use href="#i-logout"/></svg> Sign out</button>
        <button class="portal-side-link" type="button" data-home>
          <svg class="icon"><use href="#i-arrow"/></svg> Patient site</button>
      </div>
    </aside>

    <main class="portal-main">
      <div class="portal-top">
        <div><h1>Admin console</h1><p>Manage doctors, local prices and every consultation.</p></div>
        <button class="btn btn-primary btn-sm" type="button" id="topAddDoctor">
          <svg class="icon"><use href="#i-plus"/></svg> Add doctor</button>
      </div>

      <section class="pane active" data-apane="overview">
        <div class="stat-grid" id="adminStats"></div>
        <div class="pane-head" style="margin-top:10px">
          <div><h2>Recent bookings</h2><p>The latest activity across the platform.</p></div>
          <button class="btn btn-ghost btn-sm" type="button" data-refresh-overview>Refresh</button>
        </div>
        <div class="audit-list" id="adminRecent"></div>
      </section>

      <section class="pane" data-apane="doctors">
        <div class="pane-head"><div><h2>Doctors</h2><p>Create accounts, edit profiles and control availability.</p></div></div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Doctor</th><th>Speciality</th><th>Experience</th><th>Status</th><th></th></tr></thead>
            <tbody id="doctorsBody"></tbody>
          </table>
        </div>
      </section>

      <section class="pane" data-apane="appointments">
        <div class="pane-head">
          <div><h2>Appointments</h2><p>Every booking, newest first.</p></div>
          <div class="pill-group" id="apptFilters">
            <button type="button" class="active" data-filter="">All</button>
            <button type="button" data-filter="paid">Waiting</button>
            <button type="button" data-filter="in_progress">In call</button>
            <button type="button" data-filter="completed">Completed</button>
            <button type="button" data-filter="cancelled">Cancelled</button>
          </div>
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>When</th><th>Patient</th><th>Doctor</th><th>Fee</th><th>Status</th><th>Ref</th></tr></thead>
            <tbody id="appointmentsBody"></tbody>
          </table>
        </div>
      </section>

      <section class="pane" data-apane="pricing">
        <div class="pane-head">
          <div><h2>Local pricing</h2><p>Set a fair fixed price per country. The Indian rate is the anchor.</p></div>
          <div class="pane-actions">
            <button class="btn btn-ghost btn-sm" type="button" data-add-price>Add row</button>
            <button class="btn btn-primary btn-sm" type="button" data-save-pricing>Save prices</button>
          </div>
        </div>
        <div class="inline-note" style="margin-bottom:16px">
          Prices are local price points, not live conversions. Any country without a row falls back to
          <strong>DEFAULT</strong>. Amounts use the currency you specify.
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Country code</th><th>Currency</th><th>Price</th><th></th></tr></thead>
            <tbody id="pricingBody"></tbody>
          </table>
        </div>
      </section>

      <section class="pane" data-apane="settings">
        <div class="pane-head"><div><h2>Settings</h2><p>Branding, support details and security.</p></div></div>
        <div class="queue-grid" style="align-items:start">
          <form class="panel" id="adminSettingsForm">
            <h3 style="margin-bottom:18px">Platform</h3>
            <div class="form">
              <div class="field"><label for="setName">Platform name</label>
                <input id="setName" maxlength="40" value="${escapeHtml(state.config.platform.name)}"></div>
              <div class="field"><label for="setTagline">Tagline</label>
                <input id="setTagline" maxlength="120" value="${escapeHtml(state.config.platform.tagline || "")}"></div>
              <div class="field"><label for="setSupport">Support email</label>
                <input id="setSupport" type="email" maxlength="200" value="${escapeHtml(state.config.platform.supportEmail || "")}"></div>
              <div class="field"><label for="setMinutes">Consultation length (minutes)</label>
                <input id="setMinutes" type="number" min="5" max="90" value="${state.config.platform.consultMinutes}"></div>
              <button class="btn btn-primary" type="submit">Save settings</button>
              <p class="form-error" id="settingsError" hidden></p>
            </div>
          </form>

          <form class="panel" id="adminPasswordForm">
            <h3 style="margin-bottom:18px">Change admin password</h3>
            <div class="form">
              <div class="field"><label for="apCurrent">Current password</label>
                <input id="apCurrent" type="password" autocomplete="current-password" required></div>
              <div class="field"><label for="apNew">New password</label>
                <input id="apNew" type="password" autocomplete="new-password" minlength="8" required></div>
              <div class="field"><label for="apConfirm">Confirm new password</label>
                <input id="apConfirm" type="password" autocomplete="new-password" minlength="8" required></div>
              <button class="btn btn-primary" type="submit">Update password</button>
              <p class="form-error" id="apError" hidden></p>
            </div>
          </form>

          <div class="panel">
            <h3 style="margin-bottom:10px">Payments</h3>
            <p class="inline-note" style="margin:0 0 12px">
              Current mode: <strong>${state.config.payment.mode === "razorpay" ? "Razorpay (live)" : "Demo / test"}</strong>.
              ${state.config.payment.mode === "razorpay"
                ? "Payments are verified with your Razorpay secret."
                : "No money is charged. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to .env and set PAYMENT_MODE=razorpay."}
            </p>
            <h3 style="margin:18px 0 10px">Doctors</h3>
            <p class="inline-note" style="margin:0">${state.adminConfigured ? "Doctor accounts can be created from the Doctors tab." : ""}</p>
          </div>
        </div>
      </section>
    </main>
  </div>`;

  $$("[data-atab]").forEach((button) => {
    button.addEventListener("click", () => selectAdminTab(button.getAttribute("data-atab")));
  });

  $("#adminLogout").addEventListener("click", async () => {
    try { await api("/api/admin/logout", { method: "POST" }); } catch (err) { /* ignore */ }
    clearTimers();
    state.admin = null;
    state.role = null;
    renderAuth("admin");
  });

  $("[data-refresh-overview]")?.addEventListener("click", loadOverview);
  $("#apptFilters").addEventListener("click", (event) => {
    const button = event.target.closest("[data-filter]");
    if (!button) return;
    $$("#apptFilters button").forEach((item) => item.classList.toggle("active", item === button));
    state.apptFilter = button.getAttribute("data-filter");
    loadAdminAppointments(state.apptFilter);
  });

  $("[data-add-price]").addEventListener("click", addPriceRow);
  $("[data-save-pricing]").addEventListener("click", savePricing);

  $("#adminSettingsForm").addEventListener("submit", saveSettings);
  $("#adminPasswordForm").addEventListener("submit", saveAdminPassword);

  loadOverview();
  loadAdminDoctors();
}

async function loadOverview() {
  try {
    const data = await staffApi("/api/admin/overview");
    renderOverviewStats(data);
    renderRecent(data.recent);
  } catch (err) {
    if (err.status !== 401) toast(err.message, "error");
  }
}

function renderOverviewStats(data) {
  const grid = $("#adminStats");
  if (!grid) return;
  const revenue = (data.revenue || [])
    .map((item) => `${money(item.amountMinor / 100, item.currency)} <small style="color:var(--muted);font-size:.7rem">(${item.count})</small>`)
    .join(" · ") || "—";
  const paidCount = (data.appointments.byStatus.paid || 0) + (data.appointments.byStatus.in_progress || 0);
  grid.innerHTML = `
    <div class="stat-card"><div class="stat-label"><svg class="icon"><use href="#i-users"/></svg> Doctors</div>
      <div class="stat-value">${data.doctors.active}<span style="font-size:1rem;color:var(--muted)"> / ${data.doctors.total}</span></div>
      <div class="stat-sub">active accounts</div></div>
    <div class="stat-card"><div class="stat-label"><svg class="icon"><use href="#i-calendar"/></svg> Consultations</div>
      <div class="stat-value">${data.appointments.total}</div>
      <div class="stat-sub">${paidCount} in the queue or live</div></div>
    <div class="stat-card"><div class="stat-label"><svg class="icon"><use href="#i-clock"/></svg> Today</div>
      <div class="stat-value">${data.appointments.today}</div>
      <div class="stat-sub">new bookings</div></div>
    <div class="stat-card"><div class="stat-label"><svg class="icon"><use href="#i-rupee"/></svg> Collected</div>
      <div class="stat-value" style="font-size:1.25rem;line-height:1.6">${revenue}</div>
      <div class="stat-sub">by currency</div></div>`;
}

function renderRecent(items) {
  const list = $("#adminRecent");
  if (!list) return;
  if (!items || !items.length) {
    list.innerHTML = `<div class="audit-row"><span class="muted">No bookings yet. Share the patient site to get started.</span></div>`;
    return;
  }
  list.innerHTML = items.map((item) => `<div class="audit-row">
    <div class="who">
      ${avatar(item.doctor ? item.doctor.name : "Doctor", "avatar avatar-sm")}
      <div><strong>${escapeHtml(item.patientName)}</strong>
        <span>${item.doctor ? escapeHtml(doctorName(item.doctor.name)) : "Doctor"} · ${formatDate(item.createdAt)}</span></div>
    </div>
    <div style="display:flex;align-items:center;gap:12px">
      <span class="amt">${money(item.amount, item.currency)}</span>${badge(item.status)}
    </div>
  </div>`).join("");
}

async function loadAdminDoctors() {
  try {
    const data = await staffApi("/api/admin/doctors");
    renderDoctorsTable(data.doctors);
  } catch (err) {
    if (err.status !== 401) toast(err.message, "error");
  }
}

function renderDoctorsTable(doctors) {
  const body = $("#doctorsBody");
  if (!body) return;
  if (!doctors.length) {
    body.innerHTML = `<tr><td colspan="5" class="table-empty">No doctors yet. Add your first doctor to start taking consultations.</td></tr>`;
    return;
  }
  body.innerHTML = doctors.map((doctor) => `<tr>
    <td><div class="doctor-cell">
      ${avatar(doctor.name)}
      <div><strong>${escapeHtml(doctorName(doctor.name))}</strong><span>${escapeHtml(doctor.email)}</span></div>
    </div></td>
    <td>${escapeHtml(doctor.specialty)}<br><span class="muted" style="font-size:.76rem">${escapeHtml(doctor.qualifications || "—")}</span></td>
    <td class="muted">${doctor.experienceYears} yrs</td>
    <td>
      <span class="badge ${doctor.active ? "badge-active" : "badge-inactive"}">${doctor.active ? "Active" : "Paused"}</span>
      ${doctor.active && doctor.online ? '<span class="badge badge-in_progress" style="margin-left:4px">Online</span>' : ""}
    </td>
    <td><div class="table-actions">
      <button class="icon-btn" type="button" title="Edit" data-edit-doctor="${doctor.id}">
        <svg class="icon"><use href="#i-edit"/></svg></button>
      <button class="icon-btn" type="button" title="${doctor.active ? "Pause" : "Reactivate"}"
        data-toggle-doctor="${doctor.id}" data-active="${doctor.active ? "1" : "0"}">
        <svg class="icon"><use href="#${doctor.active ? "i-x" : "i-check"}"/></svg></button>
      <button class="icon-btn" type="button" title="Delete" data-delete-doctor="${doctor.id}">
        <svg class="icon"><use href="#i-trash"/></svg></button>
    </div></td>
  </tr>`).join("");
}

/* ------------------------------------------------------------ admin: tabs */

function selectAdminTab(tab) {
  state.adminTab = tab;
  $$("[data-atab]").forEach((button) => button.classList.toggle("active", button.getAttribute("data-atab") === tab));
  $$("[data-apane]").forEach((pane) => pane.classList.toggle("active", pane.getAttribute("data-apane") === tab));
  if (tab === "overview") loadOverview();
  if (tab === "doctors") loadAdminDoctors();
  if (tab === "appointments") loadAdminAppointments(state.apptFilter);
  if (tab === "pricing") loadPricing();
}

async function loadAdminAppointments(status) {
  try {
    const query = status ? `?status=${encodeURIComponent(status)}` : "";
    const data = await staffApi(`/api/admin/appointments${query}`);
    renderAdminAppointments(data.appointments);
  } catch (err) {
    if (err.status !== 401) toast(err.message, "error");
  }
}

function renderAdminAppointments(items) {
  const body = $("#appointmentsBody");
  if (!body) return;
  if (!items.length) {
    body.innerHTML = `<tr><td colspan="6" class="table-empty">No appointments match this filter.</td></tr>`;
    return;
  }
  body.innerHTML = items.map((item) => `<tr>
    <td class="muted">${formatDate(item.createdAt)}</td>
    <td><strong>${escapeHtml(item.patientName)}</strong><br>
      <span class="muted" style="font-size:.76rem">${escapeHtml(item.patientPhone || "—")}</span></td>
    <td>${escapeHtml(doctorName(item.doctor.name))}<br>
      <span class="muted" style="font-size:.76rem">${escapeHtml(item.doctor.specialty || "")}</span></td>
    <td class="num">${money(item.amount, item.currency)}</td>
    <td>${badge(item.status)}</td>
    <td class="muted" style="font-family:var(--mono);font-size:.74rem">${escapeHtml(item.id.slice(0, 8).toUpperCase())}</td>
  </tr>`).join("");
}

/* --------------------------------------------------------- admin: doctors */

function doctorFormModal(doctor) {
  const editing = Boolean(doctor);
  const specialties = state.config.specialties
    .map((item) => `<option value="${escapeHtml(item)}"></option>`)
    .join("");
  const html = `
    <div class="modal-head">
      <div><h3>${editing ? "Edit doctor" : "Add a doctor"}</h3>
        <p class="panel-sub" style="margin:4px 0 0">${editing ? "Update their profile or reset the password." : "They will be able to sign in and take video consultations immediately."}</p></div>
      <button class="icon-btn" type="button" data-modal-close><svg class="icon"><use href="#i-x"/></svg></button>
    </div>
    <form class="form" id="doctorForm">
      <div class="form-grid">
        <div class="field"><label for="docName">Full name</label>
          <input id="docName" maxlength="80" required value="${editing ? escapeHtml(doctor.name) : ""}" placeholder="Dr. Aisha Rahman"></div>
        <div class="field"><label for="docEmail">Email (login)</label>
          <input id="docEmail" type="email" maxlength="200" required value="${editing ? escapeHtml(doctor.email) : ""}" placeholder="aisha@clinic.com"></div>
        <div class="field"><label for="docSpecialty">Speciality</label>
          <input id="docSpecialty" list="specialtyOptions" maxlength="60" required
            value="${editing ? escapeHtml(doctor.specialty) : ""}" placeholder="General physician">
          <datalist id="specialtyOptions">${specialties}</datalist></div>
        <div class="field"><label for="docQuals">Qualifications</label>
          <input id="docQuals" maxlength="120" value="${editing ? escapeHtml(doctor.qualifications || "") : ""}" placeholder="MBBS, MD"></div>
        <div class="field"><label for="docExp">Years of experience</label>
          <input id="docExp" type="number" min="0" max="70" value="${editing ? doctor.experienceYears : 0}"></div>
        <div class="field"><label for="docLangs">Languages</label>
          <input id="docLangs" maxlength="120" value="${editing ? escapeHtml(doctor.languages.join(", ")) : "English"}" placeholder="English, Hindi"></div>
        <div class="field full"><label for="docBio">Short bio</label>
          <textarea id="docBio" rows="3" maxlength="600" placeholder="What they help with, approach to care…">${editing ? escapeHtml(doctor.bio || "") : ""}</textarea></div>
        <div class="field full"><label for="docPass">${editing ? "Reset password (optional)" : "Password (leave blank to generate)"}</label>
          <input id="docPass" type="text" minlength="8" autocomplete="new-password"
            placeholder="${editing ? "Leave blank to keep the current password" : "We'll create a strong one for you"}"></div>
      </div>
      <p class="form-error" id="doctorFormError" hidden></p>
      <button class="btn btn-primary btn-lg" type="submit">${editing ? "Save changes" : "Create doctor"}</button>
    </form>`;

  openModal(html, (modal, { close }) => {
    const form = modal.querySelector("#doctorForm");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const error = modal.querySelector("#doctorFormError");
      error.hidden = true;
      const body = {
        name: modal.querySelector("#docName").value.trim(),
        email: modal.querySelector("#docEmail").value.trim(),
        specialty: modal.querySelector("#docSpecialty").value.trim(),
        qualifications: modal.querySelector("#docQuals").value.trim(),
        experienceYears: Number(modal.querySelector("#docExp").value || 0),
        languages: modal.querySelector("#docLangs").value.trim(),
        bio: modal.querySelector("#docBio").value.trim(),
      };
      const password = modal.querySelector("#docPass").value;
      if (password) body.password = password;
      const button = form.querySelector("button[type=submit]");
      button.disabled = true;
      button.textContent = "Saving…";
      try {
        const data = editing
          ? await staffApi(`/api/admin/doctors/${doctor.id}`, { method: "PATCH", body })
          : await staffApi("/api/admin/doctors", { method: "POST", body });
        close();
        await loadAdminDoctors();
        toast(editing ? "Doctor updated." : "Doctor added.", "ok");
        if (!editing && data.tempPassword) {
          showTempPassword(data.doctor, data.tempPassword);
        }
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
        button.disabled = false;
        button.textContent = editing ? "Save changes" : "Create doctor";
      }
    });
  });
}

function showTempPassword(doctor, password) {
  openModal(
    `<div class="modal-head"><div><h3>Doctor account created</h3>
      <p class="panel-sub" style="margin:4px 0 0">Share these sign-in details with ${escapeHtml(doctorName(doctor.name))}.</p></div>
      <button class="icon-btn" type="button" data-modal-close><svg class="icon"><use href="#i-x"/></svg></button></div>
     <div class="modal-body">
       <div class="inline-note" style="margin-bottom:12px">Portal: <span class="mono">/portal</span><br>
         Email: <span class="mono">${escapeHtml(doctor.email)}</span><br>
         Password: <span class="mono">${escapeHtml(password)}</span></div>
       <p style="font-size:.82rem;color:var(--muted)">This password is shown once. The doctor can change it after signing in.</p>
     </div>
     <div class="modal-foot"><button class="btn btn-primary" type="button" data-modal-close>Done</button></div>`,
  );
}

async function toggleDoctor(doctorId, active) {
  try {
    await staffApi(`/api/admin/doctors/${doctorId}`, {
      method: "PATCH",
      body: { active: !active },
    });
    await loadAdminDoctors();
    toast(active ? "Doctor paused." : "Doctor reactivated.", "ok");
  } catch (err) {
    toast(err.message, "error");
  }
}

async function deleteDoctor(doctorId) {
  const ok = await confirmDialog({
    title: "Remove this doctor?",
    message: "They will lose access to the portal. If they already have appointments, the account is paused instead of deleted so records stay intact.",
    confirmLabel: "Remove doctor",
    danger: true,
  });
  if (!ok) return;
  try {
    const data = await staffApi(`/api/admin/doctors/${doctorId}`, { method: "DELETE" });
    await loadAdminDoctors();
    toast(data.deactivated ? "Doctor paused (existing appointments kept)." : "Doctor removed.", "ok");
  } catch (err) {
    toast(err.message, "error");
  }
}

/* --------------------------------------------------------- admin: pricing */

async function loadPricing() {
  try {
    const data = await staffApi("/api/admin/pricing");
    state.pricing = data.pricing;
    state.pricingCountries = data.countries || [];
    renderPricingTable();
  } catch (err) {
    if (err.status !== 401) toast(err.message, "error");
  }
}

function renderPricingTable() {
  const body = $("#pricingBody");
  if (!body) return;
  body.innerHTML = (state.pricing || []).map((row) => `<tr data-price-row>
    <td><input class="input" data-field="country" maxlength="7" value="${escapeHtml(row.country)}" style="width:110px;padding:8px 10px"></td>
    <td><input class="input" data-field="currency" maxlength="3" value="${escapeHtml(row.currency)}" style="width:90px;padding:8px 10px;text-transform:uppercase"></td>
    <td><input class="input" data-field="amount" type="number" step="0.01" min="0.5" value="${row.amount}" style="width:130px;padding:8px 10px"></td>
    <td><div class="table-actions"><button class="icon-btn" type="button" data-remove-price title="Remove">
      <svg class="icon"><use href="#i-trash"/></svg></button></div></td>
  </tr>`).join("");
}

function addPriceRow() {
  const body = $("#pricingBody");
  if (!body) return;
  const tr = document.createElement("tr");
  tr.setAttribute("data-price-row", "");
  tr.innerHTML = `
    <td><input class="input" data-field="country" maxlength="7" placeholder="US" style="width:110px;padding:8px 10px"></td>
    <td><input class="input" data-field="currency" maxlength="3" placeholder="USD" style="width:90px;padding:8px 10px;text-transform:uppercase"></td>
    <td><input class="input" data-field="amount" type="number" step="0.01" min="0.5" placeholder="3" style="width:130px;padding:8px 10px"></td>
    <td><div class="table-actions"><button class="icon-btn" type="button" data-remove-price title="Remove">
      <svg class="icon"><use href="#i-trash"/></svg></button></div></td>`;
  body.appendChild(tr);
  tr.querySelector("input").focus();
}

async function savePricing() {
  const rows = $$("#pricingBody tr").map((tr) => ({
    country: tr.querySelector('[data-field="country"]').value.trim().toUpperCase(),
    currency: tr.querySelector('[data-field="currency"]').value.trim().toUpperCase(),
    amount: Number(tr.querySelector('[data-field="amount"]').value),
  })).filter((row) => row.country);
  try {
    const data = await staffApi("/api/admin/pricing", { method: "PUT", body: { pricing: rows } });
    state.pricing = data.pricing;
    state.config.pricing = data.pricing;
    renderPricingTable();
    toast("Prices saved. New bookings use the updated rates.", "ok");
  } catch (err) {
    toast(err.message, "error", 6000);
  }
}

/* -------------------------------------------------------- admin: settings */

async function saveSettings(event) {
  event.preventDefault();
  const error = $("#settingsError");
  error.hidden = true;
  const body = {
    platformName: $("#setName").value.trim(),
    tagline: $("#setTagline").value.trim(),
    supportEmail: $("#setSupport").value.trim(),
    consultMinutes: Number($("#setMinutes").value),
  };
  try {
    await staffApi("/api/admin/settings", { method: "PUT", body });
    state.config.platform.name = body.platformName;
    state.config.platform.tagline = body.tagline;
    state.config.platform.supportEmail = body.supportEmail;
    state.config.platform.consultMinutes = body.consultMinutes;
    toast("Settings saved.", "ok");
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
}

async function saveAdminPassword(event) {
  event.preventDefault();
  const error = $("#apError");
  error.hidden = true;
  const currentPassword = $("#apCurrent").value;
  const newPassword = $("#apNew").value;
  if (newPassword !== $("#apConfirm").value) {
    error.textContent = "New passwords do not match.";
    error.hidden = false;
    return;
  }
  try {
    await staffApi("/api/admin/password", {
      method: "POST",
      body: { currentPassword, newPassword, confirmPassword: $("#apConfirm").value },
    });
    event.target.reset();
    toast("Admin password updated.", "ok");
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
}

/* ------------------------------------------------------------ event wiring */

document.addEventListener("click", async (event) => {
  const homeLink = event.target.closest("[data-home]");
  if (homeLink) {
    location.href = "/";
    return;
  }
  const reloadBtn = event.target.closest("[data-reload]");
  if (reloadBtn) {
    location.reload();
    return;
  }
  const start = event.target.closest("[data-start]");
  if (start) {
    await joinDoctorCall(start.getAttribute("data-start"), start.getAttribute("data-public"));
    return;
  }
  const complete = event.target.closest("[data-complete]");
  if (complete) {
    const ok = await confirmDialog({
      title: "Mark this consultation complete?",
      message: "The appointment will close. Do this only after the visit has finished.",
      confirmLabel: "Mark complete",
    });
    if (!ok) return;
    try {
      await staffApi(`/api/doctor/appointments/${complete.getAttribute("data-complete")}/complete`, { method: "POST" });
      toast("Consultation marked complete.", "ok");
      await loadDoctorData();
    } catch (err) {
      toast(err.message, "error");
    }
    return;
  }
  const edit = event.target.closest("[data-edit-doctor]");
  if (edit) {
    try {
      const data = await staffApi("/api/admin/doctors");
      const doctor = data.doctors.find((item) => String(item.id) === edit.getAttribute("data-edit-doctor"));
      if (doctor) doctorFormModal(doctor);
    } catch (err) {
      toast(err.message, "error");
    }
    return;
  }
  const toggle = event.target.closest("[data-toggle-doctor]");
  if (toggle) {
    await toggleDoctor(toggle.getAttribute("data-toggle-doctor"), toggle.getAttribute("data-active") === "1");
    return;
  }
  const removeDoctor = event.target.closest("[data-delete-doctor]");
  if (removeDoctor) {
    await deleteDoctor(removeDoctor.getAttribute("data-delete-doctor"));
    return;
  }
  const removePrice = event.target.closest("[data-remove-price]");
  if (removePrice) {
    removePrice.closest("tr").remove();
    return;
  }
  const addDoctor = event.target.closest("#addDoctorBtn, #topAddDoctor");
  if (addDoctor) doctorFormModal(null);
});

init();
