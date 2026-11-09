// QueueCare – Stage 4: patient dashboard.
// Used only by pages/patient.html.
//
// Safety rules this file follows:
// - It uses the shared Supabase client from supabaseClient.js (publishable key only).
// - It checks the logged-in user with the Supabase server before showing anything.
//   Logged out? It sends you to login.html. Not a patient? It shows a message instead.
// - It only READS data: tables with select(), plus the read-only
//   get_patient_doctor_directory function for doctors' names. Every change goes through
//   your existing database functions: book_appointment, cancel_appointment and
//   mark_notification_read.
//   Those functions and your RLS policies decide what is allowed, not this file.
// - Every query is filtered to the logged-in user's own id. RLS enforces this too.
// - Text from the database is shown with textContent (never innerHTML),
//   so nothing stored in the database can run as code on the page.
// - It never inserts a profile and never uses localStorage for login.

import { supabase } from "./supabaseClient.js";

// Tells the small backup script in the HTML that this file loaded.
window.__queuecarePatientReady = true;

/* =========================================================
   1. Settings and state
   ========================================================= */

// Your book_appointment function uses Pakistan time to decide what "today" is,
// so the dashboard uses the same time zone. Change both together if it ever changes.
const HOSPITAL_TIME_ZONE = "Asia/Karachi";
const BOOKING_DAYS = 7;           // book_appointment allows today + 6 days
const AUTO_REFRESH_MS = 60_000;   // refresh appointments and notifications every minute

// Status values allowed by the appointments_status_check rule in your database.
const STATUS_INFO = {
  waiting:     { label: "Waiting",     tone: "blue" },
  in_progress: { label: "In progress", tone: "teal" },
  completed:   { label: "Completed",   tone: "green" },
  skipped:     { label: "Skipped",     tone: "amber" },
  cancelled:   { label: "Cancelled",   tone: "rose" },
  no_show:     { label: "No-show",     tone: "grey" },
};
const ACTIVE_STATUSES = ["waiting", "in_progress"];

// Notification types allowed by notifications_type_check.
const NOTIFICATION_ICONS = {
  general: "i-bell",
  appointment: "i-calendar",
  queue: "i-ticket",
  emergency: "i-alert",
};

const VIEW_TITLES = {
  overview: "Overview",
  appointments: "My appointments",
  book: "Book appointment",
  queue: "Queue status",
  notifications: "Notifications",
};

// Everything the page knows, in one place.
const state = {
  user: null,
  profile: null,
  appointments: null,   // null = not loaded yet
  notifications: null,
  departments: null,
  doctors: null,
  errors: { appointments: null, notifications: null, booking: null },
  filter: "upcoming",
  booking: { departmentId: null, doctorId: null, date: null },
  busy: false,          // true while a refresh is running
};

/* =========================================================
   2. Small helpers
   ========================================================= */

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

// Creates an element. Text is always set with textContent (safe).
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

// Creates an icon from the <symbol> list at the top of patient.html.
function icon(id) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${id}`);
  svg.append(use);
  return svg;
}

// Today's date in hospital time, as "YYYY-MM-DD" (the same format as the database).
function todayISO() {
  // The "en-CA" format happens to be YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: HOSPITAL_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

// Adds days to a "YYYY-MM-DD" date string.
function addDays(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return date.toISOString().slice(0, 10);
}

// Formats a "YYYY-MM-DD" date. We read it as UTC so it never shifts by a day.
function formatDate(iso, options = { weekday: "short", day: "numeric", month: "short", year: "numeric" }) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" })
    .format(new Date(Date.UTC(y, m - 1, d)));
}

function formatTime(timestamp) {
  return new Intl.DateTimeFormat("en-GB", {
    hour: "numeric", minute: "2-digit", hour12: true, timeZone: HOSPITAL_TIME_ZONE,
  }).format(new Date(timestamp));
}

// "5 min ago", "Yesterday", "3 Nov"
function timeAgo(timestamp) {
  const seconds = Math.round((Date.now() - new Date(timestamp).getTime()) / 1000);
  if (seconds < 45) return "Just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(new Date(timestamp));
}

// Same format your book_appointment function returns: PREFIX-001
function tokenLabel(prefix, number) {
  const padded = String(number).padStart(3, "0");
  return prefix ? `${prefix}-${padded}` : `#${padded}`;
}

function departmentName(appointment) {
  return appointment.doctor?.department?.name ?? "Department unavailable";
}

// Adds "Dr." in front of a name, unless the name already starts with "Dr" or "Doctor".
// Returns null when there's no usable name, so the caller can use a fallback.
function formatDoctorName(fullName) {
  const name = typeof fullName === "string" ? fullName.trim() : "";
  if (!name) return null;
  return /^(dr|doctor)(\.|\s)/i.test(name) ? name : `Dr. ${name}`;
}

// The doctor's name to show patients, e.g. "Dr. Saad Ahmed".
// Patients can't read the profiles table (RLS), so names come from the
// get_patient_doctor_directory function (stored in state.doctors), matched by doctor id.
// If the name isn't there (directory not loaded yet, or the doctor is no longer
// available), it falls back to the token code, e.g. "Doctor CAR2".
function doctorLabel(doctorId, prefix) {
  const doc = doctorId ? (state.doctors ?? []).find((d) => d.id === doctorId) : null;
  const name = formatDoctorName(doc?.full_name);
  if (name) return name;
  const code = prefix ?? doc?.token_prefix;
  return code ? `Doctor ${code}` : "Doctor";
}

