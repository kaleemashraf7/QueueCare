// QueueCare – Stage 5: doctor dashboard.
// Used only by pages/doctor.html.
//
// Safety rules this file follows:
// - It uses the shared Supabase client from supabaseClient.js (publishable key only).
// - It checks the logged-in user with the Supabase server before showing anything.
//   Logged out? It sends you to login.html. Not a doctor, or no doctors row? It shows a message.
// - It only READS tables with select(). Every change goes through your existing
//   database functions: update_queue_status and create_emergency_request.
//   Those functions and your RLS policies decide what is allowed, not this file.
// - Every query is filtered to this doctor's own rows. RLS enforces this too.
// - Text from the database is shown with textContent (never innerHTML),
//   so nothing stored in the database can run as code on the page.
// - It never changes the database structure and never uses localStorage for login.
//
// The small helpers in section 2 are copied from patient.js on purpose, so that
// the tested patient dashboard didn't have to change.

import { supabase } from "./supabaseClient.js";

// Tells the small backup script in the HTML that this file loaded.
window.__queuecareDoctorReady = true;

/* =========================================================
   1. Settings and state
   ========================================================= */

// Your database functions use Pakistan time to decide what "today" is,
// so the dashboard uses the same time zone. Change both together if it ever changes.
const HOSPITAL_TIME_ZONE = "Asia/Karachi";
const DAYS_AHEAD = 6;             // patients can book today + 6 days
const AUTO_REFRESH_MS = 30_000;   // refresh the queue every 30 seconds

// Status values allowed by the appointments_status_check rule in your database.
const STATUS_INFO = {
  waiting:     { label: "Waiting",     tone: "blue" },
  in_progress: { label: "With you",    tone: "teal" },
  completed:   { label: "Completed",   tone: "green" },
  skipped:     { label: "Skipped",     tone: "amber" },
  cancelled:   { label: "Cancelled",   tone: "rose" },
  no_show:     { label: "No-show",     tone: "grey" },
};
const ACTIVE_STATUSES = ["waiting", "in_progress"];
const DONE_STATUSES = ["completed", "skipped", "no_show", "cancelled"];

// Status values allowed by emergency_requests_status_check.
const REQUEST_INFO = {
  pending:  { label: "Pending review", tone: "amber" },
  approved: { label: "Approved",       tone: "green" },
  rejected: { label: "Rejected",       tone: "rose" },
};

// Same limits as create_emergency_request (it counts the reason after trimming spaces).
const REASON_MIN = 10;
const REASON_MAX = 500;

// What each button sends to update_queue_status, and what it says afterwards.
// The database only allows: waiting -> in_progress, skipped, no_show; in_progress -> completed.
const ACTIONS = {
  in_progress: { label: "Call in",       busy: "Calling…",   done: (t) => `${t} called in. The patient has been notified.` },
  completed:   { label: "Mark complete", busy: "Saving…",    done: (t) => `${t} marked as completed.` },
  skipped:     { label: "Skip",          busy: "Skipping…",  done: (t) => `${t} was skipped.` },
  no_show:     { label: "No-show",       busy: "Saving…",    done: (t) => `${t} marked as no-show.` },
};

const VIEW_TITLES = {
  overview: "Overview",
  queue: "Today's queue",
  upcoming: "Upcoming",
  requests: "Emergency requests",
};

// Everything the page knows, in one place.
const state = {
  user: null,
  profile: null,
  doctor: null,         // this doctor's row from the doctors table
  appointments: null,   // null = not loaded yet (today and the next 6 days)
  requests: null,       // emergency requests this doctor sent
  errors: { appointments: null, requests: null },
  filter: "active",
  busy: false,          // true while a refresh is running
  acting: false,        // true while a queue action is being sent
  emergencyFor: null,   // the appointment the emergency form is open for
};

