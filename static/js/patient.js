import {
  $, $$, api, avatarStyle, clock, detectCountry, escapeHtml, formatDate,
  initials, money, openModal, confirmDialog, store, stored, timezone, toast,
} from "./common.js";
import { CallSession, mountCallUi } from "./call.js?v=2";

const STORE_KEY = "sehat.appointment";
const SPECIALTY_ICONS = {
  "general physician": "i-stethoscope",
  dermatology: "i-spark",
  pediatrics: "i-baby",
  gynecology: "i-heart",
  cardiology: "i-heart",
  psychiatry: "i-brain",
  orthopedics: "i-bone",
  ent: "i-user",
  dentistry: "i-tooth",
  nutrition: "i-leaf",
};

const state = {
  config: null,
  country: null,
  price: null,
  doctors: [],
  filter: "",
  selectedDoctor: null,
  appointment: null,
  token: null,
  step: 1,
  view: "home",
  callSession: null,
  callUi: null,
  waitTimer: null,
  waitPoll: null,
  razorpayScript: null,
};

/* ---------------------------------------------------------------- boot up */

async function init() {
  const year = $("#year");
  if (year) year.textContent = new Date().getFullYear();

  try {
    state.config = await api("/api/config");
  } catch (err) {
    toast("Could not reach the server. Please refresh.", "error", 8000);
    return;
  }

  state.country = stored("sehat.country", null) || detectCountry(state.config.countries.map((c) => c.code));
  await refreshPrice();
  renderRegions();
  renderSpecialtyCards();
  bindGlobalEvents();
  await loadDoctors();
  updateOnlineBadge();

  if (location.hash) route();
  else showHome();

  window.addEventListener("hashchange", route);
  window.addEventListener("pagehide", () => {
    if (state.callSession) state.callSession.hangup();
  });
}

function bindGlobalEvents() {
  document.addEventListener("click", (event) => {
    const bookBtn = event.target.closest("[data-book]");
    if (bookBtn) {
      event.preventDefault();
      const doctorId = bookBtn.getAttribute("data-doctor");
      openBooking(doctorId ? Number(doctorId) : state.doctors[0]?.id);
      return;
    }

    const consultBtn = event.target.closest("[data-consult]");
    if (consultBtn) {
      event.preventDefault();
      openBooking(Number(consultBtn.getAttribute("data-consult")));
      return;
    }

    const backBtn = event.target.closest("[data-back]");
    if (backBtn) {
      event.preventDefault();
      goHome();
      return;
    }

    const card = event.target.closest(".specialty-card");
    if (card) {
      event.preventDefault();
      state.filter = card.getAttribute("data-specialty") || "";
      renderDoctorFilters();
      renderDoctors();
      if (state.view !== "home") goHome();
      $("#doctors")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  });

  $("#navToggle")?.addEventListener("click", () => {
    $("#siteNav")?.classList.toggle("open");
  });

  $("#siteNav")?.addEventListener("click", (event) => {
    if (event.target.tagName === "A") $("#siteNav")?.classList.remove("open");
  });

  window.addEventListener(
    "scroll",
    () => {
      $("#siteHeader")?.classList.toggle("scrolled", window.scrollY > 8);
    },
    { passive: true },
  );

  $("#detailsForm")?.addEventListener("submit", submitDetails);
  $("#payButton")?.addEventListener("click", payNow);
  $("#enterRoom")?.addEventListener("click", () => {
    if (!state.appointment) return;
    location.hash = `#/wait/${state.appointment.id}`;
  });
  $("#joinNow")?.addEventListener("click", () => {
    if (state.appointment) openCall(state.appointment.id);
  });
  $("#cancelAppt")?.addEventListener("click", cancelAppointment);
  $("#copyLink")?.addEventListener("click", copyResumeLink);

  $("#regionSelect")?.addEventListener("change", async (event) => {
    state.country = event.target.value;
    stored("sehat.country", state.country);
    await refreshPrice();
    if (state.appointment) return;
    if (state.selectedDoctor) renderBookingSummary();
    renderDoctors();
    renderSpecialtyCards();
  });

  $("#fCountry")?.addEventListener("change", async (event) => {
    state.country = event.target.value;
    stored("sehat.country", state.country);
    await refreshPrice();
    if (state.selectedDoctor) renderBookingSummary();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.view === "wait") pollWaiting();
  });
}