function isUpcoming(appointment, today = todayISO()) {
  return ACTIVE_STATUSES.includes(appointment.status) && appointment.appointment_date >= today;
}

function statusBadge(status) {
  const info = STATUS_INFO[status] ?? { label: status, tone: "grey" };
  const badge = el("span", `status status--${info.tone}`);
  badge.append(el("span", "status__dot"), document.createTextNode(info.label));
  return badge;
}

// Turns Supabase errors into plain English. The original goes to the console.
function friendlyError(error, fallback = "Something went wrong. Please try again.") {
  console.error("[QueueCare] Error:", error);
  if (!error) return fallback;

  const message = error.message ?? "";
  const isNetwork =
    !navigator.onLine ||
    error.status === 0 ||
    /failed to fetch|network|load failed/i.test(message);
  if (isNetwork) return "Can't reach the server. Check your internet connection and try again.";

  if (error.code === "42501") return "You don't have permission to do that.";
  if (error.code === "PGRST301" || /jwt/i.test(message)) return "Your session has expired. Please log in again.";

  // Your database functions raise clear messages ("Doctor not found or unavailable",
  // "You already have an active booking with this doctor", ...). Those are code P0001,
  // and they're written for people, so we show them as they are.
  if (error.code === "P0001" && message) return message.endsWith(".") ? message : `${message}.`;

  return fallback;
}

/* ---------- Toasts (small pop-up messages) ---------- */

function toast(type, message) {
  const box = $("#toasts");
  const item = el("div", `toast toast--${type}`);
  item.setAttribute("role", type === "error" ? "alert" : "status");
  const iconId = type === "success" ? "i-check" : type === "error" ? "i-alert" : "i-bell";
  item.append(icon(iconId), el("p", "toast__text", message));

  const close = el("button", "toast__close");
  close.type = "button";
  close.setAttribute("aria-label", "Dismiss");
  close.append(icon("i-x"));
  close.addEventListener("click", () => removeToast(item));
  item.append(close);

  box.append(item);
  setTimeout(() => removeToast(item), type === "error" ? 8000 : 5000);
}

function removeToast(item) {
  if (!item.isConnected || item.classList.contains("is-leaving")) return;
  item.classList.add("is-leaving");
  item.addEventListener("animationend", () => item.remove(), { once: true });
  setTimeout(() => item.remove(), 400); // backup if animations are turned off
}

/* ---------- Loading, empty and error blocks ---------- */

function skeleton(rows = 3, className = "skeleton-row") {
  const wrap = el("div", "skeleton");
  wrap.setAttribute("aria-hidden", "true");
  for (let i = 0; i < rows; i++) wrap.append(el("div", className));
  return wrap;
}

function emptyState({ iconId, title, text, action }) {
  const box = el("div", "empty");
  const iconWrap = el("span", "empty__icon");
  iconWrap.append(icon(iconId));
  box.append(iconWrap, el("p", "empty__title", title));
  if (text) box.append(el("p", "empty__text", text));
  if (action) {
    const link = el("a", "btn btn--ghost empty__action", action.label);
    link.href = action.href;
    box.append(link);
  }
  return box;
}

function errorState(message, onRetry) {
  const box = el("div", "empty empty--error");
  box.setAttribute("role", "alert");
  const iconWrap = el("span", "empty__icon");
  iconWrap.append(icon("i-alert"));
  box.append(iconWrap, el("p", "empty__title", "Couldn't load this"), el("p", "empty__text", message));
  const retry = el("button", "btn btn--ghost empty__action", "Try again");
  retry.type = "button";
  retry.addEventListener("click", onRetry);
  box.append(retry);
  return box;
}

function setButtonLoading(button, isLoading, loadingText) {
  const label = button.querySelector(".btn__label");
  if (!button.dataset.label && label) button.dataset.label = label.textContent;
  button.disabled = isLoading;
  button.classList.toggle("is-loading", isLoading);
  button.setAttribute("aria-busy", String(isLoading));
  if (label) label.textContent = isLoading ? loadingText : button.dataset.label;
}

/* =========================================================
   3. Session and role check (runs first)
   ========================================================= */

let leaving = false;
function goToLogin() {
  if (leaving) return; // sign-out can trigger this twice; only navigate once
  leaving = true;
  // replace() so the Back button doesn't return to a dashboard you can't use.
  window.location.replace("./login.html");
}

function showBlocked(title, text, { signOut = true } = {}) {
  $("#boot").hidden = true;
  $("#app").hidden = true;
  $("#blocked-title").textContent = title;
  $("#blocked-text").textContent = text;
  // The main button either signs you out or reloads the page to try again.
  const action = $("#blocked-action");
  action.textContent = signOut ? "Sign out" : "Try again";
  action.onclick = signOut ? () => signOutFrom(action) : () => window.location.reload();
  $("#blocked").hidden = false;
  $("#blocked-title").focus();
}

