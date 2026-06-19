(function () {
  "use strict";

  if (window.__bossHelperLoaded) return;
  window.__bossHelperLoaded = true;

  // ====== 默认配置 ======
  const config = {
    greeting: "您好，我对这个岗位非常感兴趣，方便沟通一下吗？",
    maxApply: 30,
    minDelay: 4,
    maxDelay: 8,
    includeWords: [],
    excludeWords: [],
    minSalary: 0,     // 薪资下限(K)，0=不限
    dailyLimit: 0,    // 今日上限，0=不限
    dedupe: true,     // 同公司去重
    human: true,      // 拟人节奏
  };

  // ====== 页面文字识别（点不动时改这里）======
  const TEXT = {
    communicate: ["立即沟通"],
    alreadyDone: ["继续沟通"],
    sendBtn: ["发送", "发 送"],
    stayHere: ["留在此页", "留在当前页", "留在本页", "留在该页", "继续逛逛", "留下"],
    nextPage: ["下一页"],
    limit: ["明天再来", "沟通次数已达", "达到今日上限", "今日沟通次数已用", "已达上限"],
  };

  const STATE_KEY = "bh_state_v1";
  const SET_KEY = "bh_settings_v1";
  const DAY_KEY = "bh_daily_v1";
  const COMP_KEY = "bh_companies_v1";
  const PENDING_KEY = "bh_pending_chat_v1";

  let running = false;
  let applied = 0;
  let skipped = 0;
  let stopReason = "";
  let stateListUrl = location.href;
  let sinceRest = 0;
  let restEvery = 8 + Math.floor(Math.random() * 8);
  const processed = new WeakSet();

  // ---------- 工具 ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randDelay = (a, b) => Math.floor((a + Math.random() * (b - a)) * 1000);
  const norm = (s) => (s || "").replace(/\s+/g, "");
  const inPanel = (el) => !!(el && el.closest && el.closest("#boss-helper"));
  const clsOf = (el) => (el.getAttribute && el.getAttribute("class")) || "";
  const splitWords = (s) => (s || "").split(/[,，、\s]+/).map((x) => x.trim()).filter(Boolean);
  const todayStr = () => new Date().toLocaleDateString();

  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
  }
  function isDisabled(el) {
    return /disabled/i.test(clsOf(el)) || el.getAttribute("aria-disabled") === "true" || el.disabled === true;
  }

  function findByTexts(selector, texts) {
    const targets = texts.map(norm);
    const matches = [];
    for (const el of document.querySelectorAll(selector)) {
      if (inPanel(el) || !isVisible(el)) continue;
      const t = norm(el.textContent);
      if (!t) continue;
      if (targets.some((x) => x && (t === x || t.includes(x)))) matches.push(el);
    }
    if (!matches.length) return null;
    matches.sort((a, b) => a.textContent.trim().length - b.textContent.trim().length);
    return matches[0];
  }

  function findCommunicateButton() {
    const want = TEXT.communicate.map(norm);
    const done = TEXT.alreadyDone.map(norm);
    for (const el of document.querySelectorAll("a, button")) {
      if (inPanel(el) || processed.has(el)) continue;
      const t = norm(el.textContent);
      if (done.some((x) => x && t.includes(x))) { processed.add(el); continue; }
      if (want.some((x) => x && t.includes(x)) && isVisible(el)) return el;
    }
    return null;
  }

  function findNextPage() {
    let n = findByTexts("a, button, li", TEXT.nextPage);
    if (n && !isDisabled(n)) return n;
    for (const el of document.querySelectorAll("[class*='next'], a[ka='page-next']")) {
      if (!inPanel(el) && isVisible(el) && !isDisabled(el)) return el;
    }
    return null;
  }

  // ---------- 卡片信息提取（过滤用）----------
  function getCard(btn) {
    return (
      btn.closest("li, .job-card-wrapper, [class*='job-card'], [class*='job-primary'], [class*='card-area']") ||
      btn.parentElement
    );
  }
  function cardTitle(card) {
    if (!card) return "";
    const t = card.querySelector("[class*='job-name'], [class*='job-title'], .job-name");
    return ((t && t.textContent) || card.textContent || "").trim().replace(/\s+/g, " ").slice(0, 18);
  }
  function getCompany(card) {
    if (!card) return "";
    const el = card.querySelector("[class*='company-name'], [class*='company']");
    return el ? norm(el.textContent).slice(0, 30) : "";
  }
  function getSalaryK(text) {
    let m = text.match(/(\d+(?:\.\d+)?)\s*[-~至]\s*(\d+(?:\.\d+)?)\s*[kK]/);
    if (m) return parseFloat(m[1]);
    m = text.match(/(\d+(?:\.\d+)?)\s*[kK]/);
    if (m) return parseFloat(m[1]);
    return null; // 没识别到薪资
  }
  function passFilter(text) {
    if (config.excludeWords.length && config.excludeWords.some((w) => text.includes(w))) return false;
    if (config.includeWords.length && !config.includeWords.some((w) => text.includes(w))) return false;
    if (config.minSalary > 0) {
      const s = getSalaryK(text);
      if (s != null && s < config.minSalary) return false;
    }
    return true;
  }

  function setNativeValue(el, value) {
    try {
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    } catch (e) { return false; }
  }

  function isSearchLikeInput(el) {
    const text = norm([
      el.getAttribute("type"),
      el.getAttribute("role"),
      el.getAttribute("aria-label"),
      el.getAttribute("placeholder"),
      el.getAttribute("class"),
      el.closest("[class]") && el.closest("[class]").getAttribute("class"),
    ].filter(Boolean).join(" "));
    return /search|搜索|查找|筛选/.test(text);
  }

  function getInputScore(el) {
    const r = el.getBoundingClientRect();
    const attrs = (clsOf(el) + " " + (el.closest("[class]") ? clsOf(el.closest("[class]")) : "")).toLowerCase();
    let score = 0;
    if (el.tagName === "TEXTAREA") score += 80;
    if (el.isContentEditable) score += 90;
    if (/chat|message|im|dialog|reply|editor|input|textarea|send/.test(attrs)) score += 40;
    if (r.top > window.innerHeight * 0.45) score += 30;
    if (r.left > window.innerWidth * 0.25) score += 20;
    score += Math.min(30, r.width / 20);
    score += Math.min(20, r.height / 4);
    return score;
  }

  function getGreetingInput() {
    const candidates = [...document.querySelectorAll("textarea, [contenteditable='true'], input[type='text']")]
      .filter((el) => !inPanel(el) && isVisible(el) && !isDisabled(el) && !isSearchLikeInput(el));
    candidates.sort((a, b) => getInputScore(b) - getInputScore(a));
    return candidates[0] || null;
  }

  function findSendButton() {
    const textBtn = findByTexts("button, a", TEXT.sendBtn);
    if (textBtn && !isDisabled(textBtn)) return textBtn;

    const inner = findByTexts("span, div", TEXT.sendBtn);
    if (inner) {
      const clickable = inner.closest("button, a, [role='button']");
      if (clickable && !inPanel(clickable) && isVisible(clickable) && !isDisabled(clickable)) return clickable;
      if (!isDisabled(inner)) return inner;
    }

    for (const el of document.querySelectorAll("button, a, [role='button'], [class*='send']")) {
      if (!inPanel(el) && isVisible(el) && !isDisabled(el) && /send|发送/i.test(clsOf(el) + " " + el.textContent)) return el;
    }
    return null;
  }

  function fillGreeting(text) {
    const greeting = (text || config.greeting || "").trim();
    if (!greeting) return false;
    const input = getGreetingInput();
    if (!input) return false;
    if (input.tagName === "TEXTAREA" || input.tagName === "INPUT") return setNativeValue(input, greeting);
    input.focus();
    input.textContent = greeting;
    try {
      input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: greeting }));
    } catch (e) {
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  async function fillAndSendGreeting(text, label) {
    let filled = false;
    for (let i = 0; i < 20 && running; i++) {
      if (fillGreeting(text)) {
        filled = true;
        break;
      }
      await sleep(500);
    }
    if (!filled) {
      log("⚠️ 没找到可填写的聊天输入框");
      return false;
    }
    await sleep(500);

    for (let i = 0; i < 20 && running; i++) {
      const sendBtn = findSendButton();
      if (sendBtn) {
        sendBtn.click();
        log("✅ 已发送打招呼" + (label ? "：" + label : ""));
        await sleep(randDelay(1.2, 2));
        return true;
      }
      await sleep(500);
    }

    log("⚠️ 没找到可点击的发送按钮");
    return false;
  }

  function savePendingChat(data) {
    try { localStorage.setItem(PENDING_KEY, JSON.stringify(Object.assign({ ts: Date.now() }, data || {}))); } catch (e) {}
  }
  function getPendingChat() {
    try { return JSON.parse(localStorage.getItem(PENDING_KEY) || "null"); } catch (e) { return null; }
  }
  function clearPendingChat() {
    try { localStorage.removeItem(PENDING_KEY); } catch (e) {}
  }

  function markAppliedAfterSend(company) {
    applied++;
    rememberCompany(company);
    const today = bumpDaily();
    if (config.dailyLimit && today >= config.dailyLimit) {
      running = false;
      stopReason = "已达你设置的今日上限(" + config.dailyLimit + ")，明天再来。";
    }
    saveState();
    updateStatus();
  }

  async function handleChatPageSend() {
    const pending = getPendingChat();
    if (!pending || Date.now() - (pending.ts || 0) > 10 * 60 * 1000) {
      clearPendingChat();
      return false;
    }
    log("已进入消息沟通页，准备发送招呼语…");
    const sent = await fillAndSendGreeting(pending.greeting, pending.title || pending.company || "");
    if (!sent) return false;

    clearPendingChat();
    markAppliedAfterSend(pending.company);
    if (running && pending.listUrl) {
      log("发送完成，返回职位列表继续…");
      setTimeout(() => { location.href = pending.listUrl; }, 1000);
    }
    return true;
  }

  function fillGreetingLegacy() {
    if (!config.greeting) return false;
    const ta = [...document.querySelectorAll("textarea")].find((t) => !inPanel(t) && isVisible(t));
    if (ta) return setNativeValue(ta, config.greeting);
    const ce = [...document.querySelectorAll('[contenteditable="true"]')].find((e) => !inPanel(e) && isVisible(e));
    if (ce) {
      ce.focus();
      ce.textContent = config.greeting;
      ce.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }
    return false;
  }

  function dailyLimitHit() {
    const el = findByTexts("div, p, span", TEXT.limit);
    if (!el) return false;
    if (!el.closest("[class*='dialog'],[class*='modal'],[class*='popup'],[class*='mask']")) return false;
    log("命中上限提示：" + el.textContent.trim().slice(0, 30));
    return true;
  }

  // 反复关闭遮罩/弹窗，直到职位列表恢复可见（这是“投1个就停”的关键修复）
  async function ensureListVisible() {
    for (let i = 0; i < 8; i++) {
      const mask = [...document.querySelectorAll(
        "[class*='mask'], [class*='overlay'], [class*='dialog'], [class*='modal'], [class*='popup']"
      )].find((e) => !inPanel(e) && isVisible(e));
      if (!mask) return; // 没有遮罩了，列表应已恢复

      // 1) 按 ESC
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 27, which: 27, bubbles: true }));
      await sleep(300);
      // 2) 点关闭按钮
      const close = [...document.querySelectorAll("[class*='close'], .icon-close, .dialog-close")]
        .find((e) => !inPanel(e) && isVisible(e));
      if (close) { close.click(); await sleep(300); }
      // 3) 点遮罩空白处（很多弹窗点背景就关）
      try {
        const r = mask.getBoundingClientRect();
        mask.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: r.left + 5, clientY: r.top + 5 }));
      } catch (e) {}
      await sleep(500);
    }
  }

  async function handleGreetDialog() {
    await sleep(randDelay(1.2, 2));
    let sentMode = "";
    const sendBtn = findSendButton();
    if (sendBtn) {
      fillGreetingLegacy();
      await sleep(400);
      sendBtn.click();
      sentMode = "dialog";
      log("✅ 已发送打招呼");
      await sleep(randDelay(1.2, 2));
    } else if (/\/chat/i.test(location.pathname)) {
      sentMode = await handleChatPageSend() ? "chat" : "";
    } else {
      log("⚠️ 没找到发送按钮（可能已直接进入聊天）");
    }
    // 每日上限提示：只记录，不再因此停止（避免误判导致投1个就停）
    if (dailyLimitHit()) {
      log("⚠️ 页面疑似出现上限提示，继续观察…");
    }
    // 发送后会弹「留在此页 / 继续沟通」，必须点「留在此页」（点继续沟通会跳去聊天页导致中断）
    let clickedStay = false;
    for (let i = 0; i < 10 && running; i++) {
      const stayBtn = findByTexts("a, button, span, div", TEXT.stayHere);
      if (stayBtn) {
        stayBtn.click();
        clickedStay = true;
        log("↩️ 已点「留在此页」");
        await sleep(600);
        // 再确认一次：如果弹窗还在，再点一次
        const again = findByTexts("a, button, span, div", TEXT.stayHere);
        if (again) { again.click(); await sleep(400); }
        break;
      }
      await sleep(500);
    }
    if (!clickedStay) log("（未出现「留在此页」弹窗，或文字不同）");
    await ensureListVisible(); // 反复关弹窗，确保列表恢复
    return sentMode;
  }

  // ---------- 今日计数 ----------
  function getDaily() {
    try {
      const d = JSON.parse(localStorage.getItem(DAY_KEY) || "null");
      if (d && d.date === todayStr()) return d.count || 0;
    } catch (e) {}
    return 0;
  }
  function bumpDaily() {
    const n = getDaily() + 1;
    try { localStorage.setItem(DAY_KEY, JSON.stringify({ date: todayStr(), count: n })); } catch (e) {}
    return n;
  }

  // ---------- 公司去重 ----------
  function loadCompanies() {
    try {
      const d = JSON.parse(localStorage.getItem(COMP_KEY) || "null");
      if (d && d.date === todayStr()) return new Set(d.names || []);
    } catch (e) {}
    return new Set();
  }
  let companySet = loadCompanies();
  function rememberCompany(name) {
    if (!name) return;
    companySet.add(name);
    try { localStorage.setItem(COMP_KEY, JSON.stringify({ date: todayStr(), names: [...companySet] })); } catch (e) {}
  }

  // ---------- 拟人休息 ----------
  async function humanRest() {
    if (!config.human) return;
    sinceRest++;
    if (sinceRest >= restEvery) {
      sinceRest = 0;
      restEvery = 8 + Math.floor(Math.random() * 8);
      const rest = randDelay(25, 70);
      log("☕ 拟人休息 " + Math.round(rest / 1000) + " 秒…");
      await sleep(rest);
    }
  }

  // ---------- 主循环 ----------
  // 左侧职位卡片列表（用于“点卡片→右侧出按钮”布局）
  function getJobCards() {
    const sels = [
      "li.job-card-box", ".job-card-wrapper", "[class*='job-card-wrapper']",
      "[class*='job-card-box']", "ul.job-list-box > li", ".job-list-box li",
    ];
    for (const sel of sels) {
      const list = [...document.querySelectorAll(sel)].filter((e) => !inPanel(e) && isVisible(e));
      if (list.length) return list;
    }
    return [];
  }
  function nextCard() {
    for (const c of getJobCards()) if (!processed.has(c)) return c;
    return null;
  }
  function clickCard(card) {
    card.querySelectorAll('a[target="_blank"]').forEach((a) => a.removeAttribute("target"));
    const title = card.querySelector("a[class*='job-name'], [class*='job-name'], a[ka^='search_list']") ||
      card.querySelector("a") || card;
    try { title.scrollIntoView({ block: "center" }); } catch (e) {}
    title.click();
  }

  // 对某个“立即沟通”按钮执行：过滤→点击→发招呼→记账。返回是否真的投了
  async function applyToButton(btn, card) {
    const cardText = card ? card.textContent : "";
    const company = getCompany(card);
    if (!passFilter(cardText)) {
      skipped++; updateStatus();
      log("⏭️ 跳过(不符合): " + cardTitle(card));
      await sleep(300);
      return false;
    }
    if (config.dedupe && company && companySet.has(company)) {
      skipped++; updateStatus();
      log("⏭️ 跳过(同公司已打): " + company);
      await sleep(300);
      return false;
    }
    try { btn.scrollIntoView({ block: "center" }); } catch (e) {}
    await sleep(500);
    savePendingChat({
      greeting: config.greeting,
      company,
      title: cardTitle(card),
      listUrl: stateListUrl,
    });
    saveState();
    btn.click();
    log("投递第 " + (applied + 1) + " 个：" + cardTitle(card));
    const sentMode = await handleGreetDialog();
    if (sentMode === "dialog") {
      clearPendingChat();
      markAppliedAfterSend(company);
    } else if (sentMode === "chat") {
      // 聊天页发送流程已经完成记账，避免重复计数。
    } else if (!/\/chat/i.test(location.pathname)) {
      clearPendingChat();
    }
    return !!sentMode;
  }

  async function pacing() {
    if (!running) return;
    let d = randDelay(config.minDelay, config.maxDelay);
    if (config.human && Math.random() < 0.15) d += randDelay(3, 8);
    await sleep(d);
    await humanRest();
  }

  // ---------- 主循环 ----------
  async function run() {
    stopReason = "";
    skipped = 0;
    sinceRest = 0;
    saveState();
    let emptyScroll = 0;
    while (running && applied < config.maxApply) {
      try {
        // 模式A：页面上已有可见的“立即沟通”按钮（卡片自带按钮的布局，或右侧详情）
        let btn = findCommunicateButton();
        if (btn) {
          emptyScroll = 0;
          processed.add(btn);
          await applyToButton(btn, getCard(btn));
          if (!running) break;
          await pacing();
          continue;
        }

        // 模式B：左边列表+右边详情 —— 先点下一张卡片，再点详情里的“立即沟通”
        const card = nextCard();
        if (card) {
          emptyScroll = 0;
          processed.add(card);
          clickCard(card);
          await sleep(randDelay(1.2, 2.2)); // 等右侧详情加载
          const dBtn = findCommunicateButton();
          if (dBtn) {
            processed.add(dBtn);
            await applyToButton(dBtn, card);
          } else {
            skipped++; updateStatus();
            log("点开「" + cardTitle(card) + "」后没找到沟通按钮(可能已投/下线)");
          }
          if (!running) break;
          await pacing();
          continue;
        }

        // 模式C：没卡片了 —— 滚动加载 / 翻页 / 停止
        if (emptyScroll < 8) {
          emptyScroll++;
          log("没看到职位，向下滚动加载…(" + emptyScroll + ")");
          window.scrollBy(0, 700 + Math.floor(Math.random() * 700));
          await sleep(2000);
          continue;
        }
        const next = findNextPage();
        if (next) {
          log("本页投完，翻到下一页…");
          next.click();
          emptyScroll = 0;
          await sleep(3000);
          try { window.scrollTo(0, 0); } catch (e) {}
          continue;
        }
        const cnt = getJobCards().length;
        stopReason = "没有更多职位了(本页识别到约 " + cnt + " 张卡片)。" +
          (cnt === 0 ? "可能不在职位列表页，或卡片结构不同，需告诉我页面情况。" : "应该是投完了。");
        break;
      } catch (err) {
        log("⚠️ 这步出错已跳过：" + (err && err.message ? err.message : String(err)));
        await sleep(1500);
      }
    }

    running = false;
    clearState();
    updateButtons();
    log("本轮结束：投递 " + applied + " · 跳过 " + skipped + "。" + (stopReason ? " " + stopReason : ""));
    if (stopReason) {
      const s = document.getElementById("bh-status");
      if (s) {
        s.style.color = "#e23b3b";
        s.textContent = "⛔ 停止原因：" + stopReason;
      }
    }
  }

  // ---------- 断点续跑 ----------
  function saveState() {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify({
        running, applied, config, listUrl: stateListUrl, ts: Date.now(),
      }));
    } catch (e) {}
  }
  function clearState() { try { localStorage.removeItem(STATE_KEY); } catch (e) {} }

  // ---------- 设置记忆 ----------
  function saveSettings() {
    try {
      localStorage.setItem(SET_KEY, JSON.stringify({
        greeting: $("bh-greeting").value, max: $("bh-max").value,
        min: $("bh-min").value, maxd: $("bh-maxd").value,
        inc: $("bh-inc").value, exc: $("bh-exc").value,
        salary: $("bh-salary").value, daily: $("bh-daily").value,
        dedupe: $("bh-dedupe").checked, human: $("bh-human").checked,
      }));
    } catch (e) {}
  }
  function loadSettings() {
    try {
      const s = JSON.parse(localStorage.getItem(SET_KEY) || "null");
      if (!s) return;
      if (s.greeting != null) $("bh-greeting").value = s.greeting;
      if (s.max) $("bh-max").value = s.max;
      if (s.min) $("bh-min").value = s.min;
      if (s.maxd) $("bh-maxd").value = s.maxd;
      if (s.inc != null) $("bh-inc").value = s.inc;
      if (s.exc != null) $("bh-exc").value = s.exc;
      if (s.salary != null) $("bh-salary").value = s.salary;
      if (s.daily) $("bh-daily").value = s.daily;
      if (s.dedupe != null) $("bh-dedupe").checked = s.dedupe;
      if (s.human != null) $("bh-human").checked = s.human;
    } catch (e) {}
  }

  // ====================== 控制面板 UI ======================
  const style = document.createElement("style");
  style.textContent = `
    #boss-helper {
      position: fixed; right: 18px; bottom: 18px; z-index: 999999;
      width: 290px; max-height: 92vh; overflow:auto; background: #fff;
      border: 1px solid #e3e3e3; border-radius: 12px;
      box-shadow: 0 6px 24px rgba(0,0,0,.16);
      font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 13px; color: #222;
    }
    #boss-helper * { box-sizing: border-box; }
    #boss-helper .bh-head {
      position: sticky; top:0; background: linear-gradient(135deg,#00b38a,#00a76f);
      color:#fff; padding: 10px 14px; font-weight: 600; display:flex;
      justify-content: space-between; align-items:center; cursor: move; user-select:none;
    }
    #boss-helper .bh-body { padding: 12px 14px; }
    #boss-helper label { display:block; margin: 8px 0 4px; color:#666; font-size:12px; }
    #boss-helper textarea, #boss-helper input[type=text], #boss-helper input[type=number] {
      width: 100%; border:1px solid #ddd; border-radius: 6px;
      padding: 6px 8px; font-size: 12px; font-family: inherit;
    }
    #boss-helper textarea { height: 50px; resize: vertical; }
    #boss-helper .bh-row { display:flex; gap:8px; }
    #boss-helper .bh-row > div { flex:1; }
    #boss-helper .bh-checks { display:flex; gap:14px; margin-top:10px; font-size:12px; color:#555; }
    #boss-helper .bh-checks label { margin:0; display:flex; align-items:center; gap:4px; cursor:pointer; }
    #boss-helper .bh-checks input { width:auto; }
    #boss-helper .bh-btns { display:flex; gap:8px; margin-top:12px; }
    #boss-helper button.bh-act {
      flex:1; border:none; border-radius:8px; padding:9px 0; cursor:pointer;
      font-weight:600; font-size:13px; color:#fff;
    }
    #bh-start { background:#00a76f; }
    #bh-start:disabled { background:#9fd9c6; cursor:not-allowed; }
    #bh-stop { background:#ff5c5c; }
    #bh-stop:disabled { background:#f3b6b6; cursor:not-allowed; }
    #boss-helper .bh-status { margin-top:10px; font-size:12px; color:#00a76f; font-weight:600; }
    #boss-helper .bh-log {
      margin-top:8px; height:80px; overflow-y:auto; background:#f7f7f7;
      border-radius:6px; padding:6px 8px; font-size:11px; color:#666; line-height:1.6;
    }
    #boss-helper .bh-min { cursor:pointer; opacity:.85; padding:0 4px; }
  `;
  document.head.appendChild(style);

  const panel = document.createElement("div");
  panel.id = "boss-helper";
  panel.innerHTML = `
    <div class="bh-head">
      <span>Boss投递助手</span>
      <span class="bh-min" title="收起/展开">—</span>
    </div>
    <div class="bh-body">
      <label>打招呼语</label>
      <textarea id="bh-greeting"></textarea>
      <div class="bh-row">
        <div><label>本轮最多投</label><input id="bh-max" type="number" min="1" value="30"></div>
        <div>
          <label>间隔(秒) 最小 / 最大</label>
          <div class="bh-row">
            <input id="bh-min" type="number" min="1" value="4">
            <input id="bh-maxd" type="number" min="1" value="8">
          </div>
        </div>
      </div>
      <label>只投含这些词（空=不限，逗号隔开）</label>
      <input id="bh-inc" type="text" placeholder="如：Java,后端,远程">
      <label>排除含这些词</label>
      <input id="bh-exc" type="text" placeholder="如：外包,销售,猎头">
      <div class="bh-row">
        <div><label>薪资下限(K) 0=不限</label><input id="bh-salary" type="number" min="0" value="0"></div>
        <div><label>今日上限 0=不限</label><input id="bh-daily" type="number" min="0" value="0"></div>
      </div>
      <div class="bh-checks">
        <label><input id="bh-dedupe" type="checkbox" checked> 同公司去重</label>
        <label><input id="bh-human" type="checkbox" checked> 拟人节奏(更防封)</label>
      </div>
      <div class="bh-btns">
        <button id="bh-start" class="bh-act">开始</button>
        <button id="bh-stop" class="bh-act" disabled>停止</button>
      </div>
      <div class="bh-status" id="bh-status">就绪 · 请在职位列表页使用</div>
      <div class="bh-log" id="bh-log"></div>
    </div>
  `;
  document.body.appendChild(panel);

  const $ = (id) => document.getElementById(id);
  $("bh-greeting").value = config.greeting;
  loadSettings();

  function log(msg) {
    const box = $("bh-log");
    if (!box) return;
    const time = new Date().toLocaleTimeString().slice(0, 8);
    const line = document.createElement("div");
    line.textContent = "[" + time + "] " + msg;
    box.insertBefore(line, box.firstChild);
    while (box.childNodes.length > 50) box.removeChild(box.lastChild);
  }
  function updateStatus() {
    const s = $("bh-status");
    if (running) s.style.color = "#00a76f";
    s.textContent = running
      ? "投递中… 本轮 " + applied + "/" + config.maxApply + " · 今日 " + getDaily() + " · 跳过 " + skipped
      : "已停止 · 本轮 " + applied + " · 今日 " + getDaily();
  }
  function updateButtons() {
    $("bh-start").disabled = running;
    $("bh-stop").disabled = !running;
    updateStatus();
  }

  function readConfigFromPanel() {
    config.greeting = $("bh-greeting").value.trim();
    config.maxApply = Math.max(1, parseInt($("bh-max").value) || 30);
    config.minDelay = Math.max(1, parseInt($("bh-min").value) || 4);
    config.maxDelay = Math.max(config.minDelay, parseInt($("bh-maxd").value) || 8);
    config.includeWords = splitWords($("bh-inc").value);
    config.excludeWords = splitWords($("bh-exc").value);
    config.minSalary = Math.max(0, parseFloat($("bh-salary").value) || 0);
    config.dailyLimit = Math.max(0, parseInt($("bh-daily").value) || 0);
    config.dedupe = $("bh-dedupe").checked;
    config.human = $("bh-human").checked;
  }

  $("bh-start").onclick = () => {
    if (running) return;
    readConfigFromPanel();
    saveSettings();
    applied = 0; skipped = 0;
    stateListUrl = location.href;
    running = true;
    updateButtons();
    log("开始运行。随时点「停止」即可中断。");
    run();
  };

  $("bh-stop").onclick = () => {
    running = false;
    clearState();
    clearPendingChat();
    updateButtons();
    log("已停止。");
  };

  panel.addEventListener("input", saveSettings);
  panel.addEventListener("change", saveSettings);

  let collapsed = false;
  panel.querySelector(".bh-min").onclick = () => {
    collapsed = !collapsed;
    panel.querySelector(".bh-body").style.display = collapsed ? "none" : "block";
    panel.querySelector(".bh-min").textContent = collapsed ? "+" : "—";
  };

  (function makeDraggable() {
    const head = panel.querySelector(".bh-head");
    let sx, sy, ox, oy, dragging = false;
    head.addEventListener("mousedown", (e) => {
      if (e.target.classList.contains("bh-min")) return;
      dragging = true; sx = e.clientX; sy = e.clientY;
      const r = panel.getBoundingClientRect(); ox = r.left; oy = r.top;
      e.preventDefault();
    });
    document.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      let nx = ox + (e.clientX - sx), ny = oy + (e.clientY - sy);
      const w = panel.offsetWidth, h = panel.offsetHeight;
      nx = Math.max(0, Math.min(nx, window.innerWidth - w));
      ny = Math.max(0, Math.min(ny, window.innerHeight - h));
      panel.style.left = nx + "px"; panel.style.top = ny + "px";
      panel.style.right = "auto"; panel.style.bottom = "auto";
    });
    document.addEventListener("mouseup", () => (dragging = false));
  })();

  updateStatus();
  log("插件已加载，进入职位搜索列表页即可使用。");

  // ---------- 自动续跑 ----------
  (function tryResume() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(STATE_KEY) || "null"); } catch (e) {}
    if (!saved || !saved.running) return;
    if (Date.now() - (saved.ts || 0) > 10 * 60 * 1000) { clearState(); return; }

    Object.assign(config, saved.config || {});
    applied = saved.applied || 0;
    stateListUrl = saved.listUrl || location.href;
    $("bh-greeting").value = config.greeting;
    $("bh-max").value = config.maxApply;
    $("bh-min").value = config.minDelay;
    $("bh-maxd").value = config.maxDelay;
    $("bh-inc").value = (config.includeWords || []).join(",");
    $("bh-exc").value = (config.excludeWords || []).join(",");
    $("bh-salary").value = config.minSalary;
    $("bh-daily").value = config.dailyLimit;
    $("bh-dedupe").checked = !!config.dedupe;
    $("bh-human").checked = !!config.human;

    if (/\/chat/i.test(location.pathname) && stateListUrl && !/\/chat/i.test(stateListUrl)) {
      running = true;
      updateButtons();
      handleChatPageSend().then((sent) => {
        if (!sent) {
          log("聊天页未能自动发送，保留当前页面，请手动确认。");
        }
      });
      return;
    }

    running = true;
    updateButtons();
    log("检测到上次任务未完成，2.5 秒后自动继续…（点停止可取消）");
    setTimeout(() => { if (running) run(); }, 2500);
  })();
})();