/* --------------------------------------------------------------- pricing */

async function refreshPrice() {
  const params = new URLSearchParams();
  if (state.country) params.set("country", state.country);
  params.set("tz", timezone());
  try {
    state.price = await api(`/api/pricing?${params}`);
    state.country = state.price.detectedCountry;
  } catch (err) {
    state.price = { currency: "INR", amount: 70, amountMinor: 7000, country: "IN" };
  }
  paintPrices();
  const select = $("#regionSelect");
  if (select) select.value = state.price.country;
}

function paintPrices() {
  const price = state.price;
  if (!price) return;
  $$("[data-price]").forEach((node) => {
    node.textContent = money(price.amount, price.currency);
  });
  const label = $("#priceCountry");
  if (label) {
    const found = state.config.countries.find((c) => c.code === price.country);
    label.textContent = price.country === "DEFAULT" ? "International" : (found ? found.name : price.country);
  }
}

function renderRegions() {
  const options = state.config.countries
    .map((country) => `<option value="${country.code}">${escapeHtml(country.name)}</option>`)
    .join("");
  $("#regionSelect").innerHTML =
    `${options}<option value="DEFAULT">Other / International</option>`;
  $("#fCountry").innerHTML = $("#regionSelect").innerHTML;
  const selected = state.price?.country || state.country || "DEFAULT";
  $("#regionSelect").value = selected;
  $("#fCountry").value = selected;
}

/* ------------------------------------------------------------- home page */

function updateOnlineBadge() {
  const online = state.doctors.filter((doctor) => doctor.online).length;
  const count = online || state.config.doctorsOnline || 0;
  const label = $("#onlineCount");
  if (label) label.textContent = count;
  const hero = $("#onlineLabel");
  if (hero) hero.textContent = count > 0 ? `${count} doctor${count === 1 ? "" : "s"} online now` : "Doctors online now";
}

function renderSpecialtyCards() {
  const grid = $("#specialtyGrid");
  if (!grid) return;
  const specialties = state.config.specialties.slice(0, 8);
  grid.innerHTML = specialties
    .map((name) => {
      const count = state.doctors.filter((doctor) => doctor.specialty.toLowerCase() === name.toLowerCase()).length;
      const icon = SPECIALTY_ICONS[name.toLowerCase()] || "i-stethoscope";
      return `<button class="specialty-card" type="button" data-specialty="${escapeHtml(name)}">
        <span class="specialty-icon"><svg class="icon"><use href="#${icon}"/></svg></span>
        <span><strong>${escapeHtml(name)}</strong><span>${count ? `${count} doctor${count === 1 ? "" : "s"}` : "Available"}</span></span>
      </button>`;
    })
    .join("");
}

function renderDoctorFilters() {
  const wrap = $("#specialtyFilters");
  if (!wrap) return;
  const present = [...new Set(state.doctors.map((doctor) => doctor.specialty))];
  const items = ["", ...present];
  wrap.innerHTML = items
    .map((name) => `<button class="chip ${state.filter === name ? "active" : ""}" type="button"
      data-filter="${escapeHtml(name)}">${name ? escapeHtml(name) : "All doctors"}</button>`)
    .join("");
  wrap.querySelectorAll("[data-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      state.filter = button.getAttribute("data-filter");
      renderDoctorFilters();
      renderDoctors();
    });
  });
}

async function loadDoctors() {
  try {
    const data = await api("/api/doctors");
    state.doctors = data.doctors || [];
  } catch (err) {
    state.doctors = [];
    toast("Could not load doctors. Please refresh.", "error");
  }
  renderDoctorFilters();
  renderDoctors();
  renderSpecialtyCards();
}

