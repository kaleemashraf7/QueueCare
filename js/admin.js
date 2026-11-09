// QueueCare – Stage 6: manager dashboard.
// Used only by pages/admin.html.
//
// Safety rules this file follows:
// - It uses the shared Supabase client from supabaseClient.js (publishable key only).
//   The service role key is NEVER used here, and isn't needed.
// - It checks the logged-in user with the Supabase server before showing anything.
//   Logged out? It sends you to login.html. Not a manager? It shows a message.
//   (This check is only for a friendly screen. The real lock is in your database:
//   RLS policies and the is_admin() check inside every manager function.)
// - It only READS tables with select(). Every change goes through a database function:
//     review_emergency_request, cancel_appointment          (already in your database)
//     manager_* functions from sql/stage6_manager_tools.sql (only if you ran that file)
//   Password resets use Supabase's own reset email (resetPasswordForEmail): it only
//   sends a link to the doctor's inbox; the manager never sees or sets passwords.
// - Text from the database is shown with textContent (never innerHTML),
//   so nothing stored in the database can run as code on the page.
// - It never changes the database structure and never uses localStorage for login.
//
// The small helpers in section 2 are copied from doctor.js on purpose, so that
// the tested patient and doctor dashboards didn't have to change.

import { supabase } from "./supabaseClient.js";

// Tells the small backup script in the HTML that this file loaded.
window.__queuecareAdminReady = true;

/* =========================================================
   1. Settings and state
   ========================================================= */

// Your database functions use Pakistan time to decide what "today" is,
// so the dashboard uses the same time zone. Change both together if it ever changes.
const HOSPITAL_TIME_ZONE = "Asia/Karachi";
const DAYS_AHEAD = 6;             // patients can book today + 6 days
const AUTO_REFRESH_MS = 30_000;   // refresh every 30 seconds
const PATIENTS_PER_PAGE = 50;     // patients shown before "Show more"

// Status values allowed by the appointments_status_check rule in your database.
const STATUS_INFO = {
  waiting:     { label: "Waiting",     tone: "blue" },
  in_progress: { label: "With doctor", tone: "teal" },
  completed:   { label: "Completed",   tone: "green" },
  skipped:     { label: "Skipped",     tone: "amber" },
  cancelled:   { label: "Cancelled",   tone: "rose" },
  no_show:     { label: "No-show",     tone: "grey" },
};
const ACTIVE_STATUSES = ["waiting", "in_progress"];

// Status values allowed by emergency_requests_status_check.
const REQUEST_INFO = {
  pending:  { label: "Pending review", tone: "amber" },
  approved: { label: "Approved",       tone: "green" },
  rejected: { label: "Rejected",       tone: "rose" },
};

const NOTE_MAX = 500;   // review_emergency_request keeps the first 500 characters

const VIEW_TITLES = {
  overview: "Overview",
  emergencies: "Emergencies",
  appointments: "Appointments",
  doctors: "Doctors",
  departments: "Departments",
  patients: "Patients",
};

// Everything the page knows, in one place.
const state = {
  user: null,
  profile: null,
  tools: false,          // true when sql/stage6_manager_tools.sql has been run
  profiles: null,        // every profile (managers may read all of them)
  departments: null,
  doctors: null,
  week: null,            // appointments from today to today + 6 (overview)
  day: null,             // appointments for the day picked in Appointments
  dayDate: null,         // "YYYY-MM-DD" shown in Appointments
  requests: null,        // emergency requests, newest first
  errors: {},            // one message per dataset when it failed to load
  reqFilter: "pending",
  apptFilter: { doctor: "", status: "", search: "" },
  doctorDept: "",
  patientSearch: "",
  patientLimit: PATIENTS_PER_PAGE,
  acting: false,         // true while an action is being sent
  dialogOpen: false,     // true while a form is open (pauses the auto-refresh)
  patientOpen: null,     // the patient shown in the patient dialog
  patientHistory: null,
  patientHistoryError: null,
  emails: new Map(),     // doctor id -> login email (manager_list_doctor_emails)
};

/* =========================================================
   2. Small helpers (same as doctor.js, plus a few for lookups)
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

// Creates an icon from the <symbol> list at the top of admin.html.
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
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: HOSPITAL_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

// Adds days to a "YYYY-MM-DD" date string.
function addDays(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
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

// "8 Nov 2026" for a timestamp, in hospital time.
function formatDay(timestamp, withYear = false) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric", month: "short", ...(withYear ? { year: "numeric" } : {}), timeZone: HOSPITAL_TIME_ZONE,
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
  return formatDay(timestamp);
}

function initials(name, fallback = "?") {
  const bare = (name ?? "").replace(/^dr\.?\s+/i, "").trim();
  return bare.split(/\s+/).slice(0, 2).map((w) => w[0] ?? "").join("").toUpperCase() || fallback;
}

/* ---------- Lookups (the page joins names in JavaScript) ----------
   emergency_requests links to profiles three times (patient, requested_by,
   reviewed_by). Instead of guessing the link names, we load every profile once
   (managers may read them all) and match ids here. */

