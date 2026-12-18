import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";

/**
 * Where the stand-in provider listens.
 *
 * A fixed port rather than one chosen as it binds: the server under test is
 * booted by the runner before any test could say where a channel should point,
 * and the address ends up typed into a dialog by a browser. It follows the
 * app's port by default so that one `MOKA_E2E_PORT` moves a whole isolated
 * run off the default pair, and can be pinned on its own when needed.
 */
export const PROVIDER_PORT = Number(
  process.env.MOKA_E2E_PROVIDER_PORT ??
    Number(process.env.MOKA_E2E_PORT ?? 8971) + 1,
);
/** Where the stand-in's own bookkeeping routes are, beside the ones it serves. */
export const PROVIDER_ORIGIN = `http://127.0.0.1:${PROVIDER_PORT}`;
export const PROVIDER_ADDRESS = `${PROVIDER_ORIGIN}/v1`;

/** The models on offer, one per capability the suite drives. */
export const PAINTER = "painter";
export const STORYTELLER = "storyteller";
export const VIDEOGRAPHER = "videographer";
export const SPEAKER = "speaker";
export const READER = "reader";
export const MUSICIAN = "musician";

/**
 * What the stand-in says, whole and in the pieces it arrives in.
 *
 * MOKA_E2E_TEXT swaps in another sentence — the website screenshot capture is
 * the only caller — and the default the tests assert against is untouched by it.
 */
export const SENTENCE =
  process.env.MOKA_E2E_TEXT ?? "A lantern drifts over a quiet lake.";
const PIECES = (() => {
  if (!process.env.MOKA_E2E_TEXT) {
    return ["A lantern ", "drifts over ", "a quiet lake."];
  }
  const third = Math.ceil(SENTENCE.length / 3);
  return [
    SENTENCE.slice(0, third),
    SENTENCE.slice(third, third * 2),
    SENTENCE.slice(third * 2),
  ];
})();

/**
 * One 1x1 transparent PNG, which is all an ingest path needs to be real.
 *
 * MOKA_E2E_PICTURE points at a picture the stand-in should paint with instead —
 * the website screenshot capture is the only caller, and the default the tests
 * run against is untouched by it.
 */
const PICTURE = (() => {
  const custom = process.env.MOKA_E2E_PICTURE;
  if (!custom) {
    return "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  }
  return readFileSync(custom).toString("base64");
})();

/**
 * The one-second shot the stand-in hands back when it is asked for a clip.
 *
 * A video endpoint answers with a job rather than with the bytes: the job is
 * started, polled, and collected from a third route, so a stand-in that only
 * spoke the first of the three would leave every clip hanging.
 */
const SHOT = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "fixtures", "shot.mp4"),
).toString("base64");
/** The handle the one job the stand-in ever starts is polled by. */
const SHOT_JOB = "video-job-1";

/**
 * One second of sound, written as a real WAV.
 *
 * A speech endpoint answers with the bytes themselves rather than with a job,
 * so this is the whole of the stand-in's part in making a voice. It is a real
 * WAV rather than bytes with the right header, because the shelf measures what
 * it files — a take nobody can read the length of is not one that can be laid
 * on a track.
 */
function wav(seconds: number): Buffer {
  const sampleRate = 8_000;
  const dataSize = sampleRate * seconds;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, Buffer.alloc(dataSize, 128)]);
}

/**
 * The stand-in's part in making a voice: a known length, so a test can say
 * where a line lands on a timeline and how fast it had to be read to get
 * there. A voice named "long" reads for four seconds; every other voice reads
 * for one, which is what a telling whose characters were never given voices
 * gets.
 */
export function spokenSeconds(voice: unknown): number {
  return voice === "long" ? 4 : 1;
}

