// Pi Foreman web client: chat with the supervisor, watch assignments and worker logs. No build step, no dependencies.
const $ = (id) => document.getElementById(id);
const itemsEl = $("items");
const liveEl = $("live");
const messagesEl = $("messages");
let chat = { items: [], busy: false, runningTools: [], queued: 0, hasEarlier: false };
let earlier = [];
let earlierMore = null;
let assignments = [];
let openLog = null;

// ─── Minimal, safe markdown ───────────────────────────────────────────────────
function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
// One pass over the raw text: code spans and links are built from their own escaped parts, everything else is
// escaped and then formatted, so no replacement ever runs over generated markup.
const TOKEN = /`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^\s()<>"']+)\)|(https?:\/\/[^\s()<>"']+)/g;
function link(href, label) {
  return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
}
function plain(text) {
  return escapeHtml(text).replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
}
function inline(raw) {
  let out = "";
  let last = 0;
  for (const match of raw.matchAll(TOKEN)) {
    out += plain(raw.slice(last, match.index));
    if (match[1] !== undefined) out += `<code>${escapeHtml(match[1])}</code>`;
    else if (match[2] !== undefined) out += link(match[3], match[2]);
    else out += link(match[4], match[4]);
    last = match.index + match[0].length;
  }
  return out + plain(raw.slice(last));
}
function markdown(source) {
  const parts = (source || "").split(/```[^\n]*\n?/);
  return parts
    .map((part, index) => {
      if (index % 2 === 1) return `<pre><code>${escapeHtml(part)}</code></pre>`;
      return part
        .split(/\n{2,}/)
        .map((block) => {
          if (!block.trim()) return "";
          const lines = block.split("\n");
          if (lines.every((line) => /^\s*([-*]|\d+\.)\s/.test(line) || line.trim() === "")) {
            return `<ul>${lines.filter((l) => l.trim()).map((l) => `<li>${inline(l.replace(/^\s*([-*]|\d+\.)\s/, ""))}</li>`).join("")}</ul>`;
          }
          const heading = /^(#{1,4})\s+(.*)$/.exec(block);
          if (heading && lines.length === 1) return `<p><strong>${inline(heading[2])}</strong></p>`;
          return block.trim() ? `<p>${lines.map(inline).join("<br>")}</p>` : "";
        })
        .join("");
    })
    .join("");
}

// ─── Rendering ───────────────────────────────────────────────────────────────
function renderItem(item) {
  const el = document.createElement("div");
  if (item.role === "user") {
    el.className = item.report ? "msg report" : "msg user";
    if (item.report) {
      const [first, ...rest] = item.text.split("\n");
      el.innerHTML = `<details><summary>📋 ${escapeHtml(first)}</summary><pre>${escapeHtml(rest.join("\n").trim())}</pre></details>`;
    } else {
      el.innerHTML = markdown(item.text);
    }
  } else if (item.role === "assistant") {
    el.className = "msg assistant";
    let html = item.text.trim() ? markdown(item.text) : "";
    for (const tool of item.tools) {
      html += `<div class="tool-call">🔧 <b>${escapeHtml(tool.name)}</b> <span>${escapeHtml(tool.summary)}</span></div>`;
    }
    if (item.error) html += `<div class="error">⚠️ ${escapeHtml(item.error)}</div>`;
    if (!html) return null;
    el.innerHTML = html;
  } else if (item.role === "tool") {
    el.className = `msg tool${item.isError ? " is-error" : ""}`;
    const first = item.text.split("\n")[0].slice(0, 120);
    el.innerHTML = `<details><summary>${item.isError ? "✗" : "↳"} ${escapeHtml(item.name)}: ${escapeHtml(first)}</summary><pre>${escapeHtml(item.text)}</pre></details>`;
  } else {
    el.className = "msg note";
    el.textContent = item.text;
  }
  return el;
}

function nearBottom() {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120;
}

function renderChat() {
  const stick = nearBottom();
  const seen = new Set(chat.items.map((i) => i.id));
  const all = [...earlier.filter((i) => !seen.has(i.id)), ...chat.items];
  itemsEl.replaceChildren(...all.map(renderItem).filter(Boolean));
  const showEarlier = earlierMore ?? chat.hasEarlier;
  $("earlier").classList.toggle("hidden", !showEarlier);

  let live = "";
  if (chat.streaming) live += `<div class="msg assistant streaming">${markdown(chat.streaming)}</div>`;
  if (chat.runningTools.length) live += `<div class="msg note">running ${escapeHtml(chat.runningTools.join(", "))}…</div>`;
  else if (chat.busy && !chat.streaming) live += `<div class="msg note">thinking…</div>`;
  if (chat.retry) live += `<div class="msg note error">retrying: ${escapeHtml(chat.retry)}</div>`;
  if (!chat.busy && chat.failure) live += `<div class="msg note error">last run failed: ${escapeHtml(chat.failure)}</div>`;
  liveEl.innerHTML = live;

  $("status").textContent = chat.busy ? `working${chat.queued ? ` · ${chat.queued} queued` : ""}` : "idle";
  $("status").className = `status ${chat.busy ? "busy" : "idle"}`;
  if (stick) messagesEl.scrollTop = messagesEl.scrollHeight;
}

