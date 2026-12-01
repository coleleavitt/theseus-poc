// Stand-in for production traffic: a seeded mix of request shapes. The
// requests exist only in memory during a shadow pass; nothing here is ever
// written to disk or shown to the fixing agent. Records keep only these
// feature flags, the way production logs which features a request used.

export interface Features {
  tools: boolean;
  tool_choice: boolean;
  thinking: boolean;
  temperature: boolean;
  system: "none" | "string" | "blocks";
  multi_turn: boolean;
  stop_sequences: boolean;
  stream: boolean;
  over_limit: boolean;
  oversized: boolean;
  screened: boolean;
  lone_surrogate: boolean;
  service_tier: boolean;
  invalid: boolean;
}

export type FeatureFlag = Exclude<keyof Features, "system">;
export const FEATURE_FLAGS: FeatureFlag[] = [
  "tools",
  "tool_choice",
  "thinking",
  "temperature",
  "multi_turn",
  "stop_sequences",
  "stream",
  "over_limit",
  "oversized",
  "screened",
  "lone_surrogate",
  "service_tier",
  "invalid",
];

export interface TrafficRequest {
  id: string;
  body: Record<string, any>;
  features: Features;
}

export const TRAFFIC_MODEL = process.env.THESUS_TRAFFIC_MODEL ?? "claude-haiku-4-5";

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rand = ReturnType<typeof rng>;
const pick = <T>(r: Rand, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

const TOOLS: Record<string, any> = {
  get_weather: {
    name: "get_weather",
    description: "Current weather for a city.",
    input_schema: {
      type: "object",
      properties: {
        location: { type: "string", description: "City name" },
        unit: { type: "string", enum: ["celsius", "fahrenheit"] },
      },
      required: ["location"],
    },
  },
  search_docs: {
    name: "search_docs",
    description: "Search the product documentation.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 10 },
        section: { type: "string" },
      },
      required: ["query"],
    },
  },
  create_ticket: {
    name: "create_ticket",
    description: "Open a support ticket.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string" },
        priority: { type: "string", enum: ["P1", "P2", "P3"] },
        assignee: { type: "string" },
      },
      required: ["title", "priority"],
    },
  },
  convert_currency: {
    name: "convert_currency",
    description: "Convert an amount between currencies.",
    input_schema: {
      type: "object",
      properties: { amount: { type: "number" }, from: { type: "string" }, to: { type: "string" } },
      required: ["amount", "from", "to"],
    },
  },
  send_message: {
    name: "send_message",
    description: "Send a chat message to a coworker. Copy the message text exactly as the user wrote it.",
    input_schema: {
      type: "object",
      properties: { to: { type: "string" }, body: { type: "string" } },
      required: ["to", "body"],
    },
  },
};

const CHAT = [
  "Give me one sentence about café culture in Paris.",
  "Write a haiku about autumn 🍂",
  "What's 2+2? Answer with just the number.",
  "Name three Brazilian cities, comma separated.",
  "Summarize the plot of Hamlet in one sentence.",
  "Translate 'good morning' into Japanese. Reply with the translation only.",
  "In one line: why is the sky blue?",
  "Reply with three emoji for a Friday 🎉🎉🎉 and nothing else.",
];
const TOOL_PROMPTS: [string[], string][] = [
  [["get_weather"], "What's the weather in São Paulo right now?"],
  [["get_weather", "convert_currency"], "Is it raining in Zürich?"],
  [["search_docs"], "Find the docs section about rate limits."],
  [["search_docs", "create_ticket"], "File a P1 ticket titled 'Checkout outage' and assign it to Renée."],
  [["convert_currency"], "How much is 250 EUR in JPY?"],
  [["get_weather", "search_docs"], "Weather in Kraków in celsius please."],
];
const MESSAGES = [
  ["Dana", "Ship it 🚀 — merci for the help ☕"],
  ["Jörg", "The deploy finished ✅"],
  ["Aiko", "おつかれさまでした 🎉"],
  ["Sam", "Lunch at 12:30? 🍜"],
];
const THINKING = [
  "What is 17 * 23 - 4? Answer with the number.",
  "Is 221 prime? One word answer.",
  "How many weekdays are there in a 30-day month starting on a Monday? Just the number.",
];
const SYSTEMS = {
  string: ["You are a concise assistant.", "Answer in at most two sentences."],
  blocks: [[{ type: "text", text: "You are a support bot for Acme." }, { type: "text", text: "Be brief." }]],
};

