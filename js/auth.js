// QueueCare – Stage 3: login and registration (Stage 4: patients are sent to patient.html;
// Stage 5: doctors are sent to doctor.html; Stage 6: managers are sent to admin.html).
// Shared by pages/login.html and pages/register.html.
// Each page says which one it is with <body data-page="login"> or "register".
//
// Safety rules this file follows:
// - It only uses real Supabase Auth calls (signInWithPassword, signUp, signOut,
//   and resend for the login page's "Resend confirmation email" button).
// - It NEVER sends a role. Your database trigger (handle_new_user) makes every
//   new account a patient.
// - It NEVER inserts into profiles. The same trigger creates the profile row.
// - It only READS the logged-in user's own profile row, and never guesses a role.
// - Text from the database is shown with textContent (never innerHTML),
//   so nothing typed into a profile can run as code on the page.

import { supabase } from "./supabaseClient.js";

// Tells the small backup script in the HTML that this file loaded.
window.__queuecareAuthReady = true;

const page = document.body.dataset.page; // "login" or "register"

const form = document.getElementById("auth-form");
const alertBox = document.getElementById("auth-alert");
const submitBtn = document.getElementById("auth-submit");
const formView = document.getElementById("form-view");
const doneView = document.getElementById("done-view");
const checkView = document.getElementById("check-view"); // register page only
const signOutBtn = document.getElementById("sign-out");

/* ---------------- Small helpers ---------------- */

function showAlert(type, message) {
  // type is "error", "success" or "info" (each has its own colour in style.css)
  alertBox.textContent = message;
  alertBox.dataset.type = type;
  alertBox.hidden = false;
}

function clearAlert() {
  alertBox.hidden = true;
  alertBox.textContent = "";
}

function setLoading(isLoading, loadingText = "Please wait…") {
  const label = submitBtn.querySelector(".btn__label");
  submitBtn.disabled = isLoading;
  submitBtn.classList.toggle("is-loading", isLoading);
  submitBtn.setAttribute("aria-busy", String(isLoading));
  label.textContent = isLoading ? loadingText : submitBtn.dataset.label;
}

// Gently shakes the form so the user notices something went wrong.
function shake() {
  formView.classList.remove("is-shake");
  void formView.offsetWidth; // restarts the animation if it is already running
  formView.classList.add("is-shake");
}

function showView(view) {
  for (const v of [formView, doneView, checkView]) {
    if (v) v.hidden = v !== view;
  }
  // Move keyboard/screen-reader focus to the new view's heading.
  view.querySelector("[data-focus]")?.focus();
}

/* ---------------- Validation ---------------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// One rule per field. Each returns an error message, or "" when the value is fine.
const rules = {
  email(value) {
    const v = value.trim();
    if (!v) return "Please enter your email address.";
    if (!EMAIL_RE.test(v)) return "That email doesn't look right. Example: name@example.com";
    return "";
  },

  password(value) {
    if (!value) return page === "login" ? "Please enter your password." : "Please choose a password.";
    // On login we don't check length: the server decides if the password is right.
    if (page === "register" && value.length < 8) return "Use at least 8 characters.";
    return "";
  },

  confirmPassword(value) {
    if (!value) return "Please type your password again.";
    if (value !== form.elements.password.value) return "Passwords don't match.";
    return "";
  },

  fullName(value) {
    const v = value.trim();
    if (!v) return "Please enter your full name.";
    if (v.length < 2) return "Your name looks too short.";
    if (v.length > 80) return "Please keep your name under 80 characters.";
    // Letters from any language, plus spaces, dots, apostrophes and hyphens.
    if (!/^\p{L}[\p{L}\p{M}\s.'-]*$/u.test(v)) return "Use letters, spaces, apostrophes or hyphens only.";
    return "";
  },

  phone(value) {
    const v = value.trim();
    if (!v) return ""; // phone is optional
    if (!/^\+?[\d\s()-]+$/.test(v)) return "Use digits only (you can also use +, spaces, - and brackets).";
    const digits = v.replace(/\D/g, "").length;
    if (digits < 7 || digits > 15) return "Enter a phone number with 7 to 15 digits.";
    return "";
  },
};

const inputs = [...form.querySelectorAll("input[data-rule]")];

function setFieldError(input, message) {
  const field = input.closest(".field");
  const errorEl = document.getElementById(`${input.id}-error`);
  field.classList.toggle("has-error", Boolean(message));
  input.setAttribute("aria-invalid", message ? "true" : "false");
  if (errorEl) errorEl.textContent = message;
}

function validateField(input) {
  const message = rules[input.dataset.rule](input.value);
  setFieldError(input, message);
  return !message;
}

function validateAll() {
  let firstInvalid = null;
  for (const input of inputs) {
    input.dataset.touched = "true";
    if (!validateField(input) && !firstInvalid) firstInvalid = input;
  }
  firstInvalid?.focus();
  return !firstInvalid;
}

// Check a field when the user leaves it, then re-check live while they fix it.
for (const input of inputs) {
  input.addEventListener("blur", () => {
    if (input.value) input.dataset.touched = "true";
    if (input.dataset.touched) validateField(input);
  });

  input.addEventListener("input", () => {
    if (input.dataset.touched) validateField(input);

    // Changing the password can make "confirm password" right or wrong.
    if (input.id === "password") {
      const confirm = document.getElementById("confirm-password");
      if (confirm?.dataset.touched) validateField(confirm);
      updateStrength(input.value);
    }
  });
}

/* ---------------- Show / hide password ---------------- */

