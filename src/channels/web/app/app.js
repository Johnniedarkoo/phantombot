/* PhantomBot web channel client. Plain JS, no build step: edit and reload.
 *
 * Single source of truth is the SSE stream (/api/events): user bubbles come
 * from `turn.start`, the answer from `text`/`thinking`/`tool` events, and the
 * final Markdown from `done`. POSTs only start things; their JSON is used for
 * errors. On every reconnect the page reloads history and re-applies the
 * in-flight snapshot, so a phone that slept mid-turn catches up. */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const log = $("log"), textEl = $("text"), form = $("composer");
  const fileEl = $("file"), previewsEl = $("previews"), toastEl = $("toast");
  const micBtn = $("mic"), stopBtn = $("stop"), sendBtn = $("send");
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

  let info = { persona: "", voice: false, maxImages: 6 };
  let current = null; // { turnId, el, text, thinking, tools[], raf }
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
        if (!/^https?:/i.test(href)) return esc(token.text || "");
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
  const fmtTime = (at) => at ? new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  function toast(msg, ms = 3500) {
    toastEl.textContent = msg; toastEl.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(() => (toastEl.hidden = true), ms);
  }
  function setBusy(b) {
    busy = b;
    stopBtn.hidden = !b;
    sendBtn.hidden = b;
    if (!b) setActivity("");
  }
  function setActivity(note) {
    activityEl.hidden = !note;
    activityEl.textContent = note || "";
  }

  /** Split a stored user message into caption + image file names. */
  function splitUser(text) {
    const images = [];
    const caption = text.replace(ATTACHED, (_, p) => { images.push(p.split(/[\\/]/).pop()); return ""; }).trim();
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
      `<div class="body"></div><div class="time"></div>`;
    el.querySelector(".body").innerHTML = md(text);
    el.querySelector(".time").textContent = fmtTime(at);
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
    log.innerHTML = "";
    for (const m of messages) {
      log.appendChild(m.role === "user" ? userEl(splitUser(m.text), m.at) : assistantEl(m.text, m.at));
    }
    scroll(true);
  }

  // ---------- live turn ----------
  function beginTurn(turnId, user, at) {
    log.appendChild(userEl(user, at));
    const el = assistantEl("", 0);
    el.querySelector(".body").classList.add("cursor");
    log.appendChild(el);
    current = { turnId, el, text: "", thinking: "", tools: [], raf: 0 };
    setBusy(true);
    setActivity("thinking…");
    scroll(true);
  }

  function paint() {
    if (!current || current.raf) return;
    current.raf = requestAnimationFrame(() => {
      if (!current) return;
      current.raf = 0;
      const stick = nearBottom();
      const el = current.el;
      el.querySelector(".body").innerHTML = md(current.text);
      const th = el.querySelector(".thinking");
      if (current.thinking) {
        th.hidden = false;
        const inner = th.querySelector(".inner");
        inner.textContent = current.thinking;
        if (th.open) inner.scrollTop = inner.scrollHeight;
      }
      const tl = el.querySelector(".tools");
      if (current.tools.length) {
        tl.hidden = false;
        tl.querySelector("summary").textContent = `Tools (${current.tools.length})`;
        tl.querySelector("ol").innerHTML = current.tools.map((t) =>
          `<li class="${t.ms === undefined && !current.ended ? "running" : ""}">${esc(t.title)}${t.ms !== undefined ? ` <span class="ms">${(t.ms / 1000).toFixed(1)}s</span>` : ""}</li>`).join("");
      }
      if (stick) scroll(true);
    });
  }

  function endTurn(finalText, error) {
    if (!current) { setBusy(false); return; }
    if (current.raf) cancelAnimationFrame(current.raf);
    current.raf = 0;
    if (typeof finalText === "string") current.text = finalText || current.text;
    current.ended = true;
    const el = current.el;
    paint();
    requestAnimationFrame(() => {
      el.querySelector(".body").classList.remove("cursor");
      el.querySelector(".time").textContent = fmtTime(Date.now());
      if (error) {
        const e = document.createElement("div");
        e.className = "error"; e.textContent = "⚠️ " + error;
        el.insertBefore(e, el.querySelector(".time"));
      }
    });
    paint();
    current = null;
    setBusy(false);
  }

  function applySnapshot(t) {
    if (!t) { if (current) endTurn(); return; }
    beginTurn(t.turnId, t.user, t.at);
    current.text = t.text; current.thinking = t.thinking;
    current.tools = t.tools.map((x) => ({ title: x.title, ms: x.ms }));
    if (t.status) setActivity(t.status);
    paint();
  }

  // ---------- events ----------
  let es = null, firstSnapshot = true;
  function connect() {
    es = new EventSource("api/events");
    es.onopen = () => connEl.className = "dot on";
    es.onerror = () => connEl.className = "dot off";
    es.addEventListener("snapshot", async (e) => {
      const { turn } = JSON.parse(e.data);
      if (!firstSnapshot || !log.childElementCount) await loadHistory();
      firstSnapshot = false;
      current = null;
      applySnapshot(turn);
    });
    es.addEventListener("turn.start", (e) => { const d = JSON.parse(e.data); beginTurn(d.turnId, d.user, d.at); });
    es.addEventListener("text", (e) => {
      const d = JSON.parse(e.data); if (!current || d.turnId !== current.turnId) return;
      current.text += d.text; setActivity("writing…"); paint();
    });
    es.addEventListener("thinking", (e) => {
      const d = JSON.parse(e.data); if (!current || d.turnId !== current.turnId) return;
      current.thinking += d.text; setActivity("thinking…"); paint();
    });
    es.addEventListener("tool", (e) => {
      const d = JSON.parse(e.data); if (!current || d.turnId !== current.turnId) return;
      current.tools[d.index] = { title: d.title }; setActivity(d.title); paint();
    });
    es.addEventListener("tool.done", (e) => {
      const d = JSON.parse(e.data); if (!current || d.turnId !== current.turnId) return;
      if (current.tools[d.index]) current.tools[d.index].ms = d.ms; paint();
    });
    es.addEventListener("status", (e) => { const d = JSON.parse(e.data); setActivity(d.note); });
    es.addEventListener("done", (e) => {
      const d = JSON.parse(e.data); if (!current || d.turnId !== current.turnId) return;
      endTurn(d.text);
    });
    es.addEventListener("error", (e) => {
      if (!e.data) return; // transport error, handled by onerror
      const d = JSON.parse(e.data); if (!current || d.turnId !== current.turnId) return;
      endTurn(undefined, d.message);
    });
    es.addEventListener("notice", (e) => { const d = JSON.parse(e.data); log.appendChild(noticeEl(d.text)); scroll(true); });
  }

  async function loadHistory() {
    try {
      const r = await fetch("api/history?limit=80");
      if (r.ok) renderHistory((await r.json()).messages);
    } catch { /* offline; keep what is shown */ }
  }

  // ---------- composer ----------
  function autosize() {
    textEl.style.height = "auto";
    const border = textEl.offsetHeight - textEl.clientHeight;
    textEl.style.height = Math.min(textEl.scrollHeight + border, innerHeight * 0.4) + "px";
  }
  textEl.addEventListener("input", autosize);
  textEl.addEventListener("keydown", (e) => {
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

  $("attach").onclick = () => fileEl.click();
  fileEl.onchange = async () => {
    for (const f of [...fileEl.files].slice(0, info.maxImages - pending.length)) {
      const blob = await prepareImage(f);
      pending.push({ blob, url: URL.createObjectURL(blob) });
    }
    fileEl.value = "";
    renderPreviews();
  };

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

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = textEl.value.trim();
    if (!text && pending.length === 0) return;
    const fd = new FormData();
    fd.set("text", text);
    pending.forEach((p, i) => fd.append("image", p.blob, `photo-${i}.${(p.blob.type.split("/")[1] || "jpg")}`));
    const sent = pending;
    textEl.value = ""; autosize();
    pending = []; renderPreviews();
    const r = await post("api/message", fd);
    if (!r.ok && !r.command) {
      textEl.value = text; autosize();
      pending = sent; renderPreviews();
    } else sent.forEach((p) => URL.revokeObjectURL(p.url));
  });

  stopBtn.onclick = () => post("api/stop");

  // ---------- voice ----------
  let rec = null, chunks = [];
  micBtn.onclick = async () => {
    if (rec) { rec.stop(); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const type = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"].find((t) => MediaRecorder.isTypeSupported(t)) || "";
      rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      chunks = [];
      rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        micBtn.classList.remove("recording");
        const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
        rec = null;
        if (blob.size < 1000) return;
        const fd = new FormData();
        fd.set("audio", blob, "voice." + (blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "webm"));
        setActivity("transcribing…");
        const r = await post("api/voice", fd);
        if (!r.ok) setActivity("");
      };
      rec.start();
      micBtn.classList.add("recording");
    } catch (err) {
      toast("Microphone unavailable: " + (err.message || err));
    }
  };

  // ---------- boot ----------
  (async () => {
    try {
      const r = await fetch("api/info");
      if (r.ok) info = await r.json();
    } catch { /* offline */ }
    $("persona").textContent = info.persona || "PhantomBot";
    document.title = info.persona || "PhantomBot";
    micBtn.hidden = !info.voice || !window.MediaRecorder;
    connect();
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  })();
})();
