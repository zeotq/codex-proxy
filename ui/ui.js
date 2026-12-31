import { initLogs } from "./logs.js";

const $ = id => document.getElementById(id);
const number = value => value.toLocaleString("ru-RU");
const time = value => new Date(value).toLocaleTimeString("ru-RU");
const duration = ms => ms < 1000 ? ms + " мс" : number(Math.round(ms / 10) / 100) + " с";
const messages = {
  codex_spawn_failed: "Не удалось запустить Codex",
  codex_timeout: "Время ожидания истекло",
  codex_protocol_error: "Ошибка протокола",
  codex_app_server_error: "Ошибка Codex",
  codex_subprocess_error: "Ошибка процесса",
  client_closed: "Клиент отключился",
  settings_write_failed: "Не удалось записать настройки на диск",
  "HTTP 400": "Некорректный запрос",
  "HTTP 413": "Слишком большой запрос",
};
const sources = { codex: "Codex", stale: "последний успешный ответ Codex", fallback: "встроенный список" };
const renderLogs = initLogs({ api, duration, show, messages });
let key = "";
let status;
let models = [];
let source;
let busy = false;
let revision = 0;
const storageKey = "codex-proxy.api-key";

function forgetKey() {
  key = "";
  try { localStorage.removeItem(storageKey); } catch { /* Storage is disabled. */ }
}

function show(id, text, tone = "") {
  $(id).textContent = text;
  $(id).classList.remove("ok", "warn", "error");
  if (tone) $(id).classList.add(tone);
}

async function api(path, body, format = "json") {
  const headers = { Authorization: "Bearer " + key };
  if (body) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(path, {
      method: body ? "POST" : "GET", headers, body: JSON.stringify(body),
      redirect: "error", cache: "no-store", credentials: "omit",
      signal: AbortSignal.timeout(path === "/admin/status" ? 4500 : 125000),
    });
  } catch {
    throw new Error("Нет ответа от прокси. Проверьте, запущен ли он.");
  }
  if (response.status === 401) {
    forgetKey();
    if (!$("dashboard").hidden) location.reload();
    throw new Error("Проверьте ключ API.");
  }
  if (response.ok && format === "download") return response.blob();
  if (format === "replay") {
    const id = response.headers.get("X-Codex-Proxy-Log-Id");
    if (response.body) {
      const reader = response.body.getReader();
      while (!(await reader.read()).done) { /* drain SSE through completion */ }
    }
    return { id, status: response.status };
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(messages[data.error?.code] || (response.status === 400
      ? "Проверьте модель и уровень рассуждения. Обновите список."
      : "Ошибка HTTP " + response.status));
  }
  return { data, source: response.headers.get("X-Codex-Proxy-Models-Source") };
}

function render() {
  const { totals, settings, uptime, codex } = status;
  show("version", "v" + status.version);
  show("updated", "Обновлено в " + time(Date.now()) + " · каждые 5 с");
  show("proxy", "Работает", "ok");
  show("codex", !codex ? "Нет данных" : codex.ok ? "Доступен" : "Ошибка связи", !codex ? "" : codex.ok ? "ok" : "error");
  show("checked", codex ? (codex.via === "turn" ? "Запрос" : "Список моделей") + " · " + time(codex.at) : "Ожидаем список моделей");
  show("uptime", Math.floor(uptime / 3600) + " ч " + Math.floor(uptime / 60) % 60 + " мин " + uptime % 60 + " с");
  show("current", settings.model);
  show("currentEffort", "Уровень · " + (settings.effort || "Авто"));
  show("requests", number(totals.requests));
  show("errors", number(totals.errors), totals.errors ? "error" : "");
  show("rate", totals.requests ? number(Math.round(totals.errors / totals.requests * 1000) / 10) + " % запросов" : "Нет запросов");
  show("tokens", number(totals.tokens));
  show("estimated", totals.estimated ? "С оценкой в " + number(totals.estimated) + " зап." : "По данным Codex");
  show("split", number(totals.input) + " / " + number(totals.output));
  show("warning", status.loadFailed ? "Настройки не прочитаны. Используются параметры запуска." : "");
  renderLogs(status);
  controls();
}

async function poll() {
  const id = ++revision;
  try {
    const { data } = await api("/admin/status");
    if (id !== revision) return;
    const follow = !busy && !dirty();
    const changed = status.settings.model !== data.settings.model || status.settings.effort !== data.settings.effort;
    status = data;
    if (follow && changed) selectModel(status.settings);
    render();
  } catch {
    if (id !== revision) return;
    show("updated", "Данные устарели · повтор через 5 с", "warn");
    show("proxy", "Нет связи", "error");
    show("codex", "Нет данных");
    show("checked", "");
  }
}