async function checkAccess() {
  // getUser() asks the Supabase server to confirm the login is real and still valid.
  // (getSession() alone only reads what's saved in this browser.)
  const { data: userData, error: userError } = await supabase.auth.getUser();

  if (userError || !userData?.user) {
    const offline = userError && /failed to fetch|network/i.test(userError.message ?? "");
    if (offline) {
      showBlocked("Can't reach QueueCare",
        "Check your internet connection, then try again.", { signOut: false });
      return false;
    }
    goToLogin();
    return false;
  }

  state.user = userData.user;
  $("#boot-text").textContent = "Loading your profile…";

  // Read ONLY this user's own profile row.
  const { data: profile, error: profileError } = await supabase
    .from("profiles")
    .select("full_name, role")
    .eq("id", state.user.id)
    .maybeSingle();

  if (profileError) {
    showBlocked("Couldn't load your profile", friendlyError(profileError,
      "Your profile couldn't be loaded right now. Please try again."), { signOut: false });
    return false;
  }

  if (!profile) {
    showBlocked("Profile not found",
      "You're signed in, but no profile was found for this account. Please contact the hospital.");
    return false;
  }

  if (profile.role !== "patient") {
    showBlocked("This area is for patients",
      `You're signed in as a ${profile.role}. The patient dashboard is only for patient accounts.`);
    return false;
  }

  state.profile = profile;
  return true;
}

/* =========================================================
   4. Loading data (read-only queries)
   ========================================================= */

async function loadAppointments() {
  // The doctor:doctors(...) part follows the doctor_id link to the doctors table,
  // and department:departments(name) follows that doctor's department_id link.
  const { data, error } = await supabase
    .from("appointments")
    .select(`
      id, doctor_id, appointment_date, token_number, status, priority, called_at, created_at,
      doctor:doctors ( token_prefix, department:departments ( name ) )
    `)
    .eq("patient_id", state.user.id)
    .order("appointment_date", { ascending: false })
    .order("token_number", { ascending: true });

  if (error) {
    state.errors.appointments = friendlyError(error, "Your appointments couldn't be loaded.");
    return;
  }
  state.errors.appointments = null;
  state.appointments = data ?? [];
}

async function loadNotifications() {
  const { data, error } = await supabase
    .from("notifications")
    .select("id, title, message, type, is_read, created_at")
    .eq("user_id", state.user.id)
    .order("created_at", { ascending: false })
    .limit(50);

  if (error) {
    state.errors.notifications = friendlyError(error, "Your notifications couldn't be loaded.");
    return;
  }
  state.errors.notifications = null;
  state.notifications = data ?? [];
}

async function loadBookingOptions() {
  // Doctors come from your get_patient_doctor_directory function. It returns only
  // available doctors, with id, department_id, token_prefix, avg_consult_minutes
  // and full_name, so patients never read the profiles table directly.
  const [departments, doctors] = await Promise.all([
    supabase.from("departments").select("id, name, description").order("name"),
    supabase.rpc("get_patient_doctor_directory"),
  ]);

  const error = departments.error || doctors.error;
  if (error) {
    state.errors.booking = friendlyError(error, "Departments and doctors couldn't be loaded.");
    return;
  }
  state.errors.booking = null;
  state.departments = departments.data ?? [];
  state.doctors = Array.isArray(doctors.data) ? doctors.data : [];
}

// Redraws the parts of the dashboard that show doctors' names on appointments.
// Called after the doctor directory loads, so names replace the "Doctor CAR2" fallback.
function renderDoctorNames() {
  renderNextAppointment();
  renderAppointments();
  renderQueue();
}

// Reloads appointments and notifications, then redraws.
// quiet = true for the automatic refresh (no loading skeletons).
async function refresh({ quiet = false } = {}) {
  if (state.busy) return;
  state.busy = true;
  const btn = $("#refresh-btn");
  btn.classList.add("is-spinning");
  if (!quiet) {
    state.appointments = null;
    state.notifications = null;
    renderAll();
  }
  try {
    await Promise.all([loadAppointments(), loadNotifications()]);
  } catch (err) {
    // Only reached if something unexpected is thrown (normally errors come back in "error").
    const message = friendlyError(err);
    state.errors.appointments = state.errors.appointments ?? message;
    state.errors.notifications = state.errors.notifications ?? message;
  } finally {
    state.busy = false;
    btn.classList.remove("is-spinning");
    $("#queue-updated").textContent = `Updated ${formatTime(new Date())}`;
    renderAll();
  }
}

/* =========================================================
   5. Drawing each section
   ========================================================= */

function renderAll() {
  renderStats();
  renderNextAppointment();
  renderRecentNotifications();
  renderAppointments();
  renderQueue();
  renderNotifications();
  renderUnreadCount();
}

/* ---------- Welcome ---------- */

function renderWelcome() {
  const fullName = state.profile.full_name?.trim() || "Patient";
  const firstName = fullName.split(/\s+/)[0];
  const initials = fullName.split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase();

  $$("[data-full-name]").forEach((n) => (n.textContent = fullName));
  $$("[data-first-name]").forEach((n) => (n.textContent = firstName));
  $$("[data-initials]").forEach((n) => (n.textContent = initials || "P"));

  const hour = new Date().getHours();
  $("#greeting").textContent = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  $("#today-label").textContent = formatDate(todayISO(), { weekday: "long", day: "numeric", month: "long" });
  document.title = `${firstName}'s dashboard | QueueCare`;
}

/* ---------- Overview numbers ---------- */

