/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Users module of the dashboard (dix-dash /auth, users.rs). The sign-in dialog
 * (index.html #tokenDialog) has one panel at a time: sign in, create an account, reset password
 * (from a "/#reset=..." link), change password. No e-mail is sent: "Forgot password?" says to ask an
 * administrator, who makes a one-use reset link in Settings > Users and hands it over. A successful
 * sign-in keeps the token in the browser (Auth, as a pasted one). Administrators get Settings > Users:
 * enable / disable users, set their role (administrator, analyst), make reset links and create /
 * revoke the API keys of MCP clients. Reports (reports.js enterReportsMode)
 * open only when signed in.
 * Loaded after api.js (Auth, apiRequest) and before app.js, so the token is in place before the
 * first API call.
 */

// The account the browser's token names ({signed_in, subject, admin, ...}), once /auth/me answers;
// dixMeReady resolves to it (null when dix-dash does not answer).
let dixMe = null;
// the token of the reset link being used
let resetToken = "";

const authTitles = { login: "signin_title", register: "auth_register", reset: "auth_set_password", password: "auth_change_password" };

// Shows one panel of the sign-in dialog; the pasted-token section only beside "sign in".
function authPanel(name) {
  document.querySelectorAll("#tokenDialog [data-panel]").forEach(f => { f.hidden = f.dataset.panel !== name; });
  document.querySelector("#tokenDialog .auth-token").hidden = name !== "login";
  document.getElementById("authTitle").textContent = t(authTitles[name]);
}

const authSay = (text) => { document.getElementById("tokenDialogMessage").textContent = text || ""; };
const authErr = (e) => String(e.message || e).replace(/^API error \d+: /, "");

// {token} signs the browser in (and reloads: every panel refetches with it); {status: "pending"} waits.
function authDone(r) {
  if (r && r.token) {
    Auth.set(r.token);
    window.location.reload();
    return;
  }
  authPanel("login");
  authSay(t("signin_pending"));
}

(function readResetLink() {
  const reset = new URLSearchParams(window.location.hash.slice(1)).get("reset");
  if (!reset) return;
  history.replaceState(null, "", window.location.pathname + window.location.search);
  resetToken = reset;
  window.addEventListener("load", () => Auth.ask(t("auth_reset_hint"), "reset"));
})();

const dixMeReady = apiRequest("GET", "/auth/me").then(me => (dixMe = me)).catch(() => null);

document.getElementById("authForgotLink").addEventListener("click", (e) => {
  e.preventDefault();
  authSay(t("auth_forgot_hint"));
});

document.querySelectorAll("#tokenDialog [data-goto]").forEach(a => a.addEventListener("click", (e) => {
  e.preventDefault();
  authSay("");
  authPanel(a.dataset.goto);
}));

// What each panel's form sends; a form's own checks (required, type=email, minlength) run first.
const authSubmit = {
  login: (f) => apiRequest("POST", "/auth/login", null, { email: f.email.value, password: f.password.value }).then(authDone),
  register: (f) => apiRequest("POST", "/auth/register", null, { name: f.name.value, email: f.email.value, password: f.password.value }).then(authDone),
  reset: (f) => apiRequest("POST", "/auth/reset", null, { token: resetToken, password: f.password.value }).then(authDone),
  password: (f) => apiRequest("POST", "/auth/password", null, { current: f.current.value, password: f.password.value }).then(authDone),
};

document.querySelectorAll("#tokenDialog form[data-panel]").forEach(f => f.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (f.password2 && f.password2.value !== f.password.value) return authSay(t("auth_mismatch"));
  const btn = f.querySelector("button");
  btn.disabled = true;
  try {
    await authSubmit[f.dataset.panel](f);
  } catch (err) {
    authSay(authErr(err));
  } finally {
    btn.disabled = false;
  }
}));

document.getElementById("authCloseBtn").addEventListener("click", () => document.getElementById("tokenDialog").close());

