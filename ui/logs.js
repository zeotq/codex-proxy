const $ = id => document.getElementById(id);
const types = {chat:"Чат", responses:"Responses", test:"Проверка"};
const phases = {
  received: "Приём запроса", validated: "Проверка параметров", queued: "Очередь",
  worker_start: "Запуск Codex", thread_start: "Создание диалога", turn_start: "Запуск генерации",
  waiting_for_first_token: "Ожидание первого токена", generating: "Генерация",
  sending_response: "Отправка ответа", completed: "Завершено", failed: "Ошибка",
};
const privacy = {
  OFF: "Новые запросы видны только в оперативной сводке. Сохранённые ранее записи остаются на диске.",
  BASIC: "На диск записываются только метаданные и этапы.",
  ERRORS: "Тексты запросов и ответов сохраняются только при ошибках, включая обрывы связи.",
  FULL: "Тексты запросов и ответов сохраняются на диске. В них могут остаться личные данные.",
  DEBUG: "Сохраняются тексты и названия событий Codex. В журнале могут остаться личные данные.",
};
const urls = {chat:"/v1/chat/completions", responses:"/v1/responses", test:"/admin/test"};
const pretty = value => value == null ? "Нет данных" : JSON.stringify(value, null, 2);

export function initLogs({api, duration, show, messages}) {
  const labels = { ...messages, connection_reset:"Сброс соединения", response_write_failed:"Ошибка записи в сокет",
    queue_timeout:"Таймаут очереди", proxy_timeout:"Таймаут прокси", worker_exit:"Процесс Codex завершился",
    journal_unavailable:"Журнал недоступен. Проверьте права на каталог и место на диске.",
    log_not_found:"Запись уже удалена.", "HTTP 500":"Ошибка сервера" };
  const errorLabel = r => labels[r.category] || labels[r.error] || r.error || "Успешно";
  for (const [code, label] of Object.entries(labels)) {
    if (!["settings_write_failed","journal_unavailable","log_not_found"].includes(code)) {
      $("errorLog").add(new Option(label,code));
    }
  }
  let offset = 0, revision, request = 0, level, timer, replaying = false;
  function filters() {
    return {q:$("searchLog").value.trim(), date:$("dateLog").value, model:$("modelLog").value.trim(),
      type:$("typeLog").value, status:$("statusLog").value, error:$("errorLog").value};
  }
  function line(parent, left, right) {
    const div = document.createElement("div");
    const a = document.createElement("span"), b = document.createElement("strong");
    a.textContent = left;
    b.textContent = right;
    div.append(a,b);
    parent.append(div);
  }

  async function list() {
    const id = ++request;
    try {
      const {data} = await api("/admin/logs/search", {...filters(), offset});
      if (id !== request) return;
      $("history").replaceChildren(...data.items.map(r => {
        const row = document.createElement("tr");
        const date = new Date(r.at).toLocaleString("ru-RU", {day:"2-digit", month:"2-digit", hour:"2-digit", minute:"2-digit", second:"2-digit"});
        const model = r.model === "other" ? "Вне списка" : r.model;
        for (const value of [date, types[r.endpoint], model || "—", r.effort || (model ? "Авто" : "—"),
          r.tokens.toLocaleString("ru-RU"), duration(r.durationMs), errorLabel(r)]) row.insertCell().textContent = value;
        row.lastElementChild.className = r.error ? "error" : "ok";
        const button = document.createElement("button");
        button.className = "plain";
        button.textContent = r.id.slice(0,8);
        button.title = r.id;
        row.insertCell().append(button);
        row.onclick = () => detail(r.id);
        return row;
      }));
      $("empty").hidden = !!data.items.length;
      show("empty","Нет записей по этим условиям");
      $("prevLog").disabled = offset === 0;
      $("nextLog").disabled = !data.more;
      show("pageLog", String(offset/50+1));
      show("logMessage","");
    } catch (e) {
      if (id === request) {
        revision = undefined;
        show("logMessage", e.message, "error");
      }
    }
  }
  $("prevLog").onclick = () => { offset = Math.max(0,offset-50); list(); };
  $("nextLog").onclick = () => { offset += 50; list(); };
  for (const field of document.querySelectorAll(".filters input, .filters select")) {
    field.oninput = () => {
      if (field.id === "errorLog" && field.value) $("statusLog").value = "error";
      if (field.id === "statusLog" && field.value !== "error") $("errorLog").value = "";
      offset = 0;
      clearTimeout(timer);
      timer = setTimeout(list, 250);
    };
  }
  $("level").onchange = async () => {
    $("level").disabled = true;
    try {
      level = (await api("/admin/logs/level",{level:$("level").value})).data.level;
      show("privacy",privacy[level]);
    } catch (e) {
      $("level").value = level;
      show("logMessage",e.message,"error");
    } finally { $("level").disabled = false; }
  };
  $("clearLog").onclick = async () => {
    if (!confirm("Удалить все сохранённые записи за все дни? Счётчики процесса сохранятся.")) return;
    try {
      await api("/admin/logs/clear",{confirm:true});
      offset = 0;
      await list();
    } catch (e) { show("logMessage",e.message,"error"); }
  };
  $("exportLog").onclick = async () => {
    if (!confirm("Скачать все записи по текущим фильтрам? Файл может содержать личные данные.")) return;
    $("exportLog").disabled = true;
    try {
      const blob = await api("/admin/logs/export",filters(),"download");
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = "codex-proxy.jsonl";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch (e) { show("logMessage",e.message,"error"); }
    finally { $("exportLog").disabled = false; }
  };

  let current;
  $("closeLog").onclick = () => $("detail").close();
  $("detail").onclose = () => {
    current = undefined;
    for (const id of ["technical","requestJson","responseJson"]) show(id,"");
  };
  async function detail(id) {
    try {
      const {data:r} = await api("/admin/logs/"+encodeURIComponent(id));
      current = r;
      const { request, response, timeline, ...info } = r;
      show("detailTitle",types[r.endpoint]+" · "+new Date(r.at).toLocaleString("ru-RU"));
      show("fullId",r.id);
      show("outcome",[errorLabel(r), r.error && phases[r.phase], r.socketError, duration(r.durationMs),
        r.ttft != null && "Первый токен за "+duration(r.ttft)].filter(Boolean).join(" · "), r.error ? "error":"ok");
      $("steps").replaceChildren();
      for (const [i, step] of timeline.entries()) {
        const next = timeline[i+1];
        line($("steps"), phases[step.phase], "+"+duration(step.ms)+(next ? " · "+duration(next.ms-step.ms) : ""));
      }
      show("technical",pretty(info));
      show("requestJson",pretty(request));
      show("responseJson",pretty(response));
      $("copyRequest").disabled = !request;
      $("copyResponse").disabled = !response;
      $("replay").disabled = replaying || !request || r.redacted;
      show("detailNote", r.redacted ? "Данные скрыты или превышен лимит записи. Повтор недоступен." :
        !request ? "Тело запроса не сохранено." : "Повтор создаёт отдельный запрос без ключей сессии.");
      $("detail").showModal();
    } catch (e) { show("logMessage",e.message,"error"); }
  }

  for (const name of ["Request","Response"]) {
    $("copy"+name).onclick = async () => {
      try {
        await navigator.clipboard.writeText($(name.toLowerCase()+"Json").textContent);
        show("detailNote","JSON скопирован");
      } catch { show("detailNote","Скопируйте текст вручную","warn"); }
    };
  }

  $("replay").onclick = async () => {
    if (!current || replaying || !confirm("Повторить запрос? Он расходует лимит Codex и может повторить действия модели.")) return;
    const r = current;
    const body = structuredClone(r.request);
    if (r.endpoint !== "test") {
      if (!body.model && r.model && r.model !== "other") body.model = r.model;
      if (r.effort && r.endpoint === "chat") body.reasoning_effort ??= r.effort;
      if (r.effort && r.endpoint === "responses") body.reasoning = {...body.reasoning,effort:r.effort};
    }
    replaying = $("replay").disabled = true;
    show("detailNote","Повторяем запрос…");
    try {
      const result = await api(urls[r.endpoint],body,"replay");
      if (current === r) show("detailNote","HTTP "+result.status+" · ID новой записи "+(result.id || "—")+" · проверьте результат в журнале");
      await list();
    } catch (e) { if (current === r) show("detailNote",e.message,"error"); }
    finally {
      replaying = false;
      $("replay").disabled = !current?.request || current.redacted;
    }
  };

  return status => {
    const {stats, active, failed, dropped, revision:version} = status.journal;
    if (!$("level").disabled) {
      level = status.journal.level;
      $("level").value = level;
      show("privacy",privacy[level]);
    }
    show("storageWarning", failed || dropped ? "Ошибка журнала. Пропущено записей: "+dropped : "");
    $("performance").replaceChildren();
    for (const [k,name] of Object.entries({mean:"Среднее",p50:"P50",p95:"P95",p99:"P99",ttft:"Первый токен",speed:"Токенов/с",success:"Успешно"})) {
      const value = stats[k];
      line($("performance"),name,value == null ? "—" : k === "success" ? value+" %" : k === "speed" ? value : duration(value));
    }
    const counts = Object.entries(stats.errors).map(([k,n]) => (labels[k] || k)+" × "+n);
    show("breakdown",["Последних запросов: "+stats.count,...counts].join(" · "));
    $("active").replaceChildren();
    for (const r of active) line($("active"), r.id.slice(0,8)+" · "+types[r.endpoint]+" · "+(r.model || "—"), phases[r.phase]+" · "+duration(r.durationMs));
    if (level === "OFF" && status.recent.length) {
      const recent = document.createElement("details");
      const title = document.createElement("summary");
      title.textContent = "Последние запросы в памяти · "+status.recent.length;
      recent.append(title);
      recent.open = $("memory").firstElementChild?.open ?? false;
      for (const r of status.recent) {
        line(recent, new Date(r.at).toLocaleTimeString("ru-RU")+" · "+types[r.endpoint]+" · "+(r.model || "—"),
          errorLabel(r)+" · "+duration(r.durationMs));
      }
      $("memory").replaceChildren(recent);
    } else $("memory").replaceChildren();
    const known = new Set([...$("model").options].map(option => option.value));
    $("knownModels").replaceChildren(...[...known].map(m => new Option(m,m)));
    if (revision !== version) {
      revision = version;
      if (offset === 0) list();
    }
  };
}
