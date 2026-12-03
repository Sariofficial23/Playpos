/* PlayPos — рабочая версия кассы. Источник истины — сервер (/api/rpc) и PostgreSQL:
 * экран показывает состояние с сервера, каждое действие выполняется и проверяется на сервере.
 * В браузере хранятся только настройки этого компьютера (принтер, бумага, вид списка). */
(function () {
  "use strict";

  const DEVICE = "playpos-device";
  const LAYOUT = "playpos-layout";
  const PALETTE = "playpos-palette";
  const TZ = "Asia/Tashkent";
  const MIN = 60000;

  /* ---------- Права доступа ---------- */
  const PERMS = [
    ["Касса", "sell", "Продажа", "Новое посещение и выбор тарифа"],
    ["Касса", "extend", "Продление времени", "Кнопка «Продлить» с доплатой"],
    ["Касса", "pay", "Приём оплаты", "Закрытие счёта: наличные или карта"],
    ["Касса", "finish", "Завершение посещения", "Отметить выход ребёнка"],
    ["Касса", "print", "Печать талона", "Талон 58/80 мм"],
    ["Касса", "shift", "Своя смена", "Открытие и закрытие кассовой смены"],
    ["Касса", "discount", "Скидки и изменение оплаты", "Скидка при оплате; исправить способ оплаты уже оплаченного счёта"],
    ["Управление", "reports", "Отчёты", "Выручка, посещения, итоги смен"],
    ["Управление", "expenses", "Расходы", "Добавление расходов"],
    ["Управление", "refunds", "Возвраты", "Возврат денег по оплаченному счёту"],
    ["Управление", "tariffs", "Тарифы", "Создание и архив тарифов"],
    ["Управление", "staff", "Сотрудники", "Создание кассиров и выдача прав"],
    ["Управление", "settings", "Настройки площадки", "Название, принтер, звук"],
  ];
  const ROLES = {
    owner: { name: "Владелец", perms: PERMS.map((p) => p[1]) },
    admin: { name: "Администратор", perms: ["sell", "extend", "pay", "finish", "print", "shift", "reports", "expenses", "refunds", "tariffs", "discount"] },
    cashier: { name: "Кассир", perms: ["sell", "extend", "pay", "finish", "print", "shift"] },
  };
  const permsOf = (role) => Object.fromEntries(PERMS.map((p) => [p[1], ROLES[role].perms.includes(p[1])]));

  const NAV = [
    ["floor", "🎠", "Площадка", null],
    ["visits", "🧒", "Посещения", null],
    ["bills", "🧾", "Счета", "pay"],
    ["shifts", "🗄️", "Смены", "shift"],
    ["expenses", "💸", "Расходы", "expenses"],
    ["reports", "📊", "Отчёты", "reports"],
    ["tariffs", "🎟️", "Тарифы", "tariffs"],
    ["staff", "👥", "Сотрудники", "staff"],
    ["settings", "⚙️", "Настройки"], // видны всем: «Выйти» теперь здесь; настройки площадки — только с правом
  ];

  /* Готовые наборы тарифов — типичные схемы игровых площадок */
  const PRESETS = [
    { name: "Короткие сеансы", desc: "Для ТРЦ и фудкортов: родители рядом, дети играют недолго.",
      items: [["10 минут", 10, 10000], ["20 минут", 20, 18000], ["30 минут", 30, 25000]] },
    { name: "Почасовой", desc: "Классика: полчаса, час, два часа.",
      items: [["30 минут", 30, 25000], ["1 час", 60, 40000], ["2 часа", 120, 70000]] },
    { name: "Безлимит + продления", desc: "Весь день и короткие доплаты при задержке.",
      items: [["Безлимит на день", 600, 120000], ["+10 минут", 10, 8000, "ext"], ["+30 минут", 30, 20000, "ext"]] },
  ];

  /* ---------- Состояние ---------- */
  let S;
  const ui = { online: true, cat: "all", layout: "list", route: "floor", search: "", billFilter: "open", period: "today", user: null, soundCtx: null, notified: {}, sig: "" };

  let skew = 0; // поправка часов устройства: время всегда считаем по серверу
  const now = () => Date.now() + skew;
  function deviceSettings() { try { return JSON.parse(localStorage.getItem(DEVICE) || "{}"); } catch (e) { return {}; } }
  function saveDevice(patch) { try { localStorage.setItem(DEVICE, JSON.stringify({ ...deviceSettings(), ...patch })); } catch (e) {} }

  function setOnline(on) {
    if (ui.online === on) return;
    ui.online = on;
    let b = document.getElementById("offline");
    if (!b) { b = document.createElement("div"); b.id = "offline"; b.className = "offline"; document.body.appendChild(b); }
    b.textContent = PPI18N.tr("Нет связи с сервером — действия не сохраняются. Проверьте интернет.");
    b.hidden = on;
  }
  async function api(op, data = {}) {
    let r;
    try {
      r = await fetch("/api/rpc", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-PlayPos": "1" }, body: JSON.stringify({ op, ...data }) });
    } catch (e) { setOnline(false); throw new Error("Нет связи с сервером"); }
    setOnline(true);
    const out = await r.json().catch(() => ({}));
    if (r.status === 401 && op !== "login" && S) { S = null; close(); render(); }
    if (!r.ok) throw new Error(out.error || "Ошибка сервера");
    return out;
  }
  function applyState(st) {
    skew = st.serverNow - Date.now();
    st.currentUserId = st.meId;
    st.settings = { paper: "80", autoReceipt: true, printMode: "windows", codepage: 17, drawer: false, sound: true, ...st.settings, ...deviceSettings() };
    S = st;
  }
  async function refresh() { applyState(await api("state")); }
  // Выполнить операцию на сервере, получить свежие данные и перерисовать экран. Ошибку показываем кассиру.
  async function act(op, data, okMsg) {
    try {
      const out = await api(op, data);
      await refresh(); render();
      if (okMsg) toast(okMsg);
      return out;
    } catch (e) {
      toast(esc(PPI18N.tr(e.message)), "bad");
      try { if (S) { await refresh(); render(); } } catch (_) {}
      return null;
    }
  }

  /* ---------- Утилиты ---------- */
  const $ = (sel, el = document) => el.querySelector(sel);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (n) => Math.round(n).toLocaleString("ru-RU").replace(/ /g, " ") + " сум";
  const hm = (ts) => new Date(ts).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", timeZone: TZ });
  const dt = (ts) => new Date(ts).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: TZ });
  const dayKey = (ts) => new Date(ts).toLocaleDateString("en-CA", { timeZone: TZ });
  function clock(ms) {
    const s = Math.floor(Math.abs(ms) / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    const p = (n) => String(n).padStart(2, "0");
    return (h ? h + ":" + p(m) : p(m)) + ":" + p(x);
  }
  const me = () => S.staff.find((u) => u.id === S.currentUserId);
  const can = (p) => { const u = me(); return !!u && u.active && (u.role === "owner" || !!u.perms[p]); };
  const staffName = (sid) => (S.staff.find((u) => u.id === sid) || {}).name || "—";
  const billTotal = (b) => b.items.reduce((a, i) => a + i.amount, 0) - (b.discount || 0); // к оплате, со скидкой
  const refunded = (b) => S.refunds.filter((r) => r.billId === b.id).reduce((a, r) => a + r.amount, 0);
  const visitBills = (v) => S.bills.filter((b) => b.visitId === v.id && b.status !== "cancelled");
  const openBills = (v) => visitBills(v).filter((b) => b.status === "open");
  const myShift = () => S.shifts.find((s) => s.staffId === S.currentUserId && !s.closedAt);
  const activeTariffs = (use) => S.tariffs.filter((t) => !t.archived && (t.use === "both" || t.use === use) && !(use === "ext" && t.perMinute))
    .sort((a, b) => a.perMinute - b.perMinute || a.minutes - b.minutes);
  // Поминутный тариф (VIP): каждая начатая минута по цене на момент входа, оплата при выходе
  const isOpenRate = (v) => v.rate != null && !v.exitAt;
  const openMins = (v) => Math.max(1, Math.ceil((now() - v.start) / MIN));
  const qtyOf = (v) => v.qty || 1; // детей в группе
  const qtyTag = (v) => (qtyOf(v) > 1 ? ` <span class="qtag" title="Детей в группе">👧×${qtyOf(v)}</span>` : "");
  const openDue = (v) => openMins(v) * v.rate * qtyOf(v);
  const timerText = (v) => (isOpenRate(v) ? clock(now() - v.start)
    : status(v) !== "bad" ? clock(v.end - now()) : v.overFrom ? "+" + clock(Math.max(0, now() - overStart(v))) : "⏸ 00:00");
  // «Продолжить» доступно, когда время вышло, решение не принято и задана цена минуты
  const canContinue = (v) => waiting(v) && can("extend") && overRate() > 0;
  const continueVisit = async (v) => {
    if (await act("visit.continue", { visitId: v.id })) toast(`▶ ${esc(v.child)}: ${PPI18N.tr("продолжает, доплата")} ${money(overRate())} ${PPI18N.tr("за минуту")}`);
  };
  // Время вышло: таймер остановлен, спрашиваем кассира, что дальше
  function expiryDialog(v) {
    const rate = overRate();
    modal(`<div class="dlg">
      <h2>⏰ Время вышло — ${esc(v.child)}</h2>
      <div class="summary">${esc(v.tariffName)} · ${hm(v.start)}–${hm(v.end)}<br><b>Таймер остановлен</b> — пока вы не нажмёте «Продолжить», время и доплата не считаются.</div>
      <div class="foot" style="flex-wrap:wrap">
        <button class="btn ghost" data-x>Позже</button>
        ${can("finish") ? `<button class="btn alt" id="exOut">Выход и оплата</button>` : ""}
        ${can("extend") ? `<button class="btn alt" id="exExt">⏩ Продлить тарифом</button>` : ""}
        ${canContinue(v) ? `<button class="btn" id="exCont">▶ Продолжить (${money(rate)}/мин)</button>` : ""}
      </div></div>`, (m) => {
      $("[data-x]", m).onclick = close;
      const on = (id, f) => { const b = $(id, m); if (b) b.onclick = () => { close(); f(v); }; };
      on("#exOut", finishDialog); on("#exExt", extendDialog); on("#exCont", continueVisit);
    });
  }
  // Просрочка: каждая начатая минута после окончания по цене из настроек (по умолчанию — как в поминутном тарифе)
  const overRate = () => {
    const o = S.settings.overRate;
    if (Number.isInteger(o) && o >= 0) return o;
    const pm = S.tariffs.filter((t) => t.perMinute && !t.archived).map((t) => t.price);
    return pm.length ? Math.min(...pm) : 0;
  };
  // Доплата идёт только после «Продолжить» (overFrom); до решения кассира таймер стоит на 00:00
  const overStart = (v) => Math.max(v.end, v.overFrom || 0);
  const overMins = (v) => (v.rate == null && !v.exitAt && v.overFrom && now() > overStart(v) ? Math.ceil((now() - overStart(v)) / MIN) : 0);
  const waiting = (v) => v.rate == null && !v.exitAt && !v.overFrom && now() >= v.end; // время вышло, кассир ещё не решил
  const overDue = (v) => overMins(v) * overRate() * qtyOf(v);
  const tariffPrice = (t) => (t.perMinute ? money(t.price) + "/мин" : money(t.price));
  function status(v) {
    if (v.exitAt) return "done";
    if (v.rate != null) return "vip";
    const left = v.end - now();
    if (left <= 0) return "bad";
    if (left <= S.settings.warn * MIN || v.minutes <= S.settings.warn) return "warn";
    return "ok";
  }
  function log() {} // журнал действий ведёт сервер

  function toast(msg, kind = "", actionLabel, action) {
    const el = document.createElement("div");
    el.className = "toast " + kind;
    el.innerHTML = `<span style="flex:1">${msg}</span>`;
    if (actionLabel) {
      const b = document.createElement("button"); b.className = "btn sm sun"; b.textContent = actionLabel;
      b.onclick = () => { el.remove(); action(); }; el.appendChild(b);
    }
    $("#toasts").appendChild(el);
    setTimeout(() => el.remove(), actionLabel ? 9000 : 3500);
  }

  function beep() {
    if (!S.settings.sound || !ui.soundCtx) return;
    const ctx = ui.soundCtx;
    [0, 0.35].forEach((d) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; o.type = "triangle"; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.0001, ctx.currentTime + d);
      g.gain.exponentialRampToValueAtTime(0.4, ctx.currentTime + d + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + d + 0.28);
      o.start(ctx.currentTime + d); o.stop(ctx.currentTime + d + 0.3);
    });
  }

  /* ---------- Модальные окна ---------- */
  function modal(html, mount, opts) {
    const m = $("#modal");
    if (ui.onClose) { ui.onClose(); ui.onClose = null; }
    m.innerHTML = html; m.hidden = false;
    m.classList.toggle("drawer", !!(opts && opts.side));
    m.onclick = (e) => { if (e.target === m) close(); };
    if (mount) mount(m);
    const f = m.querySelector("[autofocus]"); if (f) f.focus();
  }
  // onClose — уборка окна (например, остановить секундный таймер суммы), как бы окно ни закрыли: ×, Esc, клик мимо
  function close() { const m = $("#modal"); if (ui.onClose) { ui.onClose(); ui.onClose = null; } m.hidden = true; m.innerHTML = ""; }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });

  /* ---------- Бизнес-операции ---------- */
  function requireShift() {
    if (myShift()) return true;
    if (!can("shift")) { toast("Нет открытой смены и нет права её открыть", "bad"); return false; }
    openShiftDialog();
    toast("Сначала откройте смену — деньги привязываются к смене", "warn");
    return false;
  }

  const createVisit = (child, tariff, qty) => act("visit.create", { child, tariffId: tariff.id, qty });
  const extendVisit = (v, tariff, from) => act("visit.extend", { visitId: v.id, tariffId: tariff.id, from });
  const busy = (btn, on) => { if (btn) btn.disabled = on; };

  /* ---------- Диалоги ---------- */
  function newVisitDialog() {
    if (!can("sell")) return toast("Нет права на продажу", "bad");
    const tariffs = activeTariffs("base");
    if (!tariffs.length) return toast("Сначала добавьте тарифы", "warn");
    const fixed = tariffs.filter((t) => !t.perMinute);
    let sel = (fixed.length ? fixed[Math.min(2, fixed.length - 1)] : tariffs[0]).id; // по умолчанию — обычный тариф, не поминутный
    modal(`<div class="dlg">
      <h2>Новое посещение</h2>
      <label class="f">Имя ребёнка</label><input class="input" id="nvName" autofocus maxlength="60" placeholder="Например, Юсуф">
      <label class="f">Количество детей</label>
      <div class="qty" id="nvQ"><button class="btn ghost" type="button" data-q="-1" aria-label="Меньше">−</button><input class="input" id="nvQty" type="number" min="1" max="50" value="1"><button class="btn ghost" type="button" data-q="1" aria-label="Больше">+</button></div>
      <label class="f">Тариф</label><div class="picks" id="nvT"></div>
      ${S.tariffs.some((t) => !t.archived && t.use === "ext") ? `<p class="note">Тарифы «только продление» здесь не показываются — они в кнопке «Продлить».</p>` : ""}
      <div class="summary" id="nvSum"></div>
      <div class="foot">
        <button class="btn ghost" data-x>Отмена</button>
        <button class="btn alt" id="nvStart">Начать, оплата при выходе</button>
        <button class="btn" id="nvPay">Начать и оплатить</button>
      </div></div>`, (m) => {
      let qty = 1;
      const draw = () => {
        $("#nvT", m).innerHTML = tariffs.map((t) => `<button class="pick ${t.id === sel ? "on" : ""}" data-t="${t.id}"><b>${esc(t.name)}</b><small>${tariffPrice(t)}</small></button>`).join("");
        const t = tariffs.find((x) => x.id === sel);
        const times = qty > 1 ? ` × ${qty} ${PPI18N.tr("детей")}` : "";
        $("#nvSum", m).innerHTML = t.perMinute
          ? `Начало: <b>${hm(now())}</b> · поминутно: <b>${money(t.price)}</b> за минуту${times}${qty > 1 ? ` = <b>${money(t.price * qty)}</b>/мин` : ""}<br>Сумма посчитается при выходе по фактическому времени.`
          : `Начало: <b>${hm(now())}</b> · окончание: <b>${hm(now() + t.minutes * MIN)}</b><br>К оплате: ${qty > 1 ? `${money(t.price)}${times} = ` : ""}<b>${money(t.price * qty)}</b>`;
        $("#nvPay", m).style.display = t.perMinute ? "none" : "";
      };
      draw();
      $("#nvT", m).onclick = (e) => { const b = e.target.closest("[data-t]"); if (b) { sel = b.dataset.t; draw(); } };
      const setQty = (n) => { qty = Math.min(50, Math.max(1, Math.round(n) || 1)); $("#nvQty", m).value = qty; draw(); };
      $("#nvQ", m).onclick = (e) => { const b = e.target.closest("[data-q]"); if (b) setQty(qty + +b.dataset.q); };
      $("#nvQty", m).oninput = (e) => { if (e.target.value !== "") setQty(+e.target.value); };
      $("#nvQty", m).onblur = () => setQty(qty);
      $("[data-x]", m).onclick = close;
      const go = async (pay, btn) => {
        const name = $("#nvName", m).value.trim();
        if (!name) return toast("Введите имя ребёнка", "bad");
        if (pay && !requireShift()) return;
        busy(btn, true);
        const out = await createVisit(name, tariffs.find((x) => x.id === sel), qty);
        busy(btn, false);
        if (!out) return;
        close();
        toast(`${esc(name)}${qty > 1 ? ` (${qty} ${PPI18N.tr("детей")})` : ""}: таймер запущен`);
        if (pay) payDialog(S.bills.filter((b) => b.id === out.billId));
      };
      $("#nvStart", m).onclick = (e) => go(false, e.target);
      $("#nvPay", m).onclick = (e) => go(true, e.target);
    });
  }

  function extendDialog(v) {
    if (!can("extend")) return toast("Нет права на продление", "bad");
    if (isOpenRate(v)) return toast("Поминутный тариф продлевать не нужно — сумма считается при выходе", "warn");
    if (v.overFrom) return toast("Ребёнок уже продолжает по минутам — доплата посчитается в счёте", "warn");
    const tariffs = activeTariffs("ext");
    if (!tariffs.length) return toast("Нет тарифов для продления", "warn");
    let sel = tariffs[0].id, from = "prev";
    const overdue = v.end < now();
    modal(`<div class="dlg">
      <h2>Продлить время — ${esc(v.child)}</h2>
      <div class="summary">Сейчас: окончание <b>${hm(v.end)}</b> ${overdue ? `<span class="tag red">просрочено на ${clock(now() - v.end)}</span>` : `<span class="tag green">осталось ${clock(v.end - now())}</span>`}</div>
      <label class="f">На сколько продлить</label><div class="picks" id="exT"></div>
      ${overdue ? `<label class="f">Отсчёт продления</label><div class="seg" id="exF"><button data-f="prev" class="on">От прежнего окончания</button><button data-f="now">От текущего времени</button></div>` : ""}
      <div class="summary" id="exSum"></div>
      <div class="foot"><button class="btn ghost" data-x>Отмена</button><button class="btn alt" id="exOk">Продлить</button><button class="btn" id="exPay">Продлить и оплатить</button></div>
    </div>`, (m) => {
      const draw = () => {
        $("#exT", m).innerHTML = tariffs.map((t) => `<button class="pick ${t.id === sel ? "on" : ""}" data-t="${t.id}"><b>+${t.minutes} мин</b><small>${esc(t.name)} · ${money(t.price * qtyOf(v))}</small></button>`).join("");
        const t = tariffs.find((x) => x.id === sel);
        const base = from === "now" ? Math.max(now(), v.end) : v.end;
        const ob = openBills(v)[0];
        const price = t.price * qtyOf(v);
        const due = openBills(v).reduce((a, b) => a + billTotal(b), 0) + price;
        $("#exSum", m).innerHTML = `Новое окончание: <b>${hm(base + t.minutes * MIN)}</b><br>Доплата за продление: ${qtyOf(v) > 1 ? `${money(t.price)} × ${qtyOf(v)} ${PPI18N.tr("детей")} = ` : ""}<b>+${money(price)}</b><br>` +
          (ob ? `Добавится в открытый счёт №${ob.no}. Итого к оплате: <b>${money(due)}</b>` : `Прошлый счёт оплачен — создастся новый счёт на доплату.`);
        if (overdue) m.querySelectorAll("#exF button").forEach((b) => b.classList.toggle("on", b.dataset.f === from));
      };
      draw();
      $("#exT", m).onclick = (e) => { const b = e.target.closest("[data-t]"); if (b) { sel = b.dataset.t; draw(); } };
      if (overdue) $("#exF", m).onclick = (e) => { const b = e.target.closest("[data-f]"); if (b) { from = b.dataset.f; draw(); } };
      $("[data-x]", m).onclick = close;
      const go = async (pay, btn) => {
        if (pay && (!can("pay") || !requireShift())) return;
        const t = tariffs.find((x) => x.id === sel);
        busy(btn, true);
        const out = await extendVisit(v, t, from);
        busy(btn, false);
        if (!out) return;
        delete ui.notified[v.id + "w"]; delete ui.notified[v.id + "e"];
        close();
        toast(`${esc(v.child)}: +${t.minutes} мин, +${money(t.price * qtyOf(v))}`);
        const nv = S.visits.find((x) => x.id === v.id);
        if (pay && nv) payDialog(openBills(nv));
      };
      $("#exOk", m).onclick = (e) => go(false, e.target);
      $("#exPay", m).onclick = (e) => go(true, e.target);
    });
  }

  // Уменьшить время (сменить тариф): взяли 1 час, уходят через 30 минут — пересчёт счёта или возврат разницы
  function retariffDialog(v) {
    if (!can("extend")) return toast("Нет права на продление", "bad");
    if (isOpenRate(v)) return toast("Поминутный тариф менять не нужно — сумма считается при выходе", "warn");
    if (v.overFrom) return toast("Ребёнок уже продолжает по минутам — доплата посчитается в счёте", "warn");
    const base = S.bills.filter((b) => b.visitId === v.id && b.status !== "cancelled").flatMap((b) => b.items.map((i) => ({ ...i, paid: b.status === "paid" }))).find((i) => i.kind === "base");
    if (!base) return toast("Счёт посещения не найден", "bad");
    if (v.baseAmount != null) base.amount = v.baseAmount; // после прошлой смены тарифа клиент платит уже другую сумму
    const extMin = v.ext.reduce((a, e) => a + e.minutes, 0), played = Math.floor((now() - v.start) / MIN);
    const tariffs = activeTariffs("base").filter((t) => !t.perMinute);
    let sel = (tariffs.find((t) => t.name !== v.tariffName && t.minutes < v.minutes && t.minutes + extMin + 5 >= played) || {}).id;
    modal(`<div class="dlg">
      <h2>⏪ Уменьшить время — ${esc(v.child)}</h2>
      <div class="summary">Сейчас: <b>${esc(v.tariffName)}</b>${qtyOf(v) > 1 ? ` × ${qtyOf(v)}` : ""} · ${money(base.amount)} · ${base.paid ? "оплачено" : "не оплачено"}<br>Играет уже <b>${clock(now() - v.start)}</b> (с ${hm(v.start)})</div>
      <label class="f">Новый тариф</label><div class="picks" id="rtT"></div>
      <div class="summary" id="rtSum"></div>
      <div class="foot"><button class="btn ghost" data-x>Отмена</button><button class="btn" id="rtOk">Сменить тариф</button></div></div>`, (m) => {
      const draw = () => {
        $("#rtT", m).innerHTML = tariffs.map((t) => {
          const off = t.minutes + extMin + 5 < played;
          return `<button class="pick ${t.id === sel ? "on" : ""}" data-t="${t.id}" ${off ? "disabled title=\"Ребёнок уже играет дольше\"" : ""}><b>${esc(t.name)}${t.name === v.tariffName ? " ✓" : ""}</b><small>${money(t.price * qtyOf(v))}</small></button>`;
        }).join("");
        const t = tariffs.find((x) => x.id === sel);
        if (!t) { $("#rtSum", m).innerHTML = "Выберите тариф."; $("#rtOk", m).disabled = true; return; }
        const amount = t.price * qtyOf(v), diff = amount - base.amount, end = v.start + (t.minutes + extMin) * MIN;
        $("#rtOk", m).disabled = t.name === v.tariffName && diff === 0;
        $("#rtSum", m).innerHTML = `Новое окончание: <b>${hm(end)}</b>${end < now() ? ` <span class="tag red">время уже вышло</span>` : ""}<br>` +
          (!base.paid ? `Счёт станет: <b>${money(amount)}</b> (было ${money(base.amount)})`
            : diff < 0 ? `<b style="color:var(--danger)">Вернуть клиенту: ${money(-diff)}</b> — возврат запишется в смену${can("refunds") ? "" : ". Нужен сотрудник с правом «Возвраты»"}`
            : diff > 0 ? `Доплата: <b>+${money(diff)}</b> — добавится в счёт` : "Сумма не меняется");
      };
      draw();
      $("#rtT", m).onclick = (e) => { const b = e.target.closest("[data-t]"); if (b && !b.disabled) { sel = b.dataset.t; draw(); } };
      $("[data-x]", m).onclick = close;
      $("#rtOk", m).onclick = async (e) => {
        const t = tariffs.find((x) => x.id === sel); if (!t) return;
        if (base.paid && t.price * qtyOf(v) < base.amount && !requireShift()) return;
        busy(e.target, true);
        const out = await act("visit.retariff", { visitId: v.id, tariffId: t.id });
        if (!out) return busy(e.target, false);
        delete ui.notified[v.id + "w"]; delete ui.notified[v.id + "e"];
        close();
        toast(`${esc(v.child)}: ${esc(t.name)}` + (out.refund ? ` · ${PPI18N.tr("вернуть клиенту")} ${money(out.refund)}` : out.extra ? ` · ${PPI18N.tr("доплата")} ${money(out.extra)}` : ""), out.refund ? "warn" : "");
      };
    });
  }

  const ICON_CASH = `<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="16" height="11" rx="2"/><path d="M6 7V5.5A1.5 1.5 0 0 1 7.5 4H20a2 2 0 0 1 2 2v9a1.5 1.5 0 0 1-1.5 1.5H18"/><circle cx="10" cy="12.5" r="2.2"/></svg>`;
  const ICON_CARD = `<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="2" y="5" width="20" height="14" rx="2.5"/><path d="M2 10h20"/></svg>`;
  const methodName = (m) => ({ cash: "Наличные", card: "Карта", mixed: "Наличные + карта" })[m] || "—";
  // Как оплачен счёт: «Наличные» или «Наличные 10 000 + карта 10 000»
  const paidHow = (b) => (b.method === "mixed" ? `${PPI18N.tr("Наличные")} ${money(b.cash)} + ${PPI18N.tr("карта")} ${money(b.card)}` : methodName(b.method));
  const payButtons = () => `<label class="f">Способ оплаты</label>
    <div class="pay3" id="pm"><button class="pick pay on" data-m="cash">${ICON_CASH}<span>Наличные</span></button><button class="pick pay" data-m="card">${ICON_CARD}<span>Карта</span></button><button class="pick pay" data-m="mixed"><span class="mix">${ICON_CASH}${ICON_CARD}</span><span>Наличные + карта</span></button></div>
    <div class="grid2" id="pmSplit" hidden><div><label class="f">Наличными</label><input class="input" id="pmCash" type="number" min="0" step="1000"></div><div><label class="f">Картой</label><input class="input" id="pmCard" type="number" min="0" step="1000"></div></div>
    ${can("discount") ? `<label class="f">Скидка, сум</label><div class="row disc"><input class="input" id="pmDisc" type="number" min="0" step="1000" placeholder="0">
      <button class="btn sm ghost" type="button" data-pc="10">10%</button><button class="btn sm ghost" type="button" data-pc="20">20%</button><button class="btn sm ghost" type="button" data-pc="50">50%</button><button class="btn sm ghost" type="button" data-pc="0">Без скидки</button></div>` : ""}
    <div class="summary" id="pmNet" hidden></div>
    <p class="note">Только учёт способа оплаты — терминалы и эквайринг не подключаются.</p>`;
  // Блок оплаты: способ (наличные / карта / частями) и скидка (только с правом «Скидки»).
  // getTotal — сумма к оплате без скидки (может расти: просрочка, поминутный тариф); totEl показывает итог со скидкой.
  function mountPay(m, getTotal, totEl, init) {
    const st = { method: "cash", discount: 0, cash: null, ...init };
    m.querySelectorAll("#pm .pick").forEach((x) => x.classList.toggle("on", x.dataset.m === st.method));
    if (st.discount && $("#pmDisc", m)) $("#pmDisc", m).value = st.discount;
    const net = () => Math.max(0, getTotal() - st.discount);
    const draw = () => {
      if (st.discount > getTotal()) st.discount = getTotal();
      const n = net(), split = $("#pmSplit", m);
      split.hidden = st.method !== "mixed";
      if (st.method === "mixed") {
        if (st.cash == null) st.cash = Math.round(n / 2 / 1000) * 1000;
        st.cash = Math.min(Math.max(0, st.cash), n);
        if (document.activeElement !== $("#pmCash", m)) $("#pmCash", m).value = st.cash;
        if (document.activeElement !== $("#pmCard", m)) $("#pmCard", m).value = n - st.cash;
      }
      const box = $("#pmNet", m);
      box.hidden = !st.discount;
      box.innerHTML = `${PPI18N.tr("Скидка")}: <b>−${money(st.discount)}</b> · ${PPI18N.tr("к оплате со скидкой")}: <b>${money(n)}</b>`;
      if (totEl) totEl.textContent = money(n);
    };
    $("#pm", m).onclick = (e) => {
      const b = e.target.closest("[data-m]"); if (!b) return;
      st.method = b.dataset.m; m.querySelectorAll("#pm .pick").forEach((x) => x.classList.toggle("on", x === b)); draw();
    };
    const num = (el) => Math.max(0, Math.round(+el.value || 0));
    $("#pmCash", m).oninput = (e) => { st.cash = Math.min(num(e.target), net()); $("#pmCard", m).value = net() - st.cash; };
    $("#pmCard", m).oninput = (e) => { st.cash = net() - Math.min(num(e.target), net()); $("#pmCash", m).value = st.cash; };
    const disc = $("#pmDisc", m);
    if (disc) {
      disc.oninput = () => { st.discount = Math.min(num(disc), getTotal()); draw(); };
      m.querySelectorAll("[data-pc]").forEach((b) => (b.onclick = () => {
        st.discount = Math.round((getTotal() * +b.dataset.pc) / 100 / 100) * 100;
        disc.value = st.discount || ""; draw();
      }));
    }
    draw();
    return { refresh: draw, net, data: () => ({ method: st.method, discount: st.discount, ...(st.method === "mixed" ? { cash: st.cash } : {}) }) };
  }
  const billLines = (b) => b.items.map((i) => `<div class="ln"><span>${esc(i.title)}</span><span>${money(i.amount)}</span></div>`).join("") +
    (b.discount ? `<div class="ln"><span>${PPI18N.tr("Скидка")}</span><span>−${money(b.discount)}</span></div>` : "") +
    (b.status === "paid" ? `<div class="paidline">✓ Оплачено: <b>${esc(paidHow(b))}</b> · ${dt(b.paidAt)} · кассир ${esc(staffName(b.paidBy))}</div>` : "");

  function payDialog(bills, after) {
    if (!can("pay")) return toast("Нет права принимать оплату", "bad");
    bills = bills.filter((b) => b.status === "open");
    if (!bills.length) { if (after) after(); return; }
    if (!requireShift()) return;
    const total = bills.reduce((a, b) => a + billTotal(b), 0);
    const v = S.visits.find((x) => x.id === bills[0].visitId);
    modal(`<div class="dlg">
      <button class="xbtn" data-x aria-label="Закрыть">×</button>
      <h2>Закрыть счёт</h2>
      <div class="sub">${esc(v ? v.child : "")} · счёт ${bills.map((b) => "№" + b.no).join(", ")}</div>
      <div class="lines">${bills.map(billLines).join("")}</div>
      <div class="tot"><span>Итого</span><b id="pTot">${money(total)}</b></div>
      ${payButtons()}
      <button class="btn big" id="pOk">Подтвердить оплату</button>
    </div>`, (m) => {
      const pay = mountPay(m, () => total, $("#pTot", m)); // при каждом открытии по умолчанию «Наличные»
      $("[data-x]", m).onclick = close;
      $("#pOk", m).onclick = async (e) => {
        busy(e.target, true); // защита от двойного клика; сервер тоже не даст оплатить дважды
        const d = pay.data();
        const out = await act("bills.pay", { billIds: bills.map((b) => b.id), ...d });
        if (!out) return busy(e.target, false);
        const paid = S.bills.filter((b) => out.paid.includes(b.id));
        if (S.settings.autoReceipt !== false) printReceipt(paid);
        close(); toast(`Оплачено ${money(paid.reduce((a, b) => a + billTotal(b), 0))} — ${methodName(d.method).toLowerCase()}`);
        if (after) after();
      };
    }, { side: true });
  }

  /* Панель выхода: всегда видно, как и кем оплачено, и что ещё нужно взять */
  function checkoutPanel(v, exit) {
    if (isOpenRate(v)) exit = true; // поминутный тариф оплачивается только при выходе
    if (exit && !can("finish")) return toast("Нет права завершать посещения", "bad");
    const bills = visitBills(v), open = bills.filter((b) => b.status === "open");
    if (isOpenRate(v)) return openRatePanel(v);
    if ((open.length || overDue(v) > 0) && !can("pay")) return toast("Есть неоплаченный счёт — нужен сотрудник с правом оплаты", "bad");
    if (open.length && !requireShift()) return;
    const t = now(), over = Math.max(0, t - v.end), rate = overRate();
    const billsDue = open.reduce((a, b) => a + billTotal(b), 0);
    const due = billsDue + overDue(v);
    const paidSum = bills.filter((b) => b.status === "paid").reduce((a, b) => a + billTotal(b), 0);
    modal(`<div class="dlg">
      <button class="xbtn" data-x aria-label="Закрыть">×</button>
      <h2>${exit ? "Выход ребёнка" : "Закрыть счёт"}</h2>
      <div class="sub">${esc(v.child)} · ${hm(v.start)}–${hm(v.end)} · на площадке ${clock(t - v.start)}</div>
      ${over ? `<div class="banner" style="margin:12px 0 0">${v.overFrom ? `Ребёнок продолжает с ${hm(v.overFrom)} — доплата ${money(rate)} за минуту считается сама.` : `Время вышло, таймер остановлен — доплата не начисляется.`}</div>` : ""}
      <div class="lines">${bills.map(billLines).join("")}${v.overFrom && rate ? `<div class="ln"><span id="ovT"></span><span id="ovA"></span></div>` : ""}</div>
      ${paidSum && due ? `<div class="ln muted"><span>Уже оплачено</span><span>${money(paidSum)}</span></div>` : ""}
      <div class="tot"><span>${due ? "К оплате" : "Всё оплачено"}</span><b id="coTot">${money(due || paidSum)}</b></div>
      ${due ? payButtons() : ""}
      <div class="row" style="margin-top:16px">
        ${over && !v.overFrom && can("extend") ? `<button class="btn alt" id="coExt">⏩ Продлить</button>` : ""}
        <button class="btn big" id="coOk" style="flex:1">${due ? (exit ? "Подтвердить оплату и выход" : "Подтвердить оплату") : "Отметить выход"}</button>
      </div>
    </div>`, (m) => {
      const pay = due ? mountPay(m, () => billsDue + overDue(v), $("#coTot", m)) : null;
      // Сумма просрочки растёт, пока панель открыта; окончательно её считает сервер при подтверждении
      const draw = () => {
        if (!m.isConnected || !$("#ovT", m)) return clearInterval(iv);
        $("#ovT", m).textContent = `${PPI18N.tr("Просрочка")}: ${overMins(v)} ${PPI18N.tr("мин")} × ${money(rate)}${qtyOf(v) > 1 ? ` × ${qtyOf(v)}` : ""}`;
        $("#ovA", m).textContent = money(overDue(v));
        if (pay) pay.refresh();
      };
      const iv = setInterval(draw, 1000); draw();
      ui.onClose = () => clearInterval(iv);
      $("[data-x]", m).onclick = close;
      const ext = $("#coExt", m); if (ext) ext.onclick = () => { close(); extendDialog(v); };
      $("#coOk", m).onclick = async (e) => {
        busy(e.target, true);
        const d = pay ? pay.data() : { method: "cash" };
        const out = await act("visit.checkout", { visitId: v.id, exit, ...d });
        if (!out) return busy(e.target, false);
        clearInterval(iv);
        const paid = S.bills.filter((b) => out.paid.includes(b.id));
        if (paid.length && S.settings.autoReceipt !== false) printReceipt(paid);
        close();
        const sum = paid.reduce((a, b) => a + billTotal(b), 0);
        toast(`${esc(v.child)}: ${paid.length ? `оплачено ${money(sum)} (${methodName(d.method).toLowerCase()})` : "оплачено ранее"}${exit ? ", выход отмечен" : ""}`);
      };
    }, { side: true });
  }

  // Выход с поминутного тарифа: сумма растёт, пока панель открыта; окончательную сумму считает сервер
  function openRatePanel(v) {
    if (!can("pay")) return toast("Поминутный тариф оплачивается при выходе — нужен сотрудник с правом оплаты", "bad");
    if (!requireShift()) return;
    modal(`<div class="dlg">
      <button class="xbtn" data-x aria-label="Закрыть">×</button>
      <h2>Выход ребёнка</h2>
      <div class="sub">${esc(v.child)} · вход ${hm(v.start)} · ${esc(v.tariffName)}</div>
      <div class="lines" id="orL"></div>
      <div class="tot"><span>К оплате</span><b id="orT"></b></div>
      ${payButtons()}
      <div class="row" style="margin-top:16px"><button class="btn big" id="coOk" style="flex:1">Подтвердить оплату и выход</button></div>
    </div>`, (m) => {
      const draw = () => {
        if (!$("#orL", m)) return clearInterval(iv);
        $("#orL", m).innerHTML = `<div class="ln"><span>На площадке</span><span>${clock(now() - v.start)}</span></div>
          <div class="ln"><span>${openMins(v)} мин × ${money(v.rate)}${qtyOf(v) > 1 ? ` × ${qtyOf(v)}` : ""}</span><span>${money(openDue(v))}</span></div>`;
        if (pay) pay.refresh();
      };
      const pay = mountPay(m, () => openDue(v), $("#orT", m));
      const iv = setInterval(draw, 1000); draw();
      ui.onClose = () => clearInterval(iv);
      $("[data-x]", m).onclick = () => { clearInterval(iv); close(); };
      $("#coOk", m).onclick = async (e) => {
        busy(e.target, true);
        const d = pay.data();
        const out = await act("visit.checkout", { visitId: v.id, exit: true, ...d });
        if (!out) return busy(e.target, false);
        clearInterval(iv);
        const paid = S.bills.filter((b) => out.paid.includes(b.id));
        if (paid.length && S.settings.autoReceipt !== false) printReceipt(paid);
        close();
        toast(`${esc(v.child)}: оплачено ${money(paid.reduce((a, b) => a + billTotal(b), 0))} (${methodName(d.method).toLowerCase()}), выход отмечен`);
      };
    }, { side: true });
  }

  function finishDialog(v) { checkoutPanel(v, true); }

  /* Печать чека/талона. Документ описывается строками, а печатается одним из двух способов:
   * "windows" — через драйвер и системный диалог (без диалога: Chrome с --kiosk-printing, см. README);
   * "usb" — напрямую в принтер командами ESC/POS через WebUSB (драйвер заменён на WinUSB через Zadig). */
  const R = {
    title: (t) => ({ k: "title", t }), center: (t) => ({ k: "center", t }), text: (t) => ({ k: "text", t }),
    hr: () => ({ k: "hr" }), row: (a, b) => ({ k: "row", a, b }), big: (a, b) => ({ k: "big", a, b }),
  };
  function rowsHtml(rows) {
    return rows.map((r) => ({
      title: () => `<h3>${esc(r.t)}</h3>`, center: () => `<div class="c">${esc(r.t)}</div>`, text: () => `<div>${esc(r.t)}</div>`, hr: () => "<hr>",
      row: () => `<div class="ln"><span>${esc(r.a)}</span><span>${esc(r.b)}</span></div>`, big: () => `<div class="ln big"><span>${esc(r.a)}</span><span>${esc(r.b)}</span></div>`,
    })[r.k]()).join("");
  }
  function printWindows(rows, deviceName) {
    const paper = S.settings.paper === "58" ? 58 : 80;
    let st = document.getElementById("pageSize");
    if (!st) { st = document.createElement("style"); st.id = "pageSize"; document.head.appendChild(st); }
    st.textContent = "@page { margin: 0 }"; // ширину ленты (58/80 мм) задаёт драйвер принтера
    $("#print").innerHTML = `<div class="ticket" style="--paper:${paper === 80 ? 72 : 48}mm">${rowsHtml(rows)}</div>`;
    // В настольном приложении печать идёт сразу на принтер по умолчанию, без окна
    return new Promise((resolve) => setTimeout(async () => {
      if (!window.PlayPosDesktop) { window.print(); return resolve({ ok: true }); }
      let r;
      try { r = await window.PlayPosDesktop.print({ deviceName: deviceName || S.settings.receiptPrinter || "", ...ticketSize(rows, paper) }); }
      catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
      // чек после оплаты: если тихая печать не удалась — обычное окно печати, чтобы чек всё равно вышел
      if ((!r || !r.ok) && !deviceName) window.print();
      resolve(r || { ok: false });
    }, 80));
  }

  // Размер страницы под чек: ширина ленты и длина ровно по содержимому (в микронах),
  // чтобы драйвер термопринтера не прогонял лишнюю пустую ленту после короткого чека
  function ticketSize(rows, paper) {
    const box = document.createElement("div");
    box.style.cssText = `position:absolute;left:-10000px;top:0;width:${paper === 80 ? 72 : 48}mm;font-family:"Courier New",monospace;font-size:12px;line-height:1.35`;
    box.innerHTML = `<div class="ticket-measure">${rowsHtml(rows)}</div>`;
    box.querySelectorAll("h3").forEach((h) => (h.style.cssText = "margin:0 0 4px;font-size:15px"));
    box.querySelectorAll("hr").forEach((h) => (h.style.cssText = "border:0;border-top:1px dashed #000;margin:6px 0"));
    document.body.appendChild(box);
    const px = box.getBoundingClientRect().height;
    box.remove();
    const MICRONS_PER_PX = 25400 / 96;
    return { widthMicrons: paper * 1000, heightMicrons: Math.max(50000, Math.round(px * MICRONS_PER_PX) + 15000) };
  }

  /* ---------- Принтеры (версия для Windows) ---------- */
  const desktop = () => !!window.PlayPosDesktop;
  async function loadPrinters() {
    if (!desktop()) return;
    try { ui.printers = await window.PlayPosDesktop.printers(); } catch (e) { ui.printers = []; }
    const c = $("#prChip"); if (c) c.outerHTML = printerChip();
    const l = $("#prList"); if (l) l.innerHTML = printerRows();
  }
  // Принтер для чеков: выбранный в настройках, иначе принтер Windows по умолчанию
  function receiptPrinter() {
    const list = ui.printers || [];
    return list.find((p) => p.name === S.settings.receiptPrinter) || (!S.settings.receiptPrinter && list.find((p) => p.isDefault)) || null;
  }
  const STATE = { online: ["🟢", "green"], offline: ["🔴", "red"], error: ["🟠", "red"], virtual: ["⚪", "grey"], unknown: ["⚪", "grey"] };
  function printerChip() {
    if (!desktop() || !ui.printers) return `<span id="prChip"></span>`;
    const p = receiptPrinter();
    if (!p) return `<span id="prChip" class="prchip red">🖨 ${PPI18N.tr("Принтер не выбран")}</span>`;
    return `<span id="prChip" class="prchip ${STATE[p.state][1]}" title="${esc(p.text)}">🖨 ${STATE[p.state][0]} ${esc(PPI18N.tr(p.state === "online" ? "Принтер онлайн" : p.state === "offline" ? "Принтер офлайн" : p.text))}</span>`;
  }
  function printerRows() {
    const list = ui.printers;
    if (!list) return `<tr><td colspan="5">${PPI18N.tr("Загрузка…")}</td></tr>`;
    if (!list.length) return `<tr><td colspan="5"><b>${PPI18N.tr("Принтеры не найдены.")}</b> ${PPI18N.tr("Подключите принтер, установите драйвер и нажмите «Обновить».")}</td></tr>`;
    const cur = receiptPrinter();
    return list.map((p) => `<tr>
      <td><input type="radio" name="rp" value="${esc(p.name)}" ${cur && cur.name === p.name ? "checked" : ""} ${p.state === "virtual" ? "disabled" : ""}></td>
      <td><b>${esc(p.displayName)}</b>${p.isDefault ? ` <span class="tag">${PPI18N.tr("по умолчанию")}</span>` : ""}<br><small style="color:var(--muted)">${esc([p.driver, p.port].filter(Boolean).join(" · "))}</small></td>
      <td><span class="tag ${STATE[p.state][1]}">${STATE[p.state][0]} ${esc(PPI18N.tr(p.text))}</span></td>
      <td>${p.state === "virtual" ? "" : `<button class="btn sm ghost" data-test="${esc(p.name)}">${PPI18N.tr("Тестовый чек")}</button>`}</td></tr>`).join("");
  }
  async function testPrint(name) {
    const rows = [R.title(S.settings.venue), R.center("Тестовый чек"), R.hr(), R.row("Принтер", name), R.row("Дата", dt(now())),
      R.row("Кириллица", "Ёё Жж Щщ №"), R.row("O'zbekcha", "O'yin maydonchasi"), R.big("ИТОГО", money(12345)), R.hr(),
      R.center("Если вы видите этот чек — принтер настроен правильно")];
    const r = await printWindows(rows, name);
    if (r && r.ok) toast(`${PPI18N.tr("Тестовый чек отправлен на")} «${esc(name)}». ${PPI18N.tr("Если он не вышел — проверьте бумагу и драйвер.")}`);
    else toast(`${PPI18N.tr("Не удалось напечатать:")} ${esc(PPI18N.tr((r && r.reason) || "ошибка"))}`, "bad");
  }
  const trRow = (r) => ({ ...r, t: r.t && PPI18N.tr(r.t), a: r.a && PPI18N.tr(r.a), b: r.b && PPI18N.tr(r.b) });
  async function sendToPrinter(rows, opts = {}) {
    if (S.settings.printMode === "usb") {
      try {
        // В чек по USB текст идёт мимо страницы, поэтому переводим его здесь
        await PPPrinter.print(rows.map(trRow), { paper: S.settings.paper, codepage: +S.settings.codepage || 17, drawer: !!opts.drawer });
        return;
      } catch (e) {
        toast(`USB-принтер: ${esc(e.message || e)}. Печать через Windows.`, "warn");
      }
    }
    printWindows(rows);
  }

  /* Чек после закрытия счёта */
  function printReceipt(bills) {
    bills = bills.filter((b) => b.status === "paid");
    if (!bills.length) return;
    const pr = desktop() && S.settings.printMode !== "usb" ? receiptPrinter() : null;
    if (desktop() && S.settings.printMode !== "usb" && (!pr || pr.state === "offline" || pr.state === "error"))
      toast(`🖨 ${pr ? esc(pr.displayName) + ": " + esc(PPI18N.tr(pr.text)) : PPI18N.tr("Принтер не выбран")}. ${PPI18N.tr("Чек можно напечатать позже: «Счета» → «🖨 Чек».")}`, "warn");
    const v = S.visits.find((x) => x.id === bills[0].visitId) || {};
    const b0 = bills[0], total = bills.reduce((a, b) => a + billTotal(b), 0);
    const sumOf = (k) => bills.reduce((a, b) => a + (b[k] || 0), 0), cash = sumOf("cash"), card = sumOf("card"), disc = sumOf("discount");
    sendToPrinter([
      R.title(S.settings.venue), R.center(`Чек № ${bills.map((b) => b.no).join(", ")}`),
      R.center(`${new Date(b0.paidAt).toLocaleDateString("ru-RU", { timeZone: TZ })} ${hm(b0.paidAt)}`), R.hr(),
      R.row("Ребёнок", v.child || ""), ...(qtyOf(v) > 1 ? [R.row("Детей", String(qtyOf(v)))] : []), ...(v.start ? [R.row("Время", hm(v.start) + "–" + hm(v.end))] : []), R.hr(),
      ...bills.flatMap((b) => b.items).map((i) => R.row(i.title, money(i.amount))),
      ...(disc ? [R.row("Скидка", "−" + money(disc))] : []), R.hr(),
      R.big("ИТОГО", money(total)),
      ...(cash && card ? [R.row("Наличные", money(cash)), R.row("Карта", money(card))] : [R.row("Способ оплаты", methodName(card ? "card" : "cash"))]),
      R.row("Кассир", staffName(b0.paidBy)), R.hr(),
      R.center("Не является фискальным чеком"), R.center("Спасибо за визит!"),
    ], { drawer: S.settings.drawer && cash > 0 });
    log("Печать чека", `№${bills.map((b) => b.no).join(", ")}, ${money(total)}`);
  }

  function printTicket(v) {
    if (!can("print")) return toast("Нет права печатать талоны", "bad");
    const bills = visitBills(v);
    const unpaid = bills.some((b) => b.status === "open");
    sendToPrinter([
      R.title(S.settings.venue), R.center(`Талон посещения №${v.no}`), R.hr(),
      R.row("Ребёнок", v.child), ...(qtyOf(v) > 1 ? [R.row("Детей", String(qtyOf(v)))] : []), R.row("Дата", new Date(v.start).toLocaleDateString("ru-RU", { timeZone: TZ })),
      R.row("Начало", hm(v.start)), ...(isOpenRate(v) ? [R.row("Тариф", `${v.tariffName}, ${money(v.rate)}/мин`), R.row("Оплата", "при выходе")] : [R.row("Окончание", hm(v.end)), R.row("Тариф", v.tariffName)]), R.hr(),
      ...bills.flatMap((b) => [R.text(`Счёт №${b.no}`), ...b.items.map((i) => R.row(i.title, money(i.amount))), R.row("Итого", money(billTotal(b))),
        ...(b.status === "paid" ? [R.row("Оплачено", paidHow(b) + " " + dt(b.paidAt)), R.row("Кассир", staffName(b.paidBy))] : [R.row("Статус", "НЕ ОПЛАЧЕН")]), R.hr()]),
      R.center(unpaid ? "Счёт ещё открыт" : "Счёт оплачен"), R.center("Не является фискальным чеком"),
    ]);
    log("Печать талона", `${v.child}, №${v.no}`);
  }

  function openShiftDialog() {
    modal(`<div class="dlg"><h2>Открыть смену</h2>
      <label class="f">Начальный остаток в кассе</label><input class="input" id="osCash" type="number" min="0" step="1000" value="200000" autofocus>
      <div class="foot"><button class="btn ghost" data-x>Отмена</button><button class="btn" id="osOk">Открыть смену</button></div></div>`, (m) => {
      $("[data-x]", m).onclick = close;
      $("#osOk", m).onclick = async (e) => {
        const cash = Math.max(0, Math.round(+$("#osCash", m).value || 0));
        busy(e.target, true);
        if (await act("shift.open", { openingCash: cash }, "Смена открыта")) close(); else busy(e.target, false);
      };
    });
  }

  function shiftCash(sh) {
    const inShift = S.bills.filter((b) => b.shiftId === sh.id && b.status === "paid");
    const cashIn = inShift.reduce((a, b) => a + (b.cash || 0), 0), card = inShift.reduce((a, b) => a + (b.card || 0), 0);
    const ref = S.refunds.filter((r) => r.shiftId === sh.id && r.method === "cash").reduce((a, r) => a + r.amount, 0);
    const exp = S.expenses.filter((e) => e.shiftId === sh.id && e.source === "cash").reduce((a, e) => a + e.amount, 0);
    return { cashIn, card, ref, exp, expected: sh.openingCash + cashIn - ref - exp };
  }

  // Итоги смены для экрана и печати: деньги и сколько детей принял кассир за смену
  function shiftSummary(sh) {
    const c = shiftCash(sh), end = sh.closedAt || now();
    const inShift = S.bills.filter((b) => b.shiftId === sh.id && b.status === "paid");
    const visits = S.visits.filter((v) => v.staffId === sh.staffId && v.start >= sh.openedAt && v.start <= end);
    return {
      ...c, revenue: c.cashIn + c.card, bills: inShift.length,
      discount: inShift.reduce((a, b) => a + (b.discount || 0), 0),
      refAll: S.refunds.filter((r) => r.shiftId === sh.id).reduce((a, r) => a + r.amount, 0),
      visits: visits.length, kids: visits.reduce((n, v) => n + qtyOf(v), 0),
    };
  }
  function printShiftReport(sh) {
    const x = shiftSummary(sh), diff = sh.closedAt ? sh.countedCash - x.expected : null;
    sendToPrinter([
      R.title(S.settings.venue), R.center(`${sh.closedAt ? "Отчёт о закрытии смены" : "Промежуточный отчёт смены"} №${sh.no}`), R.hr(),
      R.row("Кассир", staffName(sh.staffId)), R.row("Открыта", dt(sh.openedAt)), R.row("Закрыта", sh.closedAt ? dt(sh.closedAt) : "смена открыта"), R.hr(),
      R.row("Детей принято", String(x.kids)), ...(x.visits !== x.kids ? [R.row("Посещений", String(x.visits))] : []), R.row("Оплаченных счетов", String(x.bills)), R.hr(),
      R.big("ВЫРУЧКА", money(x.revenue)), R.row("Наличные", money(x.cashIn)), R.row("Карта", money(x.card)),
      ...(x.discount ? [R.row("Скидки", "−" + money(x.discount))] : []), ...(x.refAll ? [R.row("Возвраты", "−" + money(x.refAll))] : []), ...(x.exp ? [R.row("Расходы из кассы", "−" + money(x.exp))] : []), R.hr(),
      R.row("Начальный остаток", money(sh.openingCash)), R.row("Ожидается в кассе", money(x.expected)),
      ...(sh.closedAt ? [R.row("Фактически", money(sh.countedCash)), R.row("Расхождение", (diff > 0 ? "+" : "") + money(diff))] : []), R.hr(),
      R.center(`Напечатано ${dt(now())}`),
    ]);
  }

  function staffDialog(u) {
    const isNew = !u;
    const d = u ? JSON.parse(JSON.stringify(u)) : { name: "", login: "", pin: "", role: "cashier", active: true, perms: permsOf("cashier") };
    const owner = d.role === "owner";
    let group = "";
    modal(`<div class="dlg wide"><h2>${isNew ? "Новый сотрудник" : "Сотрудник: " + esc(d.name)}</h2>
      <div class="grid2">
        <div><label class="f">Имя</label><input class="input" id="sfName" value="${esc(d.name)}" maxlength="40" ${isNew ? "autofocus" : ""}></div>
        <div><label class="f">Роль</label><select class="input" id="sfRole" ${owner ? "disabled" : ""}>
          ${owner ? `<option value="owner">Владелец</option>` : ""}
          <option value="cashier" ${d.role === "cashier" ? "selected" : ""}>Кассир</option>
          <option value="admin" ${d.role === "admin" ? "selected" : ""}>Администратор</option></select></div>
        <div><label class="f">Логин</label><input class="input" id="sfLogin" value="${esc(d.login)}" maxlength="30"></div>
        <div><label class="f">PIN / пароль</label><input class="input" id="sfPin" type="password" autocomplete="new-password" maxlength="100" placeholder="${isNew ? "минимум 4 символа" : "пусто — не менять"}"></div>
      </div>
      <label class="f">Права доступа ${owner ? "<span class='tag'>у владельца все права</span>" : "<span class='tag'>при смене роли права заполняются шаблоном — их можно изменить</span>"}</label>
      <div class="perm-list" id="sfPerms">${PERMS.map(([g, key, title, hint]) => {
        const head = g !== group ? `<div class="perm-group">${(group = g)}</div>` : "";
        return head + `<label class="perm"><div><b>${title}</b><small>${hint}</small></div><span class="switch"><input type="checkbox" data-p="${key}" ${owner || d.perms[key] ? "checked" : ""} ${owner ? "disabled" : ""}><span></span></span></label>`;
      }).join("")}</div>
      <div class="foot"><button class="btn ghost" data-x>Отмена</button><button class="btn" id="sfOk">${isNew ? "Создать" : "Сохранить"}</button></div></div>`, (m) => {
      $("[data-x]", m).onclick = close;
      $("#sfRole", m).onchange = (e) => {
        const p = permsOf(e.target.value);
        m.querySelectorAll("[data-p]").forEach((c) => (c.checked = p[c.dataset.p]));
      };
      $("#sfOk", m).onclick = async (e) => {
        const name = $("#sfName", m).value.trim(), login = $("#sfLogin", m).value.trim().toLowerCase(), pin = $("#sfPin", m).value.trim();
        if (!name || !login) return toast("Заполните имя и логин", "bad");
        if ((isNew || pin) && pin.length < 4) return toast("PIN — минимум 4 символа", "bad");
        const perms = {}; m.querySelectorAll("[data-p]").forEach((c) => (perms[c.dataset.p] = c.checked));
        const role = owner ? "owner" : $("#sfRole", m).value;
        busy(e.target, true);
        if (await act("staff.save", { id: d.id, name, login, password: pin, role, perms }, isNew ? "Сотрудник создан" : "Сохранено")) close(); else busy(e.target, false);
      };
    });
  }

  function tariffDialog(t) {
    const isNew = !t;
    const d = t || { name: "", minutes: 30, price: 25000, use: "both", perMinute: false };
    modal(`<div class="dlg"><h2>${isNew ? "Новый тариф" : "Изменить тариф"}</h2>
      <label class="f">Название</label><input class="input" id="tfName" value="${esc(d.name)}" placeholder="Например, 30 минут" autofocus maxlength="40">
      <label class="f">Тип тарифа</label>
      ${isNew ? `<div class="seg" id="tfK"><button data-k="fixed" class="${d.perMinute ? "" : "on"}">Фиксированное время</button><button data-k="pm" class="${d.perMinute ? "on" : ""}">Поминутно (VIP)</button></div>`
        : `<div class="summary" style="margin:0"><b>${d.perMinute ? "Поминутно (VIP)" : "Фиксированное время"}</b> — тип уже созданного тарифа не меняется. Нужен другой — создайте новый тариф.</div>`}
      <div class="grid2">
        <div class="tfFix"><label class="f">Длительность, минут</label><input class="input" id="tfMin" type="number" min="1" max="1440" value="${d.minutes}"></div>
        <div><label class="f" id="tfPL">Цена, сум</label><input class="input" id="tfPrice" type="number" min="0" step="100" value="${d.price}"></div>
      </div>
      <label class="f tfFix">Где использовать</label>
      <select class="input tfFix" id="tfUse">
        <option value="both" ${d.use === "both" ? "selected" : ""}>Вход и продление</option>
        <option value="base" ${d.use === "base" ? "selected" : ""}>Только вход</option>
        <option value="ext" ${d.use === "ext" ? "selected" : ""}>Только продление</option>
      </select>
      <p class="note tfFix">«Только вход» — тариф виден только в «Новом посещении», «Только продление» — только в «Продлить».</p>
      <div class="summary" id="tfPpm"></div>
      ${isNew ? "" : `<p style="color:var(--muted);font-size:13px">Изменение цены не меняет уже выставленные счета — в них сохранён снимок цены.</p>`}
      <div class="foot"><button class="btn ghost" data-x>Отмена</button><button class="btn" id="tfOk">Сохранить</button></div></div>`, (m) => {
      let pm = !!d.perMinute;
      const ppm = () => {
        m.querySelectorAll(".tfFix").forEach((x) => (x.style.display = pm ? "none" : ""));
        m.querySelectorAll("#tfK button").forEach((b) => b.classList.toggle("on", (b.dataset.k === "pm") === pm));
        $("#tfPL", m).textContent = pm ? "Цена за 1 минуту, сум" : "Цена, сум";
        const mi = pm ? 1 : +$("#tfMin", m).value || 1, p = +$("#tfPrice", m).value || 0;
        $("#tfPpm", m).innerHTML = (pm ? "Таймер идёт вверх, сумма считается при выходе по каждой начатой минуте.<br>" : "") +
          `Цена за минуту: <b>${money(p / mi)}</b> · за 30 минут: <b>${money((p / mi) * 30)}</b> · за час: <b>${money((p / mi) * 60)}</b>`;
      };
      ppm(); $("#tfMin", m).oninput = ppm; $("#tfPrice", m).oninput = ppm;
      if ($("#tfK", m)) $("#tfK", m).onclick = (e) => { const b = e.target.closest("[data-k]"); if (b) { pm = b.dataset.k === "pm"; if (pm && isNew && +$("#tfPrice", m).value >= 10000) $("#tfPrice", m).value = 1000; ppm(); } };
      $("[data-x]", m).onclick = close;
      $("#tfOk", m).onclick = async (e) => {
        const name = $("#tfName", m).value.trim(), minutes = pm ? 1 : Math.round(+$("#tfMin", m).value), price = Math.round(+$("#tfPrice", m).value);
        if (!name || !(minutes > 0) || !(price >= 0)) return toast("Проверьте название, минуты и цену", "bad");
        busy(e.target, true);
        if (await act("tariff.save", { id: t && t.id, name, minutes, price, use: $("#tfUse", m).value, perMinute: pm }, "Сохранено")) close(); else busy(e.target, false);
      };
    });
  }

  function expenseDialog() {
    const sh = myShift();
    modal(`<div class="dlg"><h2>Новый расход</h2>
      <label class="f">Категория</label><select class="input" id="xCat">${["Хозтовары", "Аренда", "Зарплата", "Ремонт", "Реклама", "Прочее"].map((c) => `<option value="${c}">${c}</option>`).join("")}</select>
      <label class="f">Сумма, сум</label><input class="input" id="xAmt" type="number" min="1" step="1000" autofocus>
      <label class="f">Комментарий</label><input class="input" id="xCom" maxlength="120">
      <label class="f">Источник денег</label><select class="input" id="xSrc">
        <option value="cash" ${sh ? "" : "disabled"}>Наличные из кассы текущей смены${sh ? "" : " (смена не открыта)"}</option>
        <option value="other" ${sh ? "" : "selected"}>Другой источник (не из кассы)</option></select>
      <div class="foot"><button class="btn ghost" data-x>Отмена</button><button class="btn" id="xOk">Добавить</button></div></div>`, (m) => {
      $("[data-x]", m).onclick = close;
      $("#xOk", m).onclick = async (e) => {
        const amount = Math.round(+$("#xAmt", m).value);
        if (!(amount > 0)) return toast("Введите сумму", "bad");
        busy(e.target, true);
        const ok = await act("expense.create", { category: $("#xCat", m).value, amount, comment: $("#xCom", m).value.trim(), source: $("#xSrc", m).value }, "Сохранено");
        if (ok) close(); else busy(e.target, false);
      };
    });
  }

  // Исправить оплату: способ, части, скидка — пока смена этого счёта не закрыта и не было возврата
  const canRepay = (b) => can("discount") && b.status === "paid" && !refunded(b) && (S.shifts.find((s) => s.id === b.shiftId) || {}).closedAt == null;
  function repayDialog(b) {
    if (!canRepay(b)) return toast("Изменить оплату нельзя: смена закрыта или был возврат", "warn");
    const gross = b.items.reduce((a, i) => a + i.amount, 0);
    const v = S.visits.find((x) => x.id === b.visitId) || {};
    modal(`<div class="dlg">
      <button class="xbtn" data-x aria-label="Закрыть">×</button>
      <h2>Изменить оплату — счёт №${b.no}</h2>
      <div class="sub">${esc(v.child || "")} · сейчас: ${esc(paidHow(b))}${b.discount ? ` · скидка ${money(b.discount)}` : ""}</div>
      <div class="lines">${b.items.map((i) => `<div class="ln"><span>${esc(i.title)}</span><span>${money(i.amount)}</span></div>`).join("")}</div>
      <div class="tot"><span>К оплате</span><b id="rpTot">${money(gross)}</b></div>
      ${payButtons()}
      <button class="btn big" id="rpOk">Сохранить</button>
    </div>`, (m) => {
      const pay = mountPay(m, () => gross, $("#rpTot", m), { method: b.method, discount: b.discount || 0, cash: b.method === "mixed" ? b.cash : null });
      $("[data-x]", m).onclick = close;
      $("#rpOk", m).onclick = async (e) => {
        busy(e.target, true);
        if (await act("bill.repay", { billId: b.id, ...pay.data() }, "Оплата изменена")) close(); else busy(e.target, false);
      };
    }, { side: true });
  }

  function refundDialog(b) {
    const max = billTotal(b) - refunded(b);
    if (max <= 0) return toast("По этому счёту уже всё возвращено", "warn");
    if (!requireShift()) return;
    modal(`<div class="dlg"><h2>Возврат по счёту №${b.no}</h2>
      <div class="summary">Оплачено: <b>${money(billTotal(b))}</b> (${esc(paidHow(b).toLowerCase())}) · можно вернуть: <b>${money(max)}</b></div>
      <label class="f">Сумма возврата</label><input class="input" id="rAmt" type="number" min="1" max="${max}" value="${max}" autofocus>
      <label class="f">Причина (обязательно)</label><input class="input" id="rWhy" maxlength="120">
      <div class="foot"><button class="btn ghost" data-x>Отмена</button><button class="btn danger" id="rOk">Оформить возврат</button></div></div>`, (m) => {
      $("[data-x]", m).onclick = close;
      $("#rOk", m).onclick = async (e) => {
        const amount = Math.round(+$("#rAmt", m).value), reason = $("#rWhy", m).value.trim();
        if (!(amount > 0) || amount > max) return toast(`Сумма от 1 до ${money(max)}`, "bad");
        if (!reason) return toast("Укажите причину", "bad");
        busy(e.target, true);
        if (await act("refund.create", { billId: b.id, amount, reason }, "Возврат оформлен")) close(); else busy(e.target, false);
      };
    });
  }

  /* ---------- Экраны ---------- */
  function viewLogin() {
    const lbl = "display:block;font-weight:800;font-size:14px;margin:12px 0 6px";
    $("#root").innerHTML = `<div class="login"><div class="login-box">
      <a class="logo" href="index.html">${logoMark()}<span>Play<b>Pos</b></span></a>
      <div style="float:right;margin-top:6px">${PPI18N.switcher()}</div><h2 style="margin:18px 0 6px">Вход сотрудника</h2>
      <label style="${lbl}">Логин</label><input class="input" id="ll" autocomplete="username" autocapitalize="off" spellcheck="false" style="width:100%" autofocus>
      <label style="${lbl}">PIN / пароль</label><input class="input" id="lp" type="password" autocomplete="current-password" style="width:100%">
      <button class="btn big" id="lgo">Войти</button>
      ${desktop() ? `<button class="btn ghost sm" id="lfg" style="margin-top:12px">Забыли пароль владельца?</button>` : ""}</div></div>`;
    const go = async () => {
      const b = $("#lgo");
      if (!$("#ll").value.trim() || !$("#lp").value) return toast("Введите логин и пароль", "bad");
      busy(b, true);
      try { await api("login", { login: $("#ll").value, password: $("#lp").value }); await refresh(); markSeen(); ui.route = "floor"; render(); }
      catch (e) { toast(esc(PPI18N.tr(e.message)), "bad"); busy(b, false); }
    };
    $("#lgo").onclick = go;
    const fg = $("#lfg"); if (fg) fg.onclick = ownerResetDialog;
    $("#lp").onkeydown = (e) => { if (e.key === "Enter") go(); };
    $("#ll").onkeydown = (e) => { if (e.key === "Enter") $("#lp").focus(); };
    $("#ll").focus();
  }

  // Сброс пароля владельца по одноразовому коду из PlayPos (только программа для Windows, нужен интернет)
  function ownerResetDialog() {
    modal(`<div class="dlg"><h2>Сброс пароля владельца</h2>
      <p class="note">Позвоните в PlayPos — вам продиктуют одноразовый код (8 цифр). Сотрудникам пароль меняет владелец в «Сотрудниках».</p>
      <label class="f">Код из PlayPos</label><input class="input" id="rsCode" inputmode="numeric" maxlength="12" autocomplete="off" autofocus>
      <label class="f">Новый пароль владельца</label><input class="input" id="rsP1" type="password" autocomplete="new-password" minlength="6">
      <label class="f">Повторите пароль</label><input class="input" id="rsP2" type="password" autocomplete="new-password">
      <div class="foot"><button class="btn ghost" data-x>Отмена</button><button class="btn" id="rsOk">Сменить пароль</button></div></div>`, (m) => {
      $("[data-x]", m).onclick = close;
      $("#rsOk", m).onclick = async (e) => {
        const code = $("#rsCode", m).value.replace(/\s+/g, ""), p1 = $("#rsP1", m).value, p2 = $("#rsP2", m).value;
        if (!/^\d{8}$/.test(code)) return toast("Код — 8 цифр", "bad");
        if (p1.length < 6) return toast("Пароль — минимум 6 символов", "bad");
        if (p1 !== p2) return toast("Пароли не совпадают", "bad");
        busy(e.target, true);
        try {
          const out = await api("owner.reset", { code, password: p1 });
          close(); viewLogin(); $("#ll").value = out.login; $("#lp").focus();
          toast(`${PPI18N.tr("Пароль владельца изменён. Логин")}: ${esc(out.login)}`);
        } catch (err) { toast(esc(PPI18N.tr(err.message)), "bad"); busy(e.target, false); }
      };
    });
  }

  const logoMark = () => `<span class="logo-mark"><svg width="18" height="20" viewBox="0 0 18 20"><path d="M3 2.5c0-1.2 1.3-1.9 2.3-1.3l11 7.5c.9.6.9 2 0 2.6l-11 7.5C4.3 19.4 3 18.7 3 17.5z" fill="#fff"/></svg></span>`;

  function shell(title, actions, body) {
    const u = me(), sh = myShift();
    return `<div class="layout">
      <aside class="side" id="side">
        <div class="logo">${logoMark()}<span>Play<b>Pos</b></span></div>
        ${NAV.filter((n) => !n[3] || can(n[3])).map((n) => `<a class="nav ${ui.route === n[0] ? "on" : ""}" href="#${n[0]}"><span class="em">${n[1]}</span>${n[2]}</a>`).join("")}
        <div class="who"><b>${esc(u.name)}</b>${ROLES[u.role].name}<br>${sh ? `Смена №${sh.no}, открыта в ${hm(sh.openedAt)}` : "Смена не открыта"}
          <div class="row" style="margin-top:8px">${PPI18N.switcher()}${ui.update && ui.update.current ? `<small style="margin-left:auto;opacity:.7">v${esc(ui.update.current)}</small>` : ""}</div></div>
      </aside>
      <main class="main">
        <div class="top"><button class="btn sm ghost menu-btn" id="menu">☰</button><h1>${title}</h1>${actions}</div>
        ${body}
      </main></div>`;
  }

  function card(v) {
    const st = status(v), vip = st === "vip";
    const paid = openBills(v).length === 0 && !overDue(v);
    const label = { ok: "Играет", warn: "Скоро заканчивается", bad: v.overFrom ? "Продолжает по минутам" : "Время вышло — таймер остановлен", vip: "Поминутно" }[st];
    const cont = canContinue(v), going = !!v.overFrom && !v.exitAt;
    return `<div class="card ${st}${going ? " going" : ""}" data-v="${v.id}">
      <div class="head"><h3>${esc(v.child)}${qtyTag(v)}</h3>${vip ? `<span class="chip vip">при выходе</span>` : `<span class="chip ${paid ? "paid" : "open"}">${paid ? "✓ оплачен" : "● не оплачен"}</span>`}</div>
      <div class="time" data-t="${v.id}">${timerText(v)}</div>
      <div class="st">${label}${vip ? ` · <span class="vipsum" data-s="${v.id}">${money(openDue(v))}</span>` : going ? ` · <span class="vipsum" data-s="${v.id}">${money(overDue(v))}</span>` : ""}</div>
      <div class="meta">${vip ? `вход ${hm(v.start)} · ${esc(v.tariffName)} · ${money(v.rate)}/мин` : `${hm(v.start)} → ${hm(v.end)} · ${esc(v.tariffName)}${v.ext.length ? ` · продлений: ${v.ext.length}` : ""}`}</div>
      <div class="acts">
        ${cont ? `<button class="btn sm wide" data-a="cont">▶ Продолжить</button>` : ""}
        ${can("extend") && !vip && !going ? `<button class="btn sm extend wide" data-a="extend">⏩ Продлить</button><button class="btn sm ghost" data-a="less">⏪ Уменьшить</button>` : ""}
        ${can("finish") ? `<button class="btn sm" data-a="finish">Завершить</button>` : ""}
        ${can("pay") && !paid ? `<button class="btn sm sun" data-a="bill">Счёт</button>` : ""}
        ${can("print") ? `<button class="btn sm ghost" data-a="print">Талон</button>` : ""}
      </div></div>`;
  }

  /* Категории площадки — фильтр над списком */
  const CATS = [["all", "Все"], ["bad", "Время вышло"], ["warn", "Скоро заканчивается"], ["ok", "Играет"], ["vip", "Поминутно"], ["unpaid", "Не оплачены"]];
  function inCat(v, c) {
    if (c === "all") return true;
    if (c === "unpaid") return openBills(v).length > 0;
    return status(v) === c;
  }
  function catTabs() {
    const active = S.visits.filter((v) => !v.exitAt);
    return CATS.map(([k, t]) => `<button class="cat cat-${k} ${ui.cat === k ? "on" : ""}" data-c="${k}">${t}<span>${active.filter((v) => inCat(v, k)).length}</span></button>`).join("");
  }

  /* Компактная строка списка — помещается 20–30 детей на одном экране моноблока */
  function row(v) {
    const st = status(v), vip = st === "vip", paid = openBills(v).length === 0 && !overDue(v);
    const hide = 'style="visibility:hidden" tabindex="-1"';
    const cont = canContinue(v), going = !!v.overFrom && !v.exitAt;
    return `<div class="lrow ${st}${going ? " going" : ""}" data-v="${v.id}">
      <span class="dot"></span>
      <div class="nm"><b>${esc(v.child)}${qtyTag(v)}</b><small><span class="cl">${going ? "Продолжает" : waiting(v) ? "Время вышло · ждёт решения" : CATS.find((c) => c[0] === st)[1]}</span> · ${vip
        ? `${hm(v.start)} → · ${esc(v.tariffName)} · ${money(v.rate)}/мин`
        : `${hm(v.start)}–${hm(v.end)} · ${esc(v.tariffName)}${v.ext.length ? " · +" + v.ext.length : ""}`}</small></div>
      <div class="tm" data-t="${v.id}">${timerText(v)}</div>
      ${vip ? `<span class="pd vip" title="Оплата при выходе">⏱</span>` : `<span class="pd ${paid ? "paid" : "open"}" title="${paid ? "Оплачен" : "Не оплачен"}">${paid ? "✓" : "!"}</span>`}
      <div class="ra">
        ${vip ? `<span class="vipcost" title="Сумма на сейчас" data-s="${v.id}">${money(openDue(v))}</span>` : `
        ${going ? `<span class="vipcost over" title="Доплата на сейчас" data-s="${v.id}">${money(overDue(v))}</span>`
          : cont ? `<button class="btn sm" data-a="cont">▶ Продолжить</button>`
          : can("extend") ? `<button class="btn sm ghost" data-a="less" title="Уменьшить время">⏪</button><button class="btn sm extend" data-a="extend">⏩ Продлить</button>` : ""}
        ${can("pay") ? `<button class="btn sm sun" data-a="bill" ${paid ? hide : ""}>Счёт</button>` : ""}`}
        ${can("finish") ? `<button class="btn sm" data-a="finish">Выход</button>` : ""}
        ${can("print") ? `<button class="btn sm ghost" data-a="print" title="Талон">🖨</button>` : ""}
      </div></div>`;
  }

  function floorCards() {
    const q = ui.search.toLowerCase();
    // Новые дети сверху, пришедшие раньше — ниже (цвет строки и так показывает, у кого время вышло)
    const list = S.visits.filter((v) => !v.exitAt && inCat(v, ui.cat) && (!q || v.child.toLowerCase().includes(q)))
      .sort((a, b) => b.start - a.start || Number(b.no) - Number(a.no));
    return list.length ? list.map(ui.layout === "list" ? row : card).join("") : `<div class="empty" style="grid-column:1/-1">${ui.cat === "all" ? "Сейчас на площадке никого нет. Нажмите «Новое посещение»." : "В этой категории сейчас никого нет."}</div>`;
  }

  /* ---------- Обновления программы (версия для Windows) ---------- */
  function updateBanner() {
    const u = ui.update;
    if (!u || u.state !== "ready") return "";
    return `<div class="banner" style="background:#f1efff;color:#3a2d9c">🆕 Загружена новая версия PlayPos ${esc(u.version)}. Обновление займёт около минуты, дети на площадке, таймеры и счета сохранятся.<button class="btn sm" data-upd>Обновить сейчас</button></div>`;
  }
  function updateText(u) {
    if (!u) return "";
    return ({ dev: "Режим разработки — обновления отключены", checking: "Проверяем обновления…", latest: "У вас последняя версия",
      downloading: `Скачивается версия ${esc(u.version || "")}: ${u.percent || 0}%`, ready: `Версия ${esc(u.version || "")} загружена и готова к установке`,
      error: "Не удалось проверить: нет интернета. Программа проверит позже сама", idle: "Проверка начнётся через минуту после запуска" })[u.state] || "";
  }
  async function installUpdate(asked) {
    if (!asked && !confirm(PPI18N.tr("Обновить PlayPos сейчас? Программа закроется примерно на минуту и откроется снова. Данные сохранятся."))) return;
    toast("Сохраняем резервную копию и устанавливаем обновление…");
    await window.PlayPosDesktop.installUpdate();
  }
  function mountUpdate() { document.querySelectorAll("[data-upd]").forEach((b) => (b.onclick = installUpdate)); }

  // Подписка программы (только в версии для Windows): предупреждение за 7 дней и после окончания
  function licenseBanner() {
    const l = S.license;
    if (!l) return "";
    if (!l.ok) return `<div class="banner" style="background:var(--danger-bg);color:#8d1422">⛔ ${esc(l.reason)}. Новые посещения и смены недоступны; дети на площадке и отчёты — доступны.</div>`;
    if (l.daysLeft != null && l.daysLeft <= 7) return `<div class="banner">⏳ Подписка PlayPos заканчивается через ${l.daysLeft} дн. (${new Date(l.until).toLocaleDateString("ru-RU", { timeZone: TZ })}). Продлите, чтобы касса работала без перерыва.</div>`;
    return "";
  }

  function viewFloor() {
    const active = S.visits.filter((v) => !v.exitAt);
    const over = active.filter((v) => status(v) === "bad").length;
    const today = dayKey(now());
    const paidToday = S.bills.filter((b) => b.status === "paid" && dayKey(b.paidAt) === today).reduce((a, b) => a + billTotal(b), 0);
    const unpaid = S.bills.filter((b) => b.status === "open").reduce((a, b) => a + billTotal(b), 0);
    return shell("Площадка",
      `<button class="btn ghost sm" id="snd">${ui.soundCtx && S.settings.sound ? "🔔 Звук включён" : "🔕 Включить звук"}</button>${can("sell") ? `<button class="btn" id="nv">＋ Новое посещение</button>` : ""}`,
      `${licenseBanner()}${updateBanner()}${!myShift() && can("shift") ? `<div class="banner">Смена не открыта — оплату принять нельзя.<button class="btn sm" id="os">Открыть смену</button></div>` : ""}
      <div class="stats">
        <div class="stat"><small>Детей на площадке</small><b>${active.reduce((a, v) => a + qtyOf(v), 0)}</b></div>
        <div class="stat"><small>Просрочено</small><b style="color:${over ? "var(--danger)" : "inherit"}">${over}</b></div>
        <div class="stat"><small>Не оплачено</small><b>${money(unpaid)}</b></div>
        <div class="stat"><small>Получено сегодня</small><b>${can("reports") ? money(paidToday) : "—"}</b></div>
      </div>
      <div class="bar"><input class="input" id="q" placeholder="Поиск по имени" value="${esc(ui.search)}">
        <div class="seg" id="lay"><button data-l="list" class="${ui.layout === "list" ? "on" : ""}">☰ Список</button><button data-l="cards" class="${ui.layout === "cards" ? "on" : ""}">▦ Плитки</button></div></div>
      <div class="cats" id="cats">${catTabs()}</div>
      <div class="${ui.layout === "list" ? "vlist" : "cards"}" id="grid">${floorCards()}</div>`);
  }

  function mountFloor() {
    const nv = $("#nv"); if (nv) nv.onclick = newVisitDialog;
    mountUpdate();
    const os = $("#os"); if (os) os.onclick = openShiftDialog;
    $("#snd").onclick = () => {
      try { ui.soundCtx = ui.soundCtx || new (window.AudioContext || window.webkitAudioContext)(); ui.soundCtx.resume(); } catch (e) {}
      S.settings.sound = true; saveDevice({ sound: true }); beep(); render(); toast("Звук включён — это тестовый сигнал");
    };
    $("#lay").onclick = (e) => {
      const b = e.target.closest("[data-l]"); if (!b) return;
      ui.layout = b.dataset.l; try { localStorage.setItem(LAYOUT, ui.layout); } catch (e) {}
      render();
    };
    $("#cats").onclick = (e) => {
      const b = e.target.closest("[data-c]"); if (!b) return;
      ui.cat = b.dataset.c; $("#cats").innerHTML = catTabs(); $("#grid").innerHTML = floorCards();
    };
    $("#q").oninput = (e) => { ui.search = e.target.value; $("#grid").innerHTML = floorCards(); };
    $("#grid").onclick = (e) => {
      const b = e.target.closest("[data-a]"); if (!b) return;
      const v = S.visits.find((x) => x.id === b.closest("[data-v]").dataset.v);
      ({ extend: extendDialog, less: retariffDialog, cont: continueVisit, finish: finishDialog, bill: (v) => checkoutPanel(v, false), print: printTicket })[b.dataset.a](v);
    };
  }

  function viewVisits() {
    const rows = [...S.visits].sort((a, b) => b.start - a.start).map((v) => {
      const st = status(v), sum = visitBills(v).reduce((a, b) => a + billTotal(b), 0), paid = openBills(v).length === 0;
      const vip = isOpenRate(v);
      return `<tr><td>№${v.no}</td><td><b>${esc(v.child)}</b>${qtyTag(v)}</td><td>${dt(v.start)}</td><td>${vip ? "поминутно" : hm(v.end)}</td><td>${v.exitAt ? hm(v.exitAt) : "—"}</td>
        <td>${st === "done" ? `<span class="tag grey">завершено</span>` : st === "bad" ? `<span class="tag red">просрочено</span>` : `<span class="tag green">на площадке</span>`}</td>
        <td class="num">${money(vip ? openDue(v) : sum)}</td><td>${vip ? `<span class="tag grey">при выходе</span>` : paid ? `<span class="tag green">оплачен</span><br><small>${[...new Set(visitBills(v).map((b) => methodName(b.method)))].join(", ")}</small>` : `<span class="tag red">открыт</span>`}</td>
        <td>${can("print") ? `<button class="btn sm ghost" data-p="${v.id}">Талон</button>` : ""}</td></tr>`;
    }).join("");
    return shell("Посещения", "", `<div class="panel tbl"><table><thead><tr><th>№</th><th>Ребёнок</th><th>Начало</th><th>План. конец</th><th>Выход</th><th>Статус</th><th class="num">Сумма</th><th>Оплата</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`);
  }
  function mountVisits() {
    document.querySelectorAll("[data-p]").forEach((b) => (b.onclick = () => printTicket(S.visits.find((v) => v.id === b.dataset.p))));
  }

  function viewBills() {
    const f = ui.billFilter;
    const list = S.bills.filter((b) => f === "all" || b.status === f).sort((a, b) => b.createdAt - a.createdAt);
    const rows = list.map((b) => {
      const v = S.visits.find((x) => x.id === b.visitId) || {};
      const r = refunded(b);
      return `<tr><td>№${b.no}</td><td>${esc(v.child)}</td><td>${b.items.map((i) => esc(i.title)).join("<br>")}</td><td class="num"><b>${money(billTotal(b))}</b>${r ? `<br><small style="color:var(--danger)">возврат −${money(r)}</small>` : ""}</td>
        <td>${b.status === "paid" ? `<span class="tag green">оплачен</span><br><small>${esc(paidHow(b).toLowerCase())}${b.discount ? ` · ${PPI18N.tr("скидка")} ${money(b.discount)}` : ""} · ${dt(b.paidAt)} · ${esc(staffName(b.paidBy))}</small>` : `<span class="tag red">открыт</span>`}</td>
        <td>${b.status === "open" ? `<button class="btn sm" data-pay="${b.id}">Оплатить</button>` : `${can("print") ? `<button class="btn sm ghost" data-rc="${b.id}">🖨 Чек</button> ` : ""}${canRepay(b) ? `<button class="btn sm ghost" data-rp="${b.id}">Изменить оплату</button> ` : ""}${can("refunds") ? `<button class="btn sm ghost" data-ref="${b.id}">Возврат</button>` : ""}`}</td></tr>`;
    }).join("");
    return shell("Счета", `<div class="seg" id="bf">${[["open", "Открытые"], ["paid", "Оплаченные"], ["all", "Все"]].map(([k, t]) => `<button data-f="${k}" class="${f === k ? "on" : ""}">${t}</button>`).join("")}</div>`,
      `<div class="panel tbl">${rows ? `<table><thead><tr><th>№</th><th>Ребёнок</th><th>Позиции</th><th class="num">Сумма</th><th>Статус</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : `<div class="empty">Счетов нет</div>`}</div>`);
  }
  function mountBills() {
    $("#bf").onclick = (e) => { const b = e.target.closest("[data-f]"); if (b) { ui.billFilter = b.dataset.f; render(); } };
    document.querySelectorAll("[data-pay]").forEach((b) => (b.onclick = () => payDialog([S.bills.find((x) => x.id === b.dataset.pay)])));
    document.querySelectorAll("[data-rc]").forEach((b) => (b.onclick = () => printReceipt([S.bills.find((x) => x.id === b.dataset.rc)])));
    document.querySelectorAll("[data-ref]").forEach((b) => (b.onclick = () => refundDialog(S.bills.find((x) => x.id === b.dataset.ref))));
    document.querySelectorAll("[data-rp]").forEach((b) => (b.onclick = () => repayDialog(S.bills.find((x) => x.id === b.dataset.rp))));
  }

  function viewShifts() {
    const sh = myShift();
    let cur = `<div class="panel"><h2>Моя смена</h2><p>Смена не открыта.</p><button class="btn" id="os">Открыть смену</button></div>`;
    if (sh) {
      const c = shiftCash(sh);
      cur = `<div class="panel"><h2>Смена №${sh.no} · открыта ${dt(sh.openedAt)}</h2>
        <div class="kpis">
          <div class="kpi"><small>Начальный остаток</small><b>${money(sh.openingCash)}</b></div>
          <div class="kpi"><small>Наличные оплаты</small><b>${money(c.cashIn)}</b></div>
          <div class="kpi"><small>Карта (не в кассе)</small><b>${money(c.card)}</b></div>
          <div class="kpi"><small>Возвраты наличными</small><b>−${money(c.ref)}</b></div>
          <div class="kpi"><small>Расходы из кассы</small><b>−${money(c.exp)}</b></div>
          <div class="kpi hl"><small>Ожидается в кассе</small><b>${money(c.expected)}</b></div>
          <div class="kpi"><small>Детей принято</small><b>${shiftSummary(sh).kids}</b></div>
          <div class="kpi"><small>Выручка смены</small><b>${money(shiftSummary(sh).revenue)}</b></div>
        </div>
        ${can("print") || can("shift") ? `<button class="btn sm ghost" data-sp="${sh.id}" style="margin-top:12px">🖨 Отчёт смены сейчас</button>` : ""}
        <label style="display:block;font-weight:800;margin:16px 0 6px">Фактически наличных в кассе</label>
        <div class="row"><input class="input" id="cc" type="number" min="0" step="1000" placeholder="${c.expected}"><button class="btn" id="cs">Закрыть смену</button></div>
        <p style="color:var(--muted);font-size:13px">Дети на площадке и открытые счета не пропадают после закрытия смены — их продолжит следующая смена.</p></div>`;
    }
    const rows = [...S.shifts].reverse().map((s) => {
      const c = shiftSummary(s), diff = s.closedAt ? s.countedCash - c.expected : null;
      return `<tr><td>№${s.no}</td><td>${esc(staffName(s.staffId))}</td><td>${dt(s.openedAt)}</td><td>${s.closedAt ? dt(s.closedAt) : `<span class="tag green">открыта</span>`}</td>
        <td class="num">${c.kids}</td><td class="num"><b>${money(c.revenue)}</b></td>
        <td class="num">${money(c.cashIn)}</td><td class="num">${money(c.card)}</td><td class="num">${money(c.expected)}</td>
        <td class="num">${s.closedAt ? money(s.countedCash) : "—"}</td><td class="num">${diff === null ? "—" : `<b style="color:${diff ? "var(--danger)" : "var(--ok)"}">${diff > 0 ? "+" : ""}${money(diff)}</b>`}</td>
        <td><button class="btn sm ghost" data-sp="${s.id}" title="Печать отчёта смены">🖨</button></td></tr>`;
    }).join("");
    return shell("Смены", "", cur + `<div class="panel tbl"><h2>История смен</h2><table><thead><tr><th>№</th><th>Кассир</th><th>Открыта</th><th>Закрыта</th><th class="num">Детей</th><th class="num">Выручка</th><th class="num">Наличные</th><th class="num">Карта</th><th class="num">Ожидалось</th><th class="num">Факт</th><th class="num">Расхождение</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`);
  }
  function mountShifts() {
    const os = $("#os"); if (os) os.onclick = openShiftDialog;
    const cs = $("#cs");
    if (cs) cs.onclick = async () => {
      const v = $("#cc").value;
      if (v === "") return toast("Введите фактическую сумму наличных", "bad");
      busy(cs, true);
      const id = myShift().id;
      const out = await act("shift.close", { countedCash: Math.round(+v) });
      if (!out) return busy(cs, false);
      toast(out.diff === 0 ? "Смена закрыта, касса сошлась ✓" : `Смена закрыта. Расхождение: ${money(out.diff)}`, out.diff ? "warn" : "");
      // отчёт о закрытии смены печатается сам, как чек (выключается тем же переключателем «Печатать чек после оплаты»)
      const closed = S.shifts.find((x) => x.id === id);
      if (closed && S.settings.autoReceipt !== false) printShiftReport(closed);
    };
    document.querySelectorAll("[data-sp]").forEach((b) => (b.onclick = () => { const x = S.shifts.find((s) => s.id === b.dataset.sp); if (x) printShiftReport(x); }));
  }

  function viewExpenses() {
    const rows = [...S.expenses].sort((a, b) => b.at - a.at).map((e) => `<tr><td>${dt(e.at)}</td><td>${esc(e.category)}</td><td>${esc(e.comment)}</td><td>${e.source === "cash" ? "Касса смены" : "Другой источник"}</td><td>${esc(staffName(e.staffId))}</td><td class="num"><b>${money(e.amount)}</b></td></tr>`).join("");
    return shell("Расходы", `<button class="btn" id="ax">＋ Добавить расход</button>`,
      `<div class="panel tbl">${rows ? `<table><thead><tr><th>Дата</th><th>Категория</th><th>Комментарий</th><th>Источник</th><th>Автор</th><th class="num">Сумма</th></tr></thead><tbody>${rows}</tbody></table>` : `<div class="empty">Расходов пока нет</div>`}</div>`);
  }

  /* ---------- Отчёты: любой период (считает сервер по всей базе), диаграммы, печать ---------- */
  const isoDay = (t) => new Date(t).toLocaleDateString("sv-SE", { timeZone: TZ }); // ГГГГ-ММ-ДД по Ташкенту
  const shortDay = (iso) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
  function periodRange() {
    const t = now(), today = isoDay(t), first = today.slice(0, 8) + "01";
    const prevLast = isoDay(Date.parse(first + "T12:00:00Z") - 86400000);
    return ({
      today: [today, today], yesterday: [isoDay(t - 86400000), isoDay(t - 86400000)], week: [isoDay(t - 6 * 86400000), today],
      month: [first, today], lastMonth: [prevLast.slice(0, 8) + "01", prevLast],
      custom: [ui.repFrom || first, ui.repTo || today],
    })[ui.period] || [today, today];
  }
  const PERIODS = [["today", "Сегодня"], ["yesterday", "Вчера"], ["week", "7 дней"], ["month", "Этот месяц"], ["lastMonth", "Прошлый месяц"], ["custom", "Даты"]];
  async function loadReport() {
    const [from, to] = periodRange(), key = `${from}|${to}|${ui.repStaff || "all"}`;
    ui.repKey = key; ui.repLoading = true;
    try {
      const r = await api("report.range", { from, to, staffId: ui.repStaff || "all" });
      if (ui.repKey === key) { ui.rep = r; ui.repFor = key; }
    } catch (e) { toast(esc(PPI18N.tr(e.message)), "bad"); }
    ui.repLoading = false;
    if (ui.route === "reports") render();
  }

  // Столбчатая диаграмма (SVG): одна или две серии стопкой, подсказка при наведении, подписи осей текстом
  const SERIES = { cash: ["var(--chart-1)", "Наличные"], card: ["var(--chart-2)", "Карта"], kids: ["var(--chart-1)", "Детей"], sum: ["var(--chart-1)", "Выручка"] };
  function barChart(rows, keys, fmt, label) {
    if (!rows.length) return `<div class="empty">Нет данных за период</div>`;
    const W = 720, H = 220, L = 8, B = 26, T = 10, max = Math.max(1, ...rows.map((r) => keys.reduce((a, k) => a + r[k], 0)));
    const bw = (W - L * 2) / rows.length, gap = Math.min(6, bw * 0.25), every = Math.ceil(rows.length / 16);
    const y = (v) => ((H - B - T) * v) / max;
    const bars = rows.map((r, i) => {
      let base = H - B, segs = "";
      keys.forEach((k, j) => {
        const h = y(r[k]); if (h <= 0) return;
        const top = j === keys.length - 1 || keys.slice(j + 1).every((kk) => !r[kk]);
        segs += `<rect x="${(L + i * bw + gap / 2).toFixed(1)}" y="${(base - h).toFixed(1)}" width="${(bw - gap).toFixed(1)}" height="${Math.max(0, h - (j ? 2 : 0)).toFixed(1)}" rx="${top ? 3 : 0}" fill="${SERIES[k][0]}"/>`;
        base -= h;
      });
      const tip = `${r.label}: ` + keys.map((k) => `${PPI18N.tr(SERIES[k][1])} ${fmt(r[k])}`).join(" · ") + (keys.length > 1 ? ` · ${PPI18N.tr("всего")} ${fmt(keys.reduce((a, k) => a + r[k], 0))}` : "");
      return `<g class="bar" data-tip="${esc(tip)}"><rect x="${(L + i * bw).toFixed(1)}" y="${T}" width="${bw.toFixed(1)}" height="${H - B - T}" fill="transparent"/>${segs}` +
        (i % every === 0 ? `<text x="${(L + i * bw + bw / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${esc(r.label)}</text>` : "") + `</g>`;
    }).join("");
    const legend = keys.length > 1 ? `<div class="legend">${keys.map((k) => `<span><i style="background:${SERIES[k][0]}"></i>${SERIES[k][1]}</span>`).join("")}</div>` : "";
    return `<div class="chart-head">${legend}<span class="ymax">${PPI18N.tr("макс.")} ${fmt(max)}</span></div><div class="chart" role="img" aria-label="${esc(label)}"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <line x1="${L}" x2="${W - L}" y1="${H - B}" y2="${H - B}" class="axis"/>${bars}</svg><div class="tip" hidden></div></div>`;
  }
  function mountCharts() {
    document.querySelectorAll(".chart").forEach((c) => {
      const tip = c.querySelector(".tip");
      c.onmousemove = (e) => {
        const g = e.target.closest(".bar"); if (!g) { tip.hidden = true; return; }
        tip.textContent = g.dataset.tip; tip.hidden = false;
        const r = c.getBoundingClientRect();
        tip.style.left = Math.min(r.width - tip.offsetWidth - 4, Math.max(4, e.clientX - r.left - tip.offsetWidth / 2)) + "px";
        tip.style.top = Math.max(0, e.clientY - r.top - 44) + "px";
      };
      c.onmouseleave = () => (tip.hidden = true);
    });
  }
  // Дни периода по порядку (с нулями), а для длинного периода — по месяцам
  function dayRows(from, to, list, keys) {
    const by = {}; list.forEach((x) => (by[x.d] = x));
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
    const rows = [];
    for (let i = 0; i < days; i++) {
      const d = isoDay(Date.parse(from + "T12:00:00Z") + i * 86400000), src = by[d] || {};
      if (days > 62) {
        const m = d.slice(0, 7), last = rows[rows.length - 1];
        const r = last && last.m === m ? last : (rows.push({ m, label: `${m.slice(5, 7)}.${m.slice(2, 4)}`, ...Object.fromEntries(keys.map((k) => [k, 0])) }), rows[rows.length - 1]);
        keys.forEach((k) => (r[k] += src[k] || 0));
      } else rows.push({ label: shortDay(d), ...Object.fromEntries(keys.map((k) => [k, src[k] || 0])) });
    }
    return rows;
  }

  function viewReports() {
    const [from, to] = periodRange(), key = `${from}|${to}|${ui.repStaff || "all"}`;
    if (ui.repFor !== key && !(ui.repLoading && ui.repKey === key)) setTimeout(loadReport);
    const who = ui.repStaff || "all";
    const staffOpts = `<select class="input" id="rs" style="padding:8px 10px"><option value="all">Все кассиры</option>${S.staff.map((u) => `<option value="${u.id}" ${who === u.id ? "selected" : ""}>${esc(u.name)}</option>`).join("")}</select>`;
    const dates = ui.period === "custom" ? `<div class="row dates"><label>с <input class="input" type="date" id="rFrom" value="${from}" max="${isoDay(now())}"></label><label>по <input class="input" type="date" id="rTo" value="${to}" max="${isoDay(now())}"></label></div>` : "";
    const head = `<button class="btn sm ghost" id="prRep">🖨 Печать отчёта</button>${staffOpts}<div class="seg wrap" id="pf">${PERIODS.map(([k, t]) => `<button data-f="${k}" class="${ui.period === k ? "on" : ""}">${t}</button>`).join("")}</div>`;
    const r = ui.repFor === key ? ui.rep : null;
    const title = from === to ? new Date(Date.parse(from + "T12:00:00Z")).toLocaleDateString("ru-RU", { day: "2-digit", month: "long", year: "numeric" }) : `${shortDay(from)}.${from.slice(0, 4)} – ${shortDay(to)}.${to.slice(0, 4)}`;
    if (!r) return shell("Отчёты", head, `${dates}<div class="panel"><div class="empty">Считаем отчёт…</div></div>`);
    const mo = r.money, vi = r.visits, total = mo.cash + mo.card;
    const cashierRows = r.cashiers.map((c) => `<tr><td><b>${esc(staffName(c.id))}</b></td><td class="num">${c.bills}</td><td class="num">${money(c.cash)}</td><td class="num">${money(c.card)}</td><td class="num">${c.refunds ? "−" + money(c.refunds) : "—"}</td><td class="num"><b>${money(c.cash + c.card - c.refunds)}</b></td></tr>`).join("");
    const shiftRows = r.shifts.map((s) => {
      const diff = s.closedAt ? s.counted - s.expected : null;
      return `<tr><td>№${s.no}</td><td>${esc(staffName(s.staffId))}</td><td>${dt(s.openedAt)} – ${s.closedAt ? dt(s.closedAt) : `<span class="tag green">открыта</span>`}</td>
        <td class="num">${s.kids}</td><td class="num">${money(s.cash)}</td><td class="num">${money(s.card)}</td><td class="num">${money(s.expected)}</td>
        <td class="num">${s.closedAt ? money(s.counted) : "—"}</td><td class="num">${diff === null ? "—" : `<b style="color:${diff ? "var(--danger)" : "var(--ok)"}">${diff > 0 ? "+" : ""}${money(diff)}</b>`}</td></tr>`;
    }).join("");
    const payRows = r.payments.map((b) => `<tr><td>${dt(b.at)}</td><td>${esc(b.child)}${b.qty > 1 ? ` <span class="qtag">👧×${b.qty}</span>` : ""}</td><td>№${b.no}<br><small>${esc(b.items)}</small></td><td>${esc(staffName(b.by))}</td>
      <td><span class="tag ${b.method === "cash" ? "green" : ""}">${{ cash: "💵", card: "💳", mixed: "💵💳" }[b.method] || ""} ${esc(paidHow(b))}</span>${b.discount ? `<br><small>${PPI18N.tr("скидка")} ${money(b.discount)}</small>` : ""}</td><td class="num"><b>${money(b.cash + b.card)}</b></td></tr>`).join("");
    // Тарифы: сколько детей и на какую сумму (входной тариф), по убыванию выручки
    const tlist = [...r.tariffs].sort((a, b) => b.sum - a.sum || b.kids - a.kids), maxT = Math.max(1, ...tlist.map((t) => t.sum));
    const tariffBars = tlist.map((t) => `<div class="hbar wide" title="${esc(t.name)}: ${t.kids} · ${money(t.sum)}"><span>${esc(t.name)}</span><div><i style="width:${(100 * t.sum / maxT).toFixed(1)}%"></i></div><b>${money(t.sum)}</b><small>👧 ${t.kids}</small></div>`).join("");
    // Дни недели: где выручка выше и ниже
    const WD = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"], WDF = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"];
    const wdRows = r.weekdays.map((x) => ({ label: PPI18N.tr(WD[x.w - 1]), sum: x.sum }));
    const withSales = r.weekdays.filter((x) => x.sum > 0);
    const best = withSales.length ? withSales.reduce((a, b) => (b.sum > a.sum ? b : a)) : null, worst = withSales.length > 1 ? withSales.reduce((a, b) => (b.sum < a.sum ? b : a)) : null;
    const wdTable = `<table class="wd"><thead><tr><th>День недели</th><th class="num">Выручка</th><th class="num">Оплат</th><th class="num">Детей</th></tr></thead><tbody>${r.weekdays.map((x) =>
      `<tr class="${best && x.w === best.w ? "best" : worst && x.w === worst.w ? "worst" : ""}"><td>${PPI18N.tr(WDF[x.w - 1])}${best && x.w === best.w ? " ▲" : worst && x.w === worst.w ? " ▼" : ""}</td><td class="num"><b>${money(x.sum)}</b></td><td class="num">${x.bills}</td><td class="num">${x.kids}</td></tr>`).join("")}</tbody></table>`;
    const hoursSeen = r.hours.map((h) => h.h), hFrom = Math.min(...hoursSeen, 9), hTo = Math.max(...hoursSeen, 21);
    const hourRows = []; for (let h = hFrom; h <= hTo; h++) hourRows.push({ label: String(h).padStart(2, "0") + ":00", kids: (r.hours.find((x) => x.h === h) || {}).kids || 0 });
    const multi = from !== to;
    return shell("Отчёты", head,
      `${dates}<div class="panel"><h2>${esc(title)}${who === "all" ? "" : " — " + esc(staffName(who))}</h2><div class="kpis">
        <div class="kpi hl"><small>Получено всего</small><b>${money(total)}</b></div>
        <div class="kpi"><small>💵 Наличные</small><b>${money(mo.cash)}</b></div>
        <div class="kpi"><small>💳 Карта</small><b>${money(mo.card)}</b></div>
        <div class="kpi"><small>Детей пришло</small><b>${vi.kids}</b>${vi.kids !== vi.visits ? `<small>${vi.visits} посещ.</small>` : ""}</div>
        <div class="kpi"><small>Средний счёт</small><b>${money(mo.bills ? total / mo.bills : 0)}</b></div>
        <div class="kpi"><small>в т.ч. продления</small><b>${money(mo.ext)}</b></div>
        <div class="kpi"><small>Скидки</small><b>${mo.discount ? "−" + money(mo.discount) : "—"}</b></div>
        <div class="kpi"><small>Возвраты</small><b>${mo.refunds ? "−" + money(mo.refunds) : "—"}</b></div>
        <div class="kpi"><small>Расходы</small><b>${mo.expenses ? "−" + money(mo.expenses) : "—"}</b></div>
        <div class="kpi"><small>Результат по внесённым расходам</small><b>${money(total - mo.refunds - mo.expenses)}</b></div>
      </div><p style="color:var(--muted);font-size:13px">«Результат по внесённым расходам» — не чистая прибыль: учтены только расходы, внесённые в программу. Сейчас на площадке: <b>${vi.floor}</b> · открытые неоплаченные счета: <b>${money(mo.unpaid)}</b>.</p></div>
      ${multi ? `<div class="grid2">
        <div class="panel"><h2>Выручка по дням</h2>${barChart(dayRows(from, to, r.days, ["cash", "card"]), ["cash", "card"], money, "Выручка по дням")}</div>
        <div class="panel"><h2>Дети по дням</h2>${barChart(dayRows(from, to, r.kidsDays, ["kids"]), ["kids"], String, "Дети по дням")}</div></div>` : ""}
      ${multi ? `<div class="grid2">
        <div class="panel"><h2>Выручка по дням недели</h2>${best ? `<p class="note" style="margin-top:-6px">Больше всего — <b>${PPI18N.tr(WDF[best.w - 1])}</b> (${money(best.sum)})${worst ? `, меньше всего — <b>${PPI18N.tr(WDF[worst.w - 1])}</b> (${money(worst.sum)})` : ""}.</p>` : ""}${barChart(withSales.length ? wdRows : [], ["sum"], money, "Выручка по дням недели")}</div>
        <div class="panel tbl"><h2>Дни недели — цифры</h2>${wdTable}</div></div>` : ""}
      <div class="grid2">
        <div class="panel"><h2>Когда приходят дети</h2><p class="note" style="margin-top:-6px">Сколько детей пришло в каждый час — видно часы пик.</p>${barChart(r.hours.length ? hourRows : [], ["kids"], String, "Дети по часам")}</div>
        <div class="panel"><h2>Какие тарифы продаются больше</h2>${tariffBars ? `<div class="hbars">${tariffBars}</div><p class="note">Выручка по входному тарифу (без продлений) и сколько детей его брали.</p>` : `<div class="empty">Нет данных</div>`}</div></div>
      <div class="panel tbl"><h2>Касса по кассирам</h2>${cashierRows ? `<table><thead><tr><th>Кассир</th><th class="num">Оплат</th><th class="num">💵 Наличные</th><th class="num">💳 Карта</th><th class="num">Возвраты</th><th class="num">Итого</th></tr></thead><tbody>${cashierRows}</tbody>
        <tfoot><tr><td><b>Всего</b></td><td class="num"><b>${mo.bills}</b></td><td class="num"><b>${money(mo.cash)}</b></td><td class="num"><b>${money(mo.card)}</b></td><td class="num"><b>${mo.refunds ? "−" + money(mo.refunds) : "—"}</b></td><td class="num"><b>${money(total - mo.refunds)}</b></td></tr></tfoot></table>` : "Нет оплат за период"}</div>
      <div class="panel tbl"><h2>Смены и сверка кассы</h2>${shiftRows ? `<table><thead><tr><th>Смена</th><th>Кассир</th><th>Время</th><th class="num">Детей</th><th class="num">Наличные</th><th class="num">Карта</th><th class="num">Ожидалось в кассе</th><th class="num">Факт</th><th class="num">Расхождение</th></tr></thead><tbody>${shiftRows}</tbody></table>` : "Нет смен за период"}</div>
      <div class="panel"><h2>Посещения</h2><div class="kpis">
        <div class="kpi"><small>Детей пришло</small><b>${vi.kids}</b></div><div class="kpi"><small>Детей ушло</small><b>${vi.left}</b></div>
        <div class="kpi"><small>Сейчас на площадке</small><b>${vi.floor}</b></div><div class="kpi"><small>Продлений</small><b>${vi.ext}</b></div></div></div>
      <div class="panel tbl"><h2>Все оплаты${r.payments.length >= 300 ? ` <small style="color:var(--muted)">(последние 300)</small>` : ""}</h2>${payRows ? `<table><thead><tr><th>Время</th><th>Ребёнок</th><th>Счёт</th><th>Кассир</th><th>Способ</th><th class="num">Сумма</th></tr></thead><tbody>${payRows}</tbody></table>` : "Нет оплат за период"}</div>
      <div class="panel tbl"><h2>Журнал действий</h2><table><tbody>${S.log.slice(0, 25).map((l) => `<tr><td>${dt(l.at)}</td><td>${esc(staffName(l.staffId))}</td><td><b>${esc(l.action)}</b></td><td>${esc(l.detail)}</td></tr>`).join("") || "<tr><td>Пока пусто</td></tr>"}</tbody></table></div>`);
  }
  // Отчёт за выбранный период (с фильтром по кассиру) — на чековый принтер
  function printDayReport() {
    const r = ui.rep; if (!r) return;
    const who = ui.repStaff || "all", mo = r.money;
    const per = r.from === r.to ? new Date(Date.parse(r.from + "T12:00:00Z")).toLocaleDateString("ru-RU") : `${shortDay(r.from)}.${r.from.slice(0, 4)} – ${shortDay(r.to)}.${r.to.slice(0, 4)}`;
    sendToPrinter([
      R.title(S.settings.venue), R.center("Отчёт"), R.center(per), ...(who !== "all" ? [R.center(`Кассир: ${staffName(who)}`)] : []), R.hr(),
      R.row("Детей пришло", String(r.visits.kids)), ...(r.visits.visits !== r.visits.kids ? [R.row("Посещений", String(r.visits.visits))] : []), R.row("Оплаченных счетов", String(mo.bills)), R.hr(),
      R.big("ВЫРУЧКА", money(mo.cash + mo.card)), R.row("Наличные", money(mo.cash)), R.row("Карта", money(mo.card)),
      ...(mo.discount ? [R.row("Скидки", "−" + money(mo.discount))] : []), ...(mo.refunds ? [R.row("Возвраты", "−" + money(mo.refunds))] : []), ...(mo.expenses ? [R.row("Расходы", "−" + money(mo.expenses))] : []), R.hr(),
      ...(who === "all" && r.cashiers.length ? [R.text("По кассирам:"), ...r.cashiers.map((c) => R.row(staffName(c.id), money(c.cash + c.card))), R.hr()] : []),
      R.center(`Напечатано ${dt(now())}`),
    ]);
  }

  function mountReports() {
    $("#prRep").onclick = printDayReport;
    $("#pf").onclick = (e) => { const b = e.target.closest("[data-f]"); if (b) { ui.period = b.dataset.f; render(); } };
    $("#rs").onchange = (e) => { ui.repStaff = e.target.value; render(); };
    const f = $("#rFrom"), t = $("#rTo");
    if (f) f.onchange = () => { ui.repFrom = f.value; if (ui.repTo && ui.repTo < f.value) ui.repTo = f.value; render(); };
    if (t) t.onchange = () => { ui.repTo = t.value; if (ui.repFrom && ui.repFrom > t.value) ui.repFrom = t.value; render(); };
    mountCharts();
  }

  function viewTariffs() {
    const list = [...S.tariffs].sort((a, b) => a.archived - b.archived || a.perMinute - b.perMinute || a.minutes - b.minutes);
    const useName = { both: "вход и продление", base: "только вход", ext: "только продление" };
    return shell("Тарифы", `<button class="btn" id="at">＋ Новый тариф</button>`,
      `<div class="panel"><h2>Ваши тарифы</h2><div class="tariffs">${list.map((t) => `<div class="tariff ${t.archived ? "arch" : ""}">
        <div class="mins">${t.perMinute ? "VIP" : t.minutes >= 60 && t.minutes % 60 === 0 ? t.minutes / 60 + " ч" : t.minutes + " мин"}</div>
        <b>${esc(t.name)}</b><div class="pr">${tariffPrice(t)}</div>
        <small style="color:var(--muted)">${t.perMinute ? "поминутно, оплата при выходе" : `${useName[t.use]} · ${money(t.price / t.minutes)}/мин`}</small>
        <div class="row" style="margin-top:6px">${t.archived ? `<button class="btn sm ghost" data-r="${t.id}">Вернуть</button>` : `<button class="btn sm ghost" data-e="${t.id}">Изменить</button><button class="btn sm ghost" data-ar="${t.id}">В архив</button>`}</div>
      </div>`).join("")}</div>
      <p style="color:var(--muted);font-size:13px">Тарифы не удаляются, а архивируются: история посещений и счетов сохраняет цену на момент продажи.</p></div>
      <div class="panel"><h2>Готовые шаблоны</h2><p style="color:var(--muted);margin-top:-6px">Типичные схемы игровых площадок. Добавьте и поправьте цены под свой рынок.</p>
        <div class="presets">${PRESETS.map((p, i) => `<div class="preset"><h4>${p.name}</h4><p>${p.desc}</p><div style="font-size:13px;margin-bottom:10px">${p.items.map((x) => `${x[0]} — ${money(x[2])}`).join("<br>")}</div><button class="btn sm" data-pr="${i}">Добавить набор</button></div>`).join("")}</div></div>`);
  }
  function mountTariffs() {
    $("#at").onclick = () => tariffDialog();
    const t = (x) => S.tariffs.find((y) => y.id === x);
    document.querySelectorAll("[data-e]").forEach((b) => (b.onclick = () => tariffDialog(t(b.dataset.e))));
    document.querySelectorAll("[data-ar]").forEach((b) => (b.onclick = () => act("tariff.archive", { id: b.dataset.ar, archived: true })));
    document.querySelectorAll("[data-r]").forEach((b) => (b.onclick = () => act("tariff.archive", { id: b.dataset.r, archived: false })));
    document.querySelectorAll("[data-pr]").forEach((b) => (b.onclick = () => {
      const p = PRESETS[+b.dataset.pr];
      act("tariff.addMany", { title: p.name, items: p.items.map(([name, minutes, price, use]) => ({ name, minutes, price, use: use || "both" })) }, `Набор «${p.name}» добавлен`);
    }));
  }

  function viewStaff() {
    return shell("Сотрудники", `<button class="btn" id="as">＋ Добавить сотрудника</button>`,
      `<div class="banner info">Откройте сотрудника, чтобы включить или выключить нужные права. Выключатель на карточке — блокировка входа.</div>
      <div class="staff">${S.staff.map((u) => {
        const on = PERMS.filter((p) => u.role === "owner" || u.perms[p[1]]);
        const self = u.id === S.currentUserId;
        return `<div class="person ${u.active ? "" : "off"}">
          <div class="row"><span class="ava">${esc(PPI18N.tr(u.name)[0])}</span><div style="flex:1"><b style="font-size:17px">${esc(u.name)}</b><br><small style="color:var(--muted)">${ROLES[u.role].name} · ${esc(u.login)}</small></div>
            <label class="switch" title="${u.active ? "Активен" : "Заблокирован"}"><input type="checkbox" data-act="${u.id}" ${u.active ? "checked" : ""} ${u.role === "owner" || self ? "disabled" : ""}><span></span></label></div>
          <div class="perms-mini">${on.map((p) => `<span class="tag green">${p[2]}</span>`).join("")}${on.length === PERMS.length ? "" : PERMS.filter((p) => !on.includes(p)).map((p) => `<span class="tag grey">${p[2]}</span>`).join("")}</div>
          <button class="btn sm ghost" data-ed="${u.id}">Открыть и настроить доступ</button></div>`;
      }).join("")}</div>`);
  }
  function mountStaff() {
    $("#as").onclick = () => staffDialog();
    document.querySelectorAll("[data-ed]").forEach((b) => (b.onclick = () => staffDialog(S.staff.find((u) => u.id === b.dataset.ed))));
    document.querySelectorAll("[data-act]").forEach((c) => (c.onchange = () => act("staff.active", { id: c.dataset.act, active: c.checked }, "Сохранено")));
  }

  // Сотрудник: кто вошёл, принтер, выход из кассы и сайт PlayPos — видно всем, у кого нет права на настройки площадки
  function accountPanel() {
    const u = me(), sh = myShift();
    return `<div class="panel"><div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:10px"><h2 style="margin:0">Сотрудник</h2>${printerChip()}</div>
      <p><b>${esc(u.name)}</b> · ${ROLES[u.role].name} · ${sh ? `смена №${sh.no}, открыта в ${hm(sh.openedAt)}` : "смена не открыта"}</p>
      <div class="row" style="flex-wrap:wrap;gap:8px"><button class="btn ghost" id="logout">Выйти из кассы</button>
        <a class="btn ghost" href="https://playpos-dusky.vercel.app/" target="_blank" rel="noopener">🌐 Сайт PlayPos</a></div>
      <p class="note">Выход нужен при смене кассира: следующий сотрудник входит своим логином. Дети на площадке и таймеры при этом не останавливаются.</p></div>`;
  }

  function viewSettings() {
    if (!can("settings")) return shell("Настройки", "", accountPanel());
    let pal = "jungle"; try { pal = localStorage.getItem(PALETTE) || pal; } catch (e) {}
    const st = S.settings;
    const printersPanel = desktop() ? `<div class="panel"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Принтеры</h2>
        <div class="row"><button class="btn sm ghost" id="prRefresh">↻ Обновить</button><button class="btn sm ghost" id="prWin">Настройки принтеров Windows</button></div></div>
        <p class="note">Выберите принтер для чеков и нажмите «Тестовый чек». Состояние обновляется само каждые 10 секунд. Новый принтер: подключите его, установите драйвер (бумага 80 мм, поля 0) и нажмите «Обновить».</p>
        <div class="tbl"><table><thead><tr><th>Чеки</th><th>Принтер</th><th>Состояние</th><th></th></tr></thead><tbody id="prList">${printerRows()}</tbody></table></div></div>` : "";
    const updatePanel = desktop() && window.PlayPosDesktop.updateState ? `<div class="panel"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Обновления</h2>
        <div class="row"><button class="btn sm ghost" id="updCheck">↻ Проверить</button><button class="btn sm" id="updAll" ${ui.updWanted ? "disabled" : ""}>${ui.updWanted ? "⏳ Обновляем…" : "⬇ Обновить программу"}</button></div></div>
        <p>Версия программы: <b>${esc((ui.update && ui.update.current) || "")}</b> · <span id="updText">${updateText(ui.update)}</span></p>
        <p class="note">«Обновить программу» — сразу проверить, скачать и установить новую версию (нужен интернет; программа закроется примерно на минуту, данные сохранятся). Кроме того, PlayPos сам проверяет обновления каждые 4 часа и скачивает их в фоне.</p></div>` : "";
    return shell("Настройки", "", `${accountPanel()}${printersPanel}${updatePanel}<div class="grid2">
      <div class="panel"><h2>Площадка</h2>
        <label style="display:block;font-weight:800;margin:6px 0">Название (печатается на талоне)</label><input class="input" id="stV" value="${esc(st.venue)}" style="width:100%">
        <label style="display:block;font-weight:800;margin:14px 0 6px">Ширина бумаги принтера</label>
        <div class="seg" id="stP"><button data-v="58" class="${st.paper === "58" ? "on" : ""}">58 мм</button><button data-v="80" class="${st.paper === "80" ? "on" : ""}">80 мм</button></div>
        <label style="display:block;font-weight:800;margin:14px 0 6px">Способ печати</label>
        <div class="seg" id="stM"><button data-m="windows" class="${st.printMode !== "usb" ? "on" : ""}">Windows (драйвер)</button><button data-m="usb" class="${st.printMode === "usb" ? "on" : ""}">USB напрямую</button></div>
        <div id="usbBox" class="summary" style="${st.printMode === "usb" ? "" : "display:none"}">
          ${PPPrinter.supported() ? `<div>Принтер: <b id="usbName">${esc((PPPrinter.saved() || {}).name || "не подключён")}</b></div>
          <div class="row" style="margin:8px 0"><button class="btn sm" id="usbConn">Подключить принтер</button><button class="btn sm ghost" id="usbTest">Тестовый чек</button></div>
          <div class="row">Кодовая страница (ESC t) <input class="input" id="stCp" type="number" min="0" max="255" value="${st.codepage ?? 17}" style="width:90px"></div>
          <label class="row" style="margin-top:8px"><input type="checkbox" id="stDr" ${st.drawer ? "checked" : ""}> Открывать денежный ящик при оплате наличными</label>` : `<b>Этот браузер не поддерживает USB-печать — откройте кассу в Chrome или Edge.</b>`}
          <p class="note">Перед подключением замените драйвер принтера на WinUSB программой Zadig (как в Clopos). После этого обычная печать Windows на этот принтер работать не будет.</p>
        </div>
        <label class="perm" style="margin-top:14px"><div><b>Печатать чек после оплаты</b><small>Чек выходит сразу, когда кассир подтверждает оплату</small></div><span class="switch"><input type="checkbox" id="stR" ${st.autoReceipt !== false ? "checked" : ""}><span></span></span></label>
        <label style="display:block;font-weight:800;margin:14px 0 6px">Предупреждать за, минут</label><input class="input" id="stW" type="number" min="1" max="30" value="${st.warn}">
        <label style="display:block;font-weight:800;margin:14px 0 6px">Доплата за просрочку, сум за 1 минуту</label><input class="input" id="stO" type="number" min="0" step="100" value="${Number.isInteger(st.overRate) ? st.overRate : ""}" placeholder="как в поминутном тарифе: ${money(overRate())}">
        <p class="note">Когда время вышло, при нажатии «Счёт» или «Выход» доплата за каждую начатую минуту добавляется сама. Пустое поле — цена из поминутного тарифа, 0 — не начислять.</p>
        <div class="row" style="margin-top:16px"><button class="btn" id="stSave">Сохранить</button></div></div>
      <div class="panel"><h2>Цвета бренда</h2>
        <div class="presets">${[["sunny", "Солнечная площадка", "#ff7a00"], ["candy", "Конфетти", "#7b5cff"], ["jungle", "Джунгли", "#0fb5a5"], ["night", "Ночь (как на макете)", "#2f62f0"]].map(([k, n, c]) => `<button class="pick ${pal === k ? "on" : ""}" data-pal="${k}"><span style="display:inline-block;width:18px;height:18px;border-radius:50%;background:${c};vertical-align:middle"></span> <b style="display:inline">${n}</b></button>`).join("")}</div>
        <p class="note" style="margin-top:20px">Название площадки и время предупреждения общие для всех касс. Принтер, бумага и печать чека настраиваются на каждом компьютере отдельно.</p></div></div>`);
  }
  function mountSettings() {
    $("#logout").onclick = async () => {
      if (!confirm(PPI18N.tr("Выйти из кассы? Чтобы продолжить работу, нужно будет снова ввести логин и пароль."))) return;
      try { await api("logout"); } catch (e) {} S = null; close(); render();
    };
    if (desktop()) loadPrinters();
    if (!can("settings")) return;
    let paper = S.settings.paper, mode = S.settings.printMode || "windows";
    mountUpdate();
    const uc = $("#updCheck"); if (uc) uc.onclick = async () => { uc.disabled = true; ui.update = await window.PlayPosDesktop.checkUpdate(); render(); };
    // Одна кнопка: проверить → скачать (проценты видны) → установить, как только скачается
    const ua = $("#updAll"); if (ua) ua.onclick = async () => {
      if (ui.update && ui.update.state === "ready") return installUpdate();
      if (!confirm(PPI18N.tr("Обновить PlayPos? Программа найдёт и скачает новую версию, затем закроется примерно на минуту и откроется снова. Данные сохранятся."))) return;
      ui.updWanted = true; render();
      const u = await window.PlayPosDesktop.checkUpdate();
      ui.update = u;
      if (u.state === "ready") return installUpdate(true);
      if (u.state === "latest" || u.state === "error" || u.state === "dev") {
        ui.updWanted = false; render();
        toast(PPI18N.tr(u.state === "latest" ? "У вас последняя версия" : "Не удалось проверить: нет интернета. Программа проверит позже сама"), u.state === "latest" ? "" : "warn");
      }
    };
    if (desktop()) {
      loadPrinters();
      $("#prRefresh").onclick = () => { ui.printers = null; $("#prList").innerHTML = printerRows(); loadPrinters(); };
      $("#prWin").onclick = () => window.PlayPosDesktop.openPrinterSettings();
      $("#prList").onchange = (e) => {
        if (e.target.name !== "rp") return;
        S.settings.receiptPrinter = e.target.value; saveDevice({ receiptPrinter: e.target.value });
        toast(`${PPI18N.tr("Чеки будут печататься на")} «${esc(e.target.value)}»`); loadPrinters();
      };
      $("#prList").onclick = (e) => { const b = e.target.closest("[data-test]"); if (b) testPrint(b.dataset.test); };
    }
    $("#stM").onclick = (e) => {
      const b = e.target.closest("[data-m]"); if (!b) return; mode = b.dataset.m;
      document.querySelectorAll("#stM button").forEach((x) => x.classList.toggle("on", x === b));
      $("#usbBox").style.display = mode === "usb" ? "" : "none";
    };
    const conn = $("#usbConn");
    if (conn) conn.onclick = async () => {
      try { const d = await PPPrinter.connect(); $("#usbName").textContent = d.productName || "USB-принтер"; toast("Принтер подключён"); }
      catch (e) { toast(`Не удалось подключить: ${esc(e.message || e)}`, "bad"); }
    };
    const test = $("#usbTest");
    if (test) test.onclick = async () => {
      try {
        await PPPrinter.print([R.title(S.settings.venue), R.center("Тестовый чек"), R.hr(), R.row("Принтер", "OK"), R.row("Кириллица", "Ёё Жж Щщ №"), R.hr(), R.center("PlayPos")].map(trRow),
          { paper, codepage: +$("#stCp").value || 17, drawer: false });
        toast("Тестовый чек отправлен");
      } catch (e) { toast(`Ошибка печати: ${esc(e.message || e)}`, "bad"); }
    };
    $("#stP").onclick = (e) => { const b = e.target.closest("[data-v]"); if (!b) return; paper = b.dataset.v; document.querySelectorAll("#stP button").forEach((x) => x.classList.toggle("on", x === b)); };
    $("#stSave").onclick = async () => {
      const dev = { paper, autoReceipt: $("#stR").checked, printMode: mode };
      if ($("#stCp")) dev.codepage = Math.min(255, Math.max(0, Math.round(+$("#stCp").value || 17)));
      if ($("#stDr")) dev.drawer = $("#stDr").checked;
      saveDevice(dev);
      const ov = $("#stO").value.trim();
      await act("settings.save", { venue: $("#stV").value.trim(), warn: Math.round(+$("#stW").value || 5), overRate: ov === "" ? "" : Math.round(+ov) }, "Сохранено");
    };
    document.querySelectorAll("[data-pal]").forEach((b) => (b.onclick = () => { applyPalette(b.dataset.pal, true); render(); }));
  }

  const VIEWS = {
    floor: [viewFloor, mountFloor], visits: [viewVisits, mountVisits], bills: [viewBills, mountBills], shifts: [viewShifts, mountShifts],
    expenses: [viewExpenses, () => ($("#ax").onclick = expenseDialog)], reports: [viewReports, mountReports],
    tariffs: [viewTariffs, mountTariffs], staff: [viewStaff, mountStaff], settings: [viewSettings, mountSettings],
  };

  function render() {
    if (!S) return viewLogin();
    const u = me();
    if (!u || !u.active) { S = null; return viewLogin(); }
    const nav = NAV.find((n) => n[0] === ui.route);
    if (!nav || (nav[3] && !can(nav[3]))) ui.route = "floor"; // права проверяются и при прямом переходе по ссылке
    if (location.hash.slice(1) !== ui.route) history.replaceState(null, "", "#" + ui.route);
    const [view, mount] = VIEWS[ui.route];
    $("#root").innerHTML = view();
    mount();
    $("#menu").onclick = () => $("#side").classList.toggle("open");
    ui.sig = floorSig();
  }

  function applyPalette(p, persist) {
    document.documentElement.dataset.palette = p;
    if (persist) try { localStorage.setItem(PALETTE, p); } catch (e) {}
  }

  const floorSig = () => S.visits.filter((v) => !v.exitAt).map((v) => v.id + status(v) + openBills(v).length + (v.overFrom ? "c" : "")).join("|");

  /* Таймер: каждую секунду пересчитываем остаток от сохранённого времени окончания */
  function tick() {
    if (!S || !me()) return;
    S.visits.filter((v) => !v.exitAt).forEach((v) => {
      const st = status(v);
      if (st === "warn" && !ui.notified[v.id + "w"]) {
        ui.notified[v.id + "w"] = 1;
        if (can("extend")) toast(`${esc(v.child)}: осталось меньше ${S.settings.warn} мин`, "warn", "Продлить", () => extendDialog(v));
      }
      if (st === "bad" && !ui.notified[v.id + "e"]) {
        ui.notified[v.id + "e"] = 1; ui.notified[v.id + "w"] = 1;
        beep();
        if (v.overFrom) return;
        // Таймер остановлен — спрашиваем кассира (если открыто другое окно — напоминание с кнопкой)
        if ($("#modal").hidden) expiryDialog(v);
        else toast(`⏰ ${esc(v.child)}: время вышло, таймер остановлен`, "bad", canContinue(v) ? "▶ Продолжить" : can("extend") ? "Продлить" : null, () => (canContinue(v) ? continueVisit(v) : extendDialog(v)));
      }
    });
    if (ui.route !== "floor" || !$("#grid")) return;
    if (floorSig() !== ui.sig) { ui.sig = floorSig(); $("#cats").innerHTML = catTabs(); $("#grid").innerHTML = floorCards(); return; }
    $("#grid").querySelectorAll("[data-t]").forEach((el) => {
      const v = S.visits.find((x) => x.id === el.dataset.t);
      if (v) el.textContent = timerText(v);
    });
    $("#grid").querySelectorAll("[data-s]").forEach((el) => {
      const v = S.visits.find((x) => x.id === el.dataset.s);
      if (v && isOpenRate(v)) el.textContent = money(openDue(v));
      else if (v && v.overFrom) el.textContent = money(overDue(v));
    });
  }

  /* ---------- Запуск ---------- */
  // Посещения, которые уже были просрочены при открытии, не должны сразу сыпать уведомлениями
  function markSeen() {
    S.visits.forEach((v) => { if (v.exitAt) return; const st = status(v); if (st === "bad") ui.notified[v.id + "e"] = ui.notified[v.id + "w"] = 1; if (st === "warn") ui.notified[v.id + "w"] = 1; });
  }
  try { ui.layout = localStorage.getItem(LAYOUT) || "list"; } catch (e) {}
  try { applyPalette(localStorage.getItem(PALETTE) || "jungle"); } catch (e) {}
  ui.route = (location.hash || "#floor").slice(1);
  window.addEventListener("hashchange", async () => {
    ui.route = location.hash.slice(1) || "floor"; close();
    try { if (S) await refresh(); } catch (e) {}
    render();
  });
  // Синхронизация между кассами: каждые 5 секунд берём свежие данные с сервера
  async function poll() {
    if (!S || document.hidden || !$("#modal").hidden) return;
    try {
      await refresh();
      const typing = document.activeElement && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName);
      if (ui.route === "floor" && !typing) render();
    } catch (e) {}
  }
  setInterval(poll, 5000);
  // Состояние обновления приходит из приложения; баннер появляется, когда новая версия скачана
  if (desktop() && window.PlayPosDesktop.onUpdate) {
    window.PlayPosDesktop.updateState().then((u) => { ui.update = u; }).catch(() => {});
    window.PlayPosDesktop.onUpdate((u) => {
      const was = ui.update && ui.update.state;
      ui.update = u;
      const t = $("#updText"); if (t) t.innerHTML = updateText(u);
      if (ui.updWanted && u.state === "ready") { ui.updWanted = false; installUpdate(true); return; }
      if (ui.updWanted && (u.state === "error" || u.state === "latest")) { ui.updWanted = false; if (ui.route === "settings") render(); }
      if (u.state !== was && (u.state === "ready" || ui.route === "settings") && S && me()) render();
    });
  }
  // Состояние принтера: в настройках каждые 10 секунд, в остальное время — раз в 30 секунд
  let prTick = 0;
  setInterval(() => { prTick++; if (S && desktop() && (ui.route === "settings" || prTick % 3 === 0)) loadPrinters(); }, 10000);
  if (desktop()) setTimeout(loadPrinters, 1500);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
  (async () => {
    $("#root").innerHTML = `<div class="login"><div class="login-box">${PPI18N.tr("Загрузка…")}</div></div>`;
    try {
      const info = await api("info");
      if (info.desktop && info.license && !info.license.activated) { location.href = "activate"; return; }
      if (info.needsSetup) { location.href = "setup"; return; }
    } catch (e) {}
    try { await refresh(); markSeen(); } catch (e) { S = null; }
    render();
  })();
  setInterval(tick, 1000);
})();