const UsersApi = {
  users: () => apiRequest("GET", "/auth/users"),
  updateUser: (id, body) => apiRequest("PATCH", `/auth/users/${id}`, null, body),
  resetLink: (id) => apiRequest("POST", `/auth/users/${id}/reset-link`),
  keys: () => apiRequest("GET", "/auth/keys"),
  createKey: (body) => apiRequest("POST", "/auth/keys", null, body),
  revokeKey: (keyId) => apiRequest("DELETE", `/auth/keys/${encodeURIComponent(keyId)}`),
  regions: () => apiRequest("GET", "/geo/v1/regions", { all: true }),
  setRegionAccess: (regId, access) => apiRequest("PUT", `/geo/v1/regions/${encodeURIComponent(regId)}/access`, null, { access }),
};

const usersEsc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const usersDate = (d) => (d ? String(d).slice(0, 10) : "");

function usersMessage(text) {
  const el = document.getElementById("usersMessage");
  el.textContent = text || "";
  el.hidden = !text;
}

async function renderUsers() {
  const users = await UsersApi.users();
  document.getElementById("usersBody").innerHTML = users.map(u => `<tr data-id="${u.user_id}">
      <td>${usersEsc(u.name || "")}<br><small>${usersEsc(u.email || "")}</small></td>
      <td>${usersEsc(t(u.has_password ? "auth_yes" : "auth_no"))}</td>
      <td><select class="users-role">${["analyst", "administrator"].map(r =>
        `<option value="${r}"${r === u.role ? " selected" : ""}>${usersEsc(t(`role_${r}`))}</option>`).join("")}</select></td>
      <td><input type="checkbox" class="users-enabled"${u.enabled ? " checked" : ""}></td>
      <td>${usersDate(u.last_login_at)}</td>
      <td><button type="button" class="btn-secondary users-reset">${usersEsc(t("users_reset_link"))}</button></td>
    </tr>`).join("") || `<tr><td colspan="6" class="hint">${usersEsc(t("users_none"))}</td></tr>`;
}

// Regions and their access (public | private), saved at once by Geography (administrators only).
async function renderRegionsAccess() {
  const regions = await UsersApi.regions();
  const filter = (document.getElementById("regionsAccessFilter").value || "").trim().toLowerCase();
  document.getElementById("regionsAccessBody").innerHTML = regions
    .filter(r => !filter || `${r.region_id} ${r.name || ""}`.toLowerCase().includes(filter))
    .map(r => `<tr data-reg="${usersEsc(r.region_id)}">
      <td>${usersEsc((r.name || "").trim() || r.region_id)} <small>${usersEsc(r.region_id)}</small></td>
      <td><select class="regions-access">${["public", "private"].map(a =>
        `<option value="${a}"${a === (r.access || "public") ? " selected" : ""}>${usersEsc(t(`access_${a}`))}</option>`).join("")}</select></td>
    </tr>`).join("") || `<tr><td colspan="2" class="hint">${usersEsc(t("regions_access_none"))}</td></tr>`;
}

async function renderKeys() {
  const keys = await UsersApi.keys();
  document.getElementById("keysBody").innerHTML = keys.map(k => `<tr${k.revoked_at ? ' class="users-revoked"' : ""}>
      <td>${usersEsc(k.name)}<br><small>dix_${usersEsc(k.key_id)}_…</small></td>
      <td>${usersEsc((k.scopes || []).join(" "))}</td>
      <td>${k.expires_at ? usersDate(k.expires_at) : "-"}</td>
      <td>${usersDate(k.last_used_at)}</td>
      <td>${k.revoked_at ? usersEsc(t("keys_revoked")) : `<button type="button" class="btn-secondary keys-revoke" data-key="${usersEsc(k.key_id)}">${usersEsc(t("keys_revoke"))}</button>`}</td>
    </tr>`).join("") || `<tr><td colspan="5" class="hint">${usersEsc(t("keys_none"))}</td></tr>`;
}

// Settings > Login: signed out, the sign-in dialog; signed in (or AUTH_MODE=off, where everyone
// administers), the account and, for administrators, users and API keys.
async function openAccount() {
  const me = await dixMeReady;
  if (!me || (!me.signed_in && !me.admin)) return Auth.ask("");
  document.getElementById("accountLine").textContent = me.signed_in ? t("signed_in_as").replace("{who}", me.subject || "") : t("not_signed_in");
  document.getElementById("accountSignInBtn").hidden = me.signed_in;
  document.getElementById("accountSignOutBtn").hidden = !me.signed_in;
  document.getElementById("accountPasswordBtn").hidden = me.kind !== "user";
  document.getElementById("usersAdmin").hidden = !me.admin;
  usersMessage("");
  document.getElementById("keyCreated").hidden = true;
  document.getElementById("resetLinkMade").hidden = true;
  document.getElementById("usersDialog").showModal();
  if (!me.admin) return;
  try {
    await Promise.all([renderUsers(), renderKeys(), renderRegionsAccess()]);
  } catch (e) {
    usersMessage(e.message);
  }
}