function renderDoctors() {
  const grid = $("#doctorGrid");
  if (!grid) return;
  const list = state.doctors.filter(
    (doctor) => !state.filter || doctor.specialty.toLowerCase() === state.filter.toLowerCase(),
  );

  grid.innerHTML = list.map(doctorCard).join("");
  $("#doctorEmpty").hidden = state.doctors.length !== 0;
  grid.hidden = state.doctors.length === 0;
}

function doctorCard(doctor) {
  const fee = money(state.price?.amount ?? 70, state.price?.currency || "INR");
  const languages = doctor.languages.slice(0, 2).join(", ");
  return `<article class="doctor-card">
    <div class="doctor-top">
      <div class="doctor-avatar-wrap">
        <span class="avatar avatar-lg" style="${avatarStyle(doctor.name)}">${initials(doctor.name)}</span>
        ${doctor.online ? '<span class="online-badge" title="Online now"></span>' : ""}
      </div>
      <div>
        <h3>Dr. ${escapeHtml(doctor.name.replace(/^dr\.?\s+/i, ""))}</h3>
        <div class="doctor-specialty">${escapeHtml(doctor.specialty)}</div>
        <div class="doctor-quals">${escapeHtml(doctor.qualifications || "Verified doctor")} · ${doctor.experienceYears || 0} yrs</div>
      </div>
    </div>
    <p class="doctor-bio">${escapeHtml(doctor.bio || "Available for a private video consultation today.")}</p>
    <div class="doctor-meta">
      ${languages ? `<span><svg class="icon"><use href="#i-message"/></svg>${escapeHtml(languages)}</span>` : ""}
      <span><svg class="icon"><use href="#i-clock"/></svg>${doctor.experienceYears || 0} yrs exp</span>
      <span><svg class="icon"><use href="#i-video"/></svg>Video</span>
    </div>
    <div class="doctor-foot">
      <div class="doctor-fee"><strong>${fee}</strong><span>per visit</span></div>
      <button class="btn btn-primary btn-sm" type="button" data-consult="${doctor.id}">
        Consult <svg class="icon"><use href="#i-arrow"/></svg>
      </button>
    </div>
  </article>`;
}

/* ---------------------------------------------------------------- routing */

function setView(view) {
  state.view = view;
  ["home", "book", "wait"].forEach((name) => {
    const node = $(`#view-${name}`);
    if (node) node.hidden = name !== view;
  });
  const stage = $("#callStage");
  if (stage && view !== "call") stage.hidden = true;
  document.body.classList.toggle("call-active", view === "call");
  const main = $("#main");
  if (main) main.style.paddingTop = "";
}

function showHome() {
  stopWaiting();
  setView("home");
  $("#siteHeader").hidden = false;
  $("#siteFooter").hidden = false;
}

function goHome() {
  if (location.hash && location.hash !== "#/") history.pushState(null, "", location.pathname);
  showHome();
}

function route() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [path, query] = raw.split("?");
  const parts = path.split("/").filter(Boolean);
  const params = new URLSearchParams(query || "");
  const name = parts[0] || "";

  if (name === "book") {
    showBookingDetails(parts[1] ? Number(parts[1]) : null);
  } else if (name === "wait" && parts[1]) {
    showWaitingRoom(parts[1], params.get("t"));
  } else if (name === "call" && parts[1]) {
    openCall(parts[1]);
  } else {
    showHome();
    if (name) {
      const target = document.getElementById(name);
      if (target) window.setTimeout(() => target.scrollIntoView({ behavior: "smooth", block: "start" }), 30);
    }
  }
}

/* ---------------------------------------------------------------- booking */

async function openBooking(doctorId) {
  if (!state.doctors.length) {
    toast("No doctors are available yet. Please check back soon.", "error");
    return;
  }
  let doctor = state.doctors.find((item) => item.id === doctorId);
  if (!doctor) doctor = state.doctors[0];
  state.selectedDoctor = doctor;
  state.step = 1;
  state.appointment = null;
  state.token = null;
  store(STORE_KEY, null);
  location.hash = `#/book/${doctor.id}`;
  if (state.view === "book") showBookingDetails(doctor.id);
}

