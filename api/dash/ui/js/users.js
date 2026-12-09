/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Users module of the dashboard (dix-dash /auth, users.rs). Sign-in with Google or
 * Microsoft: the provider sends the browser back to "/#token=..." (kept as the browser's token,
 * as a pasted one) or "#login=pending|error". Administrators get Settings > Users: enable / disable
 * users, set their role (administrator, analyst) and create / revoke the API keys of MCP clients.
 * Reports (reports.js enterReportsMode) open only when signed in.
 * Loaded after api.js (Auth, apiRequest) and before app.js, so the token is in place before the
 * first API call.
 */

// The account the browser's token names ({signed_in, subject, admin, ...}), once /auth/me answers;
// dixMeReady resolves to it (null when dix-dash does not answer).
let dixMe = null;

(function readSignIn() {
  const h = new URLSearchParams(window.location.hash.slice(1));
  const login = h.get("login");
  if (h.get("token")) Auth.set(h.get("token"));
  if (h.has("token") || login) history.replaceState(null, "", window.location.pathname + window.location.search);
  if (login) window.addEventListener("load", () => Auth.ask(t(login === "pending" ? "signin_pending" : "signin_error")));
})();

// after readSignIn: a token just handed back is the one asked about
const dixMeReady = apiRequest("GET", "/auth/me").then(me => (dixMe = me)).catch(() => null);

const UsersApi = {
  providers: () => apiRequest("GET", "/auth/providers"),
  users: () => apiRequest("GET", "/auth/users"),
  updateUser: (id, body) => apiRequest("PATCH", `/auth/users/${id}`, null, body),
  keys: () => apiRequest("GET", "/auth/keys"),
  createKey: (body) => apiRequest("POST", "/auth/keys", null, body),
  revokeKey: (keyId) => apiRequest("DELETE", `/auth/keys/${encodeURIComponent(keyId)}`),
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
      <td>${usersEsc(u.provider)}</td>
      <td><select class="users-role">${["analyst", "administrator"].map(r =>
        `<option value="${r}"${r === u.role ? " selected" : ""}>${usersEsc(t(`role_${r}`))}</option>`).join("")}</select></td>
      <td><input type="checkbox" class="users-enabled"${u.enabled ? " checked" : ""}></td>
      <td>${usersDate(u.last_login_at)}</td>
    </tr>`).join("") || `<tr><td colspan="5" class="hint">${usersEsc(t("users_none"))}</td></tr>`;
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
  document.getElementById("usersAdmin").hidden = !me.admin;
  usersMessage("");
  document.getElementById("keyCreated").hidden = true;
  document.getElementById("usersDialog").showModal();
  if (!me.admin) return;
  try {
    await Promise.all([renderUsers(), renderKeys()]);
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
document.getElementById("accountSignInBtn").addEventListener("click", () => {
  document.getElementById("usersDialog").close();
  Auth.ask("");
});

// Sign-in buttons for the configured providers; the signed-in account on the Login button.
(async function initUsers() {
  try {
    const { providers } = await UsersApi.providers();
    document.querySelectorAll("#signInProviders [data-provider]").forEach(a => { a.hidden = !providers.includes(a.dataset.provider); });
    document.getElementById("signInProviders").hidden = !providers.length;
  } catch (e) { /* an older dix-dash: token only */ }
  const me = await dixMeReady;
  if (me && me.signed_in) document.getElementById("loginBtn").title = me.subject || "";
})();
