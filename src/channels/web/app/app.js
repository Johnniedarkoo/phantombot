/* PhantomBot web channel client. Plain JS, no build step: edit and reload.
 *
 * Single source of truth is the SSE stream (/api/events): user bubbles come
 * from `turn.start`, the answer from `text`/`thinking`/`tool` events, and the
 * final Markdown from `done`. POSTs only start things; their JSON is used for
 * errors. Reconnects use the in-flight snapshot to catch up with the stream. */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const log = $("log"), textEl = $("text"), form = $("composer");
  const fileEl = $("file"), previewsEl = $("previews"), toastEl = $("toast");
  const micBtn = $("mic"), stopBtn = $("stop"), sendBtn = $("send"), queueBtn = $("queue");
  const activityEl = $("activity"), connEl = $("conn");
  const isTouch = matchMedia("(pointer: coarse)").matches;
  const isIOSTouch = isTouch && /iP(hone|ad|od)|Macintosh/.test(navigator.userAgent);
  const vv = window.visualViewport;

  if (vv) {
    const root = document.documentElement.style;
    if (isIOSTouch) root.setProperty("--kb-ms", "320ms");
    if (isIOSTouch && (navigator.standalone || matchMedia("(display-mode: standalone)").matches)) {
      textEl.addEventListener("touchend", (event) => {
        if (!event.cancelable || event.defaultPrevented || event.touches.length || event.changedTouches.length !== 1 ||
            document.activeElement === textEl) return;

        // Give iOS a focus target already above the keyboard. Leave a visual
        // copy in the row until the keyboard starts resizing the viewport.
        const bounds = textEl.getBoundingClientRect();
        const preview = textEl.cloneNode(false);
        preview.removeAttribute("id");
        preview.setAttribute("aria-hidden", "true");
        preview.disabled = true;
        preview.value = textEl.value;
        Object.assign(preview.style, {
          position: "absolute", pointerEvents: "none", opacity: "1",
          left: `${textEl.offsetLeft}px`, top: `${textEl.offsetTop}px`,
          width: `${bounds.width}px`, height: `${bounds.height}px`,
        });
        textEl.after(preview);
        preview.scrollTop = textEl.scrollTop;
        const focusTop = $("top").getBoundingClientRect().bottom + 8;
        textEl.style.transform = `translateY(${focusTop - bounds.top}px)`;
        textEl.style.opacity = "0";
        const closedHeight = vv.height;

        function restore() {
          clearTimeout(timeout);
          vv.removeEventListener("resize", onResize);
          textEl.removeEventListener("blur", restore);
          textEl.removeEventListener("input", restore);
          textEl.style.removeProperty("transform");
          textEl.style.removeProperty("opacity");
          preview.remove();
        }
        function onResize() {
          if (vv.height < closedHeight - 120) restore();
        }
        const timeout = setTimeout(restore, 400);
        vv.addEventListener("resize", onResize);
        textEl.addEventListener("blur", restore, { once: true });
        textEl.addEventListener("input", restore, { once: true });

        textEl.focus({ preventScroll: true });
        if (document.activeElement === textEl) event.preventDefault();
        else restore();
      }, { passive: false });
    }
    const fit = () => {
      root.setProperty("--vvh", `${vv.height}px`);
      root.setProperty("--vvt", `${vv.offsetTop}px`);
      document.documentElement.classList.toggle("kb", window.innerHeight - vv.height > 120);
      if (window.scrollY) window.scrollTo(0, 0);
    };
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    fit();
  }
  const ATTACHED = /^\[attached: (.+)\]$/gm;
  // Notes for the model only (session.ts DICTATED_NOTE / SPOKEN_NOTE).
  const SPEECH_NOTE = /^\[(?:dictated|read aloud): [^\n]*\]$/gm;

  let info = { persona: "", voice: false, maxImages: 6 };
  let current = null; // The in-flight turn and its chat element.
  let shownHistory = [];
  let loadingHistorySnapshot = false;
  let historyRefreshPending = false;
  let historyRefreshRequest = 0;
  let pushRefreshTimer;
  const completedTraces = new WeakMap(); // Live details belong to the open page.
  let pending = [];   // [{ blob, url }]
  let busy = false;

  // ---------- markdown ----------
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  marked.use({
    gfm: true,
    breaks: false,
    renderer: {
      // Raw HTML in a reply is shown as text, never executed.
      html(token) { return esc(token.text ?? token.raw ?? ""); },
      link(token) {
        const href = String(token.href || "");
        if (!/^(https?:|mailto:)/i.test(href)) return esc(token.text || href);
        return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${this.parser.parseInline(token.tokens)}</a>`;
      },
      image(token) {
        const href = String(token.href || "");
        const attachment = /^api\/file\/[0-9a-f]{16}\.(?:jpg|png|gif|webp)$/.test(href);
        if (!attachment && !/^https?:/i.test(href)) return esc(token.text || "");
        return `<img src="${esc(href)}" alt="${esc(token.text || "")}">`;
      },
      code(token) {
        const lang = (token.lang || "").split(/\s/)[0].toLowerCase();
        let html;
        try {
          html = lang && hljs.getLanguage(lang)
            ? hljs.highlight(token.text, { language: lang }).value
            : hljs.highlightAuto(token.text).value;
        } catch { html = esc(token.text); }
        return `<pre><button type="button" class="copy">copy</button><code class="hljs">${html}</code></pre>`;
      },
    },
  });
  const md = (s) => marked.parse(s || "");

  log.addEventListener("click", (e) => {
    const btn = e.target.closest("button.copy");
    if (btn) {
      const code = btn.parentElement.querySelector("code").innerText;
      navigator.clipboard?.writeText(code).then(() => { btn.textContent = "copied"; setTimeout(() => (btn.textContent = "copy"), 1200); });
      return;
    }
    const img = e.target.closest(".thumbs img");
    if (img) {
      const box = document.createElement("div");
      box.className = "lightbox";
      box.innerHTML = `<img src="${img.src}">`;
      box.onclick = () => box.remove();
      document.body.appendChild(box);
    }
  });

  // ---------- helpers ----------
  const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 120;
  const scroll = (force) => { if (force || nearBottom()) log.scrollTop = log.scrollHeight; };
  // When the log gets shorter (the keyboard opening shrinks the shell, or the
  // composer grows), keep the latest message in view if the reader was at the
  // bottom. Shrinking doesn't move scrollTop, so without this the newest lines
  // slide under the composer. `pinned` is sampled on scroll, and only while the
  // log keeps its height: by the time a resize is visible nearBottom() already
  // measures the new, shorter log and would wrongly read "scrolled up".
  let pinned = true;
  let pinnedHeight = log.clientHeight;
  log.addEventListener("scroll", () => {
    if (log.clientHeight === pinnedHeight) pinned = nearBottom();
  }, { passive: true });
  if ("ResizeObserver" in window) {
    new ResizeObserver(() => {
      if (log.clientHeight === pinnedHeight) return;
      if (pinned) log.scrollTop = log.scrollHeight;
      pinnedHeight = log.clientHeight;
    }).observe(log);
  }
  function bindAppearance(id, attribute) {
    const button = $(id);
    const root = document.documentElement;
    const key = `phantombot.web.${id}`;
    const apply = (enabled) => {
      root.toggleAttribute(attribute, enabled);
      button.setAttribute("aria-pressed", String(enabled));
    };
    try { apply(localStorage.getItem(key) === "true"); } catch { /* storage unavailable */ }
    button.addEventListener("click", () => {
      const atBottom = nearBottom();
      const logTop = log.getBoundingClientRect().top;
      const anchor = atBottom ? null : Array.from(log.children).find((msg) => msg.getBoundingClientRect().bottom > logTop);
      const anchorTop = anchor?.getBoundingClientRect().top;
      const enabled = !root.hasAttribute(attribute);
      apply(enabled);
      if (atBottom) scroll(true);
      else if (anchor) log.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
      try { localStorage.setItem(key, String(enabled)); } catch { /* storage unavailable */ }
    });
  }
  bindAppearance("compact", "data-compact");
  bindAppearance("retro", "data-retro");
  // Development has an address of its own and cannot read this app's settings: give its links the theme.
  document.addEventListener("click", (e) => {
    const a = e.target.closest?.("a[href]");
    if (!a) return;
    const url = new URL(a.href, location.href);
    if (url.origin !== location.origin || !/^\/development(\/|$)/.test(url.pathname)) return;
    url.searchParams.set("retro", document.documentElement.hasAttribute("data-retro") ? "1" : "0");
    a.href = url.href;
  }, true);

  /** Report a client-side problem to the server log (read-aloud debugging). */
  function clientLog(event, detail) {
    try {
      fetch("api/clientlog", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event, detail: String(detail ?? "") }) }).catch(() => {});
    } catch { /* best effort */ }
  }

  /** iOS audio session (Safari 17+): "playback" to speak, "auto" to record. */
  function setAudioSession(type) {
    try { if (navigator.audioSession && navigator.audioSession.type !== type) navigator.audioSession.type = type; } catch { /* unsupported */ }
  }

  // ---------- read aloud (speechSynthesis, off by default) ----------
  const speech = (() => {
    const btn = $("speak");
    const synth = window.speechSynthesis;
    const noop = { on: false, enable() {}, begin() {}, update() {}, tool() {}, stop() {}, say() {}, turnId: null, speaking: false, unlockIfOn: () => Promise.resolve(), isOn: () => false, voices: () => [], choose() {}, setServerVoice() {}, serverVoice: false };
    if (!synth || !window.SpeechSynthesisUtterance || !window.PBSpeech) return noop;
    const chosenVoice = (lang) => { try { return localStorage.getItem(`voice.${lang}`) || undefined; } catch { return undefined; } };
    // The persona's own voice, synthesized on the server (English only). It
    // plays through one <audio> element: iOS lets an element that a tap once
    // started keep playing later without a tap, also after the microphone was
    // used (Web Audio is suspended by a recording and needs a new tap).
    let serverVoice = false, playerUnlocked = false;
    const player = new Audio();
    player.preload = "auto";
    player.setAttribute("playsinline", "");
    const SILENT_WAV = "data:audio/wav;base64,UklGRmQGAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YUAGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const remote = {
      // Always try: if iOS refuses, play() resolves false and the device voice reads it.
      handles: (lang) => serverVoice && lang === "en",
      fetch: async (text, signal) => {
        const r = await fetch("api/speech", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal });
        if (!r.ok) throw new Error(`speech ${r.status}`);
        return r.blob();
      },
      /** Resolves true when the sentence played, false when it could not. */
      play: (blob) => new Promise((resolve) => {
        // Play through the ringer switch, like a media app (Safari 17+). Only
        // while speaking: "playback" blocks the microphone.
        setAudioSession("playback");
        const url = URL.createObjectURL(blob);
        let done = false, watchdog;
        const finish = (ok, why) => {
          if (done) return;
          done = true;
          clearTimeout(watchdog);
          player.onended = player.onerror = player.onloadedmetadata = null;
          URL.revokeObjectURL(url);
          if (!ok) clientLog("speech playback failed", why);
          resolve(ok);
        };
        // Never let one sentence hold up the rest of the reply.
        const arm = (ms) => { clearTimeout(watchdog); watchdog = setTimeout(() => finish(true, "watchdog"), ms); };
        player.onended = () => finish(true);
        player.onerror = () => finish(false, `media error ${player.error?.code ?? "?"}`);
        player.onloadedmetadata = () => { if (Number.isFinite(player.duration)) arm(player.duration * 1000 + 3000); };
        arm(20000);
        player.src = url;
        showNowPlaying();
        player.play().catch((e) => finish(false, `play() ${e?.name || e}`));
      }),
      stop: () => { try { player.pause(); } catch { /* not playing */ } },
    };
    // Lock-screen controls while the persona's voice reads: pause stops it.
    let nowPlayingSet = false;
    function showNowPlaying() {
      const ms = navigator.mediaSession;
      if (!ms || nowPlayingSet) return;
      nowPlayingSet = true;
      try {
        if (typeof MediaMetadata === "function") ms.metadata = new MediaMetadata({ title: info.persona || "PhantomBot", artist: "Reading a reply" });
        for (const action of ["pause", "stop"]) ms.setActionHandler(action, () => speaker.stop());
      } catch { /* unsupported action */ }
    }
    let unlockReported = false, unlocking = null;
    /** Start the player once inside a gesture so iOS lets it play later. */
    const unlockAudio = () => {
      if (playerUnlocked) return Promise.resolve();
      if (unlocking) return unlocking; // one attempt at a time: a new src would abort it
      player.src = SILENT_WAV;
      unlocking = player.play().then(() => { playerUnlocked = true; }, (e) => {
        if (!unlockReported) { unlockReported = true; clientLog("speech unlock failed", `play() ${e?.name || e}`); }
      }).finally(() => { unlocking = null; });
      return unlocking;
    };
    const speaker = PBSpeech.createSpeaker({
      synth, Utterance: SpeechSynthesisUtterance,
      fallbackLang: /^nl/i.test(navigator.language) ? "nl" : "en",
      chosenVoice,
      remote,
      onFinished: (id) => document.dispatchEvent(new CustomEvent("pb:spoken", { detail: id })),
    });
    let on = false, unlocked = false;
    try { on = localStorage.getItem("speak") === "true"; } catch { /* storage unavailable */ }
    const show = () => {
      btn.setAttribute("aria-pressed", String(on));
      const label = on ? "Reading replies aloud" : "Read replies aloud";
      btn.setAttribute("aria-label", label); btn.title = label;
    };
    const unlock = () => { if (on && !unlocked) { speaker.unlock(); unlockAudio(); unlocked = true; } };
    btn.hidden = false; show();
    btn.addEventListener("click", () => {
      on = !on;
      try { localStorage.setItem("speak", String(on)); } catch { /* storage unavailable */ }
      if (on) { unlocked = false; unlock(); } else speaker.stop();
      show();
    });
    // iOS needs a gesture after every launch before speech can play.
    for (const type of ["pointerdown", "keydown"]) document.addEventListener(type, unlock, { capture: true });
    // iOS may only allow media playback on touchend/click; retry until it has.
    for (const type of ["touchend", "click"]) {
      document.addEventListener(type, () => { if (on) unlockAudio(); }, { capture: true });
    }
    // Voices load late on some browsers; asking early starts the load.
    synth.getVoices?.();
    // Leaving the app (or locking the screen): the persona's server voice
    // keeps reading through the <audio> element, like a podcast app; a
    // sentence it cannot play there waits. The device voice is unreliable in
    // a backgrounded PWA (iOS keeps talking or stops at random), so it pauses.
    // Either way the reply goes on from the waiting sentence on coming back.
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        unlocked = false;
        if (on && serverVoice && playerUnlocked) speaker.setBackground(true);
        else {
          speaker.pause();
          // Unlock again on the next tap: iOS may suspend the player meanwhile.
          playerUnlocked = false;
        }
      } else if (!on) speaker.setBackground(false);
      else {
        if (!rec) setAudioSession("playback");
        speaker.resume();
      }
    });
    return {
      get on() { return on; },
      /** Turn read-aloud on (hands-free needs it); inside a gesture. */
      enable: () => {
        if (on) return;
        on = true;
        try { localStorage.setItem("speak", "true"); } catch { /* storage unavailable */ }
        unlocked = false; unlock(); show();
      },
      begin: (id, userText, shown) => {
        if (!on) { speaker.stop(); return; }
        // Speaker, not earpiece, for either voice; not while recording.
        if (!rec) setAudioSession("playback");
        speaker.begin(id, userText, shown);
      },
      update: (id, text, final) => { if (on) speaker.update(id, text, final); },
      tool: (id) => { if (on) speaker.tool(id); },
      stop: () => speaker.stop(),
      /** The turn the speaker is reading, if any. */
      get turnId() { return speaker.turnId; },
      /** A sentence is playing right now. */
      get speaking() { return speaker.speaking; },
      /** Read one message aloud now (the ▶ button), read-aloud on or off. */
      say: (text) => {
        if (!unlocked) { speaker.unlock(); unlocked = true; }
        unlockAudio();
        if (!rec) setAudioSession("playback");
        const id = `say-${Date.now()}`;
        speaker.begin(id, "", "");
        speaker.update(id, text, true);
        return id;
      },
      unlockIfOn: () => {
        if (!on) return Promise.resolve();
        speaker.unlock(); unlocked = true;
        return unlockAudio();
      },
      /** The server can speak with the persona's voice (from /api/info). */
      setServerVoice: (available) => { serverVoice = !!available; },
      get serverVoice() { return serverVoice; },
      isOn: () => on,
      /** English and Dutch voices this device offers, with the one in use marked. */
      voices: () => ["en", "nl"].map((lang) => {
        const list = (synth.getVoices?.() || []).filter((v) => String(v.lang || "").toLowerCase().replace("_", "-").startsWith(lang));
        return { lang, list, current: PBSpeech.pickVoice(list, lang, chosenVoice(lang)) };
      }),
      /** Use this voice for its language from now on, and let it say a line. */
      choose: (lang, voice) => {
        try { localStorage.setItem(`voice.${lang}`, voice.voiceURI); } catch { /* storage unavailable */ }
        speaker.stop();
        const u = new SpeechSynthesisUtterance(lang === "nl" ? "Hallo, zo klink ik." : "Hello, this is how I sound.");
        u.lang = voice.lang; u.voice = voice;
        synth.speak(u);
      },
    };
  })();
  const fmtTime = (at) => at ? new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  function toast(msg, ms = 3500) {
    toastEl.textContent = msg; toastEl.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(() => (toastEl.hidden = true), ms);
  }
  function setBusy(b) {
    busy = b;
    stopBtn.hidden = !b;
    // While a reply runs, Send steers it and the queue button waits for it.
    queueBtn.hidden = !b;
    sendBtn.setAttribute("aria-label", b ? "Steer" : "Send");
    sendBtn.title = b ? "Steer: applies after the current step" : "Send";
    textEl.placeholder = b ? "Steer or queue…" : "Message";
    if (!b) setActivity("");
  }
  function setActivity(note) {
    activityEl.hidden = !note;
    activityEl.textContent = note || "";
    activityEl.title = note || "";
  }

  /** Split a stored user message into caption + image file names. */
  function splitUser(text) {
    const images = [];
    const caption = text.replace(ATTACHED, (_, p) => { images.push(p.split(/[\\/]/).pop()); return ""; }).replace(SPEECH_NOTE, "").trim();
    return { text: caption, images };
  }

  // ---------- rendering ----------
  function userEl(u, at) {
    const el = document.createElement("div");
    el.className = "msg user";
    if (u.images?.length) {
      const t = document.createElement("div");
      t.className = "thumbs";
      for (const n of u.images) {
        const img = document.createElement("img");
        img.loading = "lazy"; img.src = `api/file/${encodeURIComponent(n)}`;
        t.appendChild(img);
      }
      el.appendChild(t);
    }
    if (u.text) {
      const b = document.createElement("div");
      b.className = "bubble";
      b.textContent = (u.voice ? "🎙️ " : "") + u.text;
      el.appendChild(b);
    }
    const tm = document.createElement("div");
    tm.className = "time"; tm.textContent = fmtTime(at);
    el.appendChild(tm);
    return el;
  }

  function assistantEl(text, at) {
    const el = document.createElement("div");
    el.className = "msg assistant";
    el.innerHTML = `<details class="fold thinking" hidden><summary>Thinking</summary><div class="inner"></div></details>` +
      `<details class="fold tools" hidden><summary>Tools</summary><div class="inner"><ol></ol></div></details>` +
      `<div class="body"></div><div class="meta"><span class="time"></span>` +
      `<button type="button" class="say" aria-label="Read this reply aloud" title="Read aloud">▶</button></div>`;
    el.querySelector(".body").innerHTML = md(text);
    el.querySelector(".time").textContent = fmtTime(at);
    const say = el.querySelector(".say");
    say.hidden = !window.speechSynthesis && !window.Audio;
    say.addEventListener("click", () => {
      const reply = current?.el === el ? current.text : (el.dataset.text ?? "");
      if (say.dataset.id && speech.turnId === say.dataset.id) { speech.stop(); delete say.dataset.id; return; }
      if (reply.trim()) say.dataset.id = speech.say(reply);
    });
    el.dataset.text = text;
    const thinking = el.querySelector(".thinking");
    function followOnFirstOpen() {
      if (!thinking.open) return;
      const inner = thinking.querySelector(".inner");
      inner.scrollTop = inner.scrollHeight;
      thinking.removeEventListener("toggle", followOnFirstOpen);
    }
    thinking.addEventListener("toggle", followOnFirstOpen);
    return el;
  }

  function noticeEl(text) {
    const el = document.createElement("div");
    el.className = "msg notice";
    el.innerHTML = `<div class="bubble"></div>`;
    el.querySelector(".bubble").textContent = text;
    return el;
  }

  function renderHistory(messages) {
    shownHistory = messages;
    if (current) recoverCompletedTrace(messages);
    const traces = Array.from(log.children, (el) => ({ el, trace: completedTraces.get(el) }))
      .filter(({ trace }) => trace);
    const logTop = log.getBoundingClientRect().top;
    const following = nearBottom();
    const scrollPositions = [];
    let anchor;
    const rows = messages.map((m) => {
      if (m.role === "user") return userEl(splitUser(m.text), m.at);
      // History has no stream turn ID. Match the exact reply within the
      // server timestamps for this turn, whose messages were saved before Done.
      const index = traces.findIndex(({ trace }) =>
        m.text === trace.text && m.at >= trace.startedAt && m.at <= trace.endedAt);
      if (index < 0) {
        const el = assistantEl(m.text, m.at);
        if (m.trace) {
          renderTrace(el, { ...m.trace, ended: true }, false);
          completedTraces.set(el, { text: m.text, startedAt: m.at, endedAt: m.at });
        }
        return el;
      }
      const [{ el, trace }] = traces.splice(index, 1);
      trace.startedAt = trace.endedAt = m.at;
      const bounds = el.getBoundingClientRect();
      if (!following && !anchor && bounds.bottom > logTop) anchor = { el, top: bounds.top };
      for (const inner of el.querySelectorAll("details[open] .inner")) {
        scrollPositions.push([inner, inner.scrollTop]);
      }
      el.querySelector(".time").textContent = fmtTime(m.at);
      return el;
    });
    log.replaceChildren(...rows);
    for (const [inner, top] of scrollPositions) inner.scrollTop = top;
    if (anchor) log.scrollTop += anchor.el.getBoundingClientRect().top - anchor.top;
    else scroll(true);
  }

  function recoverCompletedTrace(messages) {
    const turn = current;
    if (!turn.thinking && !turn.tools.length) return;
    // The turn may have finished while the phone was offline. The history
    // stores its user row at the turn start and the reply when it finished.
    const index = messages.findIndex((m) => m.role === "assistant" && m.at >= turn.at);
    const reply = messages[index], previous = messages[index - 1];
    if (!reply || previous?.role !== "user" || previous.at > reply.at || !reply.text.startsWith(turn.text)) return;
    const user = splitUser(previous.text);
    const images = turn.user.images ?? [];
    // Delivered steers are stored after the prompt as "[steer] …" lines.
    const sameText = user.text === turn.user.text || user.text.startsWith(`${turn.user.text}\n\n[`);
    if (!sameText || user.images.length !== images.length ||
        !user.images.every((image, i) => image === images[i])) return;

    if (reply.trace) {
      if (!reply.trace.thinking.startsWith(turn.thinking)) {
        turn.el.querySelector(".thinking .inner").replaceChildren();
      }
      Object.assign(turn, reply.trace);
      endTurn(reply.text, undefined, reply.at);
      return;
    }
    endTurn(reply.text, undefined, reply.at);
    for (const details of turn.el.querySelectorAll("details:not([hidden])")) {
      details.querySelector("summary").append(" · partial");
    }
  }

  // ---------- live turn ----------
  function beginTurn(turnId, user, at) {
    historyRefreshRequest++;
    log.appendChild(userEl(user, at));
    const el = assistantEl("", 0);
    el.querySelector(".body").classList.add("cursor");
    log.appendChild(el);
    current = { turnId, user, at, el, text: "", thinking: "", tools: [], raf: 0 };
    speech.begin(turnId, user?.text);
    setBusy(true);
    setActivity("Working…");
    scroll(true);
  }

  function paint() {
    if (!current || current.raf) return;
    const turn = current;
    turn.raf = requestAnimationFrame(() => {
      turn.raf = 0;
      if (current === turn) renderTurn(turn);
    });
  }

  function renderTurn(turn) {
    const { el, text } = turn;
    const th = el.querySelector(".thinking");
    const inner = th.querySelector(".inner");
    const readingThinking = th.open && inner.scrollHeight - inner.clientHeight - inner.scrollTop > 1;
    const stick = !readingThinking && nearBottom();
    el.querySelector(".body").innerHTML = md(text);
    renderTrace(el, turn, !readingThinking);
    if (stick) scroll(true);
  }

  function renderTrace(el, { thinking, tools, ended, truncated }, followThinking) {
    if (thinking) {
      const th = el.querySelector(".thinking");
      const inner = th.querySelector(".inner");
      th.hidden = false;
      const trace = inner.firstChild;
      const added = thinking.slice(trace?.length ?? 0);
      if (added) {
        // Keep the text node and leave scrollTop alone while the user is reading.
        if (trace) trace.appendData(added);
        else inner.append(added);
        if (th.open && followThinking) inner.scrollTop = inner.scrollHeight;
      }
    }
    const tl = el.querySelector(".tools");
    if (tools.length) {
      tl.hidden = false;
      tl.querySelector("summary").textContent = `Tools (${tools.length})`;
      tl.querySelector("ol").innerHTML = tools.map((t) =>
        `<li class="${t.ms === undefined && !ended ? "running" : ""}">${esc(t.title)}${t.ms !== undefined ? ` <span class="ms">${(t.ms / 1000).toFixed(1)}s</span>` : ""}</li>`).join("");
    }
    if (truncated) {
      for (const details of el.querySelectorAll("details:not([hidden])")) {
        details.querySelector("summary").append(" · partial");
      }
    }
  }

  function endTurn(finalText, error, endedAt) {
    if (!current) { setBusy(false); return; }
    if (current.raf) cancelAnimationFrame(current.raf);
    if (typeof finalText === "string") current.text = finalText || current.text;
    current.ended = true;
    if (error) speech.stop();
    else speech.update(current.turnId, current.text, true);
    const el = current.el;
    el.querySelector(".body").classList.remove("cursor");
    el.querySelector(".time").textContent = fmtTime(endedAt ?? Date.now());
    el.dataset.text = current.text;
    if (error) {
      const e = document.createElement("div");
      e.className = "error"; e.textContent = "⚠️ " + error;
      el.insertBefore(e, el.querySelector(".meta"));
    }
    // Done can arrive in the same frame as the last thinking and tool events.
    renderTurn(current);
    if (endedAt !== undefined && (current.thinking || current.tools.length)) {
      completedTraces.set(el, { text: current.text, startedAt: current.at, endedAt });
    }
    current = null;
    setBusy(false);
    if (historyRefreshPending) refreshHistory();
  }

  // ---------- steering ----------
  // Instructions added while a reply runs. Pi takes a steer after the current
  // step's tool calls finish (never mid-generation), a queued one when the
  // reply would otherwise end; the label says which, and only "Delivered"
  // means the model has it.
  const steerEls = new Map();
  const STEER_FINAL = new Set(["delivered", "undelivered", "carried"]);
  function steerLabel(s) {
    if (s.state === "delivered") return "Delivered";
    if (s.state === "undelivered") return "Not delivered";
    return s.mode === "queue" ? "Queued · after this reply" : "Pending · after the current step";
  }
  function showSteer(s) {
    let el = steerEls.get(s.id);
    if (s.state === "carried") { el?.remove(); steerEls.delete(s.id); return; }
    if (el && STEER_FINAL.has(el.dataset.state) && !STEER_FINAL.has(s.state)) return;
    // A reconnect re-renders the log; put the bubble back above the reply.
    if (el && !el.isConnected) {
      if (current) current.el.before(el);
      else { steerEls.delete(s.id); el = undefined; }
    }
    if (!el) {
      if (!current) return;
      el = userEl({ text: s.text }, s.at);
      el.classList.add("steer");
      const st = document.createElement("div");
      st.className = "steer-state";
      el.insertBefore(st, el.querySelector(".time"));
      current.el.before(el);
      steerEls.set(s.id, el);
      scroll(true);
    }
    el.dataset.state = s.state;
    el.querySelector(".steer-state").textContent = steerLabel(s);
  }
  async function sendSteer(mode) {
    const text = textEl.value.trim();
    if (!text) return;
    if (pending.length) { toast("Photos can be sent once this reply is done."); return; }
    textEl.value = ""; autosize(); closeCommandMenu(); dictated = false;
    try {
      const r = await fetch("api/steer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, mode }),
      });
      const j = await r.json().catch(() => ({}));
      if (j.status === "accepted") showSteer(j.steer);
      else if (j.status !== "started") {
        textEl.value = text; autosize();
        toast(`Not sent: ${j.reason || j.error || `error ${r.status}`}`);
      }
    } catch {
      textEl.value = text; autosize();
      toast("Can't reach PhantomBot.");
    }
  }
  queueBtn.onclick = () => sendSteer("queue");

  function applySnapshot(t) {
    if (!t) { endTurn(); return; }
    if (current?.turnId !== t.turnId) {
      if (current) endTurn();
      beginTurn(t.turnId, t.user, t.at);
      speech.begin(t.turnId, t.user?.text, t.text);
    }
    current.text = t.text; current.thinking = t.thinking;
    current.tools = t.tools.map((x) => ({ title: x.title, ms: x.ms }));
    for (const s of t.steers || []) showSteer(s);
    speech.update(current.turnId, current.text); // text that streamed while away
    setActivity(t.status || "Working…");
    paint();
  }

  // ---------- status dot ----------
  // Green: connected and every server behind a reply is up. Yellow: the
  // voice is down. Red: no connection, or the model is down. Tap for details.
  let connected = false, checks = [];
  function showStatus() {
    const down = checks.filter((c) => !c.ok).map((c) => c.name);
    connEl.className = "dot " + (!connected || down.includes("model") ? "off" : down.length ? "warn" : "on");
    const label = !connected ? "Not connected" : down.length ? `Down: ${down.join(", ")}` : "Connected, all servers up";
    connEl.setAttribute("aria-label", label); connEl.title = label;
  }
  let checking = null;
  function checkStatus() {
    if (checking || document.hidden) return checking;
    checking = fetch("api/status").then((r) => (r.ok ? r.json() : null)).then((s) => {
      if (s && Array.isArray(s.checks)) checks = s.checks;
    }, () => {}).finally(() => { checking = null; showStatus(); });
    return checking;
  }
  connEl.addEventListener("click", async () => {
    await checkStatus();
    const lines = [connected ? "Connected." : "Not connected to the bot."];
    for (const c of checks) lines.push(`${c.name[0].toUpperCase()}${c.name.slice(1)}: ${c.ok ? "up" : "down"}`);
    toast(lines.join(" · "), 5000);
  });
  setInterval(checkStatus, 60000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) checkStatus(); });

  // ---------- events ----------
  function connect() {
    const es = new EventSource("api/events");
    let pendingEvents;
    function on(type, apply) {
      es.addEventListener(type, (e) => {
        if (!e.data) return; // A transport error has no event data.
        const data = JSON.parse(e.data);
        if (pendingEvents) pendingEvents.push({ type, apply, data });
        else apply(data);
      });
    }
    es.onopen = () => { connected = true; showStatus(); checkStatus(); };
    es.onerror = () => { connected = false; showStatus(); };
    es.addEventListener("snapshot", async (e) => {
      const { turn } = JSON.parse(e.data);
      if (!pendingEvents && turn && current?.turnId === turn.turnId) {
        applySnapshot(turn);
        return;
      }

      // Events arriving during history load belong after this snapshot.
      const queued = [];
      pendingEvents = queued;
      loadingHistorySnapshot = true;
      historyRefreshRequest++;
      const messages = await fetchHistory();
      if (pendingEvents !== queued) return;
      pendingEvents = undefined;
      if (messages) {
        // A fast turn can already be in history by the time the query runs.
        const liveSince = turn?.at ?? queued.find(({ type }) => type === "turn.start")?.data.at;
        const missed = current && current.turnId !== turn?.turnId ? current : null;
        renderHistory(liveSince === undefined ? messages : messages.filter((m) => m.at < liveSince));
        current = null;
        // The reply being read finished while the app was away: read the rest.
        if (missed && speech.turnId === missed.turnId) {
          const reply = messages.find((m) => m.role === "assistant" && m.at >= missed.at);
          if (reply) speech.update(missed.turnId, reply.text, true);
        }
      }
      applySnapshot(turn);
      for (const { apply, data } of queued) apply(data);
      loadingHistorySnapshot = false;
      if (historyRefreshPending) refreshHistory();
    });
    on("turn.start", (d) => beginTurn(d.turnId, d.user, d.at));
    on("text", (d) => {
      if (!current || d.turnId !== current.turnId) return;
      current.text += d.text; paint();
      speech.update(current.turnId, current.text);
    });
    on("thinking", (d) => {
      if (!current || d.turnId !== current.turnId) return;
      current.thinking += d.text; paint();
    });
    on("tool", (d) => {
      if (!current || d.turnId !== current.turnId) return;
      current.tools[d.index] = { title: d.title }; paint();
      speech.tool(current.turnId); // text before a tool call is narration: don't read it
    });
    on("tool.done", (d) => {
      if (!current || d.turnId !== current.turnId) return;
      if (current.tools[d.index]) current.tools[d.index].ms = d.ms; paint();
    });
    on("status", (d) => {
      if (current?.turnId === d.turnId) setActivity(d.note);
    });
    on("done", (d) => {
      if (!current || d.turnId !== current.turnId) return;
      endTurn(d.text, undefined, d.at);
    });
    on("error", (d) => {
      if (!current || d.turnId !== current.turnId) return;
      endTurn(undefined, d.message);
    });
    on("steer", (d) => showSteer(d.steer));
    on("notice", (d) => { log.appendChild(noticeEl(d.text)); scroll(true); });
  }

  async function fetchHistory() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const r = await fetch("api/history?limit=80", { signal: controller.signal });
      if (r.ok) return (await r.json()).messages;
    } catch { /* offline; keep what is shown */ }
    finally { clearTimeout(timeout); }
  }

  // ---------- composer ----------
  // Keep the static shell's suggestions aligned with TELEGRAM_BOT_COMMANDS.
  const commands = [
    ["stop", "Stop the current response"],
    ["reset", "Start fresh and keep chat history"],
    ["status", "Show harness, uptime, and context"],
    ["harness", "List or switch harnesses"],
    ["update", "Install the latest PhantomBot release"],
    ["restart", "Restart the PhantomBot service"],
    ["coder", "Switch coding mode"],
    ["chattiness", "Control progress messages"],
    ["model", "Show or switch the model"],
    ["help", "List slash commands"],
    ["voices", "Choose the read-aloud voice (this device)"],
    ["silence", "Pause, in seconds, that sends a tapped voice message (this device)"],
  ];
  const commandMenu = $("command-menu");
  let activeCommand = -1;

  function closeCommandMenu() {
    commandMenu.hidden = true;
    textEl.removeAttribute("aria-activedescendant");
  }

  function pickCommand(option) {
    textEl.value = `/${option.dataset.command} `;
    textEl.setSelectionRange(textEl.value.length, textEl.value.length);
    autosize();
    closeCommandMenu();
  }

  function showCommandMenu() {
    closeCommandMenu();
    activeCommand = -1;
    if (!/^\/[a-z\d_-]*$/i.test(textEl.value)) return;
    const prefix = textEl.value.slice(1).toLowerCase();
    const options = commands.filter(([name]) => name.startsWith(prefix)).map(([name, description]) => {
      const option = document.createElement("li");
      option.id = `command-${name}`;
      option.dataset.command = name;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", "false");
      const label = document.createElement("strong");
      label.textContent = `/${name}`;
      const detail = document.createElement("span");
      detail.textContent = description;
      option.append(label, detail);
      option.addEventListener("click", () => pickCommand(option));
      return option;
    });
    commandMenu.replaceChildren(...options);
    commandMenu.hidden = options.length === 0;
    commandMenu.scrollTop = 0;
  }
  // Choosing an item should leave focus and the software keyboard in the composer.
  commandMenu.addEventListener("mousedown", (e) => e.preventDefault());

  function autosize() {
    textEl.style.height = "auto";
    const border = textEl.offsetHeight - textEl.clientHeight;
    textEl.style.height = Math.min(textEl.scrollHeight + border, innerHeight * 0.4) + "px";
  }
  // Typing or dictating means the user is talking: stop reading aloud.
  textEl.addEventListener("input", () => { speech.stop(); autosize(); showCommandMenu(); });
  textEl.addEventListener("focus", showCommandMenu);
  textEl.addEventListener("blur", closeCommandMenu);
  textEl.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (!commandMenu.hidden) {
      const options = commandMenu.children;
      if (e.key === "Escape") {
        e.preventDefault();
        closeCommandMenu();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        options[activeCommand]?.setAttribute("aria-selected", "false");
        const step = e.key === "ArrowDown" ? 1 : -1;
        if (activeCommand < 0 && step < 0) activeCommand = options.length;
        activeCommand = (activeCommand + step + options.length) % options.length;
        const option = options[activeCommand];
        option.setAttribute("aria-selected", "true");
        textEl.setAttribute("aria-activedescendant", option.id);
        const top = option.offsetTop - commandMenu.scrollTop;
        if (top < 0) commandMenu.scrollTop += top;
        else commandMenu.scrollTop += Math.max(0, top + option.offsetHeight - commandMenu.clientHeight);
        return;
      }
      if (e.key === "Enter" && activeCommand >= 0 && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        pickCommand(options[activeCommand]);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && (!isTouch || e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); }
  });

  /** Downscale to ≤2048px JPEG so phone photos upload fast; GIFs pass through. */
  async function prepareImage(file) {
    if (file.type === "image/gif") return file;
    try {
      const bmp = await createImageBitmap(file);
      const scale = Math.min(1, 2048 / Math.max(bmp.width, bmp.height));
      if (scale === 1 && file.size < 3e6 && /jpe?g|png|webp/.test(file.type)) return file;
      const c = document.createElement("canvas");
      c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      return await new Promise((res) => c.toBlob((b) => res(b || file), "image/jpeg", 0.85));
    } catch { return file; }
  }

  function renderPreviews() {
    previewsEl.hidden = pending.length === 0;
    previewsEl.innerHTML = "";
    pending.forEach((p, i) => {
      const d = document.createElement("div");
      d.className = "p";
      d.innerHTML = `<img src="${p.url}"><button type="button" aria-label="Remove">×</button>`;
      d.querySelector("button").onclick = () => { URL.revokeObjectURL(p.url); pending.splice(i, 1); renderPreviews(); };
      previewsEl.appendChild(d);
    });
  }

  let preparingImages = false;
  async function addImages(files) {
    if (preparingImages) return;
    preparingImages = true;
    try {
      for (const file of files.slice(0, Math.max(0, info.maxImages - pending.length))) {
        const blob = await prepareImage(file);
        if (!/^(image\/(jpeg|png|webp|gif))$/.test(blob.type)) {
          toast("Use a JPEG, PNG, WebP or GIF image.");
          continue;
        }
        pending.push({ blob, url: URL.createObjectURL(blob) });
      }
      renderPreviews();
    } finally { preparingImages = false; }
  }
  $("attach").onclick = () => fileEl.click();
  fileEl.onchange = () => {
    const files = [...fileEl.files];
    fileEl.value = "";
    void addImages(files);
  };
  textEl.addEventListener("paste", (event) => {
    const files = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith("image/"));
    if (!files.length) return;
    event.preventDefault();
    void addImages(files);
  });

  async function post(path, body) {
    try {
      const r = await fetch(path, { method: "POST", body });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) toast(j.busy ? "Still working on the last message — tap ■ to stop it." : (j.error || `Error ${r.status}`));
      return { ok: r.ok, ...j };
    } catch {
      toast("Can't reach PhantomBot.");
      return { ok: false };
    }
  }

  /** `/voices`: list this device's voices in the chat; tap one to use it. Never sent. */
  function showVoices() {
    const el = noticeEl("");
    const bubble = el.querySelector(".bubble");
    const groups = speech.voices();
    if (!groups.some((g) => g.list.length)) bubble.textContent = "This browser lists no English or Dutch voices.";
    else bubble.textContent = "Read-aloud voices on this device. Tap one to use it for that language."
      + (speech.serverVoice ? " English replies use the persona's own voice from the server; these voices are the fallback." : "");
    for (const { lang, list, current } of groups) {
      if (!list.length) continue;
      const head = document.createElement("div");
      head.className = "voice-lang";
      head.textContent = lang === "nl" ? "Dutch" : "English";
      const ul = document.createElement("ul");
      ul.className = "voices";
      for (const v of list) {
        const li = document.createElement("li");
        li.textContent = `${v === current ? "▶ " : ""}${v.name} · ${v.lang}${v.localService ? "" : " · online"}`;
        const uri = document.createElement("small");
        uri.textContent = v.voiceURI;
        li.append(uri);
        li.addEventListener("click", () => { speech.choose(lang, v); el.remove(); showVoices(); });
        ul.append(li);
      }
      bubble.append(head, ul);
    }
    log.append(el);
    scroll(true);
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    speech.unlockIfOn(); // A send is a gesture: iOS lets the reply speak.
    const text = textEl.value.trim();
    if (text === "/voices" && pending.length === 0) {
      textEl.value = ""; autosize(); closeCommandMenu();
      showVoices();
      return;
    }
    const silenceCmd = /^\/silence(?:\s+(\S+))?$/.exec(text);
    if (silenceCmd && pending.length === 0) {
      textEl.value = ""; autosize(); closeCommandMenu();
      const secs = silenceCmd[1] === undefined ? undefined : Number(silenceCmd[1].replace(",", "."));
      if (secs !== undefined && (!(secs >= 0.5) || secs > 10)) {
        toast("Use a pause between 0.5 and 10 seconds, e.g. /silence 2");
        return;
      }
      if (secs !== undefined) { try { localStorage.setItem(SILENCE_KEY, String(Math.round(secs * 1000))); } catch { /* storage unavailable */ } }
      log.append(noticeEl(`A tapped voice message is sent after ${(silenceMs() / 1000).toFixed(1)} s of silence on this device.${secs === undefined ? " Change it with /silence 2 (0.5 to 10 seconds)." : ""}`));
      scroll(true);
      return;
    }
    if (preparingImages) { toast("Preparing photos. Try sending again in a moment."); return; }
    if (busy && pending.length) { toast("Send the photos after this reply finishes, or stop the reply first."); return; }
    if (!text && pending.length === 0) return;
    if (busy && !text.startsWith("/")) { await sendSteer("steer"); return; }
    const fd = new FormData();
    fd.set("text", text);
    // Tell the model the text was dictated, and that its reply will be heard.
    const wasDictated = dictated && !!text;
    if (wasDictated) fd.set("dictated", "1");
    if (speech.isOn()) fd.set("spoken", "1");
    pending.forEach((p, i) => fd.append("image", p.blob, `photo-${i}.${(p.blob.type.split("/")[1] || "jpg")}`));
    const sent = pending;
    textEl.value = ""; autosize(); closeCommandMenu();
    pending = []; renderPreviews(); dictated = false;
    const r = await post("api/message", fd);
    if (!r.ok && !r.command) {
      textEl.value = text; autosize(); dictated = wasDictated;
      if (document.activeElement === textEl) showCommandMenu();
      pending = sent; renderPreviews();
    } else sent.forEach((p) => URL.revokeObjectURL(p.url));
  });

  stopBtn.onclick = () => { speech.stop(); post("api/stop"); };

  // ---------- voice ----------
  // Record → transcribe on the server → sent as a message (or, when the
  // composer is in use, put in the message box). The audio is never kept.
  const MAX_RECORDING_MS = 5 * 60 * 1000;
  const micCancelBtn = $("mic-cancel");
  let rec = null, chunks = [], recStart = 0, recTimer = null, recCancelled = false;
  // True while the message box holds a transcript; cleared when it is emptied or sent.
  let dictated = false;
  textEl.addEventListener("input", () => { if (!textEl.value.trim()) dictated = false; });
  const fmtDuration = (ms) => {
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };
  function endRecordingUi() {
    clearInterval(recTimer); recTimer = null;
    micBtn.classList.remove("recording");
    micBtn.setAttribute("aria-label", "Record voice"); micBtn.title = "Record voice";
    micCancelBtn.hidden = true;
  }
  micCancelBtn.onclick = () => finishRecording("cancel");

  // Two ways to talk, both sent straight away when the composer is empty:
  //  - tap: listen until a pause (see /silence), or tap the mic again to send now;
  //  - hold: record while held, release to send, slide off the button to discard.
  // With text or photos in the composer, or a reply still running, the
  // transcript goes into the composer instead, as before.
  const HOLD_MS = 350;
  const SILENCE_KEY = "phantombot.web.silenceMs";
  const silenceMs = () => {
    let v; try { v = Number(localStorage.getItem(SILENCE_KEY)); } catch { /* storage unavailable */ }
    return v >= 500 && v <= 10000 ? v : 1500;
  };
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  let press = null;       // { downAt, upAt, inside, holdTimer } while the button decides tap vs hold
  let recMode = null;     // "tap" | "hold"
  let recAction = null;   // "send" | "cancel" | "nospeech" once the recording is ending
  let recStream = null, vadCtx = null, vadStop = null;

  // Hands-free: after a reply has been read aloud, the mic opens by itself
  // in tap mode, so a pause sends. Hearing nothing, or a discarded
  // recording, switches it off.
  const hfBtn = $("handsfree");
  const HF_KEY = "phantombot.web.handsfree";
  let handsFree = false, recHandsFree = false;
  try { handsFree = localStorage.getItem(HF_KEY) === "true"; } catch { /* storage unavailable */ }
  function setHandsFree(v, note) {
    handsFree = v;
    try { localStorage.setItem(HF_KEY, String(v)); } catch { /* storage unavailable */ }
    hfBtn.setAttribute("aria-pressed", String(v));
    const label = v ? "Hands-free conversation is on" : "Hands-free conversation";
    hfBtn.setAttribute("aria-label", label); hfBtn.title = label;
    if (note) toast(note);
  }
  hfBtn.addEventListener("click", () => {
    if (!handsFree) {
      speech.enable();
      setHandsFree(true, "Hands-free on: after each spoken reply the mic opens. Stay quiet to stop.");
    } else setHandsFree(false, "Hands-free off.");
  });
  document.addEventListener("pb:spoken", (e) => {
    const id = String(e.detail || "");
    if (!handsFree || rec || busy || document.hidden || id.startsWith("say-")) return;
    setTimeout(() => {
      if (!handsFree || rec || busy || document.hidden) return;
      closeMeter();
      if (AudioCtx) { try { vadCtx = new AudioCtx(); vadCtx.resume?.().catch(() => {}); } catch { /* no meter */ } }
      recRetried = false; press = null;
      recHandsFree = true;
      startRecording("tap");
    }, 300);
  });

  function closeMeter() {
    vadStop?.(); vadStop = null;
    try { vadCtx?.close(); } catch { /* already closed */ }
    vadCtx = null;
  }

  function finishRecording(action) {
    if (!rec || recAction) return;
    recAction = action;
    vadStop?.(); vadStop = null;
    rec.stop();
  }

  function insideMic(e) {
    const r = micBtn.getBoundingClientRect(), m = 24;
    return e.clientX >= r.left - m && e.clientX <= r.right + m && e.clientY >= r.top - m && e.clientY <= r.bottom + m;
  }

  function listenForPause(stream, retried = false) {
    if (!vadCtx) return;
    // iOS suspends (or "interrupts") the meter's AudioContext when the mic
    // opens; it then hears only zeros. It was started in the tap, so it may
    // be resumed now.
    if (vadCtx.state !== "running") vadCtx.resume?.().catch(() => {});
    try {
      const src = vadCtx.createMediaStreamSource(stream);
      const analyser = vadCtx.createAnalyser();
      analyser.fftSize = 1024;
      src.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      const detector = PBSpeech.createSilenceDetector({ silenceMs: silenceMs() });
      const timer = setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += v * v;
        const result = detector.feed(Math.sqrt(sum / buf.length), Date.now());
        if (result === "silence") finishRecording("send");
        else if (result === "nospeech") finishRecording("nospeech");
        else if (result === "deadmeter") {
          vadStop?.(); vadStop = null;
          const ctx = vadCtx;
          // Suspended meter: resume it once and listen again.
          if (!retried && ctx && ctx.state !== "closed") {
            Promise.resolve(ctx.resume?.()).catch(() => {}).then(() => {
              if (!rec || recStream !== stream || vadCtx !== ctx) return;
              if (ctx.state === "running") {
                clientLog("voice level meter resumed", `after ${Date.now() - recStart} ms`);
                listenForPause(stream, true);
              } else meterDead(stream);
            });
            return;
          }
          meterDead(stream);
        }
      }, 50);
      vadStop = () => { clearInterval(timer); try { src.disconnect(); } catch { /* gone */ } };
    } catch { /* no level meter: the mic tap still sends */ }
  }

  /** The meter hears nothing at all: keep recording; the mic tap sends it. */
  function meterDead(stream) {
    recMode = "tap-manual";
    clientLog("voice level meter dead", `ctx ${vadCtx?.state}, track muted ${stream.getAudioTracks()[0]?.muted}`);
  }

  /** Both the press and the recorder are known: settle tap vs hold. */
  function decidePress() {
    if (!rec || !press || press.upAt === undefined) return;
    const p = press; press = null;
    clearTimeout(p.holdTimer);
    if (p.upAt - p.downAt >= HOLD_MS) {
      recMode = "hold";
      finishRecording(p.inside ? "send" : "cancel");
    } else {
      recMode = "tap";
      listenForPause(recStream);
    }
  }

  async function uploadRecording(blob) {
    const name = "voice." + (blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "webm");
    const direct = !busy && !textEl.value.trim() && pending.length === 0;
    const fd = new FormData();
    fd.set("audio", blob, name);
    if (direct) { if (speech.isOn()) fd.set("spoken", "1"); }
    else fd.set("mode", "transcribe");
    setActivity("transcribing…");
    try {
      let r = await fetch("api/voice", { method: "POST", body: fd });
      let body = await r.json().catch(() => ({}));
      if (direct && r.status === 409) {
        // A reply started meanwhile: keep the words in the composer instead.
        fd.set("mode", "transcribe");
        r = await fetch("api/voice", { method: "POST", body: fd });
        body = await r.json().catch(() => ({}));
        if (r.ok) body.inserted = true;
      }
      if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
      if (!direct || body.inserted) {
        const before = textEl.value.trim();
        textEl.value = before ? `${before} ${body.transcript}` : body.transcript;
        dictated = true;
        autosize();
        textEl.focus();
        textEl.setSelectionRange(textEl.value.length, textEl.value.length);
      }
    } catch (err) {
      toast(err.message || String(err), 6000);
    } finally {
      if (activityEl.textContent === "transcribing…") setActivity("");
    }
  }

  let recRetried = false;

  /** `retryMode` restarts a recording iOS cut off, keeping tap/hold as it was. */
  async function startRecording(retryMode) {
    speech.stop();
    setAudioSession("auto");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // iOS Safari records audio/mp4 (AAC); others webm or ogg Opus.
      const type = ["audio/mp4", "audio/webm;codecs=opus", "audio/ogg;codecs=opus"].find((t) => MediaRecorder.isTypeSupported(t)) || "";
      rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      recStream = stream;
      chunks = []; recCancelled = false; recStart = Date.now(); recAction = null; recMode = retryMode ?? null;
      rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      // iOS sometimes ends the microphone right after it opened (just after
      // read-aloud played): restart once instead of failing the tap.
      const track = stream.getAudioTracks()[0];
      if (track) track.onended = () => { if (rec && !recAction && Date.now() - recStart < 2500) finishRecording("restart"); };
      rec.onstop = async () => {
        const action = recAction;
        const unexpected = action === null || action === "restart";
        if (unexpected && !recRetried && Date.now() - recStart < 2500) {
          recRetried = true;
          clientLog("voice recording cut off at start", `after ${Date.now() - recStart} ms; restarting`);
          const mode = recMode;
          stream.getTracks().forEach((t) => t.stop());
          vadStop?.(); vadStop = null; // keep the meter's AudioContext: it was made in the tap
          clearInterval(recTimer); recTimer = null;
          rec = null; chunks = []; recStream = null; recAction = null;
          startRecording(mode);
          return;
        }
        closeMeter();
        stream.getTracks().forEach((t) => t.stop());
        endRecordingUi();
        const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
        rec = null; chunks = []; recStream = null; recAction = null; recMode = null; press = null;
        const fromHandsFree = recHandsFree; recHandsFree = false;
        if (action === "cancel") { setActivity(""); if (fromHandsFree) setHandsFree(false); toast("Recording discarded."); return; }
        if (action === "nospeech") {
          setActivity("");
          if (fromHandsFree) setHandsFree(false, "Didn't hear anything, so hands-free is off.");
          else toast("Didn't hear anything.");
          return;
        }
        if (blob.size < 1000) { setActivity(""); return; }
        await uploadRecording(blob);
      };
      rec.start(1000);
      micBtn.classList.add("recording");
      micBtn.setAttribute("aria-label", "Send recording"); micBtn.title = "Send recording";
      micCancelBtn.hidden = false;
      const tick = () => {
        const ms = Date.now() - recStart;
        const hint = recMode === "tap" ? "sends after a pause · tap the mic to send now"
          : recMode === "tap-manual" ? "tap the mic to send"
          : recMode === null && press && Date.now() - press.downAt >= HOLD_MS ? "release to send · slide off to discard"
          : "";
        setActivity(`recording ${fmtDuration(ms)}${hint ? " · " + hint : ""}`);
        if (ms >= MAX_RECORDING_MS && rec?.state === "recording") {
          toast("Recordings stop at 5 minutes.");
          finishRecording("send");
        }
      };
      tick();
      recTimer = setInterval(tick, 250);
      if (retryMode === "tap") listenForPause(stream);
      decidePress();
    } catch (err) {
      endRecordingUi(); rec = null; press = null;
      toast("Microphone unavailable: " + (err.message || err));
    }
  }

  micBtn.addEventListener("pointerdown", async (e) => {
    e.preventDefault();
    if (rec) { speech.unlockIfOn(); finishRecording("send"); return; } // second tap: send now
    // Leave playback mode first: opening the mic while iOS is still in it
    // (right after a reply was read aloud) ends the recording at once.
    speech.stop();
    setAudioSession("auto");
    recRetried = false;
    // A gesture: unlock read-aloud for the reply to this message. Let it finish
    // before the mic opens; starting a recording cancels a pending play on iOS.
    const unlocked = speech.unlockIfOn();
    try { micBtn.setPointerCapture(e.pointerId); } catch { /* not supported */ }
    // iOS only starts an AudioContext inside a gesture; the pause detector needs one.
    // A fresh one per recording: iOS suspends a kept one in the background.
    closeMeter();
    if (AudioCtx) { try { vadCtx = new AudioCtx(); vadCtx.resume?.().catch(() => {}); } catch { /* no meter */ } }
    press = { downAt: Date.now() };
    await Promise.race([unlocked, new Promise((r) => setTimeout(r, 400))]);
    startRecording();
  });
  micBtn.addEventListener("pointerup", (e) => {
    if (!press) return;
    press.upAt = Date.now();
    press.inside = insideMic(e);
    decidePress();
  });
  micBtn.addEventListener("pointercancel", () => {
    if (!press) return;
    press.upAt = Date.now();
    press.inside = false; // the system took the touch over: treat as slid off
    decidePress();
  });
  micBtn.addEventListener("contextmenu", (e) => e.preventDefault());
  // Leaving the app mid-recording: iOS stops the microphone, so discard it.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { press = null; finishRecording("cancel"); closeMeter(); }
  });

  // Keep the screen on while a reply is being read aloud or hands-free is
  // on: a screen that goes to sleep hides the app, and that stops the voice.
  let wakeLock = null, wakePending = false, wakeRefused = false, wakeIdleSince = 0;
  const WAKE_GRACE_MS = 5000; // between sentences and before the mic opens
  function syncWake() {
    if (!navigator.wakeLock) return;
    if (document.hidden) wakeRefused = false; // the system drops the lock; ask again on return
    const active = handsFree || (speech.isOn() && busy) || speech.speaking;
    const now = Date.now();
    if (active) wakeIdleSince = 0;
    else if (!wakeIdleSince) wakeIdleSince = now;
    const want = !document.hidden && (active || now - wakeIdleSince < WAKE_GRACE_MS);
    if (want && !wakeLock && !wakePending && !wakeRefused) {
      wakePending = true;
      navigator.wakeLock.request("screen").then((lock) => {
        wakeLock = lock;
        lock.addEventListener("release", () => { if (wakeLock === lock) wakeLock = null; });
      }, (e) => { wakeRefused = true; clientLog("wake lock refused", e?.name || String(e)); })
        .finally(() => { wakePending = false; });
    } else if (!want && wakeLock) {
      const lock = wakeLock; wakeLock = null;
      lock.release().catch(() => {});
    }
  }
  setInterval(syncWake, 1000);
  document.addEventListener("visibilitychange", syncWake);

  // The server pushes a reply that finishes while the app is off screen.
  function reportPresence() {
    const body = new Blob([JSON.stringify({ visible: !document.hidden, at: Date.now() })], { type: "application/json" });
    if (!(navigator.sendBeacon && navigator.sendBeacon("api/presence", body))) {
      fetch("api/presence", { method: "POST", body, keepalive: true }).catch(() => {});
    }
  }
  document.addEventListener("visibilitychange", () => {
    reportPresence();
    if (!document.hidden) refreshHistory();
  });
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) refreshHistory();
  });
  window.addEventListener("pagehide", reportPresence);
  reportPresence();

  // ---------- boot ----------
  (async () => {
    try {
      const r = await fetch("api/info");
      if (r.ok) info = await r.json();
    } catch { /* offline */ }
    $("persona").textContent = info.persona || "PhantomBot";
    document.title = info.persona || "PhantomBot";
    micBtn.hidden = !info.voice || !window.MediaRecorder;
    hfBtn.hidden = micBtn.hidden || !(window.speechSynthesis || info.speech);
    setHandsFree(handsFree && !hfBtn.hidden);
    speech.setServerVoice(info.speech);
    connect();
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
      navigator.serviceWorker.addEventListener("message", (e) => {
        if (e.data?.type !== "push") return;
        refreshHistory();
        // The push can reach the phone before the sender saves the chat row.
        clearTimeout(pushRefreshTimer);
        pushRefreshTimer = setTimeout(refreshHistory, 2000);
      });
    }
    setupNotifications();
  })();

  // ---------- notifications (Web Push) ----------
  async function refreshHistory() {
    historyRefreshPending = true;
    if (current || loadingHistorySnapshot || document.hidden) return;
    const request = ++historyRefreshRequest;
    const messages = await fetchHistory();
    if (request !== historyRefreshRequest || current || document.hidden || !messages) return;
    historyRefreshPending = false;
    // Keep the existing chat elements when the fetch brings no new rows.
    const changed = messages.length !== shownHistory.length || messages.some((message, index) => {
      const shown = shownHistory[index];
      return message.at !== shown.at || message.role !== shown.role || message.text !== shown.text;
    });
    if (changed) renderHistory(messages);
  }

  const notifyBtn = $("notify");
  const b64ToBytes = (s) => {
    const raw = atob((s + "===".slice((s.length + 3) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  };
  function setNotifyState(on) {
    notifyBtn.setAttribute("aria-pressed", String(on));
    const label = on ? "Notifications are on" : "Turn on notifications";
    notifyBtn.setAttribute("aria-label", label);
    notifyBtn.title = label;
  }
  async function postJson(path, body) {
    const r = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
  }
  async function setupNotifications() {
    if (!info.push) return;
    notifyBtn.hidden = false;
    const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    if (!supported) { setNotifyState(false); return; }
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      // The browser still holds a subscription the server lost: send it again.
      if (sub && Notification.permission === "granted" && !info.pushSubscribed) {
        await postJson("api/push/subscribe", sub.toJSON());
      }
      setNotifyState(!!sub && Notification.permission === "granted");
    } catch { setNotifyState(false); }
  }
  notifyBtn.onclick = async () => {
    const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    if (!supported) {
      toast("To get notifications, open this page in Safari, tap Share, then Add to Home Screen, and open it from there.", 7000);
      return;
    }
    try {
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      if (existing && Notification.permission === "granted" && notifyBtn.getAttribute("aria-pressed") === "true") {
        if (!confirm("Turn off notifications on this phone?")) return;
        await postJson("api/push/unsubscribe", { endpoint: existing.endpoint }).catch(() => {});
        await existing.unsubscribe();
        setNotifyState(false);
        toast("Notifications are off.");
        return;
      }
      // iOS only shows the permission prompt in response to a tap.
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        toast("Notifications are blocked. Turn them on in Settings > Notifications.", 6000);
        return;
      }
      const r = await fetch("api/push/key");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const { publicKey } = await r.json();
      const sub = existing ?? await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64ToBytes(publicKey),
      });
      await postJson("api/push/subscribe", sub.toJSON());
      setNotifyState(true);
      toast("Notifications are on.");
    } catch (err) {
      toast("Could not turn on notifications: " + (err.message || err), 6000);
    }
  };
})();
