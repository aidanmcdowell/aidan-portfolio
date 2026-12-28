// Sign-in page: regular email + password, Aidan's account only.
// First visit ever: no password exists yet, so the page is a one-time
// "set your password" form. After that it never appears again.
const $ = id => document.getElementById(id);
// Leaving is a transition, not a cut: the card eases out, then we navigate.
function leave(dest) {
  const card = document.querySelector(".card");
  if (card) card.classList.add("leaving");
  setTimeout(() => { window.location.href = dest; }, 200);
}
const params = new URLSearchParams(location.search);
const nextDest = params.get("next") || "/";
let setupMode = false;

async function init() {
  const res = await fetch("/api/auth/state");
  const state = await res.json();
  if (state.signedIn) {
    $("loginForm").classList.add("hidden");
    $("signedInBox").classList.remove("hidden");
    $("si_title").textContent = "Signed in";
    $("si_sub").textContent = "";
    return;
  }
  if (state.setupNeeded) {
    setupMode = true;
    $("si_title").textContent = "Set your password";
    $("si_sub").textContent = "First visit. Choose the password for your sign-in. After this, this page is a regular sign-in.";
    $("pw_label").textContent = "New password";
    $("si_password").autocomplete = "new-password";
    $("confirmBox").classList.remove("hidden");
    $("si_btn").textContent = "Set password and sign in";
  }
}
$("goSite").onclick = () => { leave(nextDest); };
$("si_signout").onclick = async () => {
  await fetch("/api/auth/logout", { method: "POST" });
  window.location.reload();
};
$("loginForm").addEventListener("submit", async e => {
  e.preventDefault();
  $("si_err").textContent = "";
  const email = $("si_email").value.trim();
  const password = $("si_password").value;
  if (setupMode) {
    if (password.length < 8) { $("si_err").textContent = "Use at least 8 characters."; return; }
    if (password !== $("si_confirm").value) { $("si_err").textContent = "The two passwords do not match."; return; }
    const res = await fetch("/api/auth/setup", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password })
    });
    const data = await res.json();
    if (!res.ok) { $("si_err").textContent = "Could not set the password (" + (data.error || res.status) + ")."; return; }
    leave(nextDest);
    return;
  }
  const res = await fetch("/api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  const data = await res.json();
  if (!res.ok) {
    $("si_err").textContent = data.error === "wrong_account"
      ? "That email is not the account for this board."
      : data.error === "setup_needed"
        ? "No password is set yet. Reload this page to set one."
        : "That password did not match.";
    return;
  }
  leave(nextDest);
});
init();