function showBookingDetails(doctorId) {
  stopWaiting();
  if (!state.doctors.length) {
    goHome();
    toast("No doctors are available yet. Please check back soon.", "error");
    return;
  }
  const doctor = state.doctors.find((item) => item.id === doctorId) || state.selectedDoctor || state.doctors[0];
  state.selectedDoctor = doctor;
  setView("book");
  $("#siteHeader").hidden = false;
  $("#siteFooter").hidden = true;
  setBookStep(1);
  resetDetailsForm();
  renderBookingSummary();
  $("#payDuration").textContent = `${state.config.platform.consultMinutes} minutes`;
  $("#payMethodTitle").textContent =
    state.config.payment.mode === "razorpay" ? "Card, UPI or netbanking" : "Demo checkout (no charge)";
  $("#testBanner").hidden = state.config.payment.mode === "razorpay";
  window.scrollTo({ top: 0, behavior: "auto" });
}

function resetDetailsForm() {
  const saved = stored("sehat.patient", {});
  $("#fName").value = saved.name || "";
  $("#fPhone").value = saved.phone || "";
  $("#fReason").value = "";
  $("#fConsent").checked = false;
  $("#fCountry").value = state.price?.country || "DEFAULT";
  $("#detailsError").hidden = true;
}

function renderBookingSummary() {
  const doctor = state.selectedDoctor;
  if (!doctor) return;
  const appointment = state.appointment;
  const amount = appointment ? appointment.amount : state.price.amount;
  const currency = appointment ? appointment.currency : state.price.currency;
  $("#bookSummary").innerHTML = `
    <div class="summary-doctor">
      <span class="avatar avatar-lg" style="${avatarStyle(doctor.name)}">${initials(doctor.name)}</span>
      <div>
        <h3>Dr. ${escapeHtml(doctor.name.replace(/^dr\.?\s+/i, ""))}</h3>
        <div class="doctor-specialty">${escapeHtml(doctor.specialty)}</div>
        <div class="doctor-quals">${escapeHtml(doctor.qualifications || "Verified doctor")}</div>
      </div>
    </div>
    <div class="summary-rows">
      <div class="summary-row"><span>Consultation</span><strong>${state.config.platform.consultMinutes} min video</strong></div>
      <div class="summary-row"><span>When</span><strong>Today</strong></div>
      <div class="summary-row"><span>Follow-up notes</span><strong>In call chat</strong></div>
      <div class="summary-row"><span>Languages</span><strong>${escapeHtml(doctor.languages.slice(0, 2).join(", ") || "English")}</strong></div>
    </div>
    <div class="summary-total"><span>Total</span><strong>${money(amount, currency)}</strong></div>
    <p class="summary-note">${appointment ? "Your price is locked for this booking." : "Local price for your region — not a currency conversion."}</p>`;
  $("#payDoctorName").textContent = doctor.name.replace(/^dr\.?\s+/i, "");
}

function setBookStep(step) {
  state.step = step;
  $("#bookStepDetails").hidden = step !== 1;
  $("#bookStepPay").hidden = step !== 2;
  $("#bookStepDone").hidden = step !== 3;
  $$("#stepper li").forEach((item) => {
    const number = Number(item.getAttribute("data-step"));
    item.classList.toggle("active", number === step);
    item.classList.toggle("done", number < step);
  });
}