function renderStats() {
  const list = state.appointments;
  const cards = $$("#stats .stat");

  if (!list) {
    cards.forEach((c) => c.classList.add("is-loading"));
    return;
  }
  cards.forEach((c) => c.classList.remove("is-loading"));

  const today = todayISO();
  const counts = {
    total: list.length,
    upcoming: list.filter((a) => isUpcoming(a, today)).length,
    completed: list.filter((a) => a.status === "completed").length,
    cancelled: list.filter((a) => a.status === "cancelled").length,
  };

  for (const card of cards) {
    const valueEl = card.querySelector("[data-value]");
    if (state.errors.appointments) {
      valueEl.textContent = "–";
      continue;
    }
    countUp(valueEl, counts[card.dataset.stat]);
  }
}

// Animates a number from its current value to the new one.
function countUp(node, target) {
  const start = Number(node.textContent) || 0;
  if (start === target) { node.textContent = String(target); return; }
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduceMotion) { node.textContent = String(target); return; }

  const duration = 700;
  const t0 = performance.now();
  function step(now) {
    const p = Math.min(1, (now - t0) / duration);
    const eased = 1 - Math.pow(1 - p, 3);
    node.textContent = String(Math.round(start + (target - start) * eased));
    if (p < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

/* ---------- Overview: next appointment ---------- */

function renderNextAppointment() {
  const box = $("#next-appointment");
  box.replaceChildren();

  if (state.errors.appointments) {
    box.append(errorState(state.errors.appointments, () => refresh()));
    return;
  }
  if (!state.appointments) { box.append(skeleton(1, "skeleton-card")); return; }

  // The earliest upcoming one (list is newest first, so we sort a copy).
  const today = todayISO();
  const next = state.appointments
    .filter((a) => isUpcoming(a, today))
    .sort((a, b) => a.appointment_date.localeCompare(b.appointment_date) || a.token_number - b.token_number)[0];

  if (!next) {
    box.append(emptyState({
      iconId: "i-calendar",
      title: "No upcoming appointments",
      text: "When you book a visit, it will show up here.",
      action: { label: "Book appointment", href: "#book" },
    }));
    return;
  }

  const card = el("div", "next-card");
  const tokenBox = el("div", "next-card__token");
  tokenBox.append(el("span", "next-card__token-label", "Token"),
    el("span", "token", tokenLabel(next.doctor?.token_prefix, next.token_number)));

  const info = el("div", "next-card__info");
  const when = next.appointment_date === today ? "Today" : formatDate(next.appointment_date);
  info.append(el("p", "next-card__title", departmentName(next)),
    el("p", "next-card__meta", `${doctorLabel(next.doctor_id, next.doctor?.token_prefix)} · ${when}`));
  const badges = el("div", "badges");
  badges.append(statusBadge(next.status));
  if (next.priority === "emergency") badges.append(priorityBadge());
  info.append(badges);

  card.append(tokenBox, info);
  box.append(card);
}

function priorityBadge() {
  const badge = el("span", "status status--emergency");
  badge.append(el("span", "status__dot"), document.createTextNode("Emergency priority"));
  return badge;
}

/* ---------- Overview: latest notifications ---------- */

function renderRecentNotifications() {
  const box = $("#recent-notifications");
  box.replaceChildren();

  if (state.errors.notifications) {
    box.append(errorState(state.errors.notifications, () => refresh()));
    return;
  }
  if (!state.notifications) { box.append(skeleton(3, "skeleton-line")); return; }

  if (state.notifications.length === 0) {
    box.append(emptyState({ iconId: "i-bell", title: "No updates yet", text: "Booking and queue updates will appear here." }));
    return;
  }

  const list = el("ul", "mini-list");
  for (const n of state.notifications.slice(0, 3)) {
    const item = el("li", `mini-list__item${n.is_read ? "" : " is-unread"}`);
    const text = el("div", "mini-list__text");
    text.append(el("p", "mini-list__title", n.title), el("p", "mini-list__meta", timeAgo(n.created_at)));
    item.append(el("span", "unread-dot"), text);
    list.append(item);
  }
  box.append(list);
}

/* ---------- My appointments ---------- */

function renderAppointments() {
  const box = $("#appointment-list");
  box.replaceChildren();

  $$("[data-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.filter === state.filter)));

  if (state.errors.appointments) {
    box.append(errorState(state.errors.appointments, () => refresh()));
    return;
  }
  if (!state.appointments) { box.append(skeleton(3)); return; }

  const today = todayISO();
  let rows = state.appointments;
  if (state.filter === "upcoming") {
    // Soonest first
    rows = rows.filter((a) => isUpcoming(a, today))
      .sort((a, b) => a.appointment_date.localeCompare(b.appointment_date) || a.token_number - b.token_number);
  } else if (state.filter === "past") {
    rows = rows.filter((a) => !isUpcoming(a, today));
  }

  if (rows.length === 0) {
    const messages = {
      upcoming: ["No upcoming appointments", "Book a visit and it will appear here."],
      past: ["No past appointments", "Completed, cancelled and earlier visits will appear here."],
      all: ["You haven't booked anything yet", "Your first booking takes less than a minute."],
    }[state.filter];
    box.append(emptyState({
      iconId: "i-calendar", title: messages[0], text: messages[1],
      action: state.filter === "past" ? null : { label: "Book appointment", href: "#book" },
    }));
    return;
  }

  rows.forEach((a, i) => box.append(appointmentRow(a, i, today)));
}

function appointmentRow(a, index, today) {
  const row = el("article", "appt");
  row.style.setProperty("--i", String(Math.min(index, 8))); // staggered fade-in

  const day = a.appointment_date.slice(8, 10);
  const dateBox = el("div", `appt__date${a.appointment_date === today ? " is-today" : ""}`);
  dateBox.append(
    el("span", "appt__day", String(Number(day))),
    el("span", "appt__month", formatDate(a.appointment_date, { month: "short" })),
  );
  dateBox.setAttribute("aria-hidden", "true");

  const info = el("div", "appt__info");
  info.append(el("h3", "appt__title", departmentName(a)));
  const meta = el("p", "appt__meta");
  meta.append(icon("i-stethoscope"), document.createTextNode(doctorLabel(a.doctor_id, a.doctor?.token_prefix)),
    el("span", "appt__sep", "·"),
    document.createTextNode(a.appointment_date === today ? "Today" : formatDate(a.appointment_date)));
  info.append(meta);

  const side = el("div", "appt__side");
  const token = el("span", "token-chip", tokenLabel(a.doctor?.token_prefix, a.token_number));
  token.setAttribute("aria-label", `Token ${token.textContent}`);
  const badges = el("div", "badges");
  badges.append(statusBadge(a.status));
  if (a.priority === "emergency") badges.append(priorityBadge());
  side.append(token, badges);

  row.append(dateBox, info, side);

  // cancel_appointment only accepts appointments whose status is "waiting".
  // (The empty actions box keeps every row lined up when there's no button.)
  const actions = el("div", "appt__actions");
  row.append(actions);
  if (a.status === "waiting") {
    const cancel = el("button", "btn btn--ghost btn--sm btn--danger-ghost");
    cancel.type = "button";
    cancel.append(el("span", "btn__spinner"), el("span", "btn__label", "Cancel"));
    cancel.addEventListener("click", () => cancelAppointment(a, cancel));
    actions.append(cancel);
  }
  return row;
}

/* ---------- Queue status ---------- */

function renderQueue() {
  const box = $("#queue-list");
  box.replaceChildren();

  if (state.errors.appointments) {
    box.append(errorState(state.errors.appointments, () => refresh()));
    return;
  }
  if (!state.appointments) { box.append(skeleton(1, "skeleton-card skeleton-card--tall")); return; }

  const today = todayISO();
  // Today's tokens: the ones in progress first, then waiting, then the rest.
  const order = { in_progress: 0, waiting: 1 };
  const todays = state.appointments
    .filter((a) => a.appointment_date === today)
    .sort((a, b) => (order[a.status] ?? 2) - (order[b.status] ?? 2) || a.token_number - b.token_number);

  if (todays.length === 0) {
    const nextLater = state.appointments
      .filter((a) => isUpcoming(a, today))
      .sort((a, b) => a.appointment_date.localeCompare(b.appointment_date))[0];
    box.append(emptyState({
      iconId: "i-ticket",
      title: "No tokens for today",
      text: nextLater
        ? `Your next visit is on ${formatDate(nextLater.appointment_date)} (token ${tokenLabel(nextLater.doctor?.token_prefix, nextLater.token_number)}).`
        : "Book an appointment for today to get a token.",
      action: nextLater ? { label: "View appointments", href: "#appointments" } : { label: "Book appointment", href: "#book" },
    }));
    return;
  }

  todays.forEach((a) => box.append(queueCard(a)));
}

function queueCard(a) {
  const card = el("article", `queue-ticket queue-ticket--${a.status}`);

  const head = el("div", "queue-ticket__head");
  head.append(el("p", "queue-ticket__dept", departmentName(a)), statusBadge(a.status));

  const token = el("p", "token token--big queue-ticket__token", tokenLabel(a.doctor?.token_prefix, a.token_number));

  const messages = {
    waiting: "You're in the queue. Please stay nearby. We'll notify you when the doctor calls your token.",
    in_progress: "It's your turn! Please go to the doctor now.",
    completed: "This visit is complete. Thank you for visiting.",
    skipped: "Your token was skipped. Please speak to the reception desk.",
    cancelled: "This appointment was cancelled.",
    no_show: "You were marked as not present. Please speak to the reception desk.",
  };
  const message = el("p", "queue-ticket__msg", messages[a.status] ?? "");

  const foot = el("div", "queue-ticket__foot");
  const doctor = el("span", "queue-ticket__meta");
  doctor.append(icon("i-stethoscope"), document.createTextNode(doctorLabel(a.doctor_id, a.doctor?.token_prefix)));
  foot.append(doctor);
  if (a.called_at) {
    const called = el("span", "queue-ticket__meta");
    called.append(icon("i-clock"), document.createTextNode(`Called at ${formatTime(a.called_at)}`));
    foot.append(called);
  }
  if (a.priority === "emergency") foot.append(priorityBadge());

  card.append(head, token, message, foot);
  return card;
}

/* ---------- Notifications ---------- */

function renderUnreadCount() {
  const unread = state.notifications?.filter((n) => !n.is_read).length ?? 0;
  $$("[data-unread-count]").forEach((n) => {
    n.textContent = unread > 9 ? "9+" : String(unread);
    n.hidden = unread === 0;
  });
  $$("[data-unread-dot]").forEach((n) => (n.hidden = unread === 0));
  $("#mark-all-read").hidden = unread === 0;
}

function renderNotifications() {
  const box = $("#notification-list");
  box.replaceChildren();

  if (state.errors.notifications) {
    box.append(errorState(state.errors.notifications, () => refresh()));
    return;
  }
  if (!state.notifications) { box.append(skeleton(4)); return; }

  if (state.notifications.length === 0) {
    box.append(emptyState({
      iconId: "i-bell",
      title: "You're all caught up",
      text: "We'll let you know here when your booking changes or the doctor calls your token.",
    }));
    return;
  }

  state.notifications.forEach((n, i) => box.append(notificationRow(n, i)));
}

function notificationRow(n, index) {
  const row = el("article", `notice notice--${n.type}${n.is_read ? "" : " is-unread"}`);
  row.style.setProperty("--i", String(Math.min(index, 8)));

  const iconWrap = el("span", "notice__icon");
  iconWrap.append(icon(NOTIFICATION_ICONS[n.type] ?? "i-bell"));

  const body = el("div", "notice__body");
  const top = el("div", "notice__top");
  top.append(el("h3", "notice__title", n.title), el("time", "notice__time", timeAgo(n.created_at)));
  top.lastChild.dateTime = n.created_at;
  body.append(top, el("p", "notice__text", n.message));

  row.append(iconWrap, body);

  if (!n.is_read) {
    const mark = el("button", "btn btn--ghost btn--sm notice__mark");
    mark.type = "button";
    mark.append(el("span", "btn__spinner"), el("span", "btn__label", "Mark as read"));
    mark.addEventListener("click", () => markRead(n, mark));
    row.append(mark);
  } else {
    row.append(el("span", "notice__read", "Read"));
  }
  return row;
}

/* =========================================================
   6. Actions (these call your existing database functions)
   ========================================================= */

/* ---------- Cancel ---------- */

function confirmDialog(text) {
  const dialog = $("#confirm-dialog");
  $("#confirm-text").textContent = text;
  return new Promise((resolve) => {
    // Fallback for very old browsers without <dialog>
    if (typeof dialog.showModal !== "function") {
      resolve(window.confirm(text));
      return;
    }
    dialog.returnValue = "";
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true });
    dialog.showModal();
  });
}

async function cancelAppointment(a, button) {
  const label = tokenLabel(a.doctor?.token_prefix, a.token_number);
  const ok = await confirmDialog(
    `Token ${label} for ${departmentName(a)} on ${formatDate(a.appointment_date)} will be cancelled. This can't be undone.`,
  );
  if (!ok) return;

  setButtonLoading(button, true, "Cancelling…");
  try {
    const { error } = await supabase.rpc("cancel_appointment", { p_appointment_id: a.id });
    if (error) {
      toast("error", friendlyError(error, "This appointment couldn't be cancelled."));
      setButtonLoading(button, false);
      await refresh({ quiet: true }); // the status may have changed (for example, you were just called)
      return;
    }
    toast("success", `Appointment ${label} was cancelled.`);
    await refresh({ quiet: true });
  } catch (err) {
    toast("error", friendlyError(err));
    setButtonLoading(button, false);
  }
}

/* ---------- Mark notifications as read ---------- */

async function markRead(n, button) {
  setButtonLoading(button, true, "Saving…");
  try {
    const { error } = await supabase.rpc("mark_notification_read", { p_notification_id: n.id });
    if (error) {
      toast("error", friendlyError(error, "Couldn't mark this as read."));
      setButtonLoading(button, false);
      return;
    }
    n.is_read = true;
    renderNotifications();
    renderRecentNotifications();
    renderUnreadCount();
  } catch (err) {
    toast("error", friendlyError(err));
    setButtonLoading(button, false);
  }
}

// There's no "mark all" function in the database, so we call mark_notification_read
// once for each unread notification, one after another.
async function markAllRead() {
  const button = $("#mark-all-read");
  const unread = (state.notifications ?? []).filter((n) => !n.is_read);
  if (unread.length === 0) return;

  setButtonLoading(button, true, "Saving…");
  let failed = 0;
  for (const n of unread) {
    const { error } = await supabase.rpc("mark_notification_read", { p_notification_id: n.id });
    if (error) { failed++; console.error("[QueueCare] mark_notification_read failed:", error); }
    else n.is_read = true;
  }
  setButtonLoading(button, false);

  if (failed) toast("error", `${failed} notification${failed > 1 ? "s" : ""} couldn't be marked as read. Please try again.`);
  else toast("success", "All notifications marked as read.");
  renderNotifications();
  renderRecentNotifications();
  renderUnreadCount();
}

/* ---------- Booking ---------- */

function renderBooking() {
  const deptBox = $("#department-options");
  deptBox.replaceChildren();

  if (state.errors.booking) {
    deptBox.append(errorState(state.errors.booking, async () => {
      state.errors.booking = null;
      state.departments = null;
      renderBooking();
      await loadBookingOptions();
      renderBooking();
      renderDoctorNames();
    }));
    return;
  }
  if (!state.departments) { deptBox.append(skeleton(3, "skeleton-option")); return; }

  if (state.departments.length === 0) {
    deptBox.append(emptyState({ iconId: "i-building", title: "No departments yet", text: "The hospital hasn't added any departments. Please check back later." }));
    return;
  }

  for (const dept of state.departments) {
    const available = state.doctors.filter((d) => d.department_id === dept.id).length;
    const option = optionCard({
      name: "department",
      value: dept.id,
      iconId: "i-building",
      title: dept.name,
      text: dept.description || (available ? `${available} doctor${available > 1 ? "s" : ""} available` : "No doctors available right now"),
      checked: state.booking.departmentId === dept.id,
    });
    deptBox.append(option);
  }
  renderDoctors();
  renderDates();
  updateBookingSummary();
}

// One selectable card (a styled radio button, so keyboards and screen readers work).
function optionCard({ name, value, iconId, title, text, checked }) {
  const label = el("label", "option");
  const input = el("input", "option__input");
  input.type = "radio";
  input.name = name;
  input.value = value;
  input.checked = Boolean(checked);

  const iconWrap = el("span", "option__icon");
  iconWrap.append(icon(iconId));
  const textWrap = el("span", "option__text");
  textWrap.append(el("span", "option__title", title));
  if (text) textWrap.append(el("span", "option__sub", text));
  const tick = el("span", "option__tick");
  tick.append(icon("i-check"));

  label.append(input, iconWrap, textWrap, tick);
  return label;
}

function renderDoctors() {
  const box = $("#doctor-options");
  const step = $("#doctor-step");
  box.replaceChildren();

  if (!state.booking.departmentId) {
    step.disabled = true;
    box.append(el("p", "hint-text", "Choose a department first."));
    return;
  }
  step.disabled = false;

  const doctors = state.doctors.filter((d) => d.department_id === state.booking.departmentId);
  if (doctors.length === 0) {
    box.append(emptyState({ iconId: "i-stethoscope", title: "No doctors available", text: "No doctor in this department is taking bookings right now. Try another department." }));
    return;
  }

  for (const doc of doctors) {
    box.append(optionCard({
      name: "doctor",
      value: doc.id,
      iconId: "i-stethoscope",
      title: doctorLabel(doc.id, doc.token_prefix),
      text: `About ${doc.avg_consult_minutes} min per patient`,
      checked: state.booking.doctorId === doc.id,
    }));
  }
}

function renderDates() {
  const box = $("#date-options");
  const step = $("#date-step");
  box.replaceChildren();
  step.disabled = !state.booking.doctorId;

  const today = todayISO();
  for (let i = 0; i < BOOKING_DAYS; i++) {
    const iso = addDays(today, i);
    const label = el("label", "date-chip");
    const input = el("input", "option__input");
    input.type = "radio";
    input.name = "date";
    input.value = iso;
    input.checked = state.booking.date === iso;

    const top = i === 0 ? "Today" : i === 1 ? "Tomorrow" : formatDate(iso, { weekday: "short" });
    label.append(input,
      el("span", "date-chip__top", top),
      el("span", "date-chip__day", formatDate(iso, { day: "numeric" })),
      el("span", "date-chip__month", formatDate(iso, { month: "short" })));
    box.append(label);
  }
}

// Finds an active booking with the same doctor and day (your function blocks these).
function existingActiveBooking() {
  const { doctorId, date } = state.booking;
  return (state.appointments ?? []).find((a) =>
    a.doctor_id === doctorId && a.appointment_date === date && ACTIVE_STATUSES.includes(a.status));
}

function updateBookingSummary() {
  const { departmentId, doctorId, date } = state.booking;
  const submit = $("#book-submit");
  const text = $("#book-summary-text");
  const ready = Boolean(departmentId && doctorId && date);
  submit.disabled = !ready;
  text.classList.remove("is-warning");

  if (!ready) {
    text.textContent = "Pick a department, doctor and day to continue.";
    return;
  }
  const dept = state.departments.find((d) => d.id === departmentId);
  const doc = state.doctors.find((d) => d.id === doctorId);
  text.textContent = `${dept?.name ?? "Department"} · ${doctorLabel(doc?.id, doc?.token_prefix)} · ${formatDate(date, { weekday: "long", day: "numeric", month: "long" })}`;

  if (existingActiveBooking()) {
    text.textContent += " (you already have an active booking with this doctor on this day)";
    text.classList.add("is-warning");
  }
}

async function submitBooking(event) {
  event.preventDefault();
  const submit = $("#book-submit");
  if (submit.disabled) return;

  const { departmentId, doctorId, date } = state.booking;
  if (!departmentId || !doctorId || !date) return;

  // Date must still be inside the allowed window (the page may have been open overnight).
  const today = todayISO();
  if (date < today || date > addDays(today, BOOKING_DAYS - 1)) {
    toast("error", "That day is no longer available. Please pick another day.");
    state.booking.date = null;
    renderDates();
    updateBookingSummary();
    return;
  }

  setButtonLoading(submit, true, "Booking…");
  try {
    // Exact parameters of your function: book_appointment(p_doctor_id uuid, p_appointment_date date)
    const { data, error } = await supabase.rpc("book_appointment", {
      p_doctor_id: doctorId,
      p_appointment_date: date,
    });

    if (error) {
      toast("error", friendlyError(error, "Your appointment couldn't be booked."));
      // A doctor may have just become unavailable, so reload the choices.
      if (/unavailable/i.test(error.message ?? "")) {
        await loadBookingOptions();
        state.booking.doctorId = null;
        renderBooking();
        renderDoctorNames();
      }
      return;
    }

    // The function returns a table, so Supabase gives us a list with one row.
    const booked = Array.isArray(data) ? data[0] : data;
    showBookingSuccess(booked);
    toast("success", `Booked! Your token is ${$("#success-token").textContent}.`);
    await refresh({ quiet: true });
  } catch (err) {
    toast("error", friendlyError(err));
  } finally {
    setButtonLoading(submit, false);
    updateBookingSummary();
  }
}

function showBookingSuccess(booked) {
  const dept = state.departments.find((d) => d.id === state.booking.departmentId);
  const doc = state.doctors.find((d) => d.id === state.booking.doctorId);
  const date = booked?.appointment_date ?? state.booking.date;

  $("#success-token").textContent = booked?.token_label ?? tokenLabel(doc?.token_prefix, booked?.token_number ?? 0);
  $("#success-text").textContent =
    `${dept?.name ?? "Your department"} · ${doctorLabel(doc?.id, doc?.token_prefix)} · ${formatDate(date, { weekday: "long", day: "numeric", month: "long" })}`;

  $("#book-form").hidden = true;
  $("#book-success").hidden = false;
  $("#book-success .book-success__title").focus();
}

function resetBooking() {
  state.booking = { departmentId: null, doctorId: null, date: null };
  $("#book-success").hidden = true;
  $("#book-form").hidden = false;
  renderBooking();
}

/* =========================================================
   7. Navigation between sections (#overview, #book, ...)
   ========================================================= */

function currentView() {
  const name = window.location.hash.slice(1);
  return VIEW_TITLES[name] ? name : "overview";
}

function showView({ focus = true } = {}) {
  const name = currentView();
  for (const section of $$("[data-view]")) {
    const active = section.dataset.view === name;
    section.hidden = !active;
    if (active) {
      // Restart the fade-in animation
      section.classList.remove("is-entering");
      void section.offsetWidth;
      section.classList.add("is-entering");
    }
  }
  for (const link of $$("[data-nav]")) {
    if (link.dataset.nav === name) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  $("#view-heading").textContent = VIEW_TITLES[name];
  window.scrollTo({ top: 0 });

  if (focus) $(`#view-${name} [tabindex="-1"]`)?.focus({ preventScroll: true });
}

/* =========================================================
   8. Sign out
   ========================================================= */

async function signOutFrom(button) {
  button.disabled = true;
  const { error } = await supabase.auth.signOut();
  if (error) {
    button.disabled = false;
    toast("error", friendlyError(error, "Couldn't sign out. Please try again."));
    return;
  }
  goToLogin();
}

/* =========================================================
   9. Start
   ========================================================= */

function wireEvents() {
  window.addEventListener("hashchange", () => showView());

  $$("[data-filter]").forEach((btn) =>
    btn.addEventListener("click", () => { state.filter = btn.dataset.filter; renderAppointments(); }));

  $("#refresh-btn").addEventListener("click", async () => {
    await Promise.all([refresh(), state.errors.booking
      ? loadBookingOptions().then(() => { renderBooking(); renderDoctorNames(); })
      : null]);
    toast("info", "Dashboard updated.");
  });

  $("#mark-all-read").addEventListener("click", markAllRead);

  // Booking choices: one listener for the whole form.
  const form = $("#book-form");
  form.addEventListener("change", (event) => {
    const input = event.target;
    if (input.name === "department") {
      state.booking = { departmentId: input.value, doctorId: null, date: state.booking.date };
      renderDoctors();
      renderDates();
    } else if (input.name === "doctor") {
      state.booking.doctorId = input.value;
      renderDates();
    } else if (input.name === "date") {
      state.booking.date = input.value;
    }
    updateBookingSummary();
  });
  form.addEventListener("submit", submitBooking);
  $("#book-again").addEventListener("click", resetBooking);

  // Automatic refresh every minute, only while the tab is visible.
  setInterval(() => {
    if (document.visibilityState === "visible") refresh({ quiet: true });
  }, AUTO_REFRESH_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refresh({ quiet: true });
  });
}

// Sign-out buttons in the sidebar and top bar.
$$("[data-sign-out]").forEach((btn) => btn.addEventListener("click", () => signOutFrom(btn)));

// If the user signs out in another tab, leave the dashboard here too.
supabase.auth.onAuthStateChange((event) => {
  if (event === "SIGNED_OUT") goToLogin();
});

try {
  const allowed = await checkAccess();
  if (allowed) {
    renderWelcome();
    wireEvents();

    // Show the dashboard straight away with loading placeholders, then fill it in.
    $("#boot").hidden = true;
    $("#app").hidden = false;
    showView({ focus: false });
    renderAll();
    renderBooking();

    await Promise.all([
      refresh({ quiet: true }),
      loadBookingOptions().then(() => { renderBooking(); renderDoctorNames(); }),
    ]);
  }
} catch (err) {
  console.error("[QueueCare] Dashboard failed to start:", err);
  showBlocked("Something went wrong", friendlyError(err, "The dashboard couldn't start. Please refresh the page."), { signOut: false });
}