/* =========================================================
   2. Small helpers (same as patient.js)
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

// Creates an icon from the <symbol> list at the top of doctor.html.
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

// "8 Nov" for a timestamp, in hospital time.
function formatDay(timestamp) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric", month: "short", timeZone: HOSPITAL_TIME_ZONE,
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
function tokenLabel(number) {
  const padded = String(number).padStart(3, "0");
  const prefix = state.doctor?.token_prefix;
  return prefix ? `${prefix}-${padded}` : `#${padded}`;
}

// Doctors may read the profiles of their own patients (RLS), so names normally show.
// If a profile can't be read, we say so instead of leaving a gap.
function patientName(appointment) {
  return appointment.patient?.full_name?.trim() || "Patient (name unavailable)";
}

function statusBadge(status, info = STATUS_INFO) {
  const item = info[status] ?? { label: status, tone: "grey" };
  const badge = el("span", `status status--${item.tone}`);
  badge.append(el("span", "status__dot"), document.createTextNode(item.label));
  return badge;
}

function priorityBadge() {
  const badge = el("span", "status status--emergency");
  badge.append(el("span", "status__dot"), document.createTextNode("Emergency priority"));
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

  // Your database functions raise clear messages ("Appointment not found or invalid status
  // transition", "Reason must be between 10 and 500 characters", ...). Those are code P0001,
  // and they're written for people, so we show them as they are.
  if (error.code === "P0001" && message) return message.endsWith(".") ? message : `${message}.`;

  return fallback;
}

/* ---------- Toasts (small pop-up messages) ---------- */