async function submitDetails(event) {
  event.preventDefault();
  const error = $("#detailsError");
  error.hidden = true;

  const name = $("#fName").value.trim();
  const phone = $("#fPhone").value.trim();
  const reason = $("#fReason").value.trim();
  const country = $("#fCountry").value;
  const consent = $("#fConsent").checked;

  if (name.length < 2) return showFormError(error, "Please enter your full name.");
  if (!consent) return showFormError(error, "Please accept the consultation terms to continue.");
  if (!state.selectedDoctor) return showFormError(error, "Please choose a doctor first.");

  const button = $("#detailsForm button[type=submit]");
  button.disabled = true;
  button.textContent = "Creating your booking…";
  try {
    const data = await api("/api/appointments", {
      method: "POST",
      body: {
        doctorId: state.selectedDoctor.id,
        name,
        phone,
        reason,
        country,
        tz: timezone(),
      },
    });
    state.appointment = data.appointment;
    state.token = data.token;
    stored("sehat.patient", { name, phone });
    store(STORE_KEY, { id: state.appointment.id, token: state.token });
    renderBookingSummary();
    paintPaymentStep();
    setBookStep(2);
    window.scrollTo({ top: 0, behavior: "smooth" });
  } catch (err) {
    showFormError(error, err.message);
  } finally {
    button.disabled = false;
    button.innerHTML = 'Continue to payment <svg class="icon"><use href="#i-arrow"/></svg>';
  }
}

function showFormError(node, message) {
  node.textContent = message;
  node.hidden = false;
  node.scrollIntoView({ behavior: "smooth", block: "center" });
}

function paintPaymentStep() {
  const appointment = state.appointment;
  if (!appointment) return;
  $$("#bookStepPay [data-price]").forEach((node) => {
    node.textContent = money(appointment.amount, appointment.currency);
  });
  $("#payGateway").textContent = state.config.payment.mode === "razorpay" ? "Secure Razorpay checkout" : "Demo checkout";
  $("#payButton").disabled = false;
  $("#payError").hidden = true;
}

async function payNow() {
  const appointment = state.appointment;
  if (!appointment) return;
  const button = $("#payButton");
  const error = $("#payError");
  error.hidden = true;
  button.disabled = true;
  const original = button.innerHTML;
  button.textContent = "Processing…";

  try {
    if (state.config.payment.mode === "razorpay") {
      await payWithRazorpay(appointment);
    } else {
      await api(`/api/appointments/${appointment.id}/pay`, {
        method: "POST",
        body: { token: state.token },
      });
      state.appointment.status = "paid";
      paymentComplete();
    }
  } catch (err) {
    showFormError(error, err.message || "Payment could not be completed.");
  } finally {
    button.disabled = false;
    button.innerHTML = original;
  }
}

async function payWithRazorpay(appointment) {
  await loadScript("https://checkout.razorpay.com/v1/checkout.js");
  const order = await api(`/api/appointments/${appointment.id}/pay`, {
    method: "POST",
    body: { token: state.token },
  });
  if (!window.Razorpay) throw new Error("Could not load the payment window. Check your connection.");

  await new Promise((resolve, reject) => {
    const checkout = new window.Razorpay({
      key: order.keyId,
      amount: order.amount,
      currency: order.currency,
      order_id: order.orderId,
      name: state.config.platform.name,
      description: `Consultation with Dr. ${state.selectedDoctor.name.replace(/^dr\.?\s+/i, "")}`,
      prefill: {
        name: stored("sehat.patient", {}).name || "",
        contact: stored("sehat.patient", {}).phone || "",
      },
      theme: { color: "#0e7c6b" },
      handler: async (response) => {
        try {
          await api(`/api/appointments/${appointment.id}/verify`, {
            method: "POST",
            body: {
              token: state.token,
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            },
          });
          state.appointment.status = "paid";
          paymentComplete();
          resolve();
        } catch (err) {
          reject(err);
        }
      },
      modal: { ondismiss: () => reject(new Error("Payment window closed before completing.")) },
    });
    checkout.on("payment.failed", (response) => {
      reject(new Error((response.error && response.error.description) || "Payment failed."));
    });
    checkout.open();
  });
}

function loadScript(src) {
  if (state.razorpayScript) return state.razorpayScript;
  state.razorpayScript = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = resolve;
    script.onerror = () => reject(new Error("Could not load the payment provider."));
    document.head.appendChild(script);
  });
  return state.razorpayScript;
}