function profileById(id) {
  return (state.profiles ?? []).find((p) => p.id === id) ?? null;
}
function personName(id, fallback = "Name unavailable") {
  return profileById(id)?.full_name?.trim() || fallback;
}
function doctorById(id) {
  return (state.doctors ?? []).find((d) => d.id === id) ?? null;
}
function departmentById(id) {
  return (state.departments ?? []).find((d) => d.id === id) ?? null;
}
// "Dr. Ali Khan" (your profiles may already start with "Dr.", so we don't add it twice)
function doctorName(doctor) {
  if (!doctor) return "Doctor unavailable";
  const name = personName(doctor.profile_id, "");
  if (!name) return `Doctor ${doctor.token_prefix}`;
  return /^dr\.?\s/i.test(name) ? name : `Dr. ${name}`;
}
function departmentName(id) {
  return departmentById(id)?.name ?? "Department unavailable";
}
// Same format your book_appointment function returns: PREFIX-001
function tokenLabel(doctorId, number) {
  const padded = String(number).padStart(3, "0");
  const prefix = doctorById(doctorId)?.token_prefix;
  return prefix ? `${prefix}-${padded}` : `#${padded}`;
}
function patients() {
  return (state.profiles ?? []).filter((p) => p.role === "patient");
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

function availabilityBadge(isAvailable) {
  return statusBadge(isAvailable ? "yes" : "no", {
    yes: { label: "Available", tone: "green" },
    no:  { label: "Unavailable", tone: "rose" },
  });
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
  // PGRST202 = the database function doesn't exist (the Stage 6 SQL file wasn't run).
  if (error.code === "PGRST202") return "This needs the Stage 6 SQL update (sql/stage6_manager_tools.sql).";

  // Your database functions raise clear messages ("Request not found or already reviewed",
  // "This department still has 2 doctor(s)…"). Those are code P0001 and are shown as they are.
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

// Shows "loading", "error" or nothing in a box. Returns true when the data is ready.
function guard(box, key, { rows = 3, className = "skeleton-row" } = {}) {
  box.replaceChildren();
  const missing = [].concat(key).find((k) => state.errors[k]);
  if (missing) {
    box.append(errorState(state.errors[missing], () => refresh()));
    return false;
  }
  if ([].concat(key).some((k) => state[k] === null)) {
    box.append(skeleton(rows, className));
    return false;
  }
  return true;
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
  const action = $("#blocked-action");
  action.textContent = signOut ? "Sign out" : "Try again";
  action.onclick = signOut ? () => signOutFrom(action) : () => window.location.reload();
  $("#blocked").hidden = false;
  $("#blocked-title").focus();
}

async function checkAccess() {
  // getUser() asks the Supabase server to confirm the login is real and still valid.
  const { data: userData, error: userError } = await supabase.auth.getUser();

  if (userError || !userData?.user) {
    const offline = userError && /failed to fetch|network/i.test(userError.message ?? "");
    if (offline) {
      showBlocked("Can't reach QueueCare", "Check your internet connection, then try again.", { signOut: false });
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

  // Your database calls this role "manager" (is_admin() checks role = 'manager').
  if (profile.role !== "manager") {
    const home = { patient: "patient.html", doctor: "doctor.html" }[profile.role];
    showBlocked("This area is for managers",
      `You're signed in as a ${profile.role}. The manager dashboard is only for manager accounts.` +
      (home ? " Use the button below to sign out, or go back to your own dashboard." : ""));
    if (home) {
      const link = $("#blocked .btn--ghost");
      link.href = `./${home}`;
      link.textContent = "Go to my dashboard";
    }
    return false;
  }

  state.profile = profile;
  return true;
}

// Is sql/stage6_manager_tools.sql installed? manager_tools_version() only exists if it is.
async function checkTools() {
  try {
    const { data, error } = await supabase.rpc("manager_tools_version");
    state.tools = !error && Number(data) >= 1;
    if (error && error.code !== "PGRST202") console.warn("[QueueCare] Manager tools check:", error);
  } catch (err) {
    console.warn("[QueueCare] Manager tools check failed:", err);
    state.tools = false;
  }
}

/* =========================================================
   4. Loading data (read-only queries)
   ========================================================= */

// Runs one query and stores the rows (or a friendly error) under state[key].
async function load(key, query, failText) {
  const { data, error } = await query;
  if (error) {
    state.errors[key] = friendlyError(error, failText);
    return;
  }
  state.errors[key] = null;
  state[key] = data ?? [];
}

function loadProfiles() {
  return load("profiles", supabase
    .from("profiles")
    .select("id, full_name, phone, role, created_at")
    .order("created_at", { ascending: false })
    .limit(1000), "People couldn't be loaded.");
}

function loadDepartments() {
  return load("departments", supabase
    .from("departments")
    .select("id, name, description, created_at")
    .order("name", { ascending: true }), "Departments couldn't be loaded.");
}

function loadDoctors() {
  return load("doctors", supabase
    .from("doctors")
    .select("id, profile_id, department_id, token_prefix, avg_consult_minutes, is_available, created_at")
    .order("token_prefix", { ascending: true }), "Doctors couldn't be loaded.");
}

// Today and the next 6 days, for the overview.
function loadWeek() {
  const today = todayISO();
  return load("week", supabase
    .from("appointments")
    .select("id, patient_id, doctor_id, appointment_date, token_number, status, priority, called_at, created_at")
    .gte("appointment_date", today)
    .lte("appointment_date", addDays(today, DAYS_AHEAD))
    .order("appointment_date", { ascending: true })
    .order("token_number", { ascending: true })
    .limit(2000), "Appointments couldn't be loaded.");
}

// One day, for the Appointments view (any date you pick).
function loadDay() {
  return load("day", supabase
    .from("appointments")
    .select("id, patient_id, doctor_id, appointment_date, token_number, status, priority, called_at, created_at")
    .eq("appointment_date", state.dayDate)
    .order("token_number", { ascending: true })
    .limit(1000), "Appointments for this day couldn't be loaded.");
}

// Emergency requests, newest first. appointment:appointments(...) follows the single
// appointment_id link (the same way the doctor page does).
function loadRequests() {
  return load("requests", supabase
    .from("emergency_requests")
    .select(`
      id, patient_id, appointment_id, requested_by, reason, status, reviewed_by, review_note, created_at, reviewed_at,
      appointment:appointments ( id, doctor_id, token_number, appointment_date, status, priority )
    `)
    .order("created_at", { ascending: false })
    .limit(100), "Emergency requests couldn't be loaded.");
}

// Doctors' login emails (only exists after the Stage 6 SQL). Optional: failures are ignored.
async function loadEmails() {
  if (!state.tools) return;
  const { data, error } = await supabase.rpc("manager_list_doctor_emails");
  if (error) { console.warn("[QueueCare] Doctor emails:", error); return; }
  state.emails = new Map((data ?? []).map((row) => [row.doctor_id, row.email]));
}

// Reloads everything, then redraws. quiet = true keeps what's on screen while loading.
// If a refresh is already running we wait for it and load again, so the screen
// always ends up showing the result of your latest action.
let running = null;
async function refresh(options) {
  while (running) await running;
  running = reload(options);
  try { await running; } finally { running = null; }
}

async function reload({ quiet = false } = {}) {
  const btn = $("#refresh-btn");
  btn.classList.add("is-spinning");
  if (!quiet) {
    for (const key of ["profiles", "departments", "doctors", "week", "day", "requests"]) state[key] = null;
    renderAll();
  }
  try {
    await Promise.all([loadProfiles(), loadDepartments(), loadDoctors(), loadWeek(), loadDay(), loadRequests(), loadEmails()]);
  } catch (err) {
    // Only reached if something unexpected is thrown (normally errors come back in "error").
    const message = friendlyError(err);
    for (const key of ["profiles", "departments", "doctors", "week", "day", "requests"]) {
      if (state[key] === null) state.errors[key] = state.errors[key] ?? message;
    }
  } finally {
    btn.classList.remove("is-spinning");
    $$("[data-updated]").forEach((n) => (n.textContent = `Updated ${formatTime(new Date())}`));
    renderAll();
  }
}

/* =========================================================
   5. Drawing each section
   ========================================================= */

function renderAll() {
  renderTools();
  renderStats();
  renderOverviewRequests();
  renderWeekChart();
  renderOverviewDoctors();
  renderRequests();
  renderFilters();
  renderAppointments();
  renderDoctors();
  renderDepartments();
  renderPatients();
  renderCounts();
}

/* ---------- Welcome ---------- */

function renderWelcome() {
  const fullName = state.profile.full_name?.trim() || "Manager";
  const firstName = fullName.split(/\s+/)[0] || "Manager";
  $$("[data-full-name]").forEach((n) => (n.textContent = fullName));
  $$("[data-first-name]").forEach((n) => (n.textContent = firstName));
  $$("[data-initials]").forEach((n) => (n.textContent = initials(fullName, "M")));

  const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: HOSPITAL_TIME_ZONE }).format(new Date()));
  $("#greeting").textContent = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  $("#today-label").textContent = formatDate(todayISO(), { weekday: "long", day: "numeric", month: "long" });
  document.title = "Manager dashboard | QueueCare";
}

/* ---------- Management buttons on/off ---------- */

function renderTools() {
  $$("[data-tools-banner]").forEach((n) => (n.hidden = state.tools));
  $$("[data-needs-tools]").forEach((b) => {
    b.disabled = !state.tools;
    b.title = state.tools ? "" : "Needs the Stage 6 SQL update";
  });
}

/* ---------- Overview numbers ---------- */

function countUp(node, target, suffix = "") {
  const start = Number.parseInt(node.textContent, 10) || 0;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (start === target || reduceMotion) { node.textContent = `${target}${suffix}`; return; }
  const duration = 700;
  const t0 = performance.now();
  function step(now) {
    const p = Math.min(1, (now - t0) / duration);
    const eased = 1 - Math.pow(1 - p, 3);
    node.textContent = `${Math.round(start + (target - start) * eased)}${suffix}`;
    if (p < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

function todaysAppointments() {
  const today = todayISO();
  return (state.week ?? []).filter((a) => a.appointment_date === today);
}

function renderStats() {
  const today = todaysAppointments();
  const count = (s) => today.filter((a) => a.status === s).length;
  const doctors = state.doctors ?? [];
  const values = {
    today:       { keys: ["week"], value: today.filter((a) => a.status !== "cancelled").length },
    waiting:     { keys: ["week"], value: count("waiting") },
    in_progress: { keys: ["week"], value: count("in_progress") },
    completed:   { keys: ["week"], value: count("completed") },
    pending:     { keys: ["requests"], value: (state.requests ?? []).filter((r) => r.status === "pending").length },
    doctors:     { keys: ["doctors"], value: doctors.filter((d) => d.is_available).length, suffix: ` / ${doctors.length}` },
    departments: { keys: ["departments"], value: (state.departments ?? []).length },
    patients:    { keys: ["profiles"], value: patients().length },
  };

  for (const card of $$("#stats .stat")) {
    const item = values[card.dataset.stat];
    const valueEl = card.querySelector("[data-value]");
    const failed = item.keys.some((k) => state.errors[k]);
    const loading = item.keys.some((k) => state[k] === null);
    card.classList.toggle("is-loading", loading && !failed);
    if (failed) valueEl.textContent = "–";
    else if (!loading) countUp(valueEl, item.value, item.suffix ?? "");
  }

  const summary = $("#overview-summary");
  if (state.week && state.doctors) {
    const active = today.filter((a) => ACTIVE_STATUSES.includes(a.status)).length;
    const open = (state.doctors ?? []).filter((d) => d.is_available).length;
    summary.textContent = `${active} ${active === 1 ? "patient is" : "patients are"} in today's queues across ${open} available ${open === 1 ? "doctor" : "doctors"}.`;
  } else if (state.errors.week || state.errors.doctors) {
    summary.textContent = "Some numbers couldn't be loaded. Use the refresh button to try again.";
  }
}

/* ---------- Overview: pending emergency requests (top 3) ---------- */

function renderOverviewRequests() {
  const box = $("#overview-requests");
  if (!guard(box, ["requests", "profiles", "doctors"], { rows: 2, className: "skeleton-card" })) return;

  const pending = state.requests.filter((r) => r.status === "pending");
  if (pending.length === 0) {
    box.append(emptyState({
      iconId: "i-check",
      title: "Nothing to review",
      text: "When a doctor asks for emergency priority, the request appears here.",
    }));
    return;
  }
  for (const r of pending.slice(0, 3)) {
    const a = r.appointment;
    const row = el("a", "mgr-mini");
    row.href = "#emergencies";
    row.append(el("span", "token-chip token-chip--rose", a ? tokenLabel(a.doctor_id, a.token_number) : "Token"));
    const text = el("span", "mgr-mini__text");
    text.append(
      el("span", "mgr-mini__title", personName(r.patient_id, "Patient (name unavailable)")),
      el("span", "mgr-mini__meta", `${doctorName(doctorById(a?.doctor_id))} · ${timeAgo(r.created_at)}`),
    );
    row.append(text, icon("i-right"));
    box.append(row);
  }
  if (pending.length > 3) box.append(el("p", "hint-text", `+ ${pending.length - 3} more waiting for review`));
}

/* ---------- Overview: bookings for the next 7 days ---------- */

function renderWeekChart() {
  const box = $("#week-chart");
  if (!guard(box, "week", { rows: 1, className: "skeleton-card--tall" })) return;

  const today = todayISO();
  const days = [];
  for (let i = 0; i <= DAYS_AHEAD; i++) {
    const date = addDays(today, i);
    const list = state.week.filter((a) => a.appointment_date === date && a.status !== "cancelled");
    days.push({ date, total: list.length, emergency: list.filter((a) => a.priority === "emergency").length });
  }
  const max = Math.max(1, ...days.map((d) => d.total));
  const total = days.reduce((sum, d) => sum + d.total, 0);

  const chart = el("div", "mgr-chart");
  chart.setAttribute("role", "list");
  days.forEach((d, i) => {
    const col = el("div", `mgr-chart__col${i === 0 ? " is-today" : ""}`);
    col.setAttribute("role", "listitem");
    const label = i === 0 ? "Today" : formatDate(d.date, { weekday: "short" });
    col.setAttribute("aria-label", `${label}, ${formatDate(d.date, { day: "numeric", month: "short" })}: ${d.total} ${d.total === 1 ? "booking" : "bookings"}`);
    const track = el("div", "mgr-chart__track");
    const bar = el("div", "mgr-chart__bar");
    bar.style.setProperty("--h", `${Math.round((d.total / max) * 100)}%`);
    bar.style.setProperty("--i", String(i));
    if (d.emergency) bar.append(el("span", "mgr-chart__urgent", ""));
    track.append(el("span", "mgr-chart__value", String(d.total)), bar);
    col.append(track, el("span", "mgr-chart__day", label), el("span", "mgr-chart__date", formatDate(d.date, { day: "numeric", month: "short" })));
    chart.append(col);
  });
  box.append(chart, el("p", "hint-text mgr-chart__note",
    total === 0 ? "No bookings yet for the next 7 days." : `${total} active or finished bookings in the next 7 days (cancelled not counted).`));
}

/* ---------- Overview: each doctor's queue today ---------- */

function renderOverviewDoctors() {
  const box = $("#overview-doctors");
  if (!guard(box, ["doctors", "week", "profiles", "departments"], { rows: 2, className: "skeleton-line" })) return;

  if (state.doctors.length === 0) {
    box.append(emptyState({
      iconId: "i-stethoscope",
      title: "No doctors yet",
      text: "Add a doctor in the Doctors section.",
      action: { label: "Open Doctors", href: "#doctors" },
    }));
    return;
  }

  const today = todaysAppointments();
  const table = el("div", "mgr-table");
  table.setAttribute("role", "table");
  table.setAttribute("aria-label", "Doctors today");
  const head = el("div", "mgr-table__row mgr-table__row--head");
  head.setAttribute("role", "row");
  for (const h of ["Doctor", "Waiting", "With doctor", "Done", "Status"]) {
    const c = el("span", "mgr-table__cell", h);
    c.setAttribute("role", "columnheader");
    head.append(c);
  }
  table.append(head);

  const sorted = [...state.doctors].sort((a, b) => doctorName(a).localeCompare(doctorName(b)));
  for (const d of sorted) {
    const mine = today.filter((a) => a.doctor_id === d.id);
    const row = el("div", "mgr-table__row");
    row.setAttribute("role", "row");
    const who = el("span", "mgr-table__cell mgr-table__who");
    who.setAttribute("role", "cell");
    who.append(el("span", "token-chip", d.token_prefix));
    const names = el("span", "mgr-table__names");
    names.append(el("span", "mgr-table__name", doctorName(d)), el("span", "mgr-table__sub", departmentName(d.department_id)));
    who.append(names);
    row.append(who);
    const nums = [
      ["Waiting", mine.filter((a) => a.status === "waiting").length],
      ["With doctor", mine.filter((a) => a.status === "in_progress").length],
      ["Done", mine.filter((a) => ["completed", "skipped", "no_show"].includes(a.status)).length],
    ];
    for (const [label, n] of nums) {
      const c = el("span", "mgr-table__cell mgr-table__num", String(n));
      c.setAttribute("role", "cell");
      c.dataset.label = label;
      row.append(c);
    }
    const status = el("span", "mgr-table__cell");
    status.setAttribute("role", "cell");
    status.append(availabilityBadge(d.is_available));
    row.append(status);
    table.append(row);
  }
  box.append(table);
}

/* ---------- Emergencies ---------- */

function renderRequests() {
  const box = $("#request-list");
  $$("[data-req-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.reqFilter === state.reqFilter)));
  if (!guard(box, ["requests", "profiles", "doctors"])) return;

  let rows = state.requests;
  if (state.reqFilter === "pending") rows = rows.filter((r) => r.status === "pending");
  else if (state.reqFilter === "reviewed") rows = rows.filter((r) => r.status !== "pending");

  if (rows.length === 0) {
    const text = {
      pending: ["No requests waiting", "When a doctor asks for emergency priority for a patient, it appears here for you to approve or reject."],
      reviewed: ["Nothing reviewed yet", "Requests you approve or reject move here."],
      all: ["No emergency requests yet", "Doctors send these from their Today's queue page."],
    }[state.reqFilter];
    box.append(emptyState({ iconId: "i-siren", title: text[0], text: text[1] }));
    return;
  }
  rows.forEach((r, i) => box.append(requestRow(r, i)));
}

function requestRow(r, index) {
  const a = r.appointment;
  const doctor = doctorById(a?.doctor_id);
  const row = el("article", `req req--${r.status}`);
  row.style.setProperty("--i", String(Math.min(index, 8)));

  const head = el("div", "req__head");
  const who = el("div", "req__who");
  who.append(el("span", "token-chip token-chip--rose", a ? tokenLabel(a.doctor_id, a.token_number) : "Token"));
  const name = el("div", "req__name-wrap");
  name.append(
    el("h3", "req__name", personName(r.patient_id, "Patient (name unavailable)")),
    el("p", "req__meta", `Requested by ${personName(r.requested_by, "a doctor")} · ${timeAgo(r.created_at)}`),
  );
  who.append(name);
  head.append(who, statusBadge(r.status, REQUEST_INFO));

  const facts = el("p", "mgr-req__facts");
  if (a) {
    facts.append(
      el("span", "", `${doctorName(doctor)} · ${doctor ? departmentName(doctor.department_id) : "Department unavailable"}`),
      el("span", "", `Appointment ${formatDate(a.appointment_date)}`),
    );
    const badges = el("span", "badges");
    badges.append(statusBadge(a.status));
    if (a.priority === "emergency") badges.append(priorityBadge());
    facts.append(badges);
  }

  row.append(head, facts, el("blockquote", "req__reason", r.reason));

  if (r.status === "pending") {
    const actions = el("div", "mgr-req__actions");
    const finished = a && !ACTIVE_STATUSES.includes(a.status);
    const approve = actionButton("Approve", "btn--primary", "i-check");
    approve.disabled = Boolean(finished) || state.acting;
    approve.addEventListener("click", () => openReview(r, "approved"));
    const reject = actionButton("Reject", "btn--ghost btn--danger-ghost", "i-x");
    reject.disabled = state.acting;
    reject.addEventListener("click", () => openReview(r, "rejected"));
    actions.append(approve, reject);
    if (finished) {
      actions.append(el("p", "hint-text mgr-hint",
        `This appointment is already ${STATUS_INFO[a.status]?.label.toLowerCase() ?? a.status}, so priority no longer helps. You can still reject the request.`));
    }
    row.append(actions);
  } else {
    const review = el("div", "req__review");
    const when = r.reviewed_at ? ` on ${formatDay(r.reviewed_at)} at ${formatTime(r.reviewed_at)}` : "";
    const by = r.reviewed_by === state.user.id ? "you" : personName(r.reviewed_by, "a manager");
    review.append(el("p", "req__review-title", `${REQUEST_INFO[r.status]?.label ?? r.status} by ${by}${when}`));
    if (r.review_note) review.append(el("p", "req__review-note", r.review_note));
    row.append(review);
  }
  return row;
}

/* ---------- Appointments ---------- */

// Fills the doctor and department drop-downs (keeps the current choice).
function renderFilters() {
  if (!state.doctors || !state.departments || !state.profiles) return;

  const doctorSelect = $("#appt-doctor");
  const keepDoctor = state.apptFilter.doctor;
  doctorSelect.replaceChildren(new Option("All doctors", ""));
  for (const d of [...state.doctors].sort((a, b) => doctorName(a).localeCompare(doctorName(b)))) {
    doctorSelect.append(new Option(`${doctorName(d)} (${d.token_prefix})`, d.id));
  }
  doctorSelect.value = state.doctors.some((d) => d.id === keepDoctor) ? keepDoctor : "";
  state.apptFilter.doctor = doctorSelect.value;

  const deptSelect = $("#doctor-dept-filter");
  const keepDept = state.doctorDept;
  deptSelect.replaceChildren(new Option("All departments", ""));
  for (const dep of state.departments) deptSelect.append(new Option(dep.name, dep.id));
  deptSelect.value = state.departments.some((d) => d.id === keepDept) ? keepDept : "";
  state.doctorDept = deptSelect.value;
}

function renderAppointments() {
  const box = $("#appt-list");
  const summary = $("#appt-summary");
  $("#day-input").value = state.dayDate;
  summary.textContent = "";
  if (!guard(box, ["day", "profiles", "doctors", "departments"])) return;

  const { doctor, status, search } = state.apptFilter;
  const needle = search.trim().toLowerCase();
  let rows = state.day;
  if (doctor) rows = rows.filter((a) => a.doctor_id === doctor);
  if (status === "active") rows = rows.filter((a) => ACTIVE_STATUSES.includes(a.status));
  else if (status) rows = rows.filter((a) => a.status === status);
  if (needle) {
    rows = rows.filter((a) =>
      personName(a.patient_id, "").toLowerCase().includes(needle) ||
      tokenLabel(a.doctor_id, a.token_number).toLowerCase().includes(needle) ||
      (profileById(a.patient_id)?.phone ?? "").includes(needle));
  }

  // Grouped by doctor name, then the same order the doctor sees:
  // with doctor first, then waiting (emergency first), then finished, by token.
  const group = (x) => (x.status === "in_progress" ? 0 : x.status === "waiting" ? 1 : 2);
  const urgent = (x) => (x.priority === "emergency" && x.status === "waiting" ? 0 : 1);
  rows = [...rows].sort((a, b) =>
    doctorName(doctorById(a.doctor_id)).localeCompare(doctorName(doctorById(b.doctor_id))) ||
    group(a) - group(b) || urgent(a) - urgent(b) || a.token_number - b.token_number);

  const dayLabel = state.dayDate === todayISO() ? "today" : formatDate(state.dayDate);
  const waiting = state.day.filter((a) => a.status === "waiting").length;
  summary.textContent = `${state.day.length} ${state.day.length === 1 ? "booking" : "bookings"} ${dayLabel} · ${waiting} waiting` +
    (rows.length !== state.day.length ? ` · showing ${rows.length}` : "");

  if (rows.length === 0) {
    box.append(emptyState({
      iconId: "i-ticket",
      title: state.day.length ? "No bookings match these filters" : `No bookings ${dayLabel}`,
      text: state.day.length ? "Try a different doctor, status or search." : "Patients can book up to 6 days ahead. Pick another day with the arrows.",
    }));
    return;
  }
  rows.forEach((a, i) => box.append(appointmentRow(a, i)));
}

function appointmentRow(a, index) {
  const doctor = doctorById(a.doctor_id);
  const finished = !ACTIVE_STATUSES.includes(a.status);
  const row = el("article", `qrow mgr-appt qrow--${a.status}${a.priority === "emergency" ? " is-emergency" : ""}${finished ? " is-done" : ""}`);
  row.style.setProperty("--i", String(Math.min(index, 8)));

  const tokenBox = el("div", "qrow__token");
  tokenBox.append(el("span", "qrow__token-label", "Token"), el("span", "qrow__token-value", tokenLabel(a.doctor_id, a.token_number)));

  const info = el("div", "qrow__info");
  const patient = profileById(a.patient_id);
  info.append(el("h3", "qrow__name", patient?.full_name?.trim() || "Patient (name unavailable)"));
  const meta = el("p", "qrow__meta");
  const addMeta = (iconId, text) => {
    const item = el("span", "qrow__meta-item");
    item.append(icon(iconId), document.createTextNode(text));
    meta.append(item);
  };
  addMeta("i-stethoscope", `${doctorName(doctor)} · ${doctor ? departmentName(doctor.department_id) : "—"}`);
  if (patient?.phone) addMeta("i-phone", patient.phone);
  addMeta("i-clock", `Booked ${formatDay(a.created_at)}, ${formatTime(a.created_at)}`);
  if (a.called_at) addMeta("i-play", `Called ${formatTime(a.called_at)}`);
  info.append(meta);

  const badges = el("div", "badges qrow__badges");
  badges.append(statusBadge(a.status));
  if (a.priority === "emergency") badges.append(priorityBadge());
  row.append(tokenBox, info, badges);

  // cancel_appointment (already in your database) lets managers cancel waiting bookings.
  if (a.status === "waiting") {
    const actions = el("div", "qrow__actions");
    const cancel = actionButton("Cancel booking", "btn--ghost btn--danger-ghost", "i-x");
    cancel.disabled = state.acting;
    cancel.addEventListener("click", () => cancelAppointment(a, cancel));
    actions.append(cancel);
    row.append(actions);
  }
  return row;
}

/* ---------- Doctors ---------- */

function renderDoctors() {
  const box = $("#doctor-list");
  if (!guard(box, ["doctors", "profiles", "departments", "week"], { rows: 3, className: "skeleton-card--tall" })) return;

  let list = [...state.doctors].sort((a, b) => doctorName(a).localeCompare(doctorName(b)));
  if (state.doctorDept) list = list.filter((d) => d.department_id === state.doctorDept);

  if (list.length === 0) {
    box.append(emptyState({
      iconId: "i-stethoscope",
      title: state.doctors.length ? "No doctors in this department" : "No doctors yet",
      text: state.tools
        ? "Ask the doctor to register on the website, then use Add doctor with their email."
        : "Doctors appear here once they're added to the doctors table.",
    }));
    return;
  }

  const today = todaysAppointments();
  list.forEach((d, i) => {
    const card = el("article", `mgr-card${d.is_available ? "" : " is-off"}`);
    card.style.setProperty("--i", String(Math.min(i, 8)));

    const top = el("div", "mgr-card__top");
    const avatar = el("span", "dash-avatar", initials(personName(d.profile_id, ""), "D"));
    avatar.setAttribute("aria-hidden", "true");
    const names = el("div", "mgr-card__names");
    names.append(el("h3", "mgr-card__title", doctorName(d)), el("p", "mgr-card__sub", departmentName(d.department_id)));
    top.append(avatar, names, availabilityControl(d));
    card.append(top);

    const facts = el("dl", "mgr-facts");
    const fact = (label, value) => {
      const wrap = el("div", "mgr-facts__item");
      wrap.append(el("dt", "", label), el("dd", "", value));
      facts.append(wrap);
    };
    const mine = today.filter((a) => a.doctor_id === d.id);
    fact("Token code", d.token_prefix);
    fact("Per patient", `${d.avg_consult_minutes} min`);
    fact("Waiting today", String(mine.filter((a) => a.status === "waiting").length));
    fact("Seen today", String(mine.filter((a) => a.status === "completed").length));
    const phone = profileById(d.profile_id)?.phone;
    if (phone) fact("Phone", phone);
    card.append(facts);
    const email = state.emails.get(d.id);
    if (email) {
      const line = el("p", "mgr-card__email");
      line.append(icon("i-mail"), document.createTextNode(email));
      card.append(line);
    }

    if (state.tools) {
      const actions = el("div", "mgr-card__actions");
      const edit = actionButton("Edit", "btn--ghost", "i-edit");
      edit.addEventListener("click", () => openDoctorDialog(d));
      const reset = actionButton("Send reset email", "btn--ghost", "i-mail");
      reset.disabled = !state.emails.has(d.id);
      if (reset.disabled) reset.title = "The doctor's email couldn't be loaded.";
      reset.addEventListener("click", () => sendResetEmail(d, reset));
      actions.append(edit, reset);
      card.append(actions);
    }
    box.append(card);
  });
}

// A real on/off switch when the Stage 6 SQL is installed, otherwise just a badge.
function availabilityControl(d) {
  if (!state.tools) return availabilityBadge(d.is_available);
  const sw = el("button", "mgr-switch");
  sw.type = "button";
  sw.setAttribute("role", "switch");
  sw.setAttribute("aria-checked", String(d.is_available));
  sw.setAttribute("aria-label", `${doctorName(d)} available`);
  sw.title = d.is_available ? "Available – click to mark unavailable" : "Unavailable – click to mark available";
  sw.disabled = state.acting;
  sw.append(el("span", "mgr-switch__track"), el("span", "mgr-switch__label", d.is_available ? "Available" : "Unavailable"));
  sw.addEventListener("click", () => toggleAvailability(d, sw));
  return sw;
}

/* ---------- Departments ---------- */

function renderDepartments() {
  const box = $("#dept-list");
  if (!guard(box, ["departments", "doctors"], { rows: 3, className: "skeleton-card" })) return;

  if (state.departments.length === 0) {
    box.append(emptyState({
      iconId: "i-building",
      title: "No departments yet",
      text: state.tools ? "Add your first department with the button above." : "Departments appear here once they're in the departments table.",
    }));
    return;
  }

  state.departments.forEach((dep, i) => {
    const doctors = state.doctors.filter((d) => d.department_id === dep.id);
    const available = doctors.filter((d) => d.is_available).length;
    const card = el("article", "mgr-card mgr-card--dept");
    card.style.setProperty("--i", String(Math.min(i, 8)));

    const top = el("div", "mgr-card__top");
    const badge = el("span", "mgr-card__icon");
    badge.append(icon("i-building"));
    const names = el("div", "mgr-card__names");
    names.append(
      el("h3", "mgr-card__title", dep.name),
      el("p", "mgr-card__sub", doctors.length
        ? `${doctors.length} ${doctors.length === 1 ? "doctor" : "doctors"} · ${available} available`
        : "No doctors yet"),
    );
    top.append(badge, names);
    card.append(top, el("p", `mgr-card__desc${dep.description ? "" : " is-empty"}`, dep.description || "No description."));

    if (doctors.length) {
      const chips = el("div", "badges");
      for (const d of doctors) chips.append(el("span", `chip${d.is_available ? " chip--teal" : ""}`, doctorName(d)));
      card.append(chips);
    }

    if (state.tools) {
      const actions = el("div", "mgr-card__actions");
      const edit = actionButton("Edit", "btn--ghost", "i-edit");
      edit.addEventListener("click", () => openDeptDialog(dep));
      const del = actionButton("Delete", "btn--ghost btn--danger-ghost", "i-trash");
      del.disabled = doctors.length > 0 || state.acting;
      if (doctors.length) del.title = "Move its doctors to another department first.";
      del.addEventListener("click", () => deleteDepartment(dep, del));
      actions.append(edit, del);
      card.append(actions);
    }
    box.append(card);
  });
}

/* ---------- Patients ---------- */

function renderPatients() {
  const box = $("#patient-list");
  const summary = $("#patient-summary");
  summary.textContent = "";
  if (!guard(box, ["profiles", "week"], { rows: 4, className: "skeleton-line" })) return;

  const all = patients();
  const needle = state.patientSearch.trim().toLowerCase();
  const matches = needle
    ? all.filter((p) => (p.full_name ?? "").toLowerCase().includes(needle) || (p.phone ?? "").includes(needle))
    : all;

  summary.textContent = needle
    ? `${matches.length} of ${all.length} patients match "${state.patientSearch.trim()}"`
    : `${all.length} registered ${all.length === 1 ? "patient" : "patients"}, newest first`;

  if (matches.length === 0) {
    box.append(emptyState({
      iconId: "i-users",
      title: all.length ? "No patients match your search" : "No patients yet",
      text: all.length ? "Try part of the name or phone number." : "Patients appear here after they register on the website.",
    }));
    return;
  }

  // Active bookings this week, to show a small badge next to each patient.
  const active = new Map();
  for (const a of state.week) {
    if (ACTIVE_STATUSES.includes(a.status)) active.set(a.patient_id, (active.get(a.patient_id) ?? 0) + 1);
  }

  matches.slice(0, state.patientLimit).forEach((p, i) => {
    const row = el("button", "mgr-person");
    row.type = "button";
    row.style.setProperty("--i", String(Math.min(i, 8)));
    const avatar = el("span", "dash-avatar", initials(p.full_name, "P"));
    avatar.setAttribute("aria-hidden", "true");
    const text = el("span", "mgr-person__text");
    text.append(
      el("span", "mgr-person__name", p.full_name?.trim() || "Name not set"),
      el("span", "mgr-person__meta", `${p.phone || "No phone"} · Joined ${formatDay(p.created_at, true)}`),
    );
    const side = el("span", "mgr-person__side");
    const count = active.get(p.id) ?? 0;
    if (count) side.append(statusBadge("active", { active: { label: `${count} active ${count === 1 ? "booking" : "bookings"}`, tone: "blue" } }));
    side.append(icon("i-right"));
    row.append(avatar, text, side);
    row.addEventListener("click", () => openPatient(p));
    box.append(row);
  });

  if (matches.length > state.patientLimit) {
    const more = el("button", "btn btn--ghost mgr-more", `Show more (${matches.length - state.patientLimit} left)`);
    more.type = "button";
    more.addEventListener("click", () => { state.patientLimit += PATIENTS_PER_PAGE; renderPatients(); });
    box.append(more);
  }
}

/* ---------- Counters in the menu ---------- */

function renderCounts() {
  const pending = (state.requests ?? []).filter((r) => r.status === "pending").length;
  $$("[data-pending-count]").forEach((n) => {
    n.textContent = pending > 9 ? "9+" : String(pending);
    n.hidden = pending === 0;
  });
}

/* =========================================================
   6. Dialog helpers
   ========================================================= */

function openDialog(dialog) {
  state.dialogOpen = true;
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
}

function closeDialog(dialog) {
  if (typeof dialog.close === "function" && dialog.open) dialog.close();
  else dialog.removeAttribute("open");
}

function confirmDialog({ title, text, confirmLabel, danger = true }) {
  const dialog = $("#confirm-dialog");
  $("#confirm-title").textContent = title;
  $("#confirm-text").textContent = text;
  const ok = $("#confirm-ok");
  ok.textContent = confirmLabel;
  ok.className = `btn ${danger ? "btn--danger" : "btn--primary"}`;
  return new Promise((resolve) => {
    if (typeof dialog.showModal !== "function") {
      resolve(window.confirm(`${title}\n\n${text}`));
      return;
    }
    dialog.returnValue = "";
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true });
    openDialog(dialog);
  });
}

function setFieldError(fieldId, errorId, message) {
  $(`#${errorId}`).textContent = message;
  const field = $(`#${fieldId}`);
  field?.classList.toggle("has-error", Boolean(message));
  field?.querySelector("input, select, textarea")?.setAttribute("aria-invalid", String(Boolean(message)));
}

// Runs one action: locks the buttons, calls the database, shows the result, reloads.
async function runAction(button, busyText, call, { success, fail }) {
  if (state.acting) return false;
  state.acting = true;
  if (button) setButtonLoading(button, true, busyText);
  let ok = false;
  try {
    const { error } = await call();
    if (error) toast("error", friendlyError(error, fail));
    else { toast("success", success); ok = true; }
  } catch (err) {
    toast("error", friendlyError(err, fail));
  } finally {
    state.acting = false;
    if (button?.isConnected) setButtonLoading(button, false);
    await refresh({ quiet: true });
  }
  return ok;
}

/* =========================================================
   7. Actions
   ========================================================= */

/* ---------- Emergency review (existing review_emergency_request) ---------- */

let reviewing = null; // { request, decision }

function updateNoteCount() {
  const length = $("#note-input").value.trim().length;
  const count = $("#note-count");
  count.textContent = `${length} / ${NOTE_MAX}`;
  count.classList.toggle("is-over", length > NOTE_MAX);
  if (length <= NOTE_MAX) setFieldError("note-field", "note-error", "");
}

function openReview(r, decision) {
  if (state.acting) return;
  reviewing = { request: r, decision };
  const a = r.appointment;
  const token = a ? tokenLabel(a.doctor_id, a.token_number) : "this token";
  const patient = personName(r.patient_id, "the patient");
  const approve = decision === "approved";

  $("#review-title").textContent = approve ? `Approve emergency for ${token}?` : `Reject emergency for ${token}?`;
  $("#review-text").textContent = approve
    ? `${patient} gets emergency priority and moves to the front of ${doctorName(doctorById(a?.doctor_id))}'s queue. The patient is notified.`
    : `${patient} keeps their normal place in the queue. The patient is notified that the request was rejected.`;
  const iconBox = $("#review-icon");
  iconBox.className = `dialog__icon ${approve ? "mgr-dialog-icon--ok" : ""}`;
  iconBox.replaceChildren(icon(approve ? "i-check" : "i-x"));

  const submit = $("#review-submit");
  submit.className = `btn ${approve ? "btn--primary" : "btn--danger"}`;
  submit.dataset.label = approve ? "Approve" : "Reject";
  setButtonLoading(submit, false);

  $("#note-input").value = "";
  updateNoteCount();
  openDialog($("#review-dialog"));
  $("#note-input").focus();
}

async function submitReview(event) {
  event.preventDefault();
  if (!reviewing || state.acting) return;
  const note = $("#note-input").value.trim();
  if (note.length > NOTE_MAX) {
    setFieldError("note-field", "note-error", `Please keep the note under ${NOTE_MAX} characters.`);
    return;
  }

  const { request, decision } = reviewing;
  const a = request.appointment;
  const token = a ? tokenLabel(a.doctor_id, a.token_number) : "The token";
  const submit = $("#review-submit");
  setButtonLoading(submit, true, decision === "approved" ? "Approving…" : "Rejecting…");
  state.acting = true;
  try {
    const { error } = await supabase.rpc("review_emergency_request", {
      p_request_id: request.id,
      p_decision: decision,
      p_review_note: note || null,
    });
    if (error) {
      setButtonLoading(submit, false);
      setFieldError("note-field", "note-error", friendlyError(error, "The review couldn't be saved."));
      return;
    }
    closeDialog($("#review-dialog"));
    toast("success", decision === "approved"
      ? `${token} now has emergency priority. The patient has been notified.`
      : `Request for ${token} rejected. The patient has been notified.`);
  } catch (err) {
    setButtonLoading(submit, false);
    setFieldError("note-field", "note-error", friendlyError(err));
  } finally {
    state.acting = false;
    await refresh({ quiet: true });
  }
}

/* ---------- Cancel a waiting booking (existing cancel_appointment) ---------- */

async function cancelAppointment(a, button, { fromPatient = false } = {}) {
  if (state.acting) return;
  const token = tokenLabel(a.doctor_id, a.token_number);
  const ok = await confirmDialog({
    title: `Cancel ${token}?`,
    text: `${personName(a.patient_id, "The patient")}'s booking on ${formatDate(a.appointment_date)} with ${doctorName(doctorById(a.doctor_id))} will be cancelled and the patient notified. This can't be undone.`,
    confirmLabel: "Yes, cancel it",
  });
  if (fromPatient) reopenPatientDialog();
  if (!ok) return;

  const done = await runAction(button, "Cancelling…",
    () => supabase.rpc("cancel_appointment", { p_appointment_id: a.id }),
    { success: `${token} cancelled. The patient has been notified.`, fail: `${token} couldn't be cancelled.` });
  if (fromPatient && state.patientOpen) await loadPatientHistory(state.patientOpen.id);
  return done;
}

/* ---------- Doctor availability (Stage 6 SQL) ---------- */

async function toggleAvailability(d, sw) {
  if (state.acting || !state.tools) return;
  const turnOn = !d.is_available;
  if (!turnOn) {
    const waiting = todaysAppointments().filter((a) => a.doctor_id === d.id && ACTIVE_STATUSES.includes(a.status)).length;
    const ok = await confirmDialog({
      title: `Mark ${doctorName(d)} unavailable?`,
      text: "Patients won't be able to book this doctor, and the doctor's queue buttons turn off until you switch them back." +
        (waiting ? ` ${waiting} ${waiting === 1 ? "patient is" : "patients are"} still in today's queue.` : ""),
      confirmLabel: "Mark unavailable",
    });
    if (!ok) return;
  }
  sw.classList.add("is-busy");
  await runAction(null, "",
    () => supabase.rpc("manager_set_doctor_availability", { p_doctor_id: d.id, p_is_available: turnOn }),
    {
      success: `${doctorName(d)} is now ${turnOn ? "available" : "unavailable"}.`,
      fail: "Availability couldn't be changed.",
    });
}

/* ---------- Add (promote) / edit doctor (Stage 6 SQL) ----------
   Add  -> manager_promote_to_doctor: the doctor registered on register.html first,
           the manager turns that patient account into a doctor account.
   Edit -> manager_update_doctor: name, phone, department, minutes per patient. */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
let editingDoctor = null;
let doctorMode = "add"; // "add" or "edit"

const DOCTOR_FIELDS = [
  ["doctor-name-field", "doctor-name-error"], ["doctor-email-field", "doctor-email-error"],
  ["doctor-phone-field", "doctor-phone-error"], ["doctor-dept-field", "doctor-dept-error"],
  ["doctor-prefix-field", "doctor-prefix-error"], ["doctor-minutes-field", "doctor-minutes-error"],
];

function fieldUsed(fieldId) {
  return $(`#${fieldId}`).dataset.for.split(" ").includes(doctorMode);
}

function openDoctorDialog(d = null) {
  if (!state.tools || state.acting) return;
  editingDoctor = d;
  doctorMode = d ? "edit" : "add";

  $("#doctor-dialog-title").textContent = d ? `Edit ${doctorName(d)}` : "Add a doctor";
  $("#doctor-dialog-text").textContent = d
    ? `Token code ${d.token_prefix} stays the same, so existing tokens keep matching.`
    : "The doctor signs up on the Register page first, like a patient. Enter that email here and their account becomes a doctor account.";
  $$("#doctor-form [data-for]").forEach((f) => (f.hidden = !fieldUsed(f.id)));
  for (const [f, e] of DOCTOR_FIELDS) setFieldError(f, e, "");
  $("#doctor-form-error").textContent = "";

  const select = $("#doctor-dept");
  select.replaceChildren(new Option("Choose a department", ""));
  for (const dep of state.departments ?? []) select.append(new Option(dep.name, dep.id));
  select.value = d?.department_id ?? (state.doctorDept || "");

  const profile = d ? profileById(d.profile_id) : null;
  $("#doctor-name").value = profile?.full_name ?? "";
  $("#doctor-phone").value = profile?.phone ?? "";
  $("#doctor-email").value = "";
  $("#doctor-prefix").value = "";
  $("#doctor-minutes").value = String(d?.avg_consult_minutes ?? 10);

  const submit = $("#doctor-submit");
  submit.dataset.label = d ? "Save changes" : "Make doctor";
  setButtonLoading(submit, false);
  openDialog($("#doctor-dialog"));
  (d ? $("#doctor-name") : $("#doctor-email")).focus();
}

function validateDoctorForm() {
  const v = {
    name: $("#doctor-name").value.trim().replace(/\s+/g, " "),
    email: $("#doctor-email").value.trim().toLowerCase(),
    phone: $("#doctor-phone").value.trim(),
    dept: $("#doctor-dept").value,
    prefix: $("#doctor-prefix").value.trim().toUpperCase(),
    minutes: Number($("#doctor-minutes").value),
  };
  let firstBad = null;
  const check = (fieldId, errorId, message, input) => {
    if (!fieldUsed(fieldId)) return;
    setFieldError(fieldId, errorId, message);
    if (message && !firstBad) firstBad = input;
  };
  const digits = v.phone.replace(/\D/g, "").length;
  const taken = (state.doctors ?? []).some((d) => d.token_prefix.toUpperCase() === v.prefix);

  // Same rules as register.html and the Stage 6 SQL functions.
  check("doctor-name-field", "doctor-name-error",
    v.name.length < 2 ? "Please enter the doctor's full name." : v.name.length > 80 ? "Keep it under 80 characters." : "", $("#doctor-name"));
  check("doctor-email-field", "doctor-email-error",
    !v.email ? "Please enter the doctor's email." : !EMAIL_RE.test(v.email) ? "That email doesn't look right." : "", $("#doctor-email"));
  check("doctor-phone-field", "doctor-phone-error", !v.phone ? ""
    : !/^\+?[\d\s()-]+$/.test(v.phone) ? "Use digits only (you can also use +, spaces, - and brackets)."
    : digits < 7 || digits > 15 ? "Enter a phone number with 7 to 15 digits." : "", $("#doctor-phone"));
  check("doctor-dept-field", "doctor-dept-error", v.dept ? "" : "Please choose a department.", $("#doctor-dept"));
  check("doctor-prefix-field", "doctor-prefix-error",
    !/^[A-Z0-9]{1,6}$/.test(v.prefix) ? "Use 1 to 6 letters or digits, for example ENT."
      : taken ? `${v.prefix} is already used by another doctor.` : "", $("#doctor-prefix"));
  check("doctor-minutes-field", "doctor-minutes-error",
    Number.isInteger(v.minutes) && v.minutes >= 1 && v.minutes <= 120 ? "" : "Use a whole number from 1 to 120.", $("#doctor-minutes"));

  firstBad?.focus();
  return firstBad ? null : v;
}

async function submitDoctor(event) {
  event.preventDefault();
  if (state.acting) return;
  $("#doctor-form-error").textContent = "";
  const v = validateDoctorForm();
  if (!v) return;

  const adding = doctorMode === "add";
  const submit = $("#doctor-submit");
  setButtonLoading(submit, true, "Saving…");
  state.acting = true;
  try {
    const { error } = adding
      ? await supabase.rpc("manager_promote_to_doctor", {
          p_email: v.email, p_department_id: v.dept, p_token_prefix: v.prefix, p_avg_consult_minutes: v.minutes,
        })
      : await supabase.rpc("manager_update_doctor", {
          p_doctor_id: editingDoctor.id, p_department_id: v.dept, p_avg_consult_minutes: v.minutes,
          p_full_name: v.name, p_phone: v.phone || null,
        });
    if (error) {
      setButtonLoading(submit, false);
      $("#doctor-form-error").textContent = friendlyError(error,
        adding ? "The account couldn't be made a doctor." : "The changes couldn't be saved.");
      return;
    }
    closeDialog($("#doctor-dialog"));
    toast("success", adding
      ? `Done: ${v.email} is now a doctor with token code ${v.prefix}. They'll see the doctor dashboard next time they log in.`
      : `${v.name} updated.`);
  } catch (err) {
    setButtonLoading(submit, false);
    $("#doctor-form-error").textContent = friendlyError(err);
  } finally {
    state.acting = false;
    await refresh({ quiet: true });
  }
}

/* ---------- Password reset email (Supabase Auth, no secret key needed) ----------
   resetPasswordForEmail only SENDS an email to the doctor's own inbox. The manager
   never sees or sets the password: the doctor opens the link and chooses a new one
   on pages/reset-password.html. */

async function sendResetEmail(d, button) {
  if (state.acting) return;
  const email = state.emails.get(d.id);
  if (!email) {
    toast("error", "This doctor's email couldn't be loaded. Refresh the page and try again.");
    return;
  }
  const ok = await confirmDialog({
    title: `Send a password reset email?`,
    text: `${doctorName(d)} gets an email at ${email} with a link to choose a new password. Their current password keeps working until they do.`,
    confirmLabel: "Send email",
    danger: false,
  });
  if (!ok) return;

  state.acting = true;
  setButtonLoading(button, true, "Sending…");
  try {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      // Must also be listed in Supabase: Authentication > URL Configuration > Redirect URLs.
      redirectTo: new URL("./reset-password.html", window.location.href).href,
    });
    if (error) {
      console.error("[QueueCare] Reset email error:", error);
      const tooMany = error.status === 429 || /rate limit/i.test(error.message ?? "");
      toast("error", tooMany
        ? "Supabase's email limit was reached. Wait a while and try again (see TESTING.md)."
        : friendlyError(error, "The reset email couldn't be sent."));
    } else {
      toast("success", `Reset email sent to ${email}. The link opens the QueueCare reset page.`);
    }
  } catch (err) {
    toast("error", friendlyError(err, "The reset email couldn't be sent."));
  } finally {
    state.acting = false;
    if (button.isConnected) setButtonLoading(button, false);
  }
}

/* ---------- Add / edit / delete department (Stage 6 SQL) ---------- */

let editingDept = null;

function openDeptDialog(dep = null) {
  if (!state.tools || state.acting) return;
  editingDept = dep;
  $("#dept-dialog-title").textContent = dep ? `Edit ${dep.name}` : "Add a department";
  $("#dept-name").value = dep?.name ?? "";
  $("#dept-desc").value = dep?.description ?? "";
  setFieldError("dept-name-field", "dept-name-error", "");
  setFieldError("dept-desc-field", "dept-desc-error", "");
  $("#dept-form-error").textContent = "";
  const submit = $("#dept-submit");
  submit.dataset.label = dep ? "Save changes" : "Add department";
  setButtonLoading(submit, false);
  openDialog($("#dept-dialog"));
  $("#dept-name").focus();
}

async function submitDept(event) {
  event.preventDefault();
  if (state.acting) return;
  $("#dept-form-error").textContent = "";
  const name = $("#dept-name").value.trim().replace(/\s+/g, " ");
  const description = $("#dept-desc").value.trim();

  const clash = (state.departments ?? []).some((d) => d.name.toLowerCase() === name.toLowerCase() && d.id !== editingDept?.id);
  const nameError = name.length < 2 ? "Use at least 2 characters." : name.length > 80 ? "Keep it under 80 characters."
    : clash ? `A department called ${name} already exists.` : "";
  setFieldError("dept-name-field", "dept-name-error", nameError);
  const descError = description.length > 300 ? "Keep it under 300 characters." : "";
  setFieldError("dept-desc-field", "dept-desc-error", descError);
  if (nameError) { $("#dept-name").focus(); return; }
  if (descError) { $("#dept-desc").focus(); return; }

  const submit = $("#dept-submit");
  setButtonLoading(submit, true, "Saving…");
  state.acting = true;
  try {
    const { error } = editingDept
      ? await supabase.rpc("manager_update_department", { p_department_id: editingDept.id, p_name: name, p_description: description || null })
      : await supabase.rpc("manager_create_department", { p_name: name, p_description: description || null });
    if (error) {
      setButtonLoading(submit, false);
      $("#dept-form-error").textContent = friendlyError(error, "The department couldn't be saved.");
      return;
    }
    closeDialog($("#dept-dialog"));
    toast("success", editingDept ? `${name} updated.` : `${name} added. Patients can now choose it when booking.`);
  } catch (err) {
    setButtonLoading(submit, false);
    $("#dept-form-error").textContent = friendlyError(err);
  } finally {
    state.acting = false;
    await refresh({ quiet: true });
  }
}

async function deleteDepartment(dep, button) {
  if (!state.tools || state.acting) return;
  const ok = await confirmDialog({
    title: `Delete ${dep.name}?`,
    text: "Patients won't see this department any more. This can't be undone.",
    confirmLabel: "Yes, delete",
  });
  if (!ok) return;
  await runAction(button, "Deleting…",
    () => supabase.rpc("manager_delete_department", { p_department_id: dep.id }),
    { success: `${dep.name} deleted.`, fail: `${dep.name} couldn't be deleted.` });
}

/* ---------- One patient: details, history, edit ---------- */

async function loadPatientHistory(patientId) {
  state.patientHistory = null;
  state.patientHistoryError = null;
  renderPatientHistory();
  const { data, error } = await supabase
    .from("appointments")
    .select("id, patient_id, doctor_id, appointment_date, token_number, status, priority, called_at, created_at")
    .eq("patient_id", patientId)
    .order("appointment_date", { ascending: false })
    .order("token_number", { ascending: false })
    .limit(50);
  if (state.patientOpen?.id !== patientId) return; // another patient was opened meanwhile
  if (error) state.patientHistoryError = friendlyError(error, "This patient's bookings couldn't be loaded.");
  else state.patientHistory = data ?? [];
  renderPatientHistory();
}

function renderPatientHeader() {
  const p = profileById(state.patientOpen.id) ?? state.patientOpen;
  state.patientOpen = p;
  $("#patient-dialog-title").textContent = p.full_name?.trim() || "Name not set";
  $("#patient-initials").textContent = initials(p.full_name, "P");
  $("#patient-meta").textContent = `${p.phone || "No phone"} · Joined ${formatDay(p.created_at, true)}`;
}

function renderPatientHistory() {
  const box = $("#patient-history");
  box.replaceChildren();
  if (state.patientHistoryError) {
    box.append(errorState(state.patientHistoryError, () => loadPatientHistory(state.patientOpen.id)));
    return;
  }
  if (!state.patientHistory) { box.append(skeleton(2, "skeleton-line")); return; }
  if (state.patientHistory.length === 0) {
    box.append(emptyState({ iconId: "i-calendar", title: "No bookings yet", text: "This patient hasn't booked an appointment." }));
    return;
  }
  const today = todayISO();
  for (const a of state.patientHistory) {
    const doctor = doctorById(a.doctor_id);
    const row = el("div", `mgr-hist${a.appointment_date === today ? " is-today" : ""}`);
    row.append(el("span", "token-chip", tokenLabel(a.doctor_id, a.token_number)));
    const text = el("span", "mgr-hist__text");
    text.append(
      el("span", "mgr-hist__title", `${formatDate(a.appointment_date)}${a.appointment_date === today ? " · Today" : ""}`),
      el("span", "mgr-hist__meta", `${doctorName(doctor)} · ${doctor ? departmentName(doctor.department_id) : "—"}`),
    );
    const badges = el("span", "badges mgr-hist__badges");
    if (a.priority === "emergency") badges.append(priorityBadge());
    badges.append(statusBadge(a.status));
    row.append(text, badges);
    if (a.status === "waiting") {
      const cancel = actionButton("Cancel", "btn--ghost btn--danger-ghost", "i-x");
      cancel.disabled = state.acting;
      cancel.addEventListener("click", () => cancelAppointment(a, cancel, { fromPatient: true }));
      row.append(cancel);
    }
    box.append(row);
  }
}

function openPatient(p) {
  state.patientOpen = p;
  renderPatientHeader();
  showPatientForm(false);
  $("#patient-edit-btn").hidden = !state.tools;
  openDialog($("#patient-dialog"));
  $("#patient-dialog .mgr-patient__close").focus();
  loadPatientHistory(p.id);
}

// The confirm box closes the patient box underneath it on some browsers; open it again.
function reopenPatientDialog() {
  const dialog = $("#patient-dialog");
  if (state.patientOpen && !dialog.open) openDialog(dialog);
}

function showPatientForm(show) {
  $("#patient-form").hidden = !show;
  $("#patient-edit-btn").disabled = show || !state.tools;
  if (!show) return;
  const p = state.patientOpen;
  $("#patient-name").value = p.full_name ?? "";
  $("#patient-phone").value = p.phone ?? "";
  setFieldError("patient-name-field", "patient-name-error", "");
  setFieldError("patient-phone-field", "patient-phone-error", "");
  $("#patient-form-error").textContent = "";
  setButtonLoading($("#patient-save"), false);
  $("#patient-name").focus();
}

async function submitPatient(event) {
  event.preventDefault();
  if (state.acting || !state.patientOpen) return;
  $("#patient-form-error").textContent = "";
  const name = $("#patient-name").value.trim().replace(/\s+/g, " ");
  const phone = $("#patient-phone").value.trim();
  const digits = phone.replace(/\D/g, "").length;

  // Same rules as register.html (auth.js) and manager_update_patient.
  const nameError = name.length < 2 ? "Use at least 2 characters." : name.length > 80 ? "Keep it under 80 characters." : "";
  const phoneError = !phone ? ""
    : !/^\+?[\d\s()-]+$/.test(phone) ? "Use digits only (you can also use +, spaces, - and brackets)."
    : digits < 7 || digits > 15 ? "Enter a phone number with 7 to 15 digits." : "";
  setFieldError("patient-name-field", "patient-name-error", nameError);
  setFieldError("patient-phone-field", "patient-phone-error", phoneError);
  if (nameError) { $("#patient-name").focus(); return; }
  if (phoneError) { $("#patient-phone").focus(); return; }

  const save = $("#patient-save");
  setButtonLoading(save, true, "Saving…");
  state.acting = true;
  try {
    const { error } = await supabase.rpc("manager_update_patient", {
      p_profile_id: state.patientOpen.id, p_full_name: name, p_phone: phone || null,
    });
    if (error) {
      setButtonLoading(save, false);
      $("#patient-form-error").textContent = friendlyError(error, "The details couldn't be saved.");
      return;
    }
    toast("success", `${name}'s details saved.`);
    state.acting = false;
    await refresh({ quiet: true });
    if (state.patientOpen) { renderPatientHeader(); showPatientForm(false); renderPatientHistory(); }
  } catch (err) {
    setButtonLoading(save, false);
    $("#patient-form-error").textContent = friendlyError(err);
  } finally {
    state.acting = false;
  }
}

/* =========================================================
   8. Navigation between sections (#overview, #doctors, ...)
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
      section.classList.remove("is-entering");
      void section.offsetWidth; // restart the fade-in animation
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

// Switch the Appointments view to another day.
async function setDay(iso) {
  if (!iso || iso === state.dayDate) return;
  state.dayDate = iso;
  state.day = null;
  state.errors.day = null;
  renderAppointments();
  await loadDay();
  renderAppointments();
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

  $("#refresh-btn").addEventListener("click", async () => {
    await refresh();
    toast("info", "Dashboard updated.");
  });

  // Emergencies filter
  $$("[data-req-filter]").forEach((btn) =>
    btn.addEventListener("click", () => { state.reqFilter = btn.dataset.reqFilter; renderRequests(); }));

  // Appointments filters
  $("#day-input").addEventListener("change", (e) => setDay(e.target.value));
  $("#day-prev").addEventListener("click", () => setDay(addDays(state.dayDate, -1)));
  $("#day-next").addEventListener("click", () => setDay(addDays(state.dayDate, 1)));
  $("#day-today").addEventListener("click", () => setDay(todayISO()));
  $("#appt-doctor").addEventListener("change", (e) => { state.apptFilter.doctor = e.target.value; renderAppointments(); });
  $("#appt-status").addEventListener("change", (e) => { state.apptFilter.status = e.target.value; renderAppointments(); });
  $("#appt-search").addEventListener("input", (e) => { state.apptFilter.search = e.target.value; renderAppointments(); });

  // Doctors and departments
  $("#doctor-dept-filter").addEventListener("change", (e) => { state.doctorDept = e.target.value; renderDoctors(); });
  $("#add-doctor-btn").addEventListener("click", () => openDoctorDialog());
  $("#add-dept-btn").addEventListener("click", () => openDeptDialog());
  $("#doctor-form").addEventListener("submit", submitDoctor);
  $("#doctor-prefix").addEventListener("input", (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""); });
  $("#dept-form").addEventListener("submit", submitDept);

  // Patients
  $("#patient-search").addEventListener("input", (e) => {
    state.patientSearch = e.target.value;
    state.patientLimit = PATIENTS_PER_PAGE;
    renderPatients();
  });
  $("#patient-edit-btn").addEventListener("click", () => showPatientForm(true));
  $("#patient-edit-cancel").addEventListener("click", () => showPatientForm(false));
  $("#patient-form").addEventListener("submit", submitPatient);
  $("#patient-dialog").addEventListener("close", () => {
    // Only forget the patient when the box was closed on purpose (not by the confirm box).
    if (!$("#confirm-dialog").open) state.patientOpen = null;
  });

  // Emergency review
  $("#review-form").addEventListener("submit", submitReview);
  $("#note-input").addEventListener("input", updateNoteCount);
  $("#review-dialog").addEventListener("close", () => { reviewing = null; });

  // Every "Cancel" / close button inside a dialog closes that dialog.
  $$("[data-close-dialog]").forEach((btn) => btn.addEventListener("click", () => closeDialog(btn.closest("dialog"))));
  // Keep track of open dialogs, so the auto-refresh doesn't redraw behind a form.
  $$("dialog").forEach((d) => d.addEventListener("close", () => {
    state.dialogOpen = $$("dialog").some((x) => x.open);
  }));

  // Automatic refresh every 30 seconds, only while the tab is visible and no form is open.
  setInterval(() => {
    if (document.visibilityState === "visible" && !state.dialogOpen && !state.acting) refresh({ quiet: true });
  }, AUTO_REFRESH_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !state.dialogOpen && !state.acting) refresh({ quiet: true });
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
    state.dayDate = todayISO();
    $("#boot-text").textContent = "Loading the hospital overview…";
    await checkTools();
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
