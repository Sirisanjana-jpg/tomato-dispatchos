const state = {
  role: localStorage.getItem("tomato-role") || "CUSTOMER",
  token: localStorage.getItem("tomato-token") || "",
  refreshToken: localStorage.getItem("tomato-refresh") || "",
  user: null,
  riderId: localStorage.getItem("tomato-rider-id") || "",
  restaurantId: "",
  sequence: 0,
  trackingSource: null,
  actorStore: JSON.parse(localStorage.getItem("tomato-actors") || "{}")
};

const content = document.querySelector("#content");
const authPanel = document.querySelector("#authPanel");
const roleNav = document.querySelector("#roleNav");

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  })[char]);
}

function toast(message, error = false) {
  const item = document.createElement("div");
  item.className = `toast${error ? " error" : ""}`;
  item.textContent = message;
  document.querySelector("#toastRegion").append(item);
  setTimeout(() => item.remove(), 4200);
}

async function api(path, options = {}) {
  const buildHeaders = () => {
    const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    if (options.idempotency) headers["Idempotency-Key"] = options.idempotency;
    return headers;
  };

  let response = await fetch(path, { ...options, headers: buildHeaders() });
  if (response.status === 401 && state.refreshToken && path !== "/api/auth/refresh" && path !== "/api/auth/logout") {
    const refreshResponse = await fetch("/api/auth/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: state.refreshToken })
    });
    const refreshData = await refreshResponse.json().catch(() => ({ success: false }));
    if (refreshResponse.ok) {
      state.token = refreshData.data.accessToken;
      state.refreshToken = refreshData.data.refreshToken;
      localStorage.setItem("tomato-token", state.token);
      localStorage.setItem("tomato-refresh", state.refreshToken);
      response = await fetch(path, { ...options, headers: buildHeaders() });
    } else {
      state.token = "";
      state.refreshToken = "";
      localStorage.removeItem("tomato-token");
      localStorage.removeItem("tomato-refresh");
    }
  }
  const data = await response.json().catch(() => ({ success: false, message: "Invalid server response" }));
  if (!response.ok) throw new Error(data.error?.message || data.message || `Request failed (${response.status})`);
  return data;
}

async function checkApi() {
  try {
    await api("/health");
    document.querySelector("#apiStatus").textContent = "API online";
  } catch {
    document.querySelector("#apiStatus").textContent = "API offline";
  }
}

function setRole(role) {
  state.role = role;
  localStorage.setItem("tomato-role", role);
  document.queryState = role;
  document.querySelectorAll(".nav-item").forEach((item) => item.classList.toggle("active", item.dataset.role === role));
  document.querySelector("#roleEyebrow").textContent = `${role} WORKSPACE`;
  document.querySelector("#pageTitle").textContent = role === "CUSTOMER" ? "Your deliveries" : role === "RESTAURANT" ? "Kitchen operations" : "Rider command";
  if (role === "RIDER" && state.riderId) setRiderId(state.riderId);
  closeMenu();
  render();
}

function setRiderId(riderId) {
  state.riderId = riderId || "";
  if (state.riderId) {
    localStorage.setItem("tomato-rider-id", state.riderId);
    state.sequence = Number(localStorage.getItem(`tomato-rider-seq-${state.riderId}`) || 0);
  }
}

function closeMenu() {
  document.querySelector("#sidebar").classList.remove("open");
}

function resultBox(data) {
  return `<pre class="result-box">${escapeHtml(JSON.stringify(data, null, 2))}</pre>`;
}

function metricRow(items) {
  return `<div class="metrics">${items.map(([value, label]) => `<div class="metric"><strong>${escapeHtml(value)}</strong><span>${escapeHtml(label)}</span></div>`).join("")}</div>`;
}

function customerTemplate() {
  return `
    <div class="dashboard-grid">
      <div>
        <section class="hero-card">
          <span class="hero-kicker">Tomato delivery</span>
          <h2>Dinner is closer than you think.</h2>
          <p>Create an order, follow the kitchen, and track your rider from dispatch to doorstep.</p>
        </section>
        <section class="card" style="margin-top:22px">
          <div class="card-header"><h2>Place an order</h2><span class="badge">Customer</span></div>
          <div class="card-body">
            <form id="orderForm" class="form-grid">
              <label class="full">Menu item ID<input name="menuItemId" placeholder="24-character MongoDB ObjectId" required /></label>
              <label>Quantity<input name="quantity" type="number" min="1" max="50" value="1" required /></label>
              <label>Delivery latitude<input name="lat" type="number" step="any" value="17.385" required /></label>
              <label>Delivery longitude<input name="lng" type="number" step="any" value="78.4867" required /></label>
              <button class="primary-button" type="submit">Create order</button>
            </form>
            <div id="orderResult"></div>
          </div>
        </section>
        <section class="card" style="margin-top:22px">
          <div class="card-header"><h2>Order assistant</h2><span class="badge amber">Grounded</span></div>
          <div class="card-body">
            <form id="supportForm" class="form-grid">
              <label class="full">Order ID<input name="orderId" placeholder="Paste order ID" required /></label>
              <label class="full">Question<textarea name="question" rows="3" placeholder="When should I expect my order?" required></textarea></label>
              <button class="primary-button" type="submit">Ask Tomato</button>
            </form>
            <div id="supportResult"></div>
          </div>
        </section>
      </div>
      <aside>
        <section class="card">
          <div class="card-header"><h3>Live tracking</h3><span class="badge">SSE</span></div>
          <div class="card-body">
            <form id="trackForm" class="form-grid">
              <label class="full">Order ID<input name="orderId" placeholder="24-character order ID" required /></label>
              <button class="primary-button full" type="submit">Start tracking</button>
            </form>
            <div id="trackingResult" class="result-box hidden">Waiting for order updates...</div>
          </div>
        </section>
        <section class="card" style="margin-top:22px">
          <div class="card-header"><h3>Session</h3></div>
          <div class="card-body">
            ${state.token ? `<div id="sessionInfo">${metricRow([state.user?.role || "Customer", "Role", state.user?.name || "Signed in", "Account", "Active", "Session"])}</div><button id="logoutButton" class="secondary-button" style="width:100%;margin-top:12px">Sign out</button>` : `<div class="empty-state"><div><strong>Not signed in</strong>Sign in to place and track orders.</div></div><button id="openAuthSide" class="primary-button" style="width:100%;margin-top:12px">Sign in</button>`}
          </div>
        </section>
      </aside>
    </div>`;
}

function restaurantTemplate() {
  return `
    <div class="dashboard-grid">
      <section class="card">
        <div class="card-header"><h2>Order workflow</h2><span class="badge amber">Restaurant</span></div>
        <div class="card-body">
          ${metricRow(["ACCEPTED", "Next state", "READY", "Dispatch state", "PAID", "Required"])}
          <form id="restaurantForm" class="form-grid" style="margin-top:18px">
            <label class="full">Order ID<input name="orderId" placeholder="24-character order ID" required /></label>
            <button class="secondary-button" type="button" data-status="ACCEPTED">Accept order</button>
            <button class="primary-button" type="button" data-status="READY">Mark ready</button>
          </form>
          <div id="restaurantResult"></div>
        </div>
      </section>
      <aside>
        <section class="card">
          <div class="card-header"><h3>Demo environment</h3></div>
          <div class="card-body">
            <p style="color:var(--muted);font-size:12px;line-height:1.6">Create evaluator actors to obtain real restaurant and rider sessions. This requires <code>ENABLE_EVAL_HOOKS=true</code>.</p>
            <form id="actorsForm" class="form-grid">
              <label>Riders<input name="riders" type="number" min="0" max="50" value="1" /></label>
              <label>Restaurants<input name="restaurants" type="number" min="0" max="50" value="1" /></label>
              <label>Customers<input name="customers" type="number" min="0" max="50" value="1" /></label>
              <label class="full">Latitude<input name="lat" type="number" step="any" value="17.385" /></label>
              <label class="full">Longitude<input name="lng" type="number" step="any" value="78.4867" /></label>
              <button class="primary-button full" type="submit">Create demo actors</button>
            </form>
            <div id="actorsResult"></div>
          </div>
        </section>
      </aside>
    </div>`;
}

function riderTemplate() {
  return `
    <div class="dashboard-grid">
      <section class="card">
        <div class="card-header"><h2>Delivery workspace</h2><span class="badge">${state.riderId ? "Profile linked" : "No profile"}</span></div>
        <div class="card-body">
          <div class="button-row" style="margin-bottom:18px">
            <button id="createProfile" class="primary-button">Create rider profile</button>
            <button id="refreshProfile" class="secondary-button">Refresh profile</button>
            <button id="availabilityButton" class="secondary-button">Go online</button>
          </div>
          <form id="locationForm" class="form-grid three">
            <label>Rider ID<input name="riderId" value="${escapeHtml(state.riderId)}" placeholder="Rider profile ID" /></label>
            <label>Latitude<input name="lat" type="number" step="any" value="17.385" /></label>
            <label>Longitude<input name="lng" type="number" step="any" value="78.4867" /></label>
            <button class="primary-button" type="submit">Send location</button>
          </form>
          <div id="riderResult"></div>
        </div>
      </section>
      <aside>
        <section class="card">
          <div class="card-header"><h3>Delivery offers</h3><button id="refreshOffers" class="secondary-button" style="min-height:34px">Refresh</button></div>
          <div id="offerList" class="card-body">${'<div class="empty-state"><div><strong>No offers loaded</strong>Refresh to check dispatch.</div></div>'}</div>
        </section>
        <section class="card" style="margin-top:22px">
          <div class="card-header"><h3>Batch lifecycle</h3></div>
          <div class="card-body">
            <form id="batchForm" class="form-grid">
              <label>Batch ID<input name="batchId" placeholder="Batch ID" required /></label>
              <button id="pickupButton" class="secondary-button" type="button">Confirm pickup</button>
              <label>Order ID<input name="orderId" placeholder="Order ID" /></label>
              <button id="deliverButton" class="primary-button" type="button">Mark delivered</button>
            </form>
            <div id="batchResult"></div>
          </div>
        </section>
      </aside>
    </div>`;
}

function render() {
  content.innerHTML = state.role === "RESTAURANT" ? restaurantTemplate() : state.role === "RIDER" ? riderTemplate() : customerTemplate();
  bindRole();
  if (state.token) loadSession();
}

async function loadSession() {
  try {
    const data = await api("/api/auth/me");
    state.user = data.data.user;
  } catch {
    state.token = "";
    localStorage.removeItem("tomato-token");
  }
}

function bindRole() {
  if (state.role === "CUSTOMER") bindCustomer();
  if (state.role === "RESTAURANT") bindRestaurant();
  if (state.role === "RIDER") bindRider();
}

function bindCustomer() {
  document.querySelector("#orderForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.token) return openAuth();
    const form = new FormData(event.currentTarget);
    const key = `ui-${crypto.randomUUID()}`;
    try {
      const data = await api("/api/orders", {
        method: "POST",
        idempotency: key,
        body: JSON.stringify({
          items: [{ menuItemId: form.get("menuItemId"), quantity: Number(form.get("quantity")) }],
          deliveryLocation: { lat: Number(form.get("lat")), lng: Number(form.get("lng")) }
        })
      });
      document.querySelector("#orderResult").innerHTML = resultBox(data);
      toast("Order created");
      const trackInput = document.querySelector("#trackForm input[name=orderId]");
      if (trackInput) trackInput.value = data.id;
    } catch (error) { document.querySelector("#orderResult").innerHTML = resultBox({ error: error.message }); toast(error.message, true); }
  });

  document.querySelector("#supportForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.token) return openAuth();
    const form = new FormData(event.currentTarget);
    try {
      const data = await api("/api/support/ask", { method: "POST", body: JSON.stringify({ orderId: form.get("orderId"), question: form.get("question") }) });
      document.querySelector("#supportResult").innerHTML = resultBox(data);
    } catch (error) { document.querySelector("#supportResult").innerHTML = resultBox({ error: error.message }); toast(error.message, true); }
  });

  document.querySelector("#trackForm")?.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!state.token) return openAuth();
    if (state.trackingSource) state.trackingSource.abort();
    const orderId = new FormData(event.currentTarget).get("orderId");
    const box = document.querySelector("#trackingResult");
    box.classList.remove("hidden");
    box.textContent = "Connecting...";
    const controller = new AbortController();
    state.trackingSource = controller;
    fetch(`/api/orders/${encodeURIComponent(orderId)}/track`, {
      headers: { Authorization: `Bearer ${state.token}` },
      signal: controller.signal
    }).then(async (response) => {
      if (!response.ok) {
        const data = await response.json().catch(() => ({ error: { message: "Unable to connect" } }));
        throw new Error(data.error?.message || "Unable to connect");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split("\n\n");
        buffer = chunks.pop() || "";
        for (const chunk of chunks) {
          const line = chunk.split("\n").find((entry) => entry.startsWith("data: "));
          if (!line) continue;
          try {
            const data = JSON.parse(line.slice(6));
            box.textContent = JSON.stringify(data, null, 2);
          } catch {}
        }
      }
    }).catch((error) => {
      if (error.name !== "AbortError") box.textContent = `Connection error: ${error.message}`;
    });
  });

  document.querySelector("#openAuthSide")?.addEventListener("click", openAuth);
  document.querySelector("#logoutButton")?.addEventListener("click", logout);
}

function bindRestaurant() {
  document.querySelectorAll("[data-status]").forEach((button) => {
    button.addEventListener("click", async () => {
      if (!state.token) return openAuth();
      const orderId = document.querySelector("#restaurantForm input[name=orderId]").value.trim();
      if (!orderId) return toast("Enter an order ID", true);
      try {
        const data = await api(`/api/orders/${encodeURIComponent(orderId)}/status`, { method: "POST", body: JSON.stringify({ status: button.dataset.status }) });
        document.querySelector("#restaurantResult").innerHTML = resultBox(data);
        toast(`Order marked ${button.dataset.status}`);
      } catch (error) { document.querySelector("#restaurantResult").innerHTML = resultBox({ error: error.message }); toast(error.message, true); }
    });
  });

  document.querySelector("#actorsForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const data = await api("/api/eval/actors", {
        method: "POST",
        body: JSON.stringify({
          riders: Number(form.get("riders")), restaurants: Number(form.get("restaurants")), customers: Number(form.get("customers")),
          near: { lat: Number(form.get("lat")), lng: Number(form.get("lng")) }, rider_capacity: 2
        })
      });
      state.actorStore = data;
      localStorage.setItem("tomato-actors", JSON.stringify(data));
      const actorCards = [
        ["Customer", data.customers?.[0]],
        ["Restaurant", data.restaurants?.[0]],
        ["Rider", data.riders?.[0]]
      ].filter(([, actor]) => actor).map(([roleName, actor]) => `
        <div class="order-row"><div class="order-index">${escapeHtml(roleName[0])}</div><div><strong>${escapeHtml(roleName)} actor</strong><small>${escapeHtml(actor.id)}</small></div><button class="secondary-button actor-use" data-role="${roleName.toUpperCase()}" data-id="${escapeHtml(actor.id)}" data-token="${escapeHtml(actor.token)}">Use</button></div>`).join("");
      document.querySelector("#actorsResult").innerHTML = `<div class="order-list" style="margin-top:14px">${actorCards}</div>`;
      document.querySelectorAll(".actor-use").forEach((button) => button.addEventListener("click", () => useActor(button)));
      toast("Demo actors created");
    } catch (error) { document.querySelector("#actorsResult").innerHTML = resultBox({ error: error.message }); toast(error.message, true); }
  });
}

function useActor(button) {
  state.token = button.dataset.token;
  state.role = button.dataset.role === "RIDER" ? "RIDER" : button.dataset.role;
  if (state.role === "RIDER") setRiderId(button.dataset.id);
  localStorage.setItem("tomato-token", state.token);
  localStorage.setItem("tomato-role", state.role);
  setRole(state.role);
  toast(`${state.role.toLowerCase()} session activated`);
}

function bindRider() {
  document.querySelector("#createProfile")?.addEventListener("click", async () => {
    if (!state.token) return openAuth();
    try { const data = await api("/api/riders/me", { method: "POST" }); setRiderId(data.data.id); document.querySelector("#riderResult").innerHTML = resultBox(data); setRole("RIDER"); toast("Rider profile created"); }
    catch (error) { document.querySelector("#riderResult").innerHTML = resultBox({ error: error.message }); toast(error.message, true); }
  });
  document.querySelector("#refreshProfile")?.addEventListener("click", async () => {
    if (!state.token) return openAuth();
    try { const data = await api("/api/riders/me"); setRiderId(data.data.id); document.querySelector("#riderResult").innerHTML = resultBox(data); }
    catch (error) { document.querySelector("#riderResult").innerHTML = resultBox({ error: error.message }); toast(error.message, true); }
  });
  document.querySelector("#availabilityButton")?.addEventListener("click", async () => {
    if (!state.token) return openAuth();
    try { const data = await api("/api/riders/me/availability", { method: "PATCH", body: JSON.stringify({ online: true }) }); document.querySelector("#riderResult").innerHTML = resultBox(data); toast("Rider is online"); }
    catch (error) { document.querySelector("#riderResult").innerHTML = resultBox({ error: error.message }); toast(error.message, true); }
  });
  document.querySelector("#locationForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.token) return openAuth();
    const form = new FormData(event.currentTarget);
    setRiderId(String(form.get("riderId") || state.riderId));
    state.sequence += 1;
    try {
      const data = await api(`/api/riders/${encodeURIComponent(state.riderId)}/location`, { method: "POST", body: JSON.stringify({ latitude: Number(form.get("lat")), longitude: Number(form.get("lng")), sequence: state.sequence }) });
      if (Number.isSafeInteger(data.data?.sequence)) {
        state.sequence = data.data.sequence;
        localStorage.setItem(`tomato-rider-seq-${state.riderId}`, String(state.sequence));
      }
      document.querySelector("#riderResult").innerHTML = resultBox(data);
    } catch (error) { document.querySelector("#riderResult").innerHTML = resultBox({ error: error.message }); toast(error.message, true); }
  });
  document.querySelector("#refreshOffers")?.addEventListener("click", refreshOffers);

  document.querySelector("#pickupButton")?.addEventListener("click", async () => {
    if (!state.token) return openAuth();
    const batchId = document.querySelector("#batchForm input[name=batchId]").value.trim();
    try { const data = await api(`/api/dispatch/batches/${encodeURIComponent(batchId)}/pickup`, { method: "POST", body: "{}" }); document.querySelector("#batchResult").innerHTML = resultBox(data); }
    catch (error) { document.querySelector("#batchResult").innerHTML = resultBox({ error: error.message }); toast(error.message, true); }
  });
  document.querySelector("#deliverButton")?.addEventListener("click", async () => {
    if (!state.token) return openAuth();
    const batchId = document.querySelector("#batchForm input[name=batchId]").value.trim();
    const orderId = document.querySelector("#batchForm input[name=orderId]").value.trim();
    try { const data = await api(`/api/dispatch/batches/${encodeURIComponent(batchId)}/orders/${encodeURIComponent(orderId)}/deliver`, { method: "POST", body: "{}" }); document.querySelector("#batchResult").innerHTML = resultBox(data); }
    catch (error) { document.querySelector("#batchResult").innerHTML = resultBox({ error: error.message }); toast(error.message, true); }
  });
}

async function refreshOffers() {
  if (!state.token) return openAuth();
  try {
    const data = await api("/api/dispatch/offers");
    const offers = data.offers || [];
    if (!offers.length) {
      document.querySelector("#offerList").innerHTML = '<div class="empty-state"><div><strong>No active offers</strong>New dispatches will appear here.</div></div>';
      return;
    }
    document.querySelector("#offerList").innerHTML = `<div class="order-list">${offers.map((offer, index) => `
      <div class="order-row">
        <div class="order-index">${String(index + 1).padStart(2, "0")}</div>
        <div><strong>Order ${escapeHtml(offer.order_id || offer.orderId || "unknown")}</strong><small>${escapeHtml(offer.offer_id || offer._id || "")}</small></div>
        <button class="primary-button offer-accept" data-id="${escapeHtml(offer.offer_id || offer._id)}">Accept</button>
      </div>`).join("")}</div>`;
    document.querySelectorAll(".offer-accept").forEach((button) => button.addEventListener("click", async () => {
      try { const result = await api(`/api/dispatch/offers/${encodeURIComponent(button.dataset.id)}/accept`, { method: "POST", body: "{}" }); document.querySelector("#riderResult").innerHTML = resultBox(result); toast("Offer accepted"); refreshOffers(); }
      catch (error) { toast(error.message, true); }
    }));
  } catch (error) { document.querySelector("#offerList").innerHTML = resultBox({ error: error.message }); toast(error.message, true); }
}

function openAuth() { authPanel.classList.remove("hidden"); }
function closeAuth() { authPanel.classList.add("hidden"); }

async function logout() {
  try { if (state.token) await api("/api/auth/logout", { method: "POST", body: "{}" }); } catch {}
  state.token = "";
  state.refreshToken = "";
  state.user = null;
  localStorage.removeItem("tomato-token");
  localStorage.removeItem("tomato-refresh");
  toast("Signed out");
  render();
}

function bindAuth() {
  document.querySelector("#authButton").addEventListener("click", () => state.token ? logout() : openAuth());
  document.querySelector("#closeAuth").addEventListener("click", closeAuth);
  authPanel.addEventListener("click", (event) => { if (event.target === authPanel) closeAuth(); });
  document.querySelectorAll(".auth-tab").forEach((tab) => tab.addEventListener("click", () => {
    document.querySelectorAll(".auth-tab").forEach((item) => item.classList.toggle("active", item === tab));
    document.querySelector("#loginForm").classList.toggle("hidden", tab.dataset.auth !== "login");
    document.querySelector("#registerForm").classList.toggle("hidden", tab.dataset.auth !== "register");
  }));
  document.querySelector("#loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const data = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ email: form.get("email"), password: form.get("password") }) });
      state.token = data.data.accessToken;
      state.refreshToken = data.data.refreshToken;
      localStorage.setItem("tomato-token", state.token);
      localStorage.setItem("tomato-refresh", state.refreshToken);
      const me = await api("/api/auth/me");
      state.user = me.data.user;
      setRole(state.user.role);
      closeAuth();
      toast("Welcome back");
    } catch (error) { toast(error.message, true); }
  });
  document.querySelector("#registerForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api("/api/auth/register", { method: "POST", body: JSON.stringify({ name: form.get("name"), email: form.get("email"), password: form.get("password") }) });
      toast("Account created. Sign in to continue.");
      document.querySelector('[data-auth="login"]').click();
    } catch (error) { toast(error.message, true); }
  });
}

roleNav.addEventListener("click", (event) => {
  const item = event.target.closest(".nav-item");
  if (item) setRole(item.dataset.role);
});
document.querySelector("#menuButton").addEventListener("click", () => document.querySelector("#sidebar").classList.toggle("open"));
document.querySelector("#docsButton").addEventListener("click", () => window.open("/docs", "_blank"));
document.querySelector("#themeButton").addEventListener("click", () => document.body.classList.toggle("dark"));

bindAuth();
setRole(state.role);
checkApi();
