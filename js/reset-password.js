// QueueCare – Stage 6: choose a new password.
// Used only by pages/reset-password.html.
//
// How it works:
//   1. A manager presses "Send reset email" on a doctor's card (admin.html).
//      Supabase emails the doctor a one-time link to this page.
//   2. When the doctor opens the link, the Supabase client (supabaseClient.js)
//      reads it and signs them in for this one purpose (event PASSWORD_RECOVERY).
//   3. The doctor types a new password; we save it with supabase.auth.updateUser().
//   4. We sign them out, so they log in again normally with the new password.
// No secret key is used. Nobody but the account owner ever sees the new password.

import { supabase } from "./supabaseClient.js";

window.__queuecareResetReady = true;

const views = ["check-view", "form-view", "done-view", "bad-view"].map((id) => document.getElementById(id));
const form = document.getElementById("reset-form");
const alertBox = document.getElementById("reset-alert");
const submitBtn = document.getElementById("reset-submit");
const passwordInput = document.getElementById("new-password");
const confirmInput = document.getElementById("confirm-new-password");

function showView(id) {
  for (const v of views) v.hidden = v.id !== id;
  document.getElementById(id).querySelector("[data-focus]")?.focus();
}

function showBad(title, text) {
  document.getElementById("bad-title").textContent = title;
  document.getElementById("bad-text").textContent = text;
  showView("bad-view");
}

function setFieldError(input, message) {
  input.closest(".field").classList.toggle("has-error", Boolean(message));
  input.setAttribute("aria-invalid", String(Boolean(message)));
  document.getElementById(`${input.id}-error`).textContent = message;
}

function setLoading(isLoading) {
  submitBtn.disabled = isLoading;
  submitBtn.classList.toggle("is-loading", isLoading);
  submitBtn.setAttribute("aria-busy", String(isLoading));
  submitBtn.querySelector(".btn__label").textContent = isLoading ? "Saving…" : submitBtn.dataset.label;
}

function friendlyError(error) {
  console.error("[QueueCare] Reset error:", error);
  const message = error?.message ?? "";
  if (!navigator.onLine || /failed to fetch|network/i.test(message)) {
    return "Can't reach the server. Check your internet connection and try again.";
  }
  switch (error?.code) {
    case "same_password": return "That's your current password. Please choose a different one.";
    case "weak_password": return `That password is too weak. ${message}`.trim();
    case "session_not_found":
    case "session_expired":
      return "This reset link has expired. Ask for a new reset email.";
  }
  if (error?.status === 429) return "Too many attempts. Please wait a minute and try again.";
  return message || "Something went wrong. Please try again.";
}

/* ---------- Show / hide password (same as login and register) ---------- */

for (const btn of document.querySelectorAll("[data-toggle-password]")) {
  const input = document.getElementById(btn.dataset.togglePassword);
  btn.addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    btn.setAttribute("aria-pressed", String(show));
    btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
  });
}

/* ---------- Saving the new password ---------- */

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submitBtn.disabled) return;
  alertBox.hidden = true;

  const password = passwordInput.value;
  // Same rule as register.html: at least 8 characters.
  const pwError = !password ? "Please choose a new password."
    : password.length < 8 ? "Use at least 8 characters."
    : password.length > 72 ? "Please keep it under 72 characters." : "";
  const confirmError = !confirmInput.value ? "Please type your new password again."
    : confirmInput.value !== password ? "Passwords don't match." : "";
  setFieldError(passwordInput, pwError);
  setFieldError(confirmInput, confirmError);
  if (pwError) { passwordInput.focus(); return; }
  if (confirmError) { confirmInput.focus(); return; }

  setLoading(true);
  try {
    const { error } = await supabase.auth.updateUser({ password });
    if (error) {
      alertBox.textContent = friendlyError(error);
      alertBox.dataset.type = "error";
      alertBox.hidden = false;
      return;
    }
    form.reset();
    // Sign out of the one-time reset session; they log in again normally.
    await supabase.auth.signOut();
    showView("done-view");
  } catch (err) {
    alertBox.textContent = friendlyError(err);
    alertBox.dataset.type = "error";
    alertBox.hidden = false;
  } finally {
    setLoading(false);
  }
});

/* ---------- Start: is this a valid reset link? ---------- */

const linkParams = new URLSearchParams((window.__queuecareResetHash || "").replace(/^#/, ""));
const queryParams = new URLSearchParams(window.location.search);
const linkError = linkParams.get("error_description") || queryParams.get("error_description");
const isRecoveryLink = linkParams.get("type") === "recovery";

let recovering = false;
supabase.auth.onAuthStateChange((event) => {
  if (event === "PASSWORD_RECOVERY") recovering = true;
});

try {
  if (linkError) {
    // Supabase puts the reason in the link, for example "Email link is invalid or has expired".
    showBad("This link has expired", `${linkError.replace(/\+/g, " ")}. Ask the hospital manager for a new reset email, and use the newest one.`);
  } else {
    // getSession() waits until the Supabase client has finished reading the link.
    const { data, error } = await supabase.auth.getSession();
    const session = data?.session;
    if (error) {
      showBad("This link can't be used", friendlyError(error));
    } else if (!session) {
      showBad("Open the link from your email",
        "This page only works from the link in a QueueCare password reset email. Links can be used once and expire after a while.");
    } else {
      const email = session.user?.email ?? "your account";
      document.getElementById("reset-lead").textContent = recovering || isRecoveryLink
        ? `For ${email}.`
        : `You're signed in as ${email}. You can change your password here.`;
      showView("form-view");
    }
  }
} catch (err) {
  showBad("Something went wrong", friendlyError(err));
}
