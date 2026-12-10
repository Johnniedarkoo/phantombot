import { describe, expect, test } from "bun:test";

// The browser script attaches itself to globalThis.PBSpeech.
// @ts-ignore -- plain browser script with no type declarations.
await import("../src/channels/web/app/speech.js");
const S = (globalThis as any).PBSpeech;

describe("speakableText", () => {
  test("drops code blocks, tables, links targets, urls and emoji", () => {
    const md = [
      "## Plan",
      "Run **this** first 👍:",
      "```bash",
      "rm -rf build",
      "```",
      "| a | b |",
      "|---|---|",
      "| 1 | 2 |",
      "- See [the docs](https://x.example/y) or https://z.example.",
      "> quoted `ls` and `a-very-long-inline-code-snippet-here`",
    ].join("\n");
    const out = S.speakableText(md);
    expect(out).not.toContain("rm -rf");
    expect(out).not.toContain("|");
    expect(out).not.toContain("http");
    expect(out).not.toContain("👍");
    expect(out).not.toContain("**");
    expect(out).not.toContain("#");
    expect(out).toContain("Plan");
    expect(out).toContain("Run this first");
    expect(out).toContain("See the docs or");
    expect(out).toContain("quoted ls and");
    expect(out).not.toContain("a-very-long-inline");
  });
});

describe("nextChunk", () => {
  test("waits for a sentence end while streaming", () => {
    expect(S.nextChunk("Hello there", 0, false)).toEqual({ text: "", to: 0 });
    const c = S.nextChunk("Hello there. How are", 0, false);
    expect(c.text).toBe("Hello there.");
    const d = S.nextChunk("Hello there. How are you? Fine", c.to, false);
    expect(d.text).toBe("How are you?");
    expect(S.nextChunk("Hello there. How are you? Fine", d.to, true).text).toBe("Fine");
  });

  test("does not speak into an open code block, and skips it once closed", () => {
    const open = "Try this.\n```js\nconsole.log(1). x\n";
    const a = S.nextChunk(open, 0, false);
    expect(a.text).toBe("Try this.");
    expect(S.nextChunk(open, a.to, false).text).toBe("");
    const closed = open + "```\nThen reload. And";
    const b = S.nextChunk(closed, a.to, false);
    expect(b.text).toBe("Then reload.");
    expect(b.text).not.toContain("console");
  });

  test("decimals are not sentence ends", () => {
    expect(S.nextChunk("It costs 3.50 euro", 0, false).text).toBe("");
  });
});

describe("splitOpening", () => {
  test("a long opening sentence splits at its first clause break with enough on both sides", () => {
    const long = "Sure, here is the plan for your day, starting with the dentist at nine and the report after lunch.";
    expect(S.splitOpening(long)).toEqual([
      "Sure, here is the plan for your day,",
      "starting with the dentist at nine and the report after lunch.",
    ]);
    expect(S.splitOpening("Short and sweet, really.")).toEqual(["Short and sweet, really."]);
    const noBreak = "This opening sentence has no clause break anywhere in it at all and just keeps on going.";
    expect(S.splitOpening(noBreak)).toEqual([noBreak]);
  });

  test("only the reply's first sentence is split", async () => {
    const f = fakeSynth();
    const played: string[] = [];
    let finishPlay: () => void = () => {};
    const remote = {
      handles: (l: string) => l === "en",
      fetch: async (t: string) => t,
      play: (a: string) => { played.push(a); return new Promise<void>((r) => (finishPlay = r)); },
      stop: () => {},
    };
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, remote, setTimer: f.setTimer, clearTimer: f.clearTimer });
    sp.begin("t1", "plan my day");
    const second = "After that you could go for a run, take a shower, and then cook something nice for dinner.";
    sp.update("t1", `Sure, here is the plan for your day, starting with the dentist at nine and the report. ${second}`, true);
    for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 0)); finishPlay(); }
    await new Promise((r) => setTimeout(r, 0));
    expect(played).toEqual([
      "Sure, here is the plan for your day,",
      "starting with the dentist at nine and the report.",
      second,
    ]);
  });
});