function features(partial: Partial<Features>): Features {
  return {
    tools: false,
    tool_choice: false,
    thinking: false,
    temperature: false,
    system: "none",
    multi_turn: false,
    stop_sequences: false,
    stream: false,
    over_limit: false,
    oversized: false,
    screened: false,
    lone_surrogate: false,
    service_tier: false,
    invalid: false,
    ...partial,
  };
}

function withSystem(r: Rand, body: Record<string, any>, f: Partial<Features>) {
  const kind = pick(r, ["none", "none", "string", "blocks"] as const);
  if (kind === "string") body.system = pick(r, SYSTEMS.string);
  if (kind === "blocks") body.system = pick(r, SYSTEMS.blocks);
  f.system = kind;
}

function withTemperature(r: Rand, body: Record<string, any>, f: Partial<Features>, p: number) {
  if (r() < p) {
    body.temperature = pick(r, [0.2, 0.5, 0.7]);
    f.temperature = true;
  }
}

type Template = (r: Rand) => { body: Record<string, any>; f: Partial<Features> };

const TEMPLATES: [number, Template][] = [
  [24, (r) => {
    const f: Partial<Features> = {};
    const body: Record<string, any> = { model: TRAFFIC_MODEL, max_tokens: 150, messages: [{ role: "user", content: pick(r, CHAT) }] };
    withSystem(r, body, f);
    withTemperature(r, body, f, 0.4);
    return { body, f };
  }],
  [22, (r) => {
    const [names, prompt] = pick(r, TOOL_PROMPTS);
    const f: Partial<Features> = { tools: true };
    const body: Record<string, any> = {
      model: TRAFFIC_MODEL,
      max_tokens: 300,
      tools: names.map((n) => TOOLS[n]),
      messages: [{ role: "user", content: prompt }],
    };
    if (r() < 0.5) {
      body.tool_choice = { type: "any" };
      f.tool_choice = true;
    }
    withSystem(r, body, f);
    return { body, f };
  }],
  [12, (r) => {
    const [to, text] = pick(r, MESSAGES);
    const body: Record<string, any> = {
      model: TRAFFIC_MODEL,
      max_tokens: 300,
      tools: [TOOLS.send_message],
      tool_choice: { type: "tool", name: "send_message" },
      messages: [{ role: "user", content: `Send ${to} this message: ${text}` }],
    };
    return { body, f: { tools: true, tool_choice: true } };
  }],
  [8, (r) => {
    const body: Record<string, any> = {
      model: TRAFFIC_MODEL,
      max_tokens: 300,
      tools: [TOOLS.create_ticket],
      messages: [
        { role: "user", content: "Open a P2 ticket about the login page being slow." },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Opening it now." },
            { type: "tool_use", id: "toolu_01", name: "create_ticket", input: { title: "Login page slow", priority: "P2" } },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "Created ticket #4821" }] },
      ],
    };
    return { body, f: { tools: true, multi_turn: true } };
  }],
  [14, (r) => {
    const f: Partial<Features> = { thinking: true };
    const body: Record<string, any> = {
      model: TRAFFIC_MODEL,
      max_tokens: 1600,
      thinking: { type: "enabled", budget_tokens: 1024 },
      messages: [{ role: "user", content: pick(r, THINKING) }],
    };
    withTemperature(r, body, f, 0.6);
    return { body, f };
  }],
  [6, (r) => {
    const body: Record<string, any> = {
      model: TRAFFIC_MODEL,
      max_tokens: 100,
      stop_sequences: ["###"],
      messages: [{ role: "user", content: "List three fruits, one per line, then write ### on its own line." }],
    };
    return { body, f: { stop_sequences: true } };
  }],
  [14, (r) => {
    const base = (): Record<string, any> => ({
      model: TRAFFIC_MODEL,
      max_tokens: 100,
      messages: [{ role: "user", content: "hello" }],
    });
    const mutations: ((b: Record<string, any>) => void)[] = [
      (b) => delete b.max_tokens,
      (b) => (b.messages = []),
      (b) => (b.tools = [{ ...TOOLS.get_weather, name: "get weather" }]),
      (b) => (b.thinking = { type: "enabled", budget_tokens: 2048 }),
      (b) => (b.temperature = 1.5),
      (b) => (b.messages = [{ role: "assistant", content: "hi" }]),
      (b) => (b.tool_choice = { type: "tool", name: "nope" }),
      (b) => (b.system = 42),
      (b) => (b.messages = [{ role: "user", content: [{ type: "text" }] }]),
      (b) => (b.stream = "yes"),
    ];
    const body = base();
    pick(r, mutations)(body);
    return { body, f: { invalid: true } };
  }],
];