for (const btn of document.querySelectorAll("[data-toggle-password]")) {
  const input = document.getElementById(btn.dataset.togglePassword);
  btn.addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    btn.setAttribute("aria-pressed", String(show));
    btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
  });
}

/* ---------------- Password strength (register page) ---------------- */

const strengthEl = document.getElementById("password-strength");

function updateStrength(password) {
  if (!strengthEl) return;
  const text = strengthEl.querySelector(".strength__text");

  if (!password) {
    strengthEl.dataset.level = "0";
    text.textContent = "Use 8+ characters with letters, numbers and a symbol.";
    return;
  }
  if (password.length < 8) {
    strengthEl.dataset.level = "1";
    text.textContent = "Too short";
    return;
  }

  // Count the extras on top of the 8-character minimum.
  const extras = [
    password.length >= 12,
    /[a-z]/.test(password) && /[A-Z]/.test(password),
    /\d/.test(password),
    /[^A-Za-z0-9]/.test(password),
  ].filter(Boolean).length;

  const level = extras <= 1 ? 1 : extras; // 1 to 4
  strengthEl.dataset.level = String(level);
  text.textContent = ["", "Weak", "Fair", "Good", "Strong"][level];
}

/* ---------------- Friendly error messages ---------------- */

// Supabase errors carry a "code". We turn each one into plain English.
// The original error is still printed in the browser console for debugging.
function friendlyError(error) {
  console.error("[QueueCare] Auth error:", error);

  if (!error) return "Something went wrong. Please try again.";

  const isNetwork =
    error.name === "AuthRetryableFetchError" ||
    error.status === 0 ||
    !navigator.onLine ||
    /failed to fetch|network/i.test(error.message ?? "");
  if (isNetwork) return "Can't reach the server. Check your internet connection and try again.";

  switch (error.code) {
    case "invalid_credentials":
      return "Wrong email or password. Please try again.";
    case "email_not_confirmed":
      return "Please confirm your email first. Check your inbox (and spam folder) for the link we sent.";
    case "user_already_exists":
    case "email_exists":
      return "This email is already registered. Try logging in instead.";
    case "weak_password":
      return `That password is too weak. ${error.message}`;
    case "over_request_rate_limit":
    case "over_email_send_rate_limit":
      return "Too many attempts. Please wait a minute and try again.";
    case "email_address_invalid":
      return "That email address can't be used. Please try a different one.";
    case "signup_disabled":
    case "email_provider_disabled":
      return "New sign-ups are turned off right now. Please contact the hospital.";
    case "user_banned":
      return "This account has been suspended. Please contact the hospital.";
  }

  if (error.status === 429) return "Too many attempts. Please wait a minute and try again.";
  if (error.status >= 500) return "The server had a problem. Please try again in a moment.";
  return error.message || "Something went wrong. Please try again.";
}

/* ---------------- Signed-in view ---------------- */

