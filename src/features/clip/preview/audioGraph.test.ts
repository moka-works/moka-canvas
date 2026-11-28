// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  TimelineClip,
  TimelineDocument,
  TimelineTrack,
  TimelineTransition,
} from "../../../shared/domain";
import {
  audibleClipsAt,
  audioEngine,
  trackGain,
  trackGainAt,
  clipGainAt,
  needsResync,
  transitionGain,
  type AudioEngine,
} from "./audioGraph";

const T0 = "2024-01-01T00:00:00.000Z";

/** A clip of the shape a gain question needs, wearing the fixtures' spelling. */
function clip(patch: Partial<TimelineClip> = {}): TimelineClip {
  return {
    id: "clip-a",
    trackId: "track-a",
    kind: "audio",
    label: "score.mp3",
    assetId: "asset-a",
    startMs: 0,
    durationMs: 4_000,
    inPointMs: 0,
    outPointMs: 4_000,
    speed: 1,
    volume: 1,
    fadeInMs: 0,
    fadeOutMs: 0,
    muted: false,
    opacity: 1,
    createdAt: T0,
    updatedAt: T0,
    ...patch,
  };
}

function track(patch: Partial<TimelineTrack> = {}): TimelineTrack {
  return {
    id: "track-a",
    kind: "audio",
    name: "Audio 1",
    muted: false,
    hidden: false,
    locked: false,
    createdAt: T0,
    ...patch,
  };
}

describe("ducking under another row", () => {
  it("lowers the row only while the row it follows speaks", () => {
    const music = track({ id: "music", duckUnder: "voice" });
    const timeline: TimelineDocument = {
      id: "timeline-1",
      name: "Cut",
      schemaVersion: 2,
      settings: { fps: 30, width: 1920, height: 1080, background: "#000000" },
      tracks: [music, track({ id: "voice" })],
      clips: [clip({ trackId: "voice", startMs: 1_000, durationMs: 1_000 })],
      transitions: [],
      createdAt: T0,
      updatedAt: T0,
    };
    expect(trackGainAt(timeline, music, 500)).toBe(1);
    expect(trackGainAt(timeline, music, 1_500)).toBeCloseTo(10 ** (-12 / 20));
    expect(trackGainAt(timeline, music, 3_000)).toBe(1);
  });
});

describe("the level a clip's sound carries", () => {
  it("is the clip's own volume where nothing fades", () => {
    expect(clipGainAt(clip({ volume: 1.5 }), track(), 2_000)).toBe(1.5);
  });

  it("walks the fade-in linearly to the clip's volume at its end", () => {
    const fading = clip({ volume: 1.5, fadeInMs: 1_000 });
    expect(clipGainAt(fading, track(), 0)).toBe(0);
    expect(clipGainAt(fading, track(), 500)).toBe(0.75);
    expect(clipGainAt(fading, track(), 1_000)).toBe(1.5);
    expect(clipGainAt(fading, track(), 3_000)).toBe(1.5);
  });

  it("walks the fade-out down to silence at the tail", () => {
    const fading = clip({ volume: 1, fadeOutMs: 1_000 });
    expect(clipGainAt(fading, track(), 3_000)).toBe(1);
    expect(clipGainAt(fading, track(), 3_500)).toBe(0.5);
    expect(clipGainAt(fading, track(), 4_000)).toBe(0);
  });

  it("reads a fade of no length as no fade, without dividing by it", () => {
    expect(clipGainAt(clip({ volume: 0.8, fadeInMs: 0 }), track(), 0)).toBe(
      0.8,
    );
  });

  it("is silence when the clip is muted", () => {
    expect(clipGainAt(clip({ muted: true }), track(), 2_000)).toBe(0);
  });

  it("is silence when the row is muted", () => {
    expect(clipGainAt(clip(), track({ muted: true }), 2_000)).toBe(0);
  });

  it("is silence for a clip the moment stands outside of", () => {
    const faded = clip({ volume: 1, fadeInMs: 500, fadeOutMs: 500 });
    expect(clipGainAt(faded, track(), -250)).toBe(0);
    expect(clipGainAt(faded, track(), 4_250)).toBe(0);
  });
});

describe("when a source is pulled back to the clock", () => {
  it("leaves a difference inside the tenth-second band alone", () => {
    expect(needsResync(1_000, 950)).toBe(false);
    expect(needsResync(1_000, 1_050)).toBe(false);
    expect(needsResync(1_000, 1_049)).toBe(false);
    expect(needsResync(1_000, 901)).toBe(false);
  });

  it("corrects a source that has drifted past it", () => {
    expect(needsResync(1_000, 900)).toBe(true);
    expect(needsResync(1_000, 1_100)).toBe(true);
    expect(needsResync(1_000, 400)).toBe(true);
    expect(needsResync(1_000, 4_000)).toBe(true);
  });
});

