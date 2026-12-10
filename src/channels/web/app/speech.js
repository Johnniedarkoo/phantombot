/* Read replies aloud with the browser's own speechSynthesis. No server, no
 * download: the voices are the device's. Plain JS so it loads as a script in
 * the page and can be imported by the tests; everything here is pure except
 * createSpeaker, which takes the synth as a parameter.
 *
 * Only the reply TEXT stream is fed in. Thinking and tool traces arrive as
 * separate events and never reach this module; code blocks, tables, links and
 * emoji are stripped from the text before it is spoken. */
(function (root) {
  "use strict";

  const FENCE = /^ {0,3}(`{3,}|~{3,})/;

  /** [start, end) ranges of fenced code blocks; an unclosed one runs to the end. */
  function fenceRanges(raw) {
    const ranges = [];
    let open = null, pos = 0;
    for (const line of raw.split("\n")) {
      const m = FENCE.exec(line);
      if (m) {
        if (!open) open = { start: pos, mark: m[1][0], len: m[1].length };
        else if (m[1][0] === open.mark && m[1].length >= open.len && !line.trim().slice(m[1].length)) {
          ranges.push({ start: open.start, end: pos + line.length, closed: true });
          open = null;
        }
      }
      pos += line.length + 1;
    }
    if (open) ranges.push({ start: open.start, end: raw.length, closed: false });
    return ranges;
  }

  /** Markdown -> what a voice should say. */
  function speakableText(md) {
    let s = String(md || "");
    s = s.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\1[^\n]*|$)/gm, " ");
    s = s.replace(/<[^>\n]+>/g, " ");
    s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    s = s.replace(/https?:\/\/\S+/g, " ");
    s = s.replace(/`([^`\n]*)`/g, (_, code) => (code.length <= 24 ? code : " "));
    s = s.split("\n").filter((line) => !/^\s*\|/.test(line) && !/^\s*([-*_])(\s*\1){2,}\s*$/.test(line))
      .map((line) => line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^\s*>+\s?/, "")
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ""))
      .join("\n");
    s = s.replace(/(\*\*|__|~~)/g, "").replace(/(^|[\s(])[*_](?=\S)|(?<=\S)[*_](?=[\s).,!?:;]|$)/gm, "$1");
    s = s.replace(/\p{Extended_Pictographic}️?/gu, " ");
    s = s.replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{2,}/g, "\n");
    return s.trim();
  }

  /** Split speakable text into utterances: one sentence or one line each. */
  function sentences(text) {
    return text.split(/\n+|(?<=[.!?…])\s+/).map((x) => x.trim()).filter((x) => /[\p{L}\p{N}]/u.test(x));
  }

  /**
   * A long opening sentence in two at its first clause break, so the first
   * audio is made (and heard) sooner: a server voice makes a whole piece
   * before any of it plays, and its time grows with the length.
   */
  function splitOpening(sentence) {
    if (sentence.length < 80) return [sentence];
    const re = /[,;:–—]\s+/g;
    for (let m; (m = re.exec(sentence));) {
      const cut = m.index + 1;
      if (cut < 25) continue;
      if (sentence.length - cut < 25) break;
      return [sentence.slice(0, cut).trim(), sentence.slice(cut).trim()];
    }
    return [sentence];
  }

  /**
   * The next stable piece of a streaming reply: from `from` up to the last
   * sentence end that no later token can change, never inside a code block.
   * With `final` everything left is taken. Returns { text, to }.
   */
  function nextChunk(raw, from, final) {
    raw = String(raw || "");
    if (from >= raw.length) return { text: "", to: from };
    const ranges = fenceRanges(raw);
    const inFence = (i) => ranges.some((r) => i > r.start && i <= r.end);
    let to = from;
    if (final) to = raw.length;
    else {
      const open = ranges.find((r) => !r.closed);
      const limit = open ? open.start : raw.length;
      const re = /[.!?…:;](?=\s)|\n/g;
      re.lastIndex = from;
      for (let m; (m = re.exec(raw)) && m.index < limit;) {
        const end = m.index + m[0].length;
        if (!inFence(end)) to = end;
      }
      // A fence closed after `from`: take the block so the pointer moves past it.
      for (const r of ranges) if (r.closed && r.end >= to && r.start >= from && r.end < limit) to = Math.max(to, r.end);
    }
    if (to <= from) return { text: "", to: from };
    return { text: speakableText(raw.slice(from, to)), to };
  }

  const NL = new Set("de het een en is niet ik je jij dat die van voor met op te zijn wat er maar ook nog al wel om naar dit kan hoe bij uit mijn jouw wij we ze zij hebt heb heeft wordt worden graag morgen vandaag goed dank alvast hier daar waar wanneer omdat dus".split(" "));
  const EN = new Set("the a an and is not i you that of for with on to be what there but also it this can how at my your we they has have was were will would today tomorrow good thanks here where when because so are do does just from if or yes no now it's i'm here's let's which these those".split(" "));

  /** "nl" or "en" by function words, or undefined when it cannot tell. */
  function detectLang(text) {
    let nl = 0, en = 0;
    for (const w of String(text || "").toLowerCase().match(/\p{L}+(?:'\p{L}+)?/gu) || []) {
      if (NL.has(w)) nl++;
      if (EN.has(w)) en++;
    }
    if (nl + en < 2 || nl === en) return undefined;
    return nl > en ? "nl" : "en";
  }

  /** The best voice for a language from getVoices(); a chosen voiceURI wins. */
  function pickVoice(voices, lang, chosenURI) {
    const all = (voices || []).filter((v) => String(v.lang || "").toLowerCase().replace("_", "-").startsWith(lang));
    if (!all.length) return undefined;
    const chosen = chosenURI && all.find((v) => v.voiceURI === chosenURI);
    if (chosen) return chosen;
    // iOS names a downloaded voice plainly ("Zoe") and marks its quality only
    // in voiceURI (com.apple.voice.premium.en-US.Zoe), so check both.
    const quality = (v) => {
      const id = `${v.name || ""} ${v.voiceURI || ""}`;
      return /premium/i.test(id) ? 6 : /(enhanced|natural|neural)/i.test(id) ? 4 : 0;
    };
    const home = lang === "nl" ? /nl-nl/i : /en-us/i;
    const score = (v) => quality(v) + (v.localService ? 2 : 0) + (v.default ? 1 : 0) + (home.test(v.lang) ? 1 : 0);
    return all.slice().sort((a, b) => score(b) - score(a))[0];
  }

  /**
   * The read-aloud queue. One utterance in flight at a time: iOS drops
   * utterances queued in the synth itself and Chrome cuts long ones off, so
   * the queue is ours and each piece is one sentence.
   *
   * `remote`, when given, is a server voice: { handles(lang), fetch(text) →
   * Promise<audio>, play(audio) → Promise (resolves when done; false when it
   * could not play), stop() }. For a
   * language it handles, the next few sentences are fetched ahead while the
   * current one plays; a failed fetch is spoken by the device voice instead.
   */
  function createSpeaker({ synth, Utterance, fallbackLang = "en", chosenVoice = () => undefined, remote = null, setTimer = setTimeout, clearTimer = clearTimeout, onFinished = null }) {
    let turnId = null, raw = "", spoken = 0, lang, hint = "", queue = [], speaking = null, silenced = false;
    // While paused (app in the background) text keeps queueing; resume() goes
    // on from the sentence that was interrupted. `playing` is that sentence.
    let paused = false, playing = null;
    // In the background (screen locked) only the server voice may go on:
    // a sentence it cannot play waits, paused, for the app to come back.
    let background = false;
    // The reply's first sentence is queued (and maybe split); see splitOpening.
    let opened = false;
    function holdForForeground(item) {
      item.audio = undefined; item.ctl = null; // fetch again on return
      queue.unshift(item);
      playing = null; speaking = null; paused = true;
    }
    // Text written before a tool call is narration ("Let me check…"): it is
    // dropped, not read. `segStart` is where the text after the last tool
    // call begins; `dropped` is the last narration, read after all if the
    // reply ends without any text after its tools.
    let segStart = 0, dropped = [];
    // `onFinished(turnId)` fires once when the whole reply has been read.
    let finalSeen = false, finishedFired = false;
    function maybeFinished() {
      if (!finalSeen || finishedFired || silenced || paused || speaking || queue.length) return;
      finishedFired = true;
      try { onFinished?.(turnId); } catch { /* listener's problem */ }
    }
    let watchdog;

    function voiceFor(l) { return pickVoice(synth.getVoices ? synth.getVoices() : [], l, chosenVoice(l)); }

    const PREFETCH = 3;

    /** Empty the queue and cancel audio still being made for it. */
    function dropQueue() {
      for (const item of queue) { try { item.ctl?.abort(); } catch { /* ignore */ } }
      queue = [];
    }

    function pump() {
      if (!queue.length) { maybeFinished(); return; }
      if (paused || speaking || !lang) return;
      if (remote && remote.handles(lang)) return pumpRemote();
      if (background) { paused = true; return; }
      speakLocal(queue.shift().text);
    }

    function prefetch() {
      for (const item of queue.slice(0, PREFETCH)) {
        if (item.audio) continue;
        item.ctl = typeof AbortController === "function" ? new AbortController() : null;
        item.audio = Promise.resolve().then(() => remote.fetch(item.text, item.ctl?.signal)).catch(() => null);
      }
    }

    function pumpRemote() {
      prefetch();
      const item = queue.shift();
      const token = { remote: true };
      speaking = token; playing = item;
      prefetch();
      const finish = () => { if (speaking === token) { speaking = null; pump(); } };
      item.audio.then((audio) => {
        if (speaking !== token) return;
        if (!audio) { speaking = null; if (background) holdForForeground(item); else speakLocal(item.text); return; }
        // play() resolving false means it could not play: say it with the device voice.
        Promise.resolve(remote.play(audio)).then((ok) => {
          if (ok === false && speaking === token) {
            speaking = null;
            if (background) holdForForeground(item); else speakLocal(item.text);
          }
          else finish();
        }, finish);
      });
    }

    function speakLocal(text) {
      playing = { text };
      const u = new Utterance(text);
      u.lang = lang === "nl" ? "nl-NL" : "en-US";
      const voice = voiceFor(lang);
      if (voice) u.voice = voice;
      const done = () => {
        if (speaking !== u) return;
        clearTimer(watchdog);
        speaking = null;
        pump();
      };
      u.onend = done; u.onerror = done;
      speaking = u;
      // iOS sometimes never fires onend; do not let that stall the reply.
      watchdog = setTimer(done, 4000 + text.length * 150);
      synth.speak(u);
    }

    function decide(force) {
      if (lang) return;
      const sample = speakableText(raw.slice(0, spoken));
      if (sample.length < 60 && !force) return;
      const own = detectLang(sample);
      // The reply's own words decide; the user's message only when the reply
      // stays unclear (a Dutch question can get an English answer).
      if (!own && !force && sample.length < 300) return;
      lang = own || detectLang(hint) || fallbackLang;
    }

    return {
      /** Must run inside a user gesture once, or iOS stays silent. */
      unlock() {
        try {
          const u = new Utterance(" ");
          u.volume = 0;
          synth.speak(u);
        } catch { /* nothing to unlock */ }
      },
      /** A new reply started; `userText` helps pick the language early. */
      begin(id, userText, alreadyShown = "") {
        this.stop();
        turnId = id; hint = userText || ""; raw = alreadyShown; spoken = alreadyShown.length;
        silenced = false; lang = undefined; segStart = spoken; dropped = [];
        finalSeen = false; finishedFired = false; opened = false;
      },
      /** A tool call started: drop what the reply said so far but hasn't read. */
      tool(id) {
        if (id !== turnId || silenced) return;
        const rest = sentences(speakableText(raw.slice(spoken)));
        const unread = [...queue.map((q) => q.text), ...rest];
        if (unread.length) dropped = unread;
        dropQueue();
        spoken = segStart = raw.length;
      },
      /** The reply text so far (or the final text with `final`). */
      update(id, text, final = false) {
        if (id !== turnId || silenced) return;
        text = String(text || "");
        if (!text.startsWith(raw.slice(0, spoken))) { spoken = Math.min(spoken, text.length); }
        raw = text;
        const { text: piece, to } = nextChunk(raw, spoken, final);
        spoken = to;
        const parts = sentences(piece);
        if (parts.length && !opened) { opened = true; parts.splice(0, 1, ...splitOpening(parts[0])); }
        queue.push(...parts.map((text) => ({ text })));
        // The answer came before the tools and nothing followed them.
        if (final && dropped.length && !raw.slice(segStart).trim()) {
          queue.push(...dropped.map((text) => ({ text })));
        }
        if (final) { dropped = []; finalSeen = true; }
        decide(final);
        pump();
      },
      /** The app went to the background: stop the sound, keep the place. */
      pause() {
        if (paused) return;
        paused = true;
        if (speaking && playing) queue.unshift(playing);
        playing = null;
        clearTimer(watchdog);
        speaking = null;
        try { synth.cancel(); } catch { /* ignore */ }
        try { remote?.stop(); } catch { /* ignore */ }
      },
      /**
       * The app is in the background but the server voice may keep reading;
       * anything else waits there for resume().
       */
      setBackground(v) { background = !!v; },
      /** Back in the foreground: go on from where pause() stopped. */
      resume() {
        background = false;
        if (!paused) return;
        paused = false;
        if (!silenced) pump();
      },
      /** Stop talking and stay quiet for the rest of this reply. */
      stop() {
        silenced = true;
        dropQueue(); playing = null;
        clearTimer(watchdog);
        speaking = null;
        try { synth.cancel(); } catch { /* ignore */ }
        try { remote?.stop(); } catch { /* ignore */ }
      },
      get speaking() { return !!speaking; },
      get turnId() { return turnId; },
      get lang() { return lang; },
    };
  }

  /**
   * End-of-speech detection for a tap-to-talk recording. Feed it the mic level
   * (RMS, 0..1) every few tens of milliseconds. The first `calibrateMs` set the
   * room's noise floor; speech is a level well above it. Returns "silence" once
   * speech was heard and then `silenceMs` passed without any, "nospeech" when
   * nothing was heard within `noSpeechMs`, "deadmeter" when every level so far
   * was exactly zero for `deadMs` (a real microphone always hears some noise),
   * otherwise undefined.
   */
  function createSilenceDetector({ silenceMs = 1500, noSpeechMs = 8000, calibrateMs = 300, minLevel = 0.015, deadMs = 1000 } = {}) {
    let start, floor = 0, samples = 0, heard = false, lastVoice = 0, done = false, peak = 0;
    return {
      feed(level, now) {
        if (done) return undefined;
        if (start === undefined) start = now;
        peak = Math.max(peak, level);
        if (peak === 0 && now - start >= deadMs) { done = true; return "deadmeter"; }
        if (now - start < calibrateMs) {
          floor = (floor * samples + level) / (samples + 1); samples++;
          return undefined;
        }
        const threshold = Math.max(floor * 2.5, floor + 0.01, minLevel);
        if (level > threshold) { heard = true; lastVoice = now; }
        if (heard && now - lastVoice >= silenceMs) { done = true; return "silence"; }
        if (!heard && now - start >= noSpeechMs) { done = true; return "nospeech"; }
        return undefined;
      },
      get heard() { return heard; },
    };
  }

  root.PBSpeech = { speakableText, sentences, splitOpening, nextChunk, detectLang, pickVoice, createSpeaker, createSilenceDetector, fenceRanges };
})(typeof window !== "undefined" ? window : globalThis);