function paymentComplete() {
  setBookStep(3);
  const ref = $("#doneRef");
  if (ref) ref.textContent = `Reference ${state.appointment.id.slice(0, 10).toUpperCase()}`;
  window.scrollTo({ top: 0, behavior: "smooth" });
  toast("Payment successful — your slot is confirmed.", "ok");
}

/* ------------------------------------------------------------ waiting room */

function stopWaiting() {
  if (state.waitTimer) window.clearInterval(state.waitTimer);
  if (state.waitPoll) window.clearInterval(state.waitPoll);
  state.waitTimer = null;
  state.waitPoll = null;
}

async function showWaitingRoom(id, tokenParam) {
  stopWaiting();
  const saved = stored(STORE_KEY, {});
  let token = tokenParam || state.token || (saved.id === id ? saved.token : null);
  if (!token) {
    toast("Open the confirmation link from your booking to resume.", "error");
    goHome();
    return;
  }
  state.token = token;
  if (!state.appointment || state.appointment.id !== id) {
    try {
      const data = await api(`/api/appointments/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`);
      state.appointment = data.appointment;
    } catch (err) {
      toast(err.message, "error");
      goHome();
      return;
    }
  }
  store(STORE_KEY, { id, token });

  setView("wait");
  $("#siteHeader").hidden = true;
  $("#siteFooter").hidden = true;
  window.scrollTo({ top: 0, behavior: "auto" });

  if (state.appointment.status === "pending") {
    location.hash = `#/book/${state.appointment.doctor.id}`;
    toast("Complete payment to enter the waiting room.", "error");
    return;
  }
  if (state.appointment.status === "in_progress") {
    openCall(id);
    return;
  }
  if (state.appointment.status === "completed" || state.appointment.status === "cancelled") {
    renderWaitClosed();
    return;
  }

  renderWaitingRoom();
  state.waitTimer = window.setInterval(updateWaitClock, 1000);
  updateWaitClock();
  state.waitPoll = window.setInterval(pollWaiting, 3000);
  pollWaiting();
}

function renderWaitingRoom() {
  const appointment = state.appointment;
  const doctor = appointment.doctor;
  $("#waitRef").textContent = appointment.id.slice(0, 10).toUpperCase();
  const chip = $("#waitStatus");
  chip.className = "status-chip";
  chip.innerHTML = '<span class="live-dot"></span> Confirmed · paid';

  $("#waitDoctor").innerHTML = `
    <span class="avatar avatar-xl" style="${avatarStyle(doctor.name)}">${initials(doctor.name)}</span>
    <h3>Dr. ${escapeHtml(doctor.name.replace(/^dr\.?\s+/i, ""))}</h3>
    <p>${escapeHtml(doctor.specialty)} · ${escapeHtml(doctor.qualifications || "Verified doctor")}</p>`;

  $("#waitTitle").textContent = "Waiting for your doctor";
  $("#waitSub").textContent = "Keep this page open. You'll join the video call automatically the moment the doctor starts.";
  $("#joinNow").hidden = true;
  $("#cancelAppt").hidden = false;
  $("#copyLink").hidden = false;

  $("#waitSide").innerHTML = `
    <div class="summary-card">
      <h3>Consultation</h3>
      <div class="summary-rows">
        <div class="summary-row"><span>Patient</span><strong>${escapeHtml(appointment.patientName)}</strong></div>
        <div class="summary-row"><span>Reason</span><strong>${escapeHtml(appointment.reason || "General consultation")}</strong></div>
        <div class="summary-row"><span>Duration</span><strong>${state.config.platform.consultMinutes} min</strong></div>
        <div class="summary-row"><span>Paid</span><strong>${money(appointment.amount, appointment.currency)}</strong></div>
        <div class="summary-row"><span>Booked</span><strong>${formatDate(appointment.createdAt)}</strong></div>
      </div>
      <p class="summary-note">A private, encrypted video room has been reserved for you.</p>
    </div>
    <div class="side-note">
      <svg class="icon"><use href="#i-shield"/></svg>
      <p><strong>Private room.</strong> Only you and your doctor can join. Video never passes through our servers.</p>
    </div>`;
}