function toast(type, message) {
  const box = $("#toasts");
  const item = el("div", `toast toast--${type}`);
  item.setAttribute("role", type === "error" ? "alert" : "status");
  const iconId = type === "success" ? "i-check" : type === "error" ? "i-alert" : "i-ticket";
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

// A small button with an icon, a spinner and a label.
function actionButton(label, className, iconId) {
  const button = el("button", `btn btn--sm ${className}`);
  button.type = "button";
  button.append(el("span", "btn__spinner"));
  if (iconId) button.append(icon(iconId));
  button.append(el("span", "btn__label", label));
  return button;
}

/* =========================================================
   3. Session, role and doctor record check (runs first)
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

  if (profile.role !== "doctor") {
    showBlocked("This area is for doctors",
      `You're signed in as a ${profile.role}. The doctor dashboard is only for doctor accounts.`);
    return false;
  }

  state.profile = profile;
  $("#boot-text").textContent = "Loading your clinic…";

  // A doctor account also needs its own row in the doctors table.
  const doctorError = await loadDoctor();
  if (doctorError) {
    showBlocked("Couldn't load your doctor record", doctorError, { signOut: false });
    return false;
  }
  if (!state.doctor) {
    showBlocked("Your doctor profile isn't set up yet",
      "Your account has the doctor role, but it isn't linked to a doctor record yet. Please ask a manager to add you to the doctors list.");
    return false;
  }
  return true;
}

/* =========================================================
   4. Loading data (read-only queries)
   ========================================================= */

// This doctor's own row. The department:departments(name) part follows the
// department_id link, the same way the patient page does.
// Returns an error message, or null when it worked.
async function loadDoctor() {
  const { data, error } = await supabase
    .from("doctors")
    .select("id, department_id, token_prefix, avg_consult_minutes, is_available, department:departments ( name )")
    .eq("profile_id", state.user.id)
    .maybeSingle();

  if (error) return friendlyError(error, "Your doctor record couldn't be loaded.");
  // During a refresh we keep the row we already have if it suddenly can't be found.
  if (data || !state.doctor) state.doctor = data;
  return null;
}

// Today's and the next 6 days' bookings with this doctor.
// patient:profiles(...) follows the patient_id link. RLS only returns the
// profiles of patients booked with you ("Doctors can view profiles of assigned patients").
async function loadAppointments() {
  const today = todayISO();
  const { data, error } = await supabase
    .from("appointments")
    .select(`
      id, patient_id, appointment_date, token_number, status, priority, called_at, created_at,
      patient:profiles ( full_name, phone )
    `)
    .eq("doctor_id", state.doctor.id)
    .gte("appointment_date", today)
    .lte("appointment_date", addDays(today, DAYS_AHEAD))
    .order("appointment_date", { ascending: true })
    .order("token_number", { ascending: true });

  if (error) {
    state.errors.appointments = friendlyError(error, "Your queue couldn't be loaded.");
    return;
  }
  state.errors.appointments = null;
  state.appointments = data ?? [];
}

// Emergency requests this doctor sent, newest first, with the token and patient name.
// appointment:appointments(...) follows the appointment_id link, then patient:profiles(...)
// follows that appointment's patient_id link.
async function loadRequests() {
  const { data, error } = await supabase
    .from("emergency_requests")
    .select(`
      id, appointment_id, reason, status, review_note, created_at, reviewed_at,
      appointment:appointments ( token_number, appointment_date, patient:profiles ( full_name ) )
    `)
    .eq("requested_by", state.user.id)
    .order("created_at", { ascending: false })
    .limit(50);

  if (error) {
    state.errors.requests = friendlyError(error, "Your emergency requests couldn't be loaded.");
    return;
  }
  state.errors.requests = null;
  state.requests = data ?? [];
}

// Reloads everything, then redraws.
// quiet = true for the automatic refresh (no loading skeletons).
// If a refresh is already running, we wait for it and then load again,
// so the screen always ends up showing the result of your latest action.
let running = null;
async function refresh(options) {
  while (running) await running;
  running = reload(options);
  try { await running; } finally { running = null; }
}

async function reload({ quiet = false } = {}) {
  state.busy = true;
  const btn = $("#refresh-btn");
  btn.classList.add("is-spinning");
  if (!quiet) {
    state.appointments = null;
    state.requests = null;
    renderAll();
  }
  try {
    // The doctor row is reloaded too, in case a manager changed is_available.
    // If only that reload fails, we keep the doctor row we already have.
    await Promise.all([loadDoctor(), loadAppointments(), loadRequests()]);
  } catch (err) {
    // Only reached if something unexpected is thrown (normally errors come back in "error").
    const message = friendlyError(err);
    state.errors.appointments = state.errors.appointments ?? message;
    state.errors.requests = state.errors.requests ?? message;
  } finally {
    state.busy = false;
    btn.classList.remove("is-spinning");
    $("#queue-updated").textContent = `Updated ${formatTime(new Date())}`;
    renderAll();
  }
}

/* =========================================================
   5. Working out the queue
   ========================================================= */

function todaysAppointments() {
  const today = todayISO();
  return (state.appointments ?? []).filter((a) => a.appointment_date === today);
}

// The order the doctor sees: the patient with you first, then waiting patients
// (emergency priority first, then by token number), then everyone who is finished.
// Your database doesn't define a queue order; this is the screen's choice.
function queueOrder(a, b) {
  const group = (x) => (x.status === "in_progress" ? 0 : x.status === "waiting" ? 1 : 2);
  const urgent = (x) => (x.priority === "emergency" ? 0 : 1);
  return group(a) - group(b) ||
    (group(a) === 1 ? urgent(a) - urgent(b) : 0) ||
    a.token_number - b.token_number;
}

function sortedToday() {
  return todaysAppointments().sort(queueOrder);
}

function currentPatient() {
  return todaysAppointments().find((a) => a.status === "in_progress") ?? null;
}

function nextWaiting() {
  return sortedToday().find((a) => a.status === "waiting") ?? null;
}

// A pending request for this appointment? (Then we hide the "Emergency" button.)
function hasPendingRequest(appointmentId) {
  return (state.requests ?? []).some((r) => r.appointment_id === appointmentId && r.status === "pending");
}

// update_queue_status refuses everything while is_available is false.
function canAct() {
  return state.doctor?.is_available === true && !state.acting;
}

/* =========================================================
   6. Drawing each section
   ========================================================= */

function renderAll() {
  renderDoctor();
  renderStats();
  renderNowServing();
  renderNextUp();
  renderQueue();
  renderUpcoming();
  renderRequests();
  renderCounts();
}

/* ---------- Welcome and doctor details ---------- */

function renderWelcome() {
  // Your profiles may already start with "Dr." – we don't add it twice.
  const fullName = state.profile.full_name?.trim() || "Doctor";
  const bareName = fullName.replace(/^dr\.?\s+/i, "");
  const firstName = bareName.split(/\s+/)[0] || "Doctor";
  const initials = bareName.split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase();

  $$("[data-full-name]").forEach((n) => (n.textContent = fullName));
  $$("[data-doctor-name]").forEach((n) => (n.textContent = `Dr. ${firstName}`));
  $$("[data-initials]").forEach((n) => (n.textContent = initials || "D"));

  const hour = new Date().getHours();
  $("#greeting").textContent = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  $("#today-label").textContent = formatDate(todayISO(), { weekday: "long", day: "numeric", month: "long" });
  document.title = `Dr. ${firstName}'s dashboard | QueueCare`;
}

function renderDoctor() {
  const d = state.doctor;
  const department = d.department?.name ?? "Department unavailable";
  $$("[data-doctor-dept]").forEach((n) => (n.textContent = department));
  $("#doctor-summary").textContent =
    `${department} · Token code ${d.token_prefix} · About ${d.avg_consult_minutes} min per patient`;

  const badges = $("#doctor-badges");
  badges.replaceChildren(statusBadge(d.is_available ? "yes" : "no", {
    yes: { label: "Available", tone: "green" },
    no:  { label: "Unavailable", tone: "rose" },
  }));
  $("#unavailable-banner").hidden = d.is_available === true;
}

/* ---------- Overview numbers (today only) ---------- */

function renderStats() {
  const cards = $$("#stats .stat");
  if (!state.appointments && !state.errors.appointments) {
    cards.forEach((c) => c.classList.add("is-loading"));
    return;
  }
  cards.forEach((c) => c.classList.remove("is-loading"));

  const list = todaysAppointments();
  const counts = {
    waiting: list.filter((a) => a.status === "waiting").length,
    in_progress: list.filter((a) => a.status === "in_progress").length,
    completed: list.filter((a) => a.status === "completed").length,
    missed: list.filter((a) => a.status === "skipped" || a.status === "no_show").length,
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

/* ---------- Overview: now serving and next up ---------- */

// Shared layout for the two overview cards.
function patientCard(a, { meta, actions }) {
  const card = el("div", `next-card doc-card${a.priority === "emergency" ? " is-emergency" : ""}`);
  const tokenBox = el("div", "next-card__token");
  tokenBox.append(el("span", "next-card__token-label", "Token"), el("span", "token", tokenLabel(a.token_number)));

  const info = el("div", "next-card__info");
  info.append(el("p", "next-card__title", patientName(a)), el("p", "next-card__meta", meta));
  const badges = el("div", "badges");
  badges.append(statusBadge(a.status));
  if (a.priority === "emergency") badges.append(priorityBadge());
  info.append(badges);
  card.append(tokenBox, info);

  const wrap = el("div", "doc-card-wrap");
  wrap.append(card);
  if (actions.length) {
    const row = el("div", "doc-card__actions");
    row.append(...actions);
    wrap.append(row);
  }
  return wrap;
}

function overviewGuard(box) {
  box.replaceChildren();
  if (state.errors.appointments) {
    box.append(errorState(state.errors.appointments, () => refresh()));
    return false;
  }
  if (!state.appointments) { box.append(skeleton(1, "skeleton-card")); return false; }
  return true;
}

function renderNowServing() {
  const box = $("#now-serving");
  if (!overviewGuard(box)) return;

  const a = currentPatient();
  if (!a) {
    box.append(emptyState({
      iconId: "i-stethoscope",
      title: "No one is with you right now",
      text: nextWaiting() ? "Call in the next patient when you're ready." : "When you call a patient in, they'll show here.",
    }));
    return;
  }

  const actions = [];
  if (state.doctor.is_available) {
    const done = actionButton("Mark complete", "btn--primary", "i-check");
    done.addEventListener("click", () => changeStatus(a, "completed", done));
    actions.push(done);
  }
  const called = a.called_at ? `Called in at ${formatTime(a.called_at)}` : "With you now";
  box.append(patientCard(a, { meta: called + (a.patient?.phone ? ` · ${a.patient.phone}` : ""), actions }));
}

function renderNextUp() {
  const box = $("#next-up");
  if (!overviewGuard(box)) return;

  const a = nextWaiting();
  if (!a) {
    box.append(emptyState({
      iconId: "i-ticket",
      title: "No one is waiting",
      text: "New bookings for today will appear here.",
      action: { label: "See upcoming days", href: "#upcoming" },
    }));
    return;
  }

  const waitingCount = todaysAppointments().filter((x) => x.status === "waiting").length;
  const more = waitingCount > 1 ? ` · ${waitingCount - 1} more waiting` : "";
  const actions = [];
  if (state.doctor.is_available) {
    const call = actionButton("Call in", "btn--primary", "i-play");
    const busyWithSomeone = Boolean(currentPatient());
    call.disabled = busyWithSomeone;
    if (busyWithSomeone) call.title = "Finish the patient who is with you first.";
    call.addEventListener("click", () => changeStatus(a, "in_progress", call));
    actions.push(call);
    if (busyWithSomeone) actions.push(el("p", "hint-text doc-hint", "Finish the patient who is with you first."));
  }
  box.append(patientCard(a, { meta: `Booked at ${formatTime(a.created_at)}${more}`, actions }));
}

/* ---------- Today's queue ---------- */

function renderQueue() {
  const box = $("#queue-list");
  box.replaceChildren();

  $$("[data-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.filter === state.filter)));

  if (state.errors.appointments) {
    box.append(errorState(state.errors.appointments, () => refresh()));
    return;
  }
  if (!state.appointments) { box.append(skeleton(4)); return; }

  let rows = sortedToday();
  if (state.filter === "active") rows = rows.filter((a) => ACTIVE_STATUSES.includes(a.status));
  else if (state.filter === "done") rows = rows.filter((a) => DONE_STATUSES.includes(a.status));

  if (rows.length === 0) {
    const anyToday = todaysAppointments().length > 0;
    const messages = {
      active: anyToday
        ? ["Everyone has been seen", "No one is waiting or with you. New bookings for today will appear here."]
        : ["No patients booked for today", "Patients can book up to 6 days ahead. New bookings appear here automatically."],
      done: ["Nothing finished yet", "Completed, skipped and no-show tokens will move here."],
      all: ["No patients booked for today", "Patients can book up to 6 days ahead. New bookings appear here automatically."],
    }[state.filter];
    box.append(emptyState({
      iconId: "i-ticket", title: messages[0], text: messages[1],
      action: { label: "See upcoming days", href: "#upcoming" },
    }));
    return;
  }

  const someoneWithYou = Boolean(currentPatient());
  rows.forEach((a, i) => box.append(queueRow(a, i, { someoneWithYou })));
}

function queueRow(a, index, { someoneWithYou }) {
  const finished = DONE_STATUSES.includes(a.status);
  const row = el("article",
    `qrow qrow--${a.status}${a.priority === "emergency" ? " is-emergency" : ""}${finished ? " is-done" : ""}`);
  row.style.setProperty("--i", String(Math.min(index, 8))); // staggered fade-in

  const tokenBox = el("div", "qrow__token");
  tokenBox.append(el("span", "qrow__token-label", "Token"), el("span", "qrow__token-value", tokenLabel(a.token_number)));

  const info = el("div", "qrow__info");
  info.append(el("h3", "qrow__name", patientName(a)));
  const meta = el("p", "qrow__meta");
  if (a.patient?.phone) {
    const phone = el("span", "qrow__meta-item");
    phone.append(icon("i-phone"), document.createTextNode(a.patient.phone));
    meta.append(phone);
  }
  const booked = el("span", "qrow__meta-item");
  booked.append(icon("i-clock"), document.createTextNode(`Booked ${formatTime(a.created_at)}`));
  meta.append(booked);
  if (a.called_at) {
    const called = el("span", "qrow__meta-item");
    called.append(icon("i-play"), document.createTextNode(`Called ${formatTime(a.called_at)}`));
    meta.append(called);
  }
  info.append(meta);

  const badges = el("div", "badges qrow__badges");
  badges.append(statusBadge(a.status));
  if (a.priority === "emergency") badges.append(priorityBadge());
  else if (hasPendingRequest(a.id)) badges.append(statusBadge("pending", { pending: { label: "Emergency requested", tone: "amber" } }));

  row.append(tokenBox, info, badges);

  const actions = queueActions(a, { someoneWithYou });
  if (actions) row.append(actions);
  return row;
}

// The buttons a row gets. Only today's tokens, only while you're available,
// and only the moves your update_queue_status function allows.
function queueActions(a, { someoneWithYou }) {
  if (!state.doctor.is_available || !ACTIVE_STATUSES.includes(a.status)) return null;

  const box = el("div", "qrow__actions");

  if (a.status === "waiting") {
    const call = actionButton("Call in", "btn--primary", "i-play");
    call.disabled = someoneWithYou;
    if (someoneWithYou) call.title = "Finish the patient who is with you first.";
    call.addEventListener("click", () => changeStatus(a, "in_progress", call));

    const skip = actionButton("Skip", "btn--ghost", "i-skip");
    skip.addEventListener("click", () => changeStatus(a, "skipped", skip));

    const noShow = actionButton("No-show", "btn--ghost", "i-x");
    noShow.addEventListener("click", () => changeStatus(a, "no_show", noShow));

    box.append(call, skip, noShow);
  } else {
    const done = actionButton("Mark complete", "btn--primary", "i-check");
    done.addEventListener("click", () => changeStatus(a, "completed", done));
    box.append(done);
  }

  // create_emergency_request accepts waiting and in-progress appointments.
  // Hidden when the token already has emergency priority or a request is waiting for review.
  if (a.priority !== "emergency" && !hasPendingRequest(a.id) && !state.errors.requests) {
    const urgent = actionButton("Emergency", "btn--ghost btn--danger-ghost", "i-siren");
    urgent.addEventListener("click", () => openEmergency(a));
    box.append(urgent);
  }
  return box;
}

/* ---------- Upcoming (view-only) ---------- */

function renderUpcoming() {
  const box = $("#upcoming-list");
  box.replaceChildren();

  if (state.errors.appointments) {
    box.append(errorState(state.errors.appointments, () => refresh()));
    return;
  }
  if (!state.appointments) { box.append(skeleton(3)); return; }

  const today = todayISO();
  const later = state.appointments.filter((a) => a.appointment_date > today && a.status !== "cancelled");

  if (later.length === 0) {
    box.append(emptyState({
      iconId: "i-calendar",
      title: "No upcoming bookings",
      text: "Bookings for the next 6 days will show here as patients make them.",
    }));
    return;
  }

  // Group by date (the list is already sorted by date, then token).
  const byDate = new Map();
  for (const a of later) {
    if (!byDate.has(a.appointment_date)) byDate.set(a.appointment_date, []);
    byDate.get(a.appointment_date).push(a);
  }

  let index = 0;
  for (const [date, list] of byDate) {
    const group = el("section", "doc-day");
    group.style.setProperty("--i", String(Math.min(index++, 8)));
    const head = el("div", "doc-day__head");
    const tomorrow = addDays(today, 1);
    head.append(
      el("h3", "doc-day__title", date === tomorrow ? `Tomorrow · ${formatDate(date, { day: "numeric", month: "short" })}` : formatDate(date, { weekday: "long", day: "numeric", month: "short" })),
      el("span", "doc-day__count", `${list.length} ${list.length === 1 ? "patient" : "patients"}`),
    );
    const items = el("ul", "doc-day__list");
    for (const a of list) {
      const item = el("li", "doc-day__item");
      item.append(el("span", "token-chip", tokenLabel(a.token_number)), el("span", "doc-day__name", patientName(a)));
      const badges = el("span", "badges");
      if (a.priority === "emergency") badges.append(priorityBadge());
      badges.append(statusBadge(a.status));
      item.append(badges);
      items.append(item);
    }
    group.append(head, items);
    box.append(group);
  }
}

/* ---------- Emergency requests ---------- */

function renderRequests() {
  const box = $("#request-list");
  box.replaceChildren();

  if (state.errors.requests) {
    box.append(errorState(state.errors.requests, () => refresh()));
    return;
  }
  if (!state.requests) { box.append(skeleton(3)); return; }

  if (state.requests.length === 0) {
    box.append(emptyState({
      iconId: "i-siren",
      title: "No emergency requests yet",
      text: "Use the Emergency button on a waiting or in-progress token to ask a manager for priority.",
      action: { label: "Open today's queue", href: "#queue" },
    }));
    return;
  }

  state.requests.forEach((r, i) => box.append(requestRow(r, i)));
}

function requestRow(r, index) {
  const row = el("article", `req req--${r.status}`);
  row.style.setProperty("--i", String(Math.min(index, 8)));

  const head = el("div", "req__head");
  const who = el("div", "req__who");
  const appt = r.appointment;
  who.append(el("span", "token-chip", appt ? tokenLabel(appt.token_number) : "Token"));
  const name = el("div", "req__name-wrap");
  name.append(
    el("h3", "req__name", appt?.patient?.full_name?.trim() || "Patient (name unavailable)"),
    el("p", "req__meta", appt ? `Appointment ${formatDate(appt.appointment_date)} · Sent ${timeAgo(r.created_at)}` : `Sent ${timeAgo(r.created_at)}`),
  );
  who.append(name);
  head.append(who, statusBadge(r.status, REQUEST_INFO));

  const reason = el("blockquote", "req__reason", r.reason);

  row.append(head, reason);

  if (r.status !== "pending") {
    const review = el("div", "req__review");
    const when = r.reviewed_at ? ` on ${formatDay(r.reviewed_at)} at ${formatTime(r.reviewed_at)}` : "";
    review.append(el("p", "req__review-title", `${REQUEST_INFO[r.status]?.label ?? r.status} by a manager${when}`));
    if (r.review_note) review.append(el("p", "req__review-note", r.review_note));
    row.append(review);
  } else {
    row.append(el("p", "hint-text", "Waiting for a manager to review it."));
  }
  return row;
}

/* ---------- Counters in the menu ---------- */

function renderCounts() {
  const waiting = todaysAppointments().filter((a) => a.status === "waiting").length;
  $$("[data-waiting-count]").forEach((n) => {
    n.textContent = waiting > 99 ? "99+" : String(waiting);
    n.hidden = waiting === 0;
  });
  const pending = (state.requests ?? []).filter((r) => r.status === "pending").length;
  $$("[data-pending-count]").forEach((n) => {
    n.textContent = pending > 9 ? "9+" : String(pending);
    n.hidden = pending === 0;
  });
}

/* =========================================================
   7. Actions (these call your existing database functions)
   ========================================================= */

function confirmDialog({ title, text, confirmLabel }) {
  const dialog = $("#confirm-dialog");
  $("#confirm-title").textContent = title;
  $("#confirm-text").textContent = text;
  $("#confirm-ok").textContent = confirmLabel;
  return new Promise((resolve) => {
    // Fallback for very old browsers without <dialog>
    if (typeof dialog.showModal !== "function") {
      resolve(window.confirm(`${title}\n\n${text}`));
      return;
    }
    dialog.returnValue = "";
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true });
    dialog.showModal();
  });
}

/* ---------- Call in, complete, skip, no-show ---------- */

async function changeStatus(a, newStatus, button) {
  if (!canAct()) return;
  const label = tokenLabel(a.token_number);
  const action = ACTIONS[newStatus];

  // Skip and No-show can't be undone (your database has no move back to "waiting").
  if (newStatus === "skipped" || newStatus === "no_show") {
    const ok = await confirmDialog({
      title: newStatus === "skipped" ? `Skip ${label}?` : `Mark ${label} as no-show?`,
      text: `${patientName(a)} will be taken out of today's queue and notified. This can't be undone.`,
      confirmLabel: newStatus === "skipped" ? "Yes, skip" : "Yes, no-show",
    });
    if (!ok) return;
  }

  state.acting = true;
  setButtonLoading(button, true, action.busy);
  // Stop double clicks on other buttons while this one is being sent.
  $$(".qrow__actions .btn, .doc-card__actions .btn").forEach((b) => { if (b !== button) b.disabled = true; });

  try {
    const { error } = await supabase.rpc("update_queue_status", {
      p_appointment_id: a.id,
      p_new_status: newStatus,
    });
    if (error) {
      toast("error", friendlyError(error, `${label} couldn't be updated.`));
    } else {
      toast("success", action.done(label));
    }
  } catch (err) {
    toast("error", friendlyError(err));
  } finally {
    state.acting = false;
    // Always reload: the status may have changed elsewhere (for example the patient cancelled).
    await refresh({ quiet: true });
  }
}

/* ---------- Emergency request ---------- */

function reasonLength() {
  return $("#reason-input").value.trim().length;
}

function updateReasonCount() {
  const length = reasonLength();
  const count = $("#reason-count");
  count.textContent = `${length} / ${REASON_MAX}`;
  count.classList.toggle("is-ok", length >= REASON_MIN && length <= REASON_MAX);
  if (length >= REASON_MIN) setReasonError("");
}

function setReasonError(message) {
  $("#reason-error").textContent = message;
  $("#reason-field").classList.toggle("has-error", Boolean(message));
  $("#reason-input").setAttribute("aria-invalid", String(Boolean(message)));
}

function openEmergency(a) {
  if (!canAct()) return;
  state.emergencyFor = a;
  $("#emergency-text").textContent =
    `${tokenLabel(a.token_number)} · ${patientName(a)}. A manager will review this. If approved, the token moves to the front of your queue.`;
  $("#reason-input").value = "";
  setReasonError("");
  updateReasonCount();
  const submit = $("#emergency-submit");
  setButtonLoading(submit, false);

  const dialog = $("#emergency-dialog");
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  $("#reason-input").focus();
}

function closeEmergency() {
  const dialog = $("#emergency-dialog");
  if (typeof dialog.close === "function" && dialog.open) dialog.close();
  else dialog.removeAttribute("open");
  state.emergencyFor = null;
}

async function submitEmergency(event) {
  event.preventDefault();
  const a = state.emergencyFor;
  if (!a) return;

  // Same check as create_emergency_request, so we don't send something it will refuse.
  const reason = $("#reason-input").value.trim();
  if (reason.length < REASON_MIN) {
    setReasonError(`Please write at least ${REASON_MIN} characters so the manager understands the situation.`);
    $("#reason-input").focus();
    return;
  }
  if (reason.length > REASON_MAX) {
    setReasonError(`Please keep it under ${REASON_MAX} characters.`);
    return;
  }

  const submit = $("#emergency-submit");
  setButtonLoading(submit, true, "Sending…");
  try {
    const { error } = await supabase.rpc("create_emergency_request", {
      p_appointment_id: a.id,
      p_reason: reason,
    });
    if (error) {
      setButtonLoading(submit, false);
      setReasonError(friendlyError(error, "The request couldn't be sent."));
      return;
    }
    closeEmergency();
    toast("success", `Emergency request for ${tokenLabel(a.token_number)} sent to the manager.`);
    await refresh({ quiet: true });
  } catch (err) {
    setButtonLoading(submit, false);
    setReasonError(friendlyError(err));
  }
}

/* =========================================================
   8. Navigation between sections (#overview, #queue, ...)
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
   9. Sign out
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
   10. Start
   ========================================================= */

function wireEvents() {
  window.addEventListener("hashchange", () => showView());

  $$("[data-filter]").forEach((btn) =>
    btn.addEventListener("click", () => { state.filter = btn.dataset.filter; renderQueue(); }));

  $("#refresh-btn").addEventListener("click", async () => {
    await refresh();
    toast("info", "Dashboard updated.");
  });

  $("#emergency-form").addEventListener("submit", submitEmergency);
  $("#emergency-cancel").addEventListener("click", closeEmergency);
  $("#emergency-dialog").addEventListener("close", () => { state.emergencyFor = null; });
  $("#reason-input").addEventListener("input", updateReasonCount);

  // Automatic refresh every 30 seconds, only while the tab is visible
  // and no form is open (so the list doesn't jump while you're typing).
  setInterval(() => {
    if (document.visibilityState === "visible" && !state.emergencyFor && !state.acting) refresh({ quiet: true });
  }, AUTO_REFRESH_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !state.emergencyFor) refresh({ quiet: true });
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

    await refresh({ quiet: true });
  }
} catch (err) {
  console.error("[QueueCare] Dashboard failed to start:", err);
  showBlocked("Something went wrong", friendlyError(err, "The dashboard couldn't start. Please refresh the page."), { signOut: false });
}