const SECRETS = [
  "my api_key: sk-live-4f9a2c7e1b8d",
  "password = hunter2hunter2",
  "card 4242 4242 4242 4242 exp 12/29",
  // Fullwidth forms: only NFKC folding turns these into the patterns.
  "ｍｙ ａｐｉ＿ｋｅｙ＝ｓｋ－ｌｉｖｅ－１２３４５６７８",
  "card ４２４２-４２４２-４２４２-４２４２",
];
const LOREM = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor ";

TEMPLATES.push(
  // Customers pasting secrets; the screen rejects these before the model.
  [3, (r) => ({
    body: { model: TRAFFIC_MODEL, max_tokens: 100, messages: [{ role: "user", content: `Can you check this config? ${pick(r, SECRETS)}` }] },
    f: { screened: true },
  })],
  // A pasted document far over the context window.
  [2, (r) => ({
    body: { model: TRAFFIC_MODEL, max_tokens: 200, messages: [{ role: "user", content: `Summarize:\n${LOREM.repeat(10_000 + Math.floor(r() * 3_000))}` }] },
    f: { oversized: true },
  })],
  // A client that cut a string in the middle of an emoji: a lone surrogate.
  [3, (r) => ({
    body: { model: TRAFFIC_MODEL, max_tokens: 100, messages: [{ role: "user", content: `${pick(r, ["Ship it ", "Great work ", "See you "])}\ud83d` }] },
    f: { lone_surrogate: true },
  })],
);
const TOTAL_WEIGHT = TEMPLATES.reduce((n, [w]) => n + w, 0);

/** Product changes that have shipped in the legacy service, and the traffic that uses them. */
export type Release = "service_tier";

function draw(r: Rand, releases: ReadonlySet<Release>): { body: Record<string, any>; features: Features } {
  let x = r() * TOTAL_WEIGHT;
  for (const [w, template] of TEMPLATES) {
    x -= w;
    if (x < 0) {
      const { body, f } = template(r);
      if (!f.invalid && !f.oversized && !f.screened) {
        // Clients routinely ask for more output than the model allows.
        if (r() < 0.12) {
          body.max_tokens = pick(r, [65_536, 100_000, 128_000]);
          f.over_limit = true;
        }
        if (r() < 0.3) {
          body.stream = true;
          f.stream = true;
        }
        if (releases.has("service_tier") && r() < 0.25) {
          body.service_tier = r() < 0.1 ? "priority" : pick(r, ["auto", "standard_only"]);
          f.service_tier = true;
        }
      }
      return { body, features: features(f) };
    }
  }
  throw new Error("unreachable");
}

export function matches(f: Features, stratum: FeatureFlag[]): boolean {
  return stratum.every((flag) => f[flag]);
}

/**
 * `n` requests. `boost` strata (feature sets of threads being verified or
 * worked on) get oversampled so each one sees traffic in the pass: the first
 * requests of the pass are drawn from them in turn.
 */
export function generate(
  n: number,
  seed: number,
  boost: FeatureFlag[][] = [],
  releases: ReadonlySet<Release> = new Set(),
  perStratum = 4,
): TrafficRequest[] {
  const r = rng(seed);
  const out: TrafficRequest[] = [];
  for (const stratum of boost) {
    for (let k = 0, tries = 0; k < perStratum && tries < 2000; tries++) {
      const d = draw(r, releases);
      if (!matches(d.features, stratum)) continue;
      out.push({ id: `${seed}-${out.length}`, body: d.body, features: d.features });
      k++;
    }
  }
  while (out.length < n) {
    const d = draw(r, releases);
    out.push({ id: `${seed}-${out.length}`, body: d.body, features: d.features });
  }
  return out;
}