/** What the stand-in was asked for, holding nothing a credential could be in. */
export interface ProviderCall {
  path: string;
  model: string;
  prompt: string;
  /**
   * The voice a speech ask named. A cloned voice has no name to send, so the
   * converter puts the reference recording's file name here instead, which is
   * how a spec reads which recording the ask carried.
   */
  voice: string;
  count: number;
  /** How many images travelled in the chat content parts. */
  images: number;
  /** Which ends a video ask labelled: "first" and "last", when present. */
  frames: string[];
  /** Whether a request arrived carrying a credential, never what it was. */
  credentialed: boolean;
}

/**
 * Every ask the stand-in was handed, in the order it was handed them.
 *
 * The log lives in the stand-in's own process, so it is read over the wire
 * from the bookkeeping route beside the ones the stand-in serves.
 */
export async function providerCalls(): Promise<ProviderCall[]> {
  const response = await fetch(`${PROVIDER_ORIGIN}/__calls`);
  if (!response.ok) throw new Error(`reading the stand-in: ${response.status}`);
  return ((await response.json()) as { calls: ProviderCall[] }).calls;
}

export interface MockProvider {
  stop: () => Promise<void>;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function bodyOf(request: IncomingMessage): Promise<string> {
  return new Promise((whole, failed) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => whole(Buffer.concat(chunks).toString("utf8")));
    request.on("error", failed);
  });
}

/** The last thing said to a chat endpoint, which is where its prompt travels. */
function lastMessage(body: Record<string, unknown>): string {
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return "";
  const content = (messages[messages.length - 1] as { content?: unknown })
    ?.content;
  return typeof content === "string" ? content : "";
}

/**
 * One field of a multipart body, read as text.
 *
 * An image ask that carries a picture — a character's turn-around is drawn
 * from the main picture already on file — is sent as a multipart edit rather
 * than as json, so the stand-in reads the prompt out of the part it travels in
 * instead of the body. What it does with the part is answer with the picture,
 * which is all any test asserts.
 */
function partOf(raw: string, name: string): string {
  const at = raw.indexOf(`name="${name}"`);
  if (at === -1) return "";
  const after = raw.slice(at);
  const start = after.indexOf("\r\n\r\n");
  if (start === -1) return "";
  const rest = after.slice(start + 4);
  const end = rest.indexOf("\r\n--");
  return (end === -1 ? rest : rest.slice(0, end)).trim();
}

/** Writes an answer as a server-sent stream, a piece at a time. */
async function streamText(
  response: ServerResponse,
  answers: boolean,
  answer: { text: string; pieces: string[] } = {
    text: SENTENCE,
    pieces: PIECES,
  },
) {
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
  });
  const write = (frame: unknown) =>
    response.write(`data: ${JSON.stringify(frame)}\n\n`);
  for (const piece of answer.pieces) {
    write(
      answers
        ? { type: "response.output_text.delta", delta: piece }
        : { choices: [{ delta: { content: piece } }] },
    );
    // Held apart so the stream is one a listener can hear arriving rather than
    // a single write that happens to be chunked.
    await sleep(40);
  }
  write(
    answers
      ? {
          type: "response.completed",
          response: {
            output_text: answer.text,
            usage: { input_tokens: 4, output_tokens: 6 },
          },
        }
      : {
          choices: [{ delta: {} }],
          usage: { prompt_tokens: 4, completion_tokens: 6 },
        },
  );
  write("[DONE]");
  response.end();
}

/** Every word in a conversation, for spotting a direction to the stand-in. */
function conversationText(body: Record<string, unknown>): string {
  const messages = body.messages;
  if (!Array.isArray(messages)) return "";
  return messages
    .map((message) =>
      typeof (message as { content?: unknown }).content === "string"
        ? ((message as { content: string }).content as string)
        : "",
    )
    .join("\n");
}

function toolResults(body: Record<string, unknown>): string[] {
  const messages = body.messages;
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((message) => (message as { role?: string }).role === "tool")
    .map((message) =>
      typeof (message as { content?: unknown }).content === "string"
        ? ((message as { content: string }).content as string)
        : "",
    );
}