describe("the share a seam window gives each side", () => {
  it("crosses linearly, meeting at the middle", () => {
    expect(transitionGain(0.5, "leader")).toBe(0.5);
    expect(transitionGain(0.5, "follower")).toBe(0.5);
  });

  it("sits at the ends: the leader whole at 0, the follower whole at 1", () => {
    expect(transitionGain(0, "leader")).toBe(1);
    expect(transitionGain(0, "follower")).toBe(0);
    expect(transitionGain(1, "leader")).toBe(0);
    expect(transitionGain(1, "follower")).toBe(1);
  });

  it("leaves a moment outside every window alone", () => {
    expect(transitionGain(null, "leader")).toBe(1);
    expect(transitionGain(null, "follower")).toBe(1);
  });
});

describe("the clips that sound at a moment", () => {
  /** One audio track whose A and B are joined by a 500ms seam. */
  function seamed(): TimelineDocument {
    return {
      id: "timeline-1",
      name: "Cut",
      schemaVersion: 1,
      settings: { fps: 30, width: 1920, height: 1080, background: "#000000" },
      tracks: [track()],
      clips: [
        clip({ id: "a", startMs: 0, durationMs: 4_000 }),
        clip({ id: "b", startMs: 3_500, durationMs: 2_000 }),
      ],
      transitions: [
        {
          id: "s1",
          afterClipId: "a",
          kind: "crossfade",
          durationMs: 500,
          createdAt: T0,
        } satisfies TimelineTransition,
      ],
      createdAt: T0,
      updatedAt: T0,
    };
  }

  it("sounds the two sides of a window together, nearest first", () => {
    // 3,700 is inside the window [3,500, 4,000): both sides are heard.
    expect(
      audibleClipsAt(seamed(), 3_700).map((entry) => entry.clip.id),
    ).toEqual(["b", "a"]);
    // Before the window only the leader sounds; after it, only the follower.
    expect(
      audibleClipsAt(seamed(), 1_000).map((entry) => entry.clip.id),
    ).toEqual(["a"]);
    expect(
      audibleClipsAt(seamed(), 4_500).map((entry) => entry.clip.id),
    ).toEqual(["b"]);
  });

  it("sounds more than four at once when the cut has them", () => {
    const tracks = Array.from({ length: 6 }, (_, index) =>
      track({ id: `track-${index}`, name: `Audio ${index}` }),
    );
    const clips = tracks.map((row, index) =>
      clip({ id: `clip-${index}`, trackId: row.id }),
    );
    const timeline: TimelineDocument = {
      ...seamed(),
      tracks,
      clips,
      transitions: [],
    };
    expect(audibleClipsAt(timeline, 1_000)).toHaveLength(6);
  });

  it("reads a row's level in dB, and a solo leaves the other rows out", () => {
    expect(trackGain(track({ gainDb: -6 }))).toBeCloseTo(0.501, 3);
    expect(trackGain(track({ muted: true }))).toBe(0);

    const soloed = track({ id: "track-a", solo: true });
    const other = track({ id: "track-b" });
    const timeline: TimelineDocument = {
      ...seamed(),
      tracks: [soloed, other],
      clips: [
        clip({ id: "a", trackId: soloed.id }),
        clip({ id: "b", trackId: other.id }),
      ],
      transitions: [],
    };
    expect(
      audibleClipsAt(timeline, 1_000).map((entry) => entry.clip.id),
    ).toEqual(["a"]);
  });

  it("leaves a muted side out of the window's pair", () => {
    const timeline = seamed();
    timeline.clips = timeline.clips.map((entry) =>
      entry.id === "b" ? { ...entry, muted: true } : entry,
    );
    expect(
      audibleClipsAt(timeline, 3_700).map((entry) => entry.clip.id),
    ).toEqual(["a"]);
  });
});

// ---------------------------------------------------------------------------
// The voices, over a context and elements the tests stand in for
// ---------------------------------------------------------------------------

/** The elements every voice is built on, in the order they were made. */
const voicesMade: HTMLAudioElement[] = [];

function fakeGain() {
  return {
    gain: {
      value: 1,
      setValueAtTime: () => undefined,
      linearRampToValueAtTime: () => undefined,
      cancelScheduledValues: () => undefined,
    },
    connect: () => undefined,
  };
}

class FakeAudioContext {
  currentTime = 0;
  state = "running";
  destination = {};
  createGain() {
    return fakeGain();
  }
  createMediaElementSource(element: HTMLAudioElement) {
    voicesMade.push(element);
    return { connect: () => undefined };
  }
  resume() {
    return Promise.resolve();
  }
}

/** jsdom's own pause is a shrug and its play is unimplemented; the tests stand in. */
function setPaused(element: HTMLMediaElement, value: boolean): void {
  Object.defineProperty(element, "paused", { value, configurable: true });
}