describe("detectLang", () => {
  test("Dutch and English", () => {
    expect(S.detectLang("Ik herinner je morgen om negen uur aan de tandarts.")).toBe("nl");
    expect(S.detectLang("I will remind you tomorrow at nine about the dentist.")).toBe("en");
    expect(S.detectLang("OK")).toBeUndefined();
  });
});

describe("pickVoice", () => {
  test("prefers enhanced local voices of the language", () => {
    const voices = [
      { name: "Samantha", lang: "en-US", localService: true, default: true },
      { name: "Xander", lang: "nl-NL", localService: true },
      { name: "Ellen (Enhanced)", lang: "nl-BE", localService: true },
    ];
    expect(S.pickVoice(voices, "nl").name).toBe("Ellen (Enhanced)");
    expect(S.pickVoice(voices, "en").name).toBe("Samantha");
    expect(S.pickVoice(voices, "de")).toBeUndefined();
  });

  test("finds iOS premium voices by voiceURI and prefers them over enhanced ones", () => {
    const voices = [
      { name: "Samantha", lang: "en-US", localService: true, default: true, voiceURI: "com.apple.voice.compact.en-US.Samantha" },
      { name: "Ava", lang: "en-US", localService: true, voiceURI: "com.apple.voice.enhanced.en-US.Ava" },
      { name: "Matilda", lang: "en-AU", localService: true, voiceURI: "com.apple.voice.premium.en-AU.Matilda" },
      { name: "Zoe", lang: "en-US", localService: true, voiceURI: "com.apple.voice.premium.en-US.Zoe" },
    ];
    expect(S.pickVoice(voices, "en").name).toBe("Zoe");
  });

  test("a voice chosen with /voices wins, but only for its own language", () => {
    const voices = [
      { name: "Samantha", lang: "en-US", localService: true, voiceURI: "com.apple.voice.compact.en-US.Samantha" },
      { name: "Zoe", lang: "en-US", localService: true, voiceURI: "com.apple.voice.premium.en-US.Zoe" },
      { name: "Xander", lang: "nl-NL", localService: true, voiceURI: "com.apple.voice.compact.nl-NL.Xander" },
    ];
    expect(S.pickVoice(voices, "en", "com.apple.voice.compact.en-US.Samantha").name).toBe("Samantha");
    expect(S.pickVoice(voices, "nl", "com.apple.voice.compact.en-US.Samantha").name).toBe("Xander");
    expect(S.pickVoice(voices, "en", "gone").name).toBe("Zoe");
  });
});

function fakeSynth() {
  const spoken: any[] = [];
  let cancels = 0;
  const synth = {
    speak: (u: any) => spoken.push(u),
    cancel: () => { cancels++; },
    getVoices: () => [{ name: "Xander", lang: "nl-NL", localService: true }],
  };
  class Utterance { text: string; lang = ""; voice: any; volume = 1; onend: any; onerror: any;
    constructor(t: string) { this.text = t; } }
  const timers: any[] = [];
  return {
    spoken, synth, Utterance, cancels: () => cancels,
    setTimer: (fn: any) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
  };
}