/** A native tool call streamed the way a provider sends one: name first, arguments in pieces. */
async function streamToolCall(
  response: ServerResponse,
  id: string,
  name: string,
  args: Record<string, unknown>,
) {
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
  });
  const write = (frame: unknown) =>
    response.write(`data: ${JSON.stringify(frame)}\n\n`);
  write({
    choices: [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id,
              type: "function",
              function: { name, arguments: "" },
            },
          ],
        },
      },
    ],
  });
  const raw = JSON.stringify(args);
  for (let at = 0; at < raw.length; at += 20) {
    write({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: raw.slice(at, at + 20) } },
            ],
          },
        },
      ],
    });
    await sleep(20);
  }
  write({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
  write("[DONE]");
  response.end();
}

/** A text cut into the pieces it arrives in, so an answer streams either way. */
function inPieces(text: string): { text: string; pieces: string[] } {
  const third = Math.ceil(text.length / 3);
  return {
    text,
    pieces: [
      text.slice(0, third),
      text.slice(third, third * 2),
      text.slice(third * 2),
    ],
  };
}

/**
 * The stand-in's music brief: one paragraph for the whole cue and one prompt
 * per requested segment, so a test can tell the list arrived whole and in
 * order rather than as one paragraph repeated.
 */
export function musicBrief(segments: number): {
  brief: string;
  segments: string[];
} {
  return {
    brief: `A ${segments}-segment cue that rises from a held drone to a full swell.`,
    segments: Array.from(
      { length: segments },
      (_, index) =>
        `Segment ${index + 1}: ${index === 0 ? "quiet opening" : "building continuation"} in the same key.`,
    ),
  };
}

/**
 * What an ask that wants json is answered with, or none when it wants words.
 *
 * The story room asks for the chapters of a telling as a table, with the count
 * it wants in the ask, and for a manuscript's part as one chapter of one. A
 * real model writes them; what the suite has to prove is that an answer in
 * that shape arrives, is read, and lands in the story — so the stand-in
 * answers in the shape the prompt asked for.
 */
function jsonAnswer(prompt: string): string | undefined {
  // The music-brief extension node asks for one prompt per segment; the
  // stand-in answers with the count the ask named.
  if (prompt.includes("Write the music brief as JSON")) {
    const asked = /Segments:\s*(\d+)/.exec(prompt);
    const count = Math.max(1, Number(asked?.[1] ?? 3));
    return JSON.stringify(musicBrief(count));
  }
  const table = /as (\d+) chapters/.exec(prompt);
  if (table !== null) {
    const count = Math.max(1, Number(table[1]));
    const changingCoat = prompt.includes(
      "The keeper changes into a blue coat in the second chapter.",
    );
    return JSON.stringify({
      chapters: Array.from({ length: count }, (_, index) => ({
        title: `Chapter ${index + 1}`,
        synopsis:
          changingCoat && index === 1
            ? "Keeper now wears a blue coat."
            : `What happens in chapter ${index + 1} of the telling.`,
      })),
    });
  }
  if (/Cut this part into chapters|Find the boundaries again/.test(prompt)) {
    const open = prompt.indexOf("---\n");
    const close = prompt.lastIndexOf("\n---");
    const text = open < 0 || close < 0 ? "" : prompt.slice(open + 4, close);
    const lines = text.split("\n");
    const headings: Array<{ title: string; start: number }> = [];
    let at = 0;
    for (const line of lines) {
      if (
        /^[ \t]*(第[ \t]*[0-9一二三四五六七八九十]+[ \t]*[章回节集卷]|Chapter\s+\d+)/.test(
          line,
        )
      ) {
        headings.push({ title: line.trim(), start: at });
      }
      at += line.length + 1;
    }
    // A chapter's end is the opening of the chapter after it; the chapter the
    // part stops inside is left to the next part. The part that reaches the
    // manuscript's end keeps its last chapter, with no end of its own.
    const last = prompt.includes("This part reaches the end of the manuscript");
    if (headings.length === 0) {
      return JSON.stringify({ chapters: [{ number: 1, title: "Chapter 1" }] });
    }
    const count = last ? headings.length : headings.length - 1;
    // Anything standing before the first heading is front matter, which the
    // room keeps as the telling's overview rather than an episode.
    const front =
      (headings[0]?.start ?? 0) > 0 ? text.slice(0, headings[0]!.start) : "";
    return JSON.stringify({
      chapters: [
        ...(front.trim() === ""
          ? []
          : [{ number: 0, title: "Front matter", discard: true }]),
        ...Array.from({ length: Math.max(0, count) }, (_, index) => {
          const heading = headings[index]!;
          const next = headings[index + 1];
          return {
            number: index + 1,
            title: heading.title,
            // The first chapter of a part opens where the part opens, unless
            // front matter stands before it: then it has a beginning to quote.
            ...(index === 0 && front.trim() === ""
              ? {}
              : { start: heading.title }),
            ...(next === undefined
              ? {}
              : { end: text.slice(next.start, next.start + 40).trim() }),
          };
        }),
      ],
    });
  }
  // A board revised from a newer outline: one shot's words change, by the ids
  // the prompt carries, which is what the room reads back.
  if (prompt.includes("The outline the board was written from:")) {
    const act = /Act ([^\s]+) —/.exec(prompt);
    const frame = /Frame ([^\s]+) —/.exec(prompt);
    return JSON.stringify({
      summary: "The lamp goes out.",
      needsRebuild: false,
      unmapped: [],
      acts: [],
      keyframes:
        act === null || frame === null
          ? []
          : [
              {
                actId: act[1],
                keyframeId: frame[1],
                reason: "The lamp goes out in the new outline.",
                content:
                  "Rain over the dark platform, `Keeper` waiting where the lamp was.",
              },
            ],
    });
  }
  // One episode's board: two acts of two shots each, with the cast the
  // elements answer above gives the story — a board naming anyone else would
  // be a board whose references the reading drops. The names a shot is drawn
  // from are written in backticks, the way the prompt asks for them: a mention
  // is the picture that travels with the shot's ask.
  if (prompt.includes("Board this chapter as acts")) {
    // A planned chapter names its acts by id; the board follows them in order.
    const planned = [
      ...prompt.matchAll(/^- (\S+) — (.+?) — (.*?) — (.*)$/gm),
    ].map((match) => ({
      id: match[1]!,
      title: match[2]!,
      summary: match[3]!,
    }));
    if (planned.length > 0) {
      return JSON.stringify({
        acts: planned.map((act, at) => ({
          actId: act.id,
          title: act.title,
          summary: act.summary,
          characters: [at === 0 ? "Keeper" : "Traveller"],
          scene: "Last carriage",
          props: [],
          sound: { music: "", sfx: "rain", ambience: "carriage hum" },
          keyframes: [
            {
              shotSize: "wide",
              cameraMove: "static",
              angle: "eyeLevel",
              content: `\`${at === 0 ? "Keeper" : "Traveller"}\` stands in the last carriage.`,
              motion: "",
              durationMs: 2_000,
              dialogue: [],
            },
          ],
        })),
      });
    }
    return JSON.stringify({
      acts: [
        {
          title: "The platform",
          summary: "She waits under the one lamp still burning.",
          characters: ["Keeper", "Traveller"],
          scene: "Last carriage",
          props: [],
          sound: { music: "low strings", sfx: "rain", ambience: "empty hall" },
          keyframes: [
            {
              shotSize: "wide",
              cameraMove: "pushIn",
              angle: "eyeLevel",
              content: "Rain over the platform, `Keeper` under the lamp.",
              motion:
                "The lamp flickers once, and rain falls through its light.",
              durationMs: 3_000,
              dialogue: [
                { speaker: "Keeper", text: "It stopped running years ago." },
              ],
            },
            {
              shotSize: "close",
              cameraMove: "static",
              angle: "overTheShoulder",
              content: "`Traveller` turns.",
              motion:
                "Traveller turns from the dark platform toward the light.",
              durationMs: 2_000,
              dialogue: [{ speaker: "Traveller", text: "Then we walk." }],
            },
          ],
        },
        {
          title: "The last carriage",
          summary: "The doors close on both of them.",
          characters: ["Traveller"],
          scene: "Last carriage",
          props: ["Old ticket"],
          sound: { music: "", sfx: "door chime", ambience: "carriage hum" },
          keyframes: [
            {
              shotSize: "medium",
              cameraMove: "handheld",
              angle: "low",
              content: "The `Old ticket` is held up to the light.",
              motion: "The ticket is lifted and turned slowly in the light.",
              durationMs: 2_000,
              dialogue: [],
            },
          ],
        },
      ],
    });
  }
  // One chapter planned as acts: two beats, each with its own place in time.
  if (prompt.includes("Plan this chapter as acts before any shot is written")) {
    return JSON.stringify({
      acts: [
        {
          title: "The platform",
          summary: "She waits under the one lamp still burning.",
          plan: "She waits under the lamp until the announcement says the train has stopped running.",
        },
        {
          title: "The carriage",
          summary: "The doors close on both of them.",
          plan: "She boards the last carriage and the doors close behind her.",
        },
      ],
    });
  }
  // One episode's staging checked: the answer patches the first shot it was
  // shown, so a test can tell the check was applied by reading that shot.
  if (
    prompt.includes("Look only at staging that must run on from shot to shot")
  ) {
    const actId = /Act 1 — id: ([^\s]+)/.exec(prompt)?.[1];
    const shotId = /Shot 1 — id: ([^\s]+)/.exec(prompt)?.[1];
    return JSON.stringify({
      summary: "The keeper keeps her side of the platform.",
      patches:
        actId === undefined || shotId === undefined
          ? []
          : [
              {
                actId,
                keyframeId: shotId,
                reason: "She kept her side of the platform.",
                content: "Staging check wrote this frame.",
              },
            ],
    });
  }
  // The cast of a telling, asked for by the chapters it stands in.
  if (prompt.includes("List what this telling is made of")) {
    return JSON.stringify({
      characters: [
        {
          name: "Keeper",
          description: "A woman in a grey coat, slow to speak.",
          ...(prompt.includes("Keeper now wears a blue coat.")
            ? {
                forms: [
                  {
                    name: "Blue coat",
                    description:
                      "The same woman with the same face and hairstyle, wearing a blue coat, black trousers and black shoes.",
                  },
                ],
              }
            : {}),
          chapters: [1],
        },
        {
          name: "Traveller",
          description: "Young, carrying a worn satchel.",
          chapters: [1, 2],
        },
      ],
      scenes: [
        {
          name: "Last carriage",
          description: "An empty carriage, lights flickering.",
          chapters: [1],
        },
      ],
      props: [
        {
          name: "Old ticket",
          description: "A cardboard ticket, corners rounded.",
          chapters: [2],
        },
      ],
    });
  }
  return undefined;
}

/**
 * A provider that answers without being one.
 *
 * What the suite has to prove is the whole path: a node's spec, a run, a call
 * out, an answer filed as an asset, and the panel that shows it. The part a
 * real provider contributes to that is only "an answer arrives in this shape",
 * so serving the shape locally leaves everything else the real thing.
 */
export async function startMockProvider(): Promise<MockProvider> {
  const calls: ProviderCall[] = [];

  const server = createServer((request, response) => {
    void answer(request, response);
  });

  /** How many image parts a chat body carried. */
  function imageParts(body: Record<string, unknown>): number {
    const messages = body.messages;
    if (!Array.isArray(messages)) return 0;
    let count = 0;
    for (const message of messages) {
      const content = (message as { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if ((part as { type?: unknown }).type === "image_url") count += 1;
      }
    }
    return count;
  }

  async function answer(request: IncomingMessage, response: ServerResponse) {
    const path = new URL(
      request.url ?? "/",
      `http://127.0.0.1:${PROVIDER_PORT}`,
    ).pathname;
    const send = (status: number, body: unknown) => {
      const payload = JSON.stringify(body);
      response.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(payload)),
      });
      response.end(payload);
    };
    const missing = () =>
      send(404, {
        error: { message: `the stand-in has no route for ${path}` },
      });

    if (path === "/__calls" && request.method === "GET") {
      return send(200, { calls });
    }
    if (path === "/__reset" && request.method === "POST") {
      calls.length = 0;
      return send(200, { ok: true });
    }
    // A clip is asked for as a job: started, looked at, then collected. The
    // stand-in's job is over before the first look, which is what "succeeded"
    // says; the bytes are served from the third route.
    if (path === `/v1/videos/${SHOT_JOB}` && request.method === "GET") {
      return send(200, { id: SHOT_JOB, status: "succeeded" });
    }
    if (path === `/v1/videos/${SHOT_JOB}/content` && request.method === "GET") {
      const bytes = Buffer.from(SHOT, "base64");
      response.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": String(bytes.length),
      });
      return response.end(bytes);
    }
    // A song travels the other way round from a clip: the composition answers
    // with a link, and the link is what the runtime fetches next. Both halves
    // are served here, so the second request is a real one.
    if (path === "/song.mp3" && request.method === "GET") {
      const bytes = wav(1);
      response.writeHead(200, {
        "Content-Type": "audio/wav",
        "Content-Length": String(bytes.length),
      });
      return response.end(bytes);
    }
    if (request.method !== "POST") return missing();

    const raw = await bodyOf(request);
    const multipart = String(request.headers["content-type"] ?? "").startsWith(
      "multipart/form-data",
    );
    let body: Record<string, unknown> = {};
    if (!multipart) {
      try {
        body =
          raw.trim() === "" ? {} : (JSON.parse(raw) as Record<string, unknown>);
      } catch {
        return send(400, { error: { message: "the request was not JSON" } });
      }
    }
    // What was asked, whichever of the three shapes the ask arrived in: words
    // of their own, a conversation's last message, or the words a voice reads
    // — which is what a speech ask carries them in.
    const prompt = multipart
      ? partOf(raw, "prompt")
      : String(body.prompt ?? "") ||
        lastMessage(body) ||
        String(body.input ?? "");
    calls.push({
      path,
      model: multipart ? "" : String(body.model ?? ""),
      prompt,
      voice: multipart ? "" : String(body.voice ?? ""),
      count: multipart ? 1 : Number(body.n ?? 1),
      images: multipart ? 0 : imageParts(body),
      frames: [
        ...(typeof body.first_frame === "string" && body.first_frame !== ""
          ? ["first"]
          : []),
        ...(typeof body.last_frame === "string" && body.last_frame !== ""
          ? ["last"]
          : []),
      ],
      credentialed: Boolean(request.headers.authorization),
    });

    // A marker word in a prompt is a direction to the stand-in rather than part
    // of it: refuse, so that a run which gave up exists to be looked at.
    // MOKA_E2E_REFUSAL_STATUS and MOKA_E2E_REFUSAL_MESSAGE swap in another
    // refusal — the website screenshot capture is the only caller — and the
    // defaults the tests assert against are untouched by them.
    if (prompt.includes("[refuse]")) {
      return send(Number(process.env.MOKA_E2E_REFUSAL_STATUS ?? 500), {
        error: {
          message:
            process.env.MOKA_E2E_REFUSAL_MESSAGE ??
            "the stand-in will not paint that",
        },
      });
    }

    // A text ask held on its way: the answer takes long enough that a test
    // can close the dialog over it, open it again, and take it back — the
    // way a slow model does. The marker is read off the whole body, since a
    // question that travels with a picture carries its words in a part.
    if (path === "/v1/chat/completions" && raw.includes("[hold]")) {
      await sleep(2500);
    }
    if (String(body.model ?? "").startsWith("slow-")) {
      await sleep(4000);
    }

    if (path === "/v1/images/generations" || path === "/v1/images/edits") {
      const count = multipart ? 1 : Math.max(1, Number(body.n ?? 1));
      return send(200, {
        created: 1700000000,
        data: Array.from({ length: count }, () => ({
          b64_json: PICTURE,
          revised_prompt: prompt,
        })),
      });
    }
    if (path === "/v1/videos") {
      return send(200, { id: SHOT_JOB, status: "queued" });
    }
    // A voice or a score: the answer is the sound itself, not an answer about
    // where the sound is. How long it reads for is the voice's own business,
    // so a test can tell one character's reading from another's.
    if (path === "/v1/audio/speech") {
      const bytes = wav(spokenSeconds(body.voice));
      response.writeHead(200, {
        "Content-Type": "audio/wav",
        "Content-Length": String(bytes.length),
      });
      return response.end(bytes);
    }
    // A song is asked for at a music service's own address, and the answer
    // names the song rather than carrying it.
    if (path === "/api/v1/services/audio/music/generation") {
      const host = request.headers.host ?? "127.0.0.1";
      return send(200, {
        output: {
          audio: { url: `http://${host}/song.mp3?sig=stand-in` },
          extra_info: { channels: 2, sample_rate: 48000 },
          finish_reason: "stop",
        },
        usage: { duration: 1 },
      });
    }
    if (path === "/v1/chat/completions") {
      // A scripted agent for the assistant's own loop. The marker asks for a
      // canvas card; the stand-in lists the canvases, reads the id out of its
      // own tool result, and then adds the card — the same two steps a model
      // would take, so the loop's tool records are real ones.
      const conversation = conversationText(body);
      if (
        Array.isArray(body.tools) &&
        (body.tools as unknown[]).length > 0 &&
        conversation.includes("[agent]")
      ) {
        const results = toolResults(body);
        if (results.length === 0) {
          return streamToolCall(response, "call_list", "canvas.list", {});
        }
        if (results.length === 1) {
          let canvasId = "";
          try {
            const parsed = JSON.parse(results[0]) as {
              data?: { canvases?: { id?: string }[] };
            };
            canvasId = parsed.data?.canvases?.[0]?.id ?? "";
          } catch {
            canvasId = "";
          }
          if (canvasId !== "") {
            return streamToolCall(response, "call_add", "canvas.add_node", {
              canvasId,
              kind: "text",
              title: "From the agent",
              text: "Written through a tool call.",
            });
          }
        }
        const answer = inPieces("Added the note through the canvas tool.");
        return streamText(response, false, answer);
      }
      // A tagging ask reads pictures and answers with the tag JSON the tool
      // expects; the rest of the text answers keep their usual stand-in.
      const tagAnswer = raw.includes("Label this shot")
        ? '{"tags":["rain","street","medium shot"],"summary":"Rainy street"}'
        : undefined;
      const json = tagAnswer ?? jsonAnswer(prompt);
      if (body.stream !== true) {
        return send(200, {
          choices: [
            {
              message: { role: "assistant", content: json ?? SENTENCE },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 6 },
        });
      }
      return streamText(
        response,
        false,
        json === undefined ? undefined : inPieces(json),
      );
    }
    if (path === "/v1/responses") {
      const json = jsonAnswer(prompt);
      return streamText(
        response,
        true,
        json === undefined ? undefined : inPieces(json),
      );
    }
    return missing();
  }

  await new Promise<void>((listening, failed) => {
    server.once("error", failed);
    server.listen(PROVIDER_PORT, "127.0.0.1", listening);
  });

  return {
    stop: () =>
      new Promise<void>((stopped) => {
        server.closeAllConnections();
        server.close(() => stopped());
      }),
  };
}