function age(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

function renderAssignments() {
  const el = $("assignments");
  if (!assignments.length) {
    el.innerHTML = '<p class="muted">No assignments yet.</p>';
    return;
  }
  el.replaceChildren(
    ...assignments.map((a) => {
      const card = document.createElement("div");
      card.className = `card st-${a.status}`;
      card.innerHTML =
        `<div class="card-head"><b>${escapeHtml(a.id)}</b><span class="badge">${escapeHtml(a.status)}${a.live ? " ●" : ""}</span></div>` +
        `<div class="card-title">${escapeHtml(a.title)}</div>` +
        `<div class="muted small">${escapeHtml(a.repo)} · ${escapeHtml(a.branch)} · ${age(a.updatedAt)} ago` +
        `${a.costUsd != null ? ` · $${a.costUsd.toFixed(2)}` : ""}</div>` +
        (a.prUrl ? `<a class="small" href="${escapeHtml(a.prUrl)}" target="_blank" rel="noopener">${escapeHtml(a.prUrl)}</a>` : "");
      card.addEventListener("click", (event) => {
        if (event.target.tagName !== "A") showLog(a);
      });
      return card;
    }),
  );
}

// ─── Worker log dialog ───────────────────────────────────────────────────────
function showLog(a) {
  openLog?.close();
  const log = $("log");
  $("log-title").textContent = `${a.id} · ${a.title} [${a.status}]`;
  $("log-abort").classList.toggle("hidden", !["queued", "preparing", "running"].includes(a.status));
  $("log-abort").onclick = async () => {
    if (confirm(`Abort ${a.id}?`)) await fetch(`/api/assignments/${a.id}/abort`, { method: "POST" });
  };
  log.textContent = "";
  const source = new EventSource(`/api/assignments/${a.id}/stream`);
  const append = (text) => {
    const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    log.textContent += text;
    if (stick) log.scrollTop = log.scrollHeight;
  };
  source.addEventListener("tail", (e) => append(JSON.parse(e.data) || "(no activity yet)\n"));
  source.addEventListener("line", (e) => append(`${JSON.parse(e.data)}\n`));
  openLog = source;
  $("log-dialog").showModal();
  log.scrollTop = log.scrollHeight;
}
$("log-close").onclick = () => $("log-dialog").close();
$("log-dialog").addEventListener("close", () => {
  openLog?.close();
  openLog = null;
});

// ─── Events from the server ──────────────────────────────────────────────────
function connect() {
  const events = new EventSource("/api/events");
  events.addEventListener("chat", (e) => {
    chat = JSON.parse(e.data);
    renderChat();
  });
  events.addEventListener("assignments", (e) => {
    assignments = JSON.parse(e.data);
    renderAssignments();
  });
  events.onerror = async () => {
    $("status").textContent = "reconnecting…";
    $("status").className = "status offline";
    const probe = await fetch("/api/entries?before=1").catch(() => null);
    if (probe && probe.status === 401) location.href = "/login";
  };
}

// ─── Actions ─────────────────────────────────────────────────────────────────
async function sendMessage() {
  const input = $("input");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  const response = await fetch("/api/message", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, mode: $("steer").checked ? "steer" : "followUp" }),
  });
  if (!response.ok) {
    input.value = text;
    alert((await response.json().catch(() => ({}))).error || "Sending failed");
  }
}
$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  void sendMessage();
});
$("input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void sendMessage();
  }
});
$("stop").onclick = () => fetch("/api/stop", { method: "POST" });
$("logout").onclick = async () => {
  await fetch("/api/logout", { method: "POST" });
  location.href = "/login";
};
$("toggle-side").onclick = () => document.body.classList.toggle("show-side");
$("earlier").onclick = async () => {
  const oldest = [...earlier, ...chat.items][0];
  if (!oldest) return;
  const response = await fetch(`/api/entries?before=${oldest.id}`);
  if (!response.ok) return;
  const page = await response.json();
  const height = messagesEl.scrollHeight;
  earlier = [...page.items, ...earlier];
  earlierMore = page.hasEarlier;
  renderChat();
  messagesEl.scrollTop = messagesEl.scrollHeight - height;
};
setInterval(renderAssignments, 30_000);
connect();