function renderWaitClosed() {
  const appointment = state.appointment;
  const cancelled = appointment.status === "cancelled";
  $("#waitStatus").className = `status-chip ${cancelled ? "pending" : ""}`;
  $("#waitStatus").textContent = cancelled ? "Cancelled" : "Completed";
  $("#waitDoctor").innerHTML = `
    <span class="avatar avatar-xl" style="${avatarStyle(appointment.doctor.name)}">${initials(appointment.doctor.name)}</span>
    <h3>Dr. ${escapeHtml(appointment.doctor.name.replace(/^dr\.?\s+/i, ""))}</h3>
    <p>${escapeHtml(appointment.doctor.specialty)}</p>`;
  $("#waitTitle").textContent = cancelled ? "Consultation cancelled" : "Consultation complete";
  $("#waitSub").textContent = cancelled
    ? "This booking was cancelled. You can start a new consultation any time."
    : "Thanks for using the service. You can book another consultation whenever you need one.";
  $("#waitTimer").textContent = appointment.durationSeconds
    ? `Call length ${clock(appointment.durationSeconds)}`
    : "";
  $("#joinNow").hidden = true;
  $("#cancelAppt").hidden = true;
  $("#copyLink").hidden = true;
  $("#waitSide").innerHTML = `
    <div class="summary-card">
      <h3>${cancelled ? "Cancelled booking" : "Visit summary"}</h3>
      <div class="summary-rows">
        <div class="summary-row"><span>Patient</span><strong>${escapeHtml(appointment.patientName)}</strong></div>
        <div class="summary-row"><span>Status</span><strong>${cancelled ? "Cancelled" : "Completed"}</strong></div>
        <div class="summary-row"><span>Paid</span><strong>${money(appointment.amount, appointment.currency)}</strong></div>
      </div>
      <button class="btn btn-primary btn-block" type="button" data-book>Book another consultation</button>
    </div>`;
}

function updateWaitClock() {
  const appointment = state.appointment;
  if (!appointment) return;
  const since = new Date(appointment.paidAt || appointment.createdAt).getTime();
  const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const node = $("#waitTimer");
  if (node && state.view === "wait") node.textContent = clock(seconds);
}

async function pollWaiting() {
  const appointment = state.appointment;
  if (!appointment || state.view !== "wait") return;
  try {
    const [data, presence] = await Promise.all([
      api(`/api/appointments/${encodeURIComponent(appointment.id)}?token=${encodeURIComponent(state.token)}`),
      api(`/api/appointments/${encodeURIComponent(appointment.id)}/presence?token=${encodeURIComponent(state.token)}`),
    ]);
    state.appointment = data.appointment;
    const status = data.appointment.status;
    if (status === "in_progress") {
      stopWaiting();
      openCall(appointment.id);
      return;
    }
    if (status === "completed" || status === "cancelled") {
      renderWaitClosed();
      stopWaiting();
      return;
    }
    const doctorHere = Boolean(presence.peers && presence.peers.doctor);
    const joinBtn = $("#joinNow");
    if (joinBtn) {
      joinBtn.hidden = false;
      joinBtn.innerHTML = doctorHere
        ? 'Join call now <svg class="icon"><use href="#i-video"/></svg>'
        : 'Enter the call room <svg class="icon"><use href="#i-video"/></svg>';
    }
    if (doctorHere) {
      $("#waitTitle").textContent = "Your doctor is in the room";
      $("#waitSub").textContent = "Join the call now — the doctor is waiting for you.";
      $("#waitStatus").innerHTML = '<span class="live-dot"></span> Doctor is here';
    }
  } catch (err) {
    if (err.status === 403) {
      stopWaiting();
      toast("This appointment link is no longer valid.", "error");
      goHome();
    }
  }
}