// a role or enabled change is saved at once; a refusal (the last administrator) puts the row back
document.getElementById("usersBody").addEventListener("change", async (e) => {
  const row = e.target.closest("tr[data-id]");
  if (!row) return;
  const body = e.target.classList.contains("users-role") ? { role: e.target.value } : { enabled: e.target.checked };
  try {
    await UsersApi.updateUser(row.dataset.id, body);
    usersMessage("");
  } catch (err) {
    usersMessage(err.message);
    await renderUsers();
  }
});

// a one-use reset link for the user, shown once for the administrator to hand over
document.getElementById("usersBody").addEventListener("click", async (e) => {
  const btn = e.target.closest(".users-reset");
  if (!btn) return;
  const row = btn.closest("tr[data-id]");
  try {
    const r = await UsersApi.resetLink(row.dataset.id);
    document.getElementById("resetLinkWho").textContent = t("users_reset_made").replace("{who}", row.querySelector("small").textContent).replace("{n}", r.minutes);
    document.getElementById("resetLinkValue").value = r.link;
    document.getElementById("resetLinkMade").hidden = false;
    usersMessage("");
  } catch (err) {
    usersMessage(err.message);
  }
});

document.getElementById("regionsAccessBody").addEventListener("change", async (e) => {
  const row = e.target.closest("tr[data-reg]");
  if (!row || !e.target.classList.contains("regions-access")) return;
  try {
    await UsersApi.setRegionAccess(row.dataset.reg, e.target.value);
    usersMessage("");
  } catch (err) {
    usersMessage(err.message);
    await renderRegionsAccess();
  }
});
document.getElementById("regionsAccessFilter").addEventListener("input", () => renderRegionsAccess().catch(err => usersMessage(err.message)));

document.getElementById("keysBody").addEventListener("click", async (e) => {
  const btn = e.target.closest(".keys-revoke");
  if (!btn) return;
  try {
    await UsersApi.revokeKey(btn.dataset.key);
    await renderKeys();
  } catch (err) {
    usersMessage(err.message);
  }
});

document.getElementById("keyForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const created = await UsersApi.createKey({
      name: document.getElementById("keyName").value.trim(),
      scopes: document.getElementById("keyScopes").value.split(/[\s,]+/).filter(Boolean),
      days: Number(document.getElementById("keyDays").value) || 0,
    });
    document.getElementById("keyCreatedValue").value = created.key;
    document.getElementById("keyCreated").hidden = false;
    document.getElementById("keyName").value = "";
    usersMessage("");
    await renderKeys();
  } catch (err) {
    usersMessage(err.message);
  }
});

document.getElementById("usersCloseBtn").addEventListener("click", () => document.getElementById("usersDialog").close());
document.getElementById("accountSignOutBtn").addEventListener("click", () => {
  Auth.set("");
  window.location.reload();
});
document.getElementById("accountPasswordBtn").addEventListener("click", () => {
  document.getElementById("usersDialog").close();
  Auth.ask("", "password");
});
document.getElementById("accountSignInBtn").addEventListener("click", () => {
  document.getElementById("usersDialog").close();
  Auth.ask("");
});

// Signed in: the first name (or the e-mail's name part) and the account ⚙ instead of Login.
dixMeReady.then(me => {
  if (!me || !me.signed_in) return;
  const first = (me.name || "").trim().split(/\s+/)[0] || String(me.subject || "").split("@")[0];
  const name = document.getElementById("accountName");
  const greet = () => { name.textContent = t("welcome_name").replace("{name}", first); };
  greet();
  document.getElementById("languageSelect").addEventListener("change", () => setTimeout(greet, 0));
  name.title = me.subject || "";
  name.hidden = false;
  document.getElementById("accountBtn").hidden = false;
  document.getElementById("loginBtn").hidden = true;
});