beforeEach(() => {
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.spyOn(window.HTMLMediaElement.prototype, "play").mockImplementation(
    function (this: HTMLMediaElement) {
      setPaused(this, false);
      return Promise.resolve();
    },
  );
  vi.spyOn(window.HTMLMediaElement.prototype, "pause").mockImplementation(
    function (this: HTMLMediaElement) {
      setPaused(this, true);
    },
  );
  vi.spyOn(window.HTMLMediaElement.prototype, "load").mockImplementation(
    () => undefined,
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the voices the preview keeps", () => {
  /** One sound track with one four-second piece on it. */
  function soundCut(): TimelineDocument {
    return {
      id: "timeline-1",
      name: "Cut",
      schemaVersion: 1,
      settings: { fps: 30, width: 1920, height: 1080, background: "#000000" },
      tracks: [track()],
      clips: [clip()],
      transitions: [],
      createdAt: T0,
      updatedAt: T0,
    };
  }

  /** The voice holding a file at this moment: there is one while the clock runs. */
  function soundingVoice(): HTMLAudioElement {
    const voice = voicesMade.find(
      (element) => element.getAttribute("src") !== null,
    );
    if (!voice) throw new Error("no voice is holding a file");
    return voice;
  }

  it("holds its file only while it sounds, and sets its own position", () => {
    const engine = audioEngine();
    engine.setTimeline(soundCut());
    engine.play(1_000);

    const voice = soundingVoice();
    // The file is asked for as there is something to play, not minutes ahead:
    // a whole picture file told to preload everything is a cut's connections.
    expect(voice.preload).toBe("metadata");
    // What a voice reads is the sound alone: the server keeps a small copy of
    // a film's sound beside the project, and this is where it is asked for.
    expect(voice.getAttribute("src")).toBe(
      "/api/v1/projects/current/assets/asset-a/audio",
    );

    engine.pause();
    expect(engine.allPaused()).toBe(true);
    // The voice let the file go rather than buffering it in the background.
    expect(voice.getAttribute("src")).toBeNull();
  });

  it("takes its file up again on the same voice, rather than making another", () => {
    const engine = audioEngine();
    engine.setTimeline(soundCut());
    engine.play(1_000);
    const voice = soundingVoice();
    const pool = voicesMade.length;

    engine.pause();
    engine.play(1_000);
    // The pool is the same pool and the voice is the same voice: a release
    // makes a voice free to use, not a voice to replace.
    expect(voicesMade.length).toBe(pool);
    expect(soundingVoice()).toBe(voice);
  });

  it("asks for the sound of the cut's films before anything waits on it", () => {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        asked.push(String(url));
        return Promise.resolve({
          body: { cancel: () => undefined },
        } as unknown as Response);
      }),
    );
    const engine = audioEngine();
    const timeline = soundCut();
    // Two pieces of one film and a piece of one sound: the film's copy is
    // asked for once, and a file that is sound already asks for nothing.
    timeline.clips = [
      clip({ id: "clip-a", kind: "video", assetId: "asset-film" }),
      clip({ id: "clip-b", kind: "video", assetId: "asset-film" }),
      clip({ id: "clip-c", kind: "audio", assetId: "asset-song" }),
    ];
    engine.warm(timeline);
    expect(asked).toEqual(["/api/v1/projects/current/assets/asset-film/audio"]);
  });

  describe("a sounding source whose element walks by hand", () => {
    /** One voice over a four-second piece, positioned by the test itself. */
    function sounding(): { engine: AudioEngine; element: HTMLAudioElement } {
      const engine = audioEngine();
      engine.setTimeline(soundCut());
      engine.play(0);
      const element = soundingVoice();
      let time = 0;
      Object.defineProperty(element, "currentTime", {
        get: () => time,
        set: (value: number) => {
          time = value;
        },
        configurable: true,
      });
      // Put in place once more, so where the voice last saw the element stand
      // is where the test starts it from.
      engine.play(0);
      return { engine, element };
    }

    it("is caught up a little fast when it is a little behind", () => {
      vi.useFakeTimers();
      try {
        const { engine, element } = sounding();
        element.currentTime = 0.9;
        vi.advanceTimersByTime(300);
        engine.tick(1_100);
        // Two tenths behind: walked up to, not jumped.
        expect(element.currentTime).toBe(0.9);
        expect(element.playbackRate).toBeCloseTo(1.08, 5);

        // The clock reached again: the piece's own speed comes back.
        element.currentTime = 1.05;
        vi.advanceTimersByTime(300);
        engine.tick(1_100);
        expect(element.playbackRate).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("is walked back at once when it has lost its place", () => {
      vi.useFakeTimers();
      try {
        const { engine, element } = sounding();
        element.currentTime = 0.2;
        vi.advanceTimersByTime(300);
        engine.tick(1_000);
        // Most of a second behind is not a drift: it is a lost place.
        expect(element.currentTime).toBe(1);
        expect(element.playbackRate).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("is left alone while it is waiting for its own file", () => {
      vi.useFakeTimers();
      try {
        const { engine, element } = sounding();
        // It has not moved since it was put in place: a seek now would be one
        // more thing for a starved source to do.
        vi.advanceTimersByTime(300);
        engine.tick(1_000);
        expect(element.currentTime).toBe(0);
        expect(element.playbackRate).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
