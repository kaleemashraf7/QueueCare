// QueueCare – Stage 1 connection test.
// It only READS from Supabase. It never inserts, updates or deletes anything,
// and it does not change any RLS policy.
 
const statusEl = document.getElementById("status");
const detailsEl = document.getElementById("details");
const authEl = document.getElementById("auth-status");
 
// state is "success", "permission" or "error" (Stage 2 will style these).
function show(state, message, details = "") {
  statusEl.textContent = message;
  statusEl.dataset.state = state;
  detailsEl.textContent = details;
  console.log(`[QueueCare] ${message}`, details);
}
 
// Load the Supabase client. We use a dynamic import inside try/catch so that
// a bad URL in config.js, or the library failing to download, shows a clear
// message instead of leaving the page stuck on "Checking...".
let supabase;
try {
  ({ supabase } = await import("./supabaseClient.js"));
} catch (err) {
  show(
    "error",
    "❌ Setup error: the Supabase client could not start.",
    `Check SUPABASE_URL in js/config.js and your internet connection. (${err.message})`
  );
  throw err; // stop here; nothing else can work without the client
}
 
// 1. Who is visiting? (read-only: just looks at the saved login, if any)
const { data: sessionData } = await supabase.auth.getSession();
const isLoggedIn = Boolean(sessionData?.session);
authEl.textContent = isLoggedIn
  ? `Logged in as ${sessionData.session.user.email}`
  : "Not logged in";
 
// 2. Ask the database a tiny read-only question.
// limit(0) means "send me zero rows", so no department data is downloaded.
// We still get a real answer from the database, including any error code.
const { error, status } = await supabase
  .from("departments")
  .select("*")
  .limit(0);
 
if (!error) {
  show("success", "✅ Connected to QueueCare database.", "Read access to departments works.");
} else if (error.code === "42501") {
  // 42501 = PostgreSQL "permission denied". The database answered, so the
  // connection itself works; your security rules blocked this visitor.
  if (isLoggedIn) {
    show(
      "permission",
      "⚠️ Connected, but your account is not allowed to read departments.",
      "The database is reachable. Check that this user's role is covered by your RLS policies."
    );
  } else {
    show(
      "permission",
      "🔒 Connected. Departments are protected for logged-out visitors.",
      "This is expected: your rules only allow logged-in users to read departments. Log in to see data."
    );
  }
} else if (status === 0) {
  // status 0 = the request never reached Supabase.
  show(
    "error",
    "❌ Network error: could not reach Supabase.",
    `Check your internet connection and SUPABASE_URL in js/config.js. (${error.message})`
  );
} else if (status === 401 || status === 403) {
  // Rejected before reaching the database, e.g. a wrong or old key.
  show(
    "error",
    "❌ Configuration error: Supabase rejected the key.",
    `Check SUPABASE_PUBLISHABLE_KEY in js/config.js. (${error.message})`
  );
} else {
  show(
    "error",
    `❌ Unexpected error (HTTP ${status}).`,
    `${error.code ?? ""} ${error.message}`.trim()
  );
}
 