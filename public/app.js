const MATCH_ID = "demo";
const state = {
  token: localStorage.getItem("krikbuzz-token"),
  user: JSON.parse(localStorage.getItem("krikbuzz-user") || "null"),
  predictionChecked: null,
  seq: 0,
  score: null,
  balls: [],
  chat: [],
  predictedOver: null,
  authMode: "login",
  socket: null,
  reconnectTimer: null,
  toastTimer: null,
};

const $ = (selector) => document.querySelector(selector);
const feedElement = $("#ball-feed");
const chatElement = $("#chat-messages");

async function api(path, options = {}) {
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  let response;
  try {
    response = await fetch(path, { ...options, headers });
  } catch {
    throw new Error("Unable to reach Krikbuzz Live. Check your connection and try again.");
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || `Request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return result;
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toast.classList.remove("show"), 3200);
}

function setConnection(connected, message) {
  const status = $("#connection-status");
  status.className = `connection-status ${connected ? "connected" : "disconnected"}`;
  status.lastChild.textContent = ` ${message}`;
}

function formatTime(value) {
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}

function renderScore(score) {
  if (!score) return;
  state.score = score;
  $("#score").textContent = `${score.runs}/${score.wickets}`;
  $("#overs").textContent = `${score.overs} overs`;
  $("#run-rate").textContent = score.runRate.toFixed(2);
  $("#batting-team").textContent = score.innings % 2 === 1 ? "IND" : "AUS";
}

function ballLabel(ball) {
  if (ball.wicket) return "W";
  if (ball.extraType === "wide") return `Wd${ball.extras}`;
  if (ball.extraType === "no-ball") return `Nb${ball.extras}`;
  if (ball.runs === 4) return "4";
  if (ball.runs === 6) return "6";
  return String(ball.totalRuns);
}

function renderBall(ball, prepend = false) {
  const existing = feedElement.querySelector(`[data-seq="${ball.seq}"]`);
  const item = existing || document.createElement("li");
  const resultLabel = ballLabel(ball);
  const resultClass = ball.wicket ? "wicket" : ball.runs >= 4 ? "boundary" : "";
  item.className = "ball-item";
  item.dataset.seq = ball.seq;
  item.innerHTML = `
    <span class="ball-over">${ball.over}.${ball.ball}</span>
    <span class="ball-result ${resultClass}" aria-label="${ball.wicket ? "Wicket" : `${ball.totalRuns} runs`}">${escapeHtml(resultLabel)}</span>
    <span class="ball-copy">
      <strong>${escapeHtml(ball.commentary || "Delivery recorded")}</strong>
      <span>${escapeHtml(ball.batsman)} · ${escapeHtml(ball.bowler)}${ball.wicket ? " · WICKET" : ""}</span>
    </span>`;
  if (!existing) {
    if (prepend) feedElement.prepend(item);
    else feedElement.append(item);
  }
  if (feedElement.children.length > 60) feedElement.lastElementChild.remove();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function acceptBall(ball) {
  if (ball.seq <= state.seq) return;
  state.seq = ball.seq;
  state.balls.unshift(ball);
  if (state.balls.length > 60) state.balls.pop();
  $("#feed-state").classList.add("hidden");
  renderBall(ball);
  renderScore(ball.score);
  $("#this-over").textContent = currentOverText();
  $("#last-update").textContent = `Last ball · ${formatTime(ball.createdAt)}`;
  updatePredictionForm();
}

function openSocket() {
  clearTimeout(state.reconnectTimer);
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${scheme}//${location.host}/ws?matchId=${encodeURIComponent(MATCH_ID)}&since=${state.seq}`);
  state.socket = socket;
  socket.addEventListener("open", () => setConnection(true, "Live feed connected"));
  socket.addEventListener("message", (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === "ball") acceptBall(message);
    if (message.type === "commentary") {
      const ball = state.balls.find((item) => item.seq === message.seq);
      if (ball) {
        ball.commentary = message.commentary;
        renderBall(ball);
      }
    }
    if (message.type === "chat") addChatMessage(message.message);
  });
  socket.addEventListener("close", () => {
    setConnection(false, "Reconnecting to live feed");
    state.reconnectTimer = setTimeout(openSocket, 1500);
  });
  socket.addEventListener("error", () => socket.close());
}

async function loadInitialData() {
  try {
    const [matchResult, ballResult, chatResult] = await Promise.all([
      api("/api/matches"),
      api(`/api/matches/${MATCH_ID}/balls?since=0`),
      api(`/api/matches/${MATCH_ID}/chat`),
    ]);
    const match = matchResult.matches.find((item) => item.id === MATCH_ID);
    if (match) renderScore(match.score);
    for (const ball of ballResult.balls) acceptBall(ball);
    if (ballResult.balls.length === 0) $("#feed-state").textContent = "The match is about to begin. First ball coming up…";
    for (const message of chatResult.messages) addChatMessage(message, false);
    if (chatResult.messages.length === 0) chatElement.innerHTML = '<div class="empty-state">The fan stand is warming up. Say hello.</div>';
    $("#this-over").textContent = currentOverText();
    openSocket();
  } catch (error) {
    $("#feed-state").textContent = error.message;
    setConnection(false, "Unable to load match");
    setTimeout(loadInitialData, 4000);
  }
}

function currentOverText() {
  if (!state.score || !state.balls.length) return "—";
  const overBalls = state.balls.filter((ball) => ball.innings === state.score.innings)
    .slice(0, 12).filter((ball) => ball.over === Math.ceil(state.score.legalBalls / 6));
  if (!overBalls.length) return "—";
  return overBalls.slice().reverse().map(ballLabel).join(" · ");
}

function addChatMessage(message, scroll = true) {
  if (state.chat.some((item) => item.id === message.id)) return;
  state.chat.push(message);
  if (state.chat.length > 100) state.chat.shift();
  if (chatElement.querySelector(".empty-state")) chatElement.innerHTML = "";
  const item = document.createElement("article");
  item.className = "chat-message";
  item.innerHTML = `<header><strong>${escapeHtml(message.name)}</strong><time>${escapeHtml(formatTime(message.createdAt))}</time></header><p>${escapeHtml(message.text)}</p>`;
  chatElement.append(item);
  if (scroll) chatElement.scrollTop = chatElement.scrollHeight;
}

async function loadLeaderboard() {
  $("#leaderboard-state").textContent = "Loading leaderboard…";
  try {
    const result = await api(`/api/matches/${MATCH_ID}/leaderboard`);
    const list = $("#leaderboard-list");
    list.innerHTML = "";
    $("#leaderboard-state").classList.toggle("hidden", result.leaderboard.length > 0);
    $("#leaderboard-state").textContent = "No predictions yet. Be the first to call an over.";
    for (const [index, player] of result.leaderboard.entries()) {
      const item = document.createElement("li");
      item.innerHTML = `<span class="leaderboard-person"><span class="rank-number">${index + 1}</span><strong>${escapeHtml(player.name)}</strong></span><span class="leaderboard-points">${player.points} pts <small>· ${player.predictions} calls</small></span>`;
      list.append(item);
    }
  } catch (error) {
    $("#leaderboard-state").textContent = error.message;
  }
}

function updateAccount() {
  $("#account-button").textContent = state.user ? state.user.name : "Sign in";
  $("#chat-text").disabled = !state.token;
  $("#chat-submit").disabled = !state.token;
  $("#chat-text").placeholder = state.token ? "Message fans · start with ? to ask" : "Sign in to join the chat";
  updatePredictionForm();
}

function updatePredictionForm() {
  const fields = $("#prediction-options");
  const button = $("#prediction-submit");
  const status = $("#prediction-status");
  if (!state.token) {
    fields.disabled = true;
    button.disabled = true;
    $("#prediction-prompt").textContent = "Sign in to make a prediction for the upcoming over.";
    return;
  }
  if (!state.score) return;
  const innings = state.score.innings;
  const lastDelivery = state.balls.find((ball) => ball.innings === innings);
  const over = lastDelivery ? lastDelivery.over + 1 : 1;
  const key = `${innings}-${over}`;
  $("#prediction-prompt").textContent = `Predict the total runs in over ${over}. Your call locks when the first ball is bowled.`;
  if (state.predictedOver === key) {
    fields.disabled = true;
    button.disabled = true;
    status.textContent = `Your prediction for over ${over} is locked in.`;
    return;
  }
  fields.disabled = false;
  button.disabled = !fields.querySelector('input[name="bucket"]:checked');
  status.textContent = `Over ${over} · One prediction per fan.`;
  if (state.predictionChecked === key) return;
  state.predictionChecked = key;
  api(`/api/matches/${MATCH_ID}/predictions?innings=${innings}&over=${over}`)
    .then((result) => {
    const currentDelivery = state.score && state.balls.find((ball) => ball.innings === state.score.innings);
    const current = state.score
      ? `${state.score.innings}-${currentDelivery ? currentDelivery.over + 1 : 1}`
        : "";
      if (state.token && current === key && state.predictedOver !== key) {
        if (result.prediction) {
          state.predictedOver = key;
          fields.disabled = true;
          button.disabled = true;
          status.textContent = `Your prediction for over ${over} is locked in.`;
        }
      }
    })
    .catch((error) => {
      if (error.status === 401 && state.token) {
        state.token = null;
        state.user = null;
        localStorage.removeItem("krikbuzz-token");
        localStorage.removeItem("krikbuzz-user");
        updateAccount();
        showToast("Your session expired. Please sign in again.");
      } else if (!error.status) {
        state.predictionChecked = null;
      }
    });
}

document.querySelectorAll(".section-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".section-tab").forEach((item) => item.classList.toggle("active", item === tab));
    document.querySelectorAll(".section-panel").forEach((panel) => panel.classList.toggle("hidden", panel.id !== `section-${tab.dataset.section}`));
    if (tab.dataset.section === "leaderboard") loadLeaderboard();
  });
});

$("#account-button").addEventListener("click", () => {
  if (state.token) {
    if (!window.confirm("Sign out of Krikbuzz Live?")) return;
    state.token = null;
    state.user = null;
    localStorage.removeItem("krikbuzz-token");
    localStorage.removeItem("krikbuzz-user");
    updateAccount();
    showToast("You have signed out.");
  } else {
    $("#auth-dialog").showModal();
  }
});

document.querySelectorAll(".auth-mode").forEach((button) => {
  button.addEventListener("click", () => {
    state.authMode = button.dataset.mode;
    document.querySelectorAll(".auth-mode").forEach((mode) => mode.classList.toggle("active", mode === button));
    const signup = state.authMode === "signup";
    $("#auth-name-wrap").classList.toggle("hidden", !signup);
    $("#auth-name").required = signup;
    $("#auth-password").autocomplete = signup ? "new-password" : "current-password";
    $("#auth-submit").textContent = signup ? "Create account" : "Sign in";
    $("#auth-error").textContent = "";
  });
});

$("#auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const signup = state.authMode === "signup";
  const body = { email: $("#auth-email").value, password: $("#auth-password").value };
  if (signup) body.name = $("#auth-name").value;
  try {
    const result = await api(`/api/auth/${signup ? "signup" : "login"}`, {
      method: "POST", body: JSON.stringify(body),
    });
    state.token = result.token;
    state.user = result.user;
    localStorage.setItem("krikbuzz-token", result.token);
    localStorage.setItem("krikbuzz-user", JSON.stringify(result.user));
    updateAccount();
    $("#auth-dialog").close();
    showToast(`Welcome${state.user.name ? `, ${state.user.name}` : ""}!`);
    loadLeaderboard();
  } catch (error) {
    $("#auth-error").textContent = error.message;
  }
});

$("#prediction-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const selected = new FormData(event.currentTarget).get("bucket");
  if (!selected || !state.score) return;
  const legal = state.score.legalBalls;
  const over = legal === 0 ? 1 : Math.floor((legal - 1) / 6) + 2;
  try {
    await api(`/api/matches/${MATCH_ID}/predictions`, {
      method: "POST",
      body: JSON.stringify({ innings: state.score.innings, over, bucket: selected }),
    });
    state.predictedOver = `${state.score.innings}-${over}`;
    state.predictionChecked = `${state.score.innings}-${over}`;
    $("#prediction-options").disabled = true;
    $("#prediction-submit").disabled = true;
    $("#prediction-status").textContent = `Your ${selected} runs call for over ${over} is locked in.`;
    showToast("Prediction locked in!");
    loadLeaderboard();
  } catch (error) {
    showToast(error.message);
    if (error.message.includes("already predicted") || error.message.includes("locked")) {
      $("#prediction-options").disabled = true;
      $("#prediction-submit").disabled = true;
    }
  }
});

$("#prediction-options").addEventListener("change", () => {
  $("#prediction-submit").disabled = !state.token || !$("#prediction-options").querySelector('input[name="bucket"]:checked');
});

$("#chat-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("#chat-text");
  const text = input.value.trim();
  if (!text) return;
  try {
    const result = await api(`/api/matches/${MATCH_ID}/chat`, {
      method: "POST", body: JSON.stringify({ text }),
    });
    addChatMessage(result.message);
    input.value = "";
  } catch (error) {
    showToast(error.message);
  }
});

$("#ask-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const question = $("#ask-question").value.trim();
  if (!question) return;
  $("#ask-answer").textContent = "Checking the scorecard…";
  try {
    const result = await api(`/api/matches/${MATCH_ID}/ask`, {
      method: "POST", body: JSON.stringify({ question }),
    });
    $("#ask-answer").textContent = result.answer;
  } catch (error) {
    $("#ask-answer").textContent = error.message;
  }
});

updateAccount();
loadInitialData();