async function showSignedIn(user, heading) {
  const nameEl = document.getElementById("done-name");
  const roleEl = document.getElementById("done-role");
  const noteEl = document.getElementById("done-note");

  document.getElementById("done-title").textContent = heading;
  document.getElementById("done-email").textContent = user.email;
  nameEl.textContent = "Loading…";
  roleEl.textContent = "Loading…";
  roleEl.removeAttribute("data-role");
  noteEl.hidden = true;
  showView(doneView);

  // Read ONLY this user's own profile row. maybeSingle() returns null
  // (instead of an error) when no row is found.
  const { data: profile, error } = await supabase
    .from("profiles")
    .select("full_name, role")
    .eq("id", user.id)
    .maybeSingle();

  if (error) {
    console.error("[QueueCare] Profile lookup failed:", error);
    nameEl.textContent = "Unavailable";
    roleEl.textContent = "Unknown";
    noteEl.textContent =
      error.code === "42501"
        ? "You're signed in, but your account isn't allowed to read its profile. Check the SELECT policy on the profiles table."
        : "You're signed in, but your profile couldn't be loaded right now. Please refresh the page to try again.";
    noteEl.hidden = false;
    return;
  }

  if (!profile) {
    nameEl.textContent = "Not found";
    roleEl.textContent = "Unknown";
    noteEl.textContent =
      "You're signed in, but no profile was found for this account. (Security rules that hide the row look the same.)";
    noteEl.hidden = false;
    return;
  }

  nameEl.textContent = profile.full_name || "—";
  roleEl.textContent = profile.role || "Unknown";
  if (profile.role) roleEl.dataset.role = profile.role;

  // Stage 4: patients go straight to their dashboard.
  // Stage 5: doctors go straight to theirs.
  // Stage 6: managers go straight to theirs (admin.html).
  // Every dashboard checks the session and role again by itself, so this is only a shortcut.
  if (profile.role === "patient") {
    document.getElementById("done-title").textContent = "Opening your dashboard…";
    window.location.replace("./patient.html");
  } else if (profile.role === "doctor") {
    document.getElementById("done-title").textContent = "Opening your dashboard…";
    window.location.replace("./doctor.html");
  } else if (profile.role === "manager") {
    document.getElementById("done-title").textContent = "Opening your dashboard…";
    window.location.replace("./admin.html");
  }
}

/* ---------------- Login ---------------- */

async function handleLogin() {
  const email = form.elements.email.value.trim().toLowerCase();
  const password = form.elements.password.value;

  setLoading(true, "Signing in…");
  try {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });

    if (error) {
      showAlert("error", friendlyError(error));
      shake();
      if (error.code === "invalid_credentials") form.elements.password.select();
      // Not confirmed yet: open the "Resend confirmation email" box under the form.
      if (error.code === "email_not_confirmed") openResendBox();
      return;
    }

    form.reset();
    await showSignedIn(data.user, "Welcome back");
  } catch (err) {
    showAlert("error", friendlyError(err));
    shake();
  } finally {
    setLoading(false);
  }
}

/* ---------------- Resend confirmation email (login page) ---------------- */

// For people who registered but never clicked the link in their confirmation email.
// It only asks Supabase to send that same email again: supabase.auth.resend({ type: "signup" }).
// It never creates an account, never logs anyone in, and never touches the database.
// On the register page these elements don't exist, so nothing here runs there.

const resendAsk = document.getElementById("resend-ask");
const resendOpenBtn = document.getElementById("resend-open");
const resendBox = document.getElementById("resend-box");
const resendBtn = document.getElementById("resend-btn");
const resendMsg = document.getElementById("resend-msg");

// After a successful send, wait this long before allowing another one.
// (Supabase also has its own limit; this just stops people from hammering the button.)
const RESEND_COOLDOWN_SECONDS = 60;
let resendBusy = false;   // true while the request is running
let resendTimer = null;   // the countdown while the cooldown is running

function openResendBox() {
  if (!resendBox) return;
  resendBox.hidden = false;
  if (resendAsk) resendAsk.hidden = true;
  resendOpenBtn?.setAttribute("aria-expanded", "true");
}

function showResendMsg(type, message) {
  // Same colours as the main message box: "error", "success" or "info".
  resendMsg.textContent = message;
  resendMsg.dataset.type = type;
  resendMsg.hidden = false;
}

function setResendButton({ disabled, label, loading = false }) {
  resendBtn.disabled = disabled;
  resendBtn.classList.toggle("is-loading", loading);
  resendBtn.setAttribute("aria-busy", String(loading));
  resendBtn.querySelector(".btn__label").textContent = label;
}

function startResendCooldown() {
  let secondsLeft = RESEND_COOLDOWN_SECONDS;
  setResendButton({ disabled: true, label: `Resend again in ${secondsLeft}s` });

  resendTimer = setInterval(() => {
    secondsLeft -= 1;
    if (secondsLeft > 0) {
      setResendButton({ disabled: true, label: `Resend again in ${secondsLeft}s` });
      return;
    }
    clearInterval(resendTimer);
    resendTimer = null;
    setResendButton({ disabled: false, label: resendBtn.dataset.label });
  }, 1000);
}