describe("createSpeaker", () => {
  test("speaks one sentence at a time, in the reply's language", () => {
    const f = fakeSynth();
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, setTimer: f.setTimer, clearTimer: f.clearTimer });
    sp.begin("t1", "Kun je me morgen herinneren?");
    sp.update("t1", "Ja, ik herinner je morgen om negen uur. Dan bel je de tandarts over de afspraak. En");
    expect(f.spoken.length).toBe(1);
    expect(f.spoken[0].lang).toBe("nl-NL");
    expect(f.spoken[0].voice.name).toBe("Xander");
    expect(f.spoken[0].text).toBe("Ja, ik herinner je morgen om negen uur.");
    f.spoken[0].onend();
    expect(f.spoken[1].text).toBe("Dan bel je de tandarts over de afspraak.");
    sp.update("t1", "Ja, ik herinner je morgen om negen uur. Dan bel je de tandarts over de afspraak. En verder niets", true);
    f.spoken[1].onend();
    expect(f.spoken[2].text).toBe("En verder niets");
  });

  test("stop silences the rest of the reply", () => {
    const f = fakeSynth();
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, setTimer: f.setTimer, clearTimer: f.clearTimer });
    sp.begin("t1", "hi");
    sp.update("t1", "This is the first sentence of the answer. And here is the second one. ");
    expect(f.spoken.length).toBe(1);
    sp.stop();
    expect(f.cancels()).toBe(2); // begin() also clears any previous reply
    f.spoken[0].onend();
    sp.update("t1", "This is the first sentence of the answer. And here is the second one. Third.", true);
    expect(f.spoken.length).toBe(1);
  });

  test("a reply resumed after a reload skips what was already shown", () => {
    const f = fakeSynth();
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, setTimer: f.setTimer, clearTimer: f.clearTimer });
    const shown = "The first part of this answer was already on the screen. ";
    sp.begin("t1", "question", shown);
    sp.update("t1", shown + "Now the new part arrives in English.", true);
    expect(f.spoken.map((u: any) => u.text)).toEqual(["Now the new part arrives in English."]);
  });

  test("a server voice plays English sentences in order and fetches ahead", async () => {
    const f = fakeSynth();
    const fetched: string[] = [];
    const played: string[] = [];
    let finishPlay: () => void = () => {};
    const remote = {
      handles: (l: string) => l === "en",
      fetch: async (t: string) => { fetched.push(t); return `audio:${t}`; },
      play: (a: string) => { played.push(a); return new Promise<void>((r) => (finishPlay = r)); },
      stop: () => {},
    };
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, remote, setTimer: f.setTimer, clearTimer: f.clearTimer });
    sp.begin("t1", "what should I practise");
    sp.update("t1", "Start with slow chords on the piano. Then play the drums for a while. Record what you like.", true);
    await new Promise((r) => setTimeout(r, 0));
    expect(f.spoken.length).toBe(0);
    expect(played).toEqual(["audio:Start with slow chords on the piano."]);
    expect(fetched.length).toBe(3); // the next ones are already on their way
    finishPlay();
    await new Promise((r) => setTimeout(r, 0));
    expect(played[1]).toBe("audio:Then play the drums for a while.");
    finishPlay();
    await new Promise((r) => setTimeout(r, 0));
    expect(played[2]).toBe("audio:Record what you like.");
  });

  test("stopping cancels audio still being made for queued sentences", async () => {
    const f = fakeSynth();
    const signals: (AbortSignal | undefined)[] = [];
    const remote = {
      handles: (l: string) => l === "en",
      fetch: async (t: string, signal?: AbortSignal) => { signals.push(signal); return `audio:${t}`; },
      play: () => new Promise<void>(() => {}),
      stop: () => {},
    };
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, remote, setTimer: f.setTimer, clearTimer: f.clearTimer });
    sp.begin("t1", "plan my day");
    sp.update("t1", "First the dentist. Then the report. Then groceries. Then a run.", true);
    await new Promise((r) => setTimeout(r, 0));
    expect(signals.length).toBe(4); // the one playing plus three ahead
    sp.stop();
    // The one playing is not cancelled through its fetch; the queued ones are.
    expect(signals.slice(1).every((s) => s?.aborted)).toBe(true);
  });

  test("a sentence the server voice could not play is spoken by the device voice", async () => {
    const f = fakeSynth();
    const remote = {
      handles: (l: string) => l === "en",
      fetch: async (t: string) => `audio:${t}`,
      play: async () => false,
      stop: () => {},
    };
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, remote, setTimer: f.setTimer, clearTimer: f.clearTimer });
    sp.begin("t1", "hello");
    sp.update("t1", "This is the only sentence of the answer, and that is fine.", true);
    await new Promise((r) => setTimeout(r, 0));
    expect(f.spoken.map((u: any) => u.text)).toEqual(["This is the only sentence of the answer, and that is fine."]);
  });

  test("a failed server fetch is spoken by the device voice, and Dutch stays on the device", async () => {
    const f = fakeSynth();
    const remote = {
      handles: (l: string) => l === "en",
      fetch: async () => { throw new Error("offline"); },
      play: async () => {},
      stop: () => {},
    };
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, remote, setTimer: f.setTimer, clearTimer: f.clearTimer });
    sp.begin("t1", "hello");
    sp.update("t1", "This is the only sentence of the answer, and that is fine.", true);
    await new Promise((r) => setTimeout(r, 0));
    expect(f.spoken.map((u: any) => u.text)).toEqual(["This is the only sentence of the answer, and that is fine."]);

    const g = fakeSynth();
    const sp2 = S.createSpeaker({ synth: g.synth, Utterance: g.Utterance, remote, setTimer: g.setTimer, clearTimer: g.clearTimer });
    sp2.begin("t2", "Kun je me helpen?");
    sp2.update("t2", "Ja, dat kan ik zeker doen voor je, geen probleem.", true);
    expect(g.spoken[0].lang).toBe("nl-NL");
  });

  test("in the background the server voice keeps reading; what it cannot play waits for the app", async () => {
    const f = fakeSynth();
    const played: string[] = [];
    let finishPlay: (ok?: boolean) => void = () => {};
    const remote = {
      handles: (l: string) => l === "en",
      fetch: async (t: string) => `audio:${t}`,
      play: (a: string) => { played.push(a); return new Promise<boolean | void>((r) => (finishPlay = r)); },
      stop: () => {},
    };
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, remote, setTimer: f.setTimer, clearTimer: f.clearTimer });
    sp.begin("t1", "plan my day");
    sp.update("t1", "First the dentist at nine. Then the report after lunch. Then groceries on the way home.", true);
    await new Promise((r) => setTimeout(r, 0));
    sp.setBackground(true); // screen locked mid-sentence: no pause
    finishPlay();
    await new Promise((r) => setTimeout(r, 0));
    expect(played).toEqual(["audio:First the dentist at nine.", "audio:Then the report after lunch."]);
    finishPlay(false); // iOS refused the next one in the background
    await new Promise((r) => setTimeout(r, 0));
    expect(f.spoken.length).toBe(0); // not handed to the device voice
    expect(played.length).toBe(2);
    sp.resume(); // back on screen: the refused sentence again, then the rest
    await new Promise((r) => setTimeout(r, 0));
    expect(played[2]).toBe("audio:Then the report after lunch.");
    finishPlay();
    await new Promise((r) => setTimeout(r, 0));
    expect(played[3]).toBe("audio:Then groceries on the way home.");
  });

  test("an unclear English opening is not read in the language of a Dutch question", () => {
    const f = fakeSynth();
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, setTimer: f.setTimer, clearTimer: f.clearTimer, fallbackLang: "nl" });
    sp.begin("t1", "Kun je de nieuwe versie van de app controleren voor mij?");
    sp.update("t1", "Checked: PhantomBot 1.1.430, web channel, Pocket TTS, Eponine. ");
    expect(f.spoken.length).toBe(0); // still unclear: wait for more
    sp.update("t1", "Checked: PhantomBot 1.1.430, web channel, Pocket TTS, Eponine. Everything is running and the voice works on your phone.", true);
    expect(f.spoken[0].lang).toMatch(/^en/);
  });

  test("text before a tool call is not read; the answer after it is", () => {
    const f = fakeSynth();
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, setTimer: f.setTimer, clearTimer: f.clearTimer, fallbackLang: "en" });
    sp.begin("t1", "hi");
    sp.update("t1", "Let me check the task list for you now. ");
    sp.tool("t1");
    sp.update("t1", "Let me check the task list for you now. Both reminders are still set for tonight, so you are all good.", true);
    const said = f.spoken.map((u: any) => u.text);
    expect(said).not.toContain("Let me check the task list for you now.");
    expect(said[said.length - 1]).toBe("Both reminders are still set for tonight, so you are all good.");
  });

  test("an answer given before the tools is read when nothing follows them", () => {
    const f = fakeSynth();
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, setTimer: f.setTimer, clearTimer: f.clearTimer, fallbackLang: "en" });
    sp.begin("t1", "hi");
    sp.update("t1", "Drive safe and enjoy the quiet evening at home. ");
    sp.tool("t1");
    sp.update("t1", "Drive safe and enjoy the quiet evening at home. ", true);
    expect(f.spoken.map((u: any) => u.text)).toEqual(["Drive safe and enjoy the quiet evening at home."]);
  });

  test("onFinished fires once, after the last sentence of the final reply", () => {
    const f = fakeSynth();
    const finished: string[] = [];
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, setTimer: f.setTimer, clearTimer: f.clearTimer, fallbackLang: "en", onFinished: (id: string) => finished.push(id) });
    sp.begin("t1", "hi");
    sp.update("t1", "This is the first sentence of the answer. And here is the second one. ");
    f.spoken[0].onend();
    expect(finished).toEqual([]); // not final yet
    sp.update("t1", "This is the first sentence of the answer. And here is the second one. Done now.", true);
    f.spoken[1].onend();
    expect(finished).toEqual([]);
    f.spoken[2].onend();
    expect(finished).toEqual(["t1"]);
    sp.update("t1", "This is the first sentence of the answer. And here is the second one. Done now.", true);
    expect(finished).toEqual(["t1"]);
  });

  test("a stopped reply does not report finished", () => {
    const f = fakeSynth();
    const finished: string[] = [];
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, setTimer: f.setTimer, clearTimer: f.clearTimer, fallbackLang: "en", onFinished: (id: string) => finished.push(id) });
    sp.begin("t1", "hi");
    sp.update("t1", "This is the first sentence of the answer, long enough to start.", true);
    sp.stop();
    f.spoken[0]?.onend?.();
    expect(finished).toEqual([]);
  });

  test("pause keeps the place and resume goes on from the interrupted sentence", () => {
    const f = fakeSynth();
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, setTimer: f.setTimer, clearTimer: f.clearTimer });
    sp.begin("t1", "hi");
    sp.update("t1", "This is the first sentence of the answer. And here is the second one. ");
    expect(f.spoken.map((u: any) => u.text)).toEqual(["This is the first sentence of the answer."]);
    sp.pause();
    f.spoken[0].onend(); // the cancelled utterance reports its end late
    sp.update("t1", "This is the first sentence of the answer. And here is the second one. A third arrives while away.", true);
    expect(f.spoken.length).toBe(1);
    sp.resume();
    expect(f.spoken[1].text).toBe("This is the first sentence of the answer.");
    f.spoken[1].onend();
    expect(f.spoken[2].text).toBe("And here is the second one.");
    f.spoken[2].onend();
    expect(f.spoken[3].text).toBe("A third arrives while away.");
  });

  test("updates for another turn are ignored", () => {
    const f = fakeSynth();
    const sp = S.createSpeaker({ synth: f.synth, Utterance: f.Utterance, setTimer: f.setTimer, clearTimer: f.clearTimer });
    sp.begin("t2", "x");
    sp.update("t1", "Old reply text that should never be read out loud here.", true);
    expect(f.spoken.length).toBe(0);
  });
});