function selection() {
  return { model: $("model").value, effort: $("effort").value || null };
}

function dirty() {
  const draft = selection();
  return draft.model !== status.settings.model || draft.effort !== status.settings.effort;
}

function controls() {
  const unavailable = busy || !$("model").value;
  $("save").disabled = unavailable || (!dirty() && !status.loadFailed);
  $("test").disabled = unavailable;
  $("refresh").disabled = busy;
  $("model").disabled = $("effort").disabled = unavailable;
}

function selectEffort(preferred) {
  const supported = models.find(m => m.id === $("model").value)?.supported_reasoning_efforts;
  const levels = status.efforts.filter(e => !supported || supported.includes(e));
  $("effort").replaceChildren(new Option("Авто", ""), ...levels.map(e => new Option(e, e)));
  $("effort").value = levels.includes(preferred) ? preferred : "";
  show("source", "Источник · " + sources[source] + (supported ? "" : ". Поддержка уровней не подтверждена."),
    source === "codex" ? "" : "warn");
  controls();
}

function selectModel(draft) {
  const ids = models.map(m => m.id);
  if (!ids.includes(status.settings.model)) ids.unshift(status.settings.model);
  $("model").replaceChildren(...ids.map(id => new Option(id, id)));
  $("model").value = ids.includes(draft.model) ? draft.model : status.settings.model;
  selectEffort(draft.effort);
}

async function action(progress, task) {
  busy = true;
  controls();
  show("message", progress);
  try {
    show("message", await task(), "ok");
  } catch (error) {
    show("message", error.message, "error");
  } finally {
    busy = false;
    controls();
    await poll();
  }
}

function loadModels(force) {
  return action("Получаем список моделей…", async () => {
    const draft = $("model").value ? selection() : status.settings;
    const result = force ? await api("/admin/models/refresh", {}) : await api("/v1/models");
    models = result.data.data;
    source = result.source;
    selectModel(draft);
    return force && source === "codex" ? "Список обновлён." : "";
  });
}

async function login(token, automatic = false) {
  $("enter").disabled = true;
  key = token;
  $("key").value = "";
  try {
    status = (await api("/admin/status")).data;
  } catch (error) {
    key = "";
    $("login").hidden = false;
    $("enter").disabled = false;
    show("loginMessage", error.message, "error");
    return;
  }
  if (!automatic) {
    try {
      if ($("remember").checked) localStorage.setItem(storageKey, key);
      else localStorage.removeItem(storageKey);
    } catch {
      $("logout").title = "Браузер запретил сохранение ключа";
    }
  }
  $("login").hidden = true;
  $("dashboard").hidden = $("logout").hidden = false;
  show("address", location.origin + "/v1");
  render();
  setInterval(() => { if (!document.hidden) poll(); }, 5000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
  await loadModels(false);
}

$("login").onsubmit = event => {
  event.preventDefault();
  return login($("key").value.trim());
};

$("logout").onclick = () => { forgetKey(); location.reload(); };
window.addEventListener("storage", event => {
  if ((event.key === storageKey || event.key === null) && !event.newValue && key) location.reload();
});
$("refresh").onclick = () => loadModels(true);
$("model").onchange = () => { show("message", ""); selectEffort(selection().effort); };
$("effort").onchange = () => { show("message", ""); controls(); };
$("save").onclick = () => action("Сохраняем…", async () => {
  status.settings = (await api("/admin/settings", selection())).data;
  return "Настройки применены к новым запросам.";
});
$("test").onclick = () => action("Проверяем модель…", async () => {
  const { data } = await api("/admin/test", selection());
  return data.model + " ответила за " + duration(data.latency_ms) + ".";
});
$("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("address").textContent);
    show("copy", "Скопировано");
  } catch {
    show("copy", "Скопируйте вручную");
  }
  setTimeout(() => show("copy", "Копировать"), 1800);
};

try {
  key = localStorage.getItem(storageKey) || "";
} catch {
  $("remember").checked = false;
  $("remember").disabled = true;
  show("loginMessage", "Браузер запретил сохранение. Ключ будет доступен только в этой вкладке.");
}
if (key) void login(key, true);
else $("login").hidden = false;