async function cancelAppointment() {
  if (!state.appointment) return;
  const ok = await confirmDialog({
    title: "Cancel this consultation?",
    message: "The doctor will be notified and your slot released. Refunds follow the platform policy.",
    confirmLabel: "Yes, cancel",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/appointments/${encodeURIComponent(state.appointment.id)}/cancel`, {
      method: "POST",
      body: { token: state.token },
    });
    stopWaiting();
    store(STORE_KEY, null);
    toast("Consultation cancelled.", "ok");
    goHome();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function copyResumeLink() {
  if (!state.appointment) return;
  const link = `${location.origin}/#/wait/${state.appointment.id}?t=${encodeURIComponent(state.token)}`;
  try {
    await navigator.clipboard.writeText(link);
    toast("Resume link copied. Keep it private.", "ok");
  } catch (err) {
    openModal(
      `<div class="modal-head"><h3>Your resume link</h3>
        <button class="icon-btn" type="button" data-modal-close><svg class="icon"><use href="#i-x"/></svg></button></div>
       <div class="modal-body"><p>Anyone with this link can enter your waiting room. Keep it private.</p>
       <input class="input" readonly value="${escapeHtml(link)}"></div>
       <div class="modal-foot"><button class="btn btn-primary" type="button" data-modal-close>Done</button></div>`,
    );
  }
}

/* ---------------------------------------------------------------- the call */

async function openCall(id) {
  if (state.callSession) return;
  if (!state.appointment || state.appointment.id !== id) {
    const saved = stored(STORE_KEY, {});
    const token = state.token || (saved.id === id ? saved.token : null);
    if (!token) {
      toast("Your session expired. Please book again.", "error");
      goHome();
      return;
    }
    try {
      const data = await api(`/api/appointments/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`);
      state.appointment = data.appointment;
      state.token = token;
    } catch (err) {
      toast(err.message, "error");
      goHome();
      return;
    }
  }

  stopWaiting();
  const appointment = state.appointment;
  if (appointment.status === "cancelled") {
    toast("This consultation was cancelled.", "error");
    goHome();
    return;
  }

  const doctor = appointment.doctor;
  const stage = $("#callStage");
  setView("call");
  stage.hidden = false;
  document.body.classList.add("call-active");

  const session = new CallSession({
    appointmentId: appointment.id,
    token: state.token,
    role: "patient",
    iceServers: state.config.rtc.iceServers,
  });
  const ui = mountCallUi(stage, session, {
    peerName: `Dr. ${doctor.name.replace(/^dr\.?\s+/i, "")}`,
    peerSpec: doctor.specialty,
    placeholderText: "Connecting to your doctor…",
    avatarStyle: avatarStyle(doctor.name),
    onHangup: endAppointmentAsPatient,
    onEnded: () => {},
    onClose: leaveCallScreen,
  });
  state.callSession = session;
  state.callUi = ui;

  try {
    await session.start();
    toast("You're in the call room. The doctor will join shortly.", "ok");
  } catch (err) {
    toast(err.message || "Could not start the call.", "error", 6000);
    leaveCallScreen();
  }
}

async function endAppointmentAsPatient() {
  if (!state.appointment) return;
  try {
    await api(`/api/appointments/${encodeURIComponent(state.appointment.id)}/end`, {
      method: "POST",
      body: { token: state.token },
    });
    state.appointment.status = "completed";
  } catch (err) {
    /* the doctor may already have closed it */
  }
}

function leaveCallScreen() {
  if (state.callUi) {
    try { state.callUi.destroy(); } catch (err) { /* ignore */ }
  }
  state.callUi = null;
  state.callSession = null;
  const stage = $("#callStage");
  if (stage) stage.hidden = true;
  const ended = $("[data-call-ended]", stage);
  if (ended) ended.hidden = true;
  stage?.classList.remove("ended");
  const videos = $(".call-videos", stage);
  if (videos) videos.classList.remove("has-remote");
  store(STORE_KEY, null);
  state.appointment = null;
  state.token = null;
  goHome();
  toast("Consultation closed. Take care!", "ok");
}

init();