describe("createSilenceDetector", () => {
  const run = (levels: Array<[number, number]>, opts = {}) => {
    const d = S.createSilenceDetector({ silenceMs: 1000, noSpeechMs: 3000, ...opts });
    for (const [t, level] of levels) {
      const r = d.feed(level, t);
      if (r) return { r, t };
    }
    return undefined;
  };
  const series = (from: number, to: number, level: number) => {
    const out: Array<[number, number]> = [];
    for (let t = from; t < to; t += 50) out.push([t, level]);
    return out;
  };

  test("ends after speech followed by a pause", () => {
    const end = run([...series(0, 300, 0.005), ...series(300, 2000, 0.1), ...series(2000, 5000, 0.006)]);
    expect(end?.r).toBe("silence");
    expect(end!.t).toBeGreaterThanOrEqual(2950);
    expect(end!.t).toBeLessThan(3100);
  });

  test("a short pause mid-sentence does not end it", () => {
    const end = run([...series(0, 300, 0.005), ...series(300, 1000, 0.1), ...series(1000, 1600, 0.006), ...series(1600, 2500, 0.1)]);
    expect(end).toBeUndefined();
  });

  test("gives up when nothing is said", () => {
    expect(run(series(0, 4000, 0.006))?.r).toBe("nospeech");
  });

  test("a meter that reads only zeros is reported as dead, not as silence", () => {
    expect(run(series(0, 4000, 0))?.r).toBe("deadmeter");
    expect(run(series(0, 4000, 0.0001))?.r).toBe("nospeech");
  });

  test("a noisy room raises the bar for speech", () => {
    // Steady background at 0.05 is not speech; talking at 0.2 is.
    expect(run(series(0, 4000, 0.05))?.r).toBe("nospeech");
    expect(run([...series(0, 300, 0.05), ...series(300, 1500, 0.2), ...series(1500, 3000, 0.05)])?.r).toBe("silence");
  });
});