async function handleResend() {
  // Ignore extra clicks while a request or the cooldown is running.
  if (resendBusy || resendTimer) return;

  // Reuse the email field above, with the same check as the login form.
  const emailInput = form.elements.email;
  emailInput.dataset.touched = "true";
  if (!validateField(emailInput)) {
    showResendMsg("error", "Type the email address you registered with in the Email field above, then try again.");
    emailInput.focus();
    return;
  }
  const email = emailInput.value.trim().toLowerCase();

  resendBusy = true;
  resendMsg.hidden = true;
  setResendButton({ disabled: true, label: "Sending…", loading: true });

  let sent = false;
  try {
    const { error } = await supabase.auth.resend({
      type: "signup",
      email,
      options: {
        // Same place the registration email sends people: this login page.
        emailRedirectTo: new URL("./login.html", window.location.href).href,
      },
    });

    if (error) {
      // Supabase's built-in email service only allows a few emails per hour,
      // so "wait a minute" (the general message) could be wrong here.
      const message = error.code === "over_email_send_rate_limit"
        ? "Too many emails have been sent recently. Please wait a while (it can be up to an hour) and try again."
        : friendlyError(error);
      showResendMsg("error", message);
      return;
    }

    sent = true;
    // Supabase answers "OK" even for an email it doesn't know (so strangers can't
    // test which emails are registered), so this message doesn't promise too much.
    showResendMsg(
      "success",
      `Done. If ${email} has an account that still needs confirming, a new link is on its way. ` +
      "Check your inbox and spam folder, click the link, then log in here."
    );
  } catch (err) {
    showResendMsg("error", friendlyError(err));
  } finally {
    resendBusy = false;
    if (sent) startResendCooldown();
    else setResendButton({ disabled: false, label: resendBtn.dataset.label });
  }
}

resendOpenBtn?.addEventListener("click", () => {
  openResendBox();
  resendBtn.focus();
});

resendBtn?.addEventListener("click", handleResend);

/* ---------------- Register ---------------- */

async function handleRegister() {
  const fullName = form.elements.full_name.value.trim().replace(/\s+/g, " ");
  const phone = form.elements.phone.value.trim();
  const email = form.elements.email.value.trim().toLowerCase();
  const password = form.elements.password.value;

  // Only full_name and phone are sent. No role: the database sets "patient".
  const metadata = { full_name: fullName };
  if (phone) metadata.phone = phone;

  setLoading(true, "Creating account…");
  try {
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: metadata,
        // Where the confirmation email link sends people (this site's login page).
        emailRedirectTo: new URL("./login.html", window.location.href).href,
      },
    });

    if (error) {
      showAlert("error", friendlyError(error));
      shake();
      return;
    }

    // When email confirmation is ON, Supabase doesn't return an error for an
    // email that's already registered (so strangers can't test which emails exist).
    // Instead the returned user has no identities.
    if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      showAlert("error", "This email is already registered. Try logging in instead.");
      shake();
      return;
    }

    form.reset();
    updateStrength("");

    if (data.session) {
      // Email confirmation is OFF: the user is now really logged in.
      await showSignedIn(data.user, "Account created");
    } else {
      // Email confirmation is ON: nobody is logged in until they click the link.
      document.getElementById("check-email").textContent = email;
      showView(checkView);
    }
  } catch (err) {
    showAlert("error", friendlyError(err));
    shake();
  } finally {
    setLoading(false);
  }
}

/* ---------------- Wire everything up ---------------- */

form.addEventListener("submit", async (event) => {
  event.preventDefault(); // stop the browser from reloading the page
  if (submitBtn.disabled) return; // a request is already running

  clearAlert();
  if (!validateAll()) {
    shake();
    return;
  }

  if (page === "login") await handleLogin();
  else await handleRegister();
});

signOutBtn?.addEventListener("click", async () => {
  signOutBtn.disabled = true;
  const { error } = await supabase.auth.signOut();
  signOutBtn.disabled = false;

  if (error) {
    const noteEl = document.getElementById("done-note");
    noteEl.textContent = friendlyError(error);
    noteEl.hidden = false;
    return;
  }

  showView(formView);
  showAlert("info", "You've been signed out.");
});

// Is this visitor already logged in? (reads the saved session in this browser)
try {
  const { data } = await supabase.auth.getSession();
  if (data.session) await showSignedIn(data.session.user, "You're already signed in");
} catch (err) {
  console.error("[QueueCare] Could not read the saved session:", err);
}

// Ready: unlock the form (the button starts disabled in the HTML).
clearAlert();
updateStrength("");
setLoading(false);
if (resendBtn) resendBtn.disabled = false; // login page only
