/**
 * The public contracts: what a script receives (`Workflow`), what the two model seams look like
 * (`Backend` writes, `Judge` decides), and the Jev-shaped question and answer types both judges
 * speak. Everything here is a type; the runtime checks that guard the same boundaries live next
 * to the code they protect, because a script may still be plain JavaScript.
 */

/** A JSON Schema document, as accepted by ajv and by the Messages API's tool `input_schema`. */
export type JsonSchema = Record<string, unknown>;

/** The options an `agent` call carries; the semantic ones also enter the journal key. */
export interface AgentOptions {
  /**
   * Text that several calls share, sent before the prompt with a blank line between. The answer
   * and the journal key are those of the joined prompt; saying which part is shared lets the
   * provider read it once and charge less for the rest.
   */
  prefix?: string;
  /** Force the answer through structured output matching this schema. */
  schema?: JsonSchema;
  system?: string;
  model?: string;
  maxTokens?: number;
}

/** What one model request consumed, as the provider reported it. */
export interface Usage {
  /** The version-qualified model id that served the request. */
  model: string;
  /** Uncached input tokens. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Billing provider, independent of the model vendor (e.g. "openrouter"). */
  provider?: string;
  /** Pipeline stage supplied by the adapter, retained on journal replay. */
  stage?: string;
  /** Provider request/generation ID, when available. */
  requestId?: string;
  /** Missing means unpriced, not free. Never replace a receipt with a token estimate. */
  cost?: {
    usd: number;
    source: "provider" | "estimate";
    /** Rate/version used for an estimate, or receipt/reconciliation provenance. */
    basis?: string;
  };
}

/** Where a backend or judge reports usage: once per provider request, retries included. */
export type Meter = (usage: Usage) => void;

export interface BackendRequest extends Omit<AgentOptions, "prefix"> {
  /** The whole prompt, any shared prefix included. */
  prompt: string;
  /** The start of `prompt` that other calls share: a hint for caching, safe to ignore. */
  sharedPrefix?: string;
  signal?: AbortSignal;
  /** Report each provider request's usage here; the scheduler journals it with the call. */
  meter?: Meter;
}

/**
 * A backend writes. It resolves the final text, or the schema-conforming payload when a schema
 * was given, and throws after its own bounded retries — `agent()` turns that into `null`. The
 * exception is a rate limit, which heddle waits out before calling again: it knows one by the
 * error's `status` or `statusCode` (its own or its cause's), or a message like "HTTP 429 …".
 */
export type Backend = (request: BackendRequest) => Promise<unknown>;

/** Jev accepts a plain question, or structured instructions carrying data beside it. */
export type Instructions = string | Record<string, unknown> | unknown[];

export interface NoulQuestion {
  type: "noul";
  instructions: Instructions;
  /** What counts as a yes and as a no, when the boundary is subtle. */
  criteria?: { true: string; false: string };
}

export interface ChoiceQuestion {
  type: "choice";
  instructions: Instructions;
  /** The labels to choose between, each with a description or `null`. */
  criteria: Record<string, string | null>;
}

export interface ScoreQuestion {
  type: "score";
  instructions: Instructions;
  /** The rubric levels, lowest first; the score is an expected level. */
  criteria: string[];
}

export type Question = NoulQuestion | ChoiceQuestion | ScoreQuestion;

export interface NoulAnswer {
  type: "noul";
  /** p(yes). */
  noul: number;
}

export interface ChoiceAnswer {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface ScoreAnswer {
  type: "score";
  score: number;
  legend: Record<string, string>;
  probabilities: Record<string, number>;
  confidence: number;
}

export type Answer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

/** The answer type a question type produces. */
export type AnswerFor<Q extends Question> = Extract<Answer, { type: Q["type"] }>;

/** One answer per question id. */
export type AnswersFor<Questions extends Record<string, Question>> = {
  [Id in keyof Questions]: AnswerFor<Questions[Id]>;
};

export interface JudgeRequest {
  state: unknown;
  questions: Record<string, Question>;
  signal?: AbortSignal;
  /** Report each provider request's usage here, as `BackendRequest.meter`. */
  meter?: Meter;
}

export interface JudgeResponse {
  model?: string;
  answers: Record<string, Answer>;
  usage?: unknown;
}

/**
 * A judge decides: Jev's request and answer shapes, with a `model` name that enters the journal
 * key so switching judges re-judges. A judgment that cannot be obtained throws; a rate limit is
 * waited out, as for a `Backend`.
 */
export interface Judge {
  (request: JudgeRequest): Promise<JudgeResponse>;
  model?: string;
}

export type Thunk<T> = () => T | Promise<T>;

/** One pipeline stage: receives the previous stage's value, the original item, and its index. */
export type Stage<Previous, Item, Next> = (
  previous: Previous,
  item: Item,
  index: number,
) => Next | Promise<Next>;

/** What `rank` scores an item on. A string is a noul: a statement to judge true or false. */
export type RankQuestion = string | NoulQuestion | ScoreQuestion;

export interface RankOptions<Id extends string> {
  /** Combines an item's scores into the one it is ranked by; required with several questions. */
  by?: (scores: Record<Id, number>) => number;
}

export interface Ranked<Item, Id extends string> {
  item: Item;
  /** The item's position in the input. */
  index: number;
  /** What it was ranked by. */
  score: number;
  /** Every question's own score: p(yes) for a noul, the expected level for a score question. */
  scores: Record<Id, number>;
}

/** An item the judge could not score: not a low score, and never in `ranked`. */
export interface Unscored<Item> {
  item: Item;
  index: number;
  error: string;
}

export interface Ranking<Item, Id extends string> {
  /** Best first; ties keep the input order. */
  ranked: Array<Ranked<Item, Id>>;
  unscored: Array<Unscored<Item>>;
}

/** A context file's pinned contract and starting state (see contexts.ts). */
export interface ContextOptions {
  /** The pinned task: re-sent on every step, never part of the editable file. */
  task: string;
  /** The pinned system prompt, forwarded to every step's agent call. */
  system?: string;
  model?: string;
  maxTokens?: number;
  /** The size, in characters, the model is asked to keep its file under; shown every step. */
  budget?: number;
  /** The file's starting content (default empty). */
  initial?: string;
}

export interface StepOptions {
  /** Force the step's `reply` through structured output matching this schema. */
  schema?: JsonSchema;
}

/** A live context the model rewrites itself, one sequential step at a time. */
export interface ContextFile {
  readonly name: string;
  /** The live file: the model's own memory, readable by the script. */
  readonly text: string;
  /** Steps that settled (a failed step neither counts nor touches the file). */
  readonly steps: number;
  /** One step: the model's reply text, or `null` on terminal failure (the file is untouched). */
  step(observation: string, opts?: Omit<StepOptions, "schema">): Promise<string | null>;
  /** One step whose reply is forced through `schema`; `T` asserts the shape it guarantees. */
  step<T = unknown>(
    observation: string,
    opts: StepOptions & { schema: JsonSchema },
  ): Promise<T | null>;
}

/** The api object a script receives as `w`. */
export interface Workflow<Args = unknown> {
  /** One subagent call. Final text, or `null` on terminal failure (the journal has the story). */
  agent(prompt: string, opts?: Omit<AgentOptions, "schema">): Promise<string | null>;
  /** One subagent call forced through `schema`; `T` asserts the shape the schema guarantees. */
  agent<T = unknown>(prompt: string, opts: AgentOptions & { schema: JsonSchema }): Promise<T | null>;
  agent(prompt: string, opts: AgentOptions): Promise<unknown>;

  /** A barrier over thunks (never promises). A thunk that throws becomes `null`. */
  parallel<T>(thunks: ReadonlyArray<Thunk<T>>): Promise<Array<Awaited<T> | null>>;

  /** Per-item chains with no cross-stage barrier. A stage that throws drops its item to `null`. */
  pipeline<A, B>(items: readonly A[], first: Stage<A, A, B>): Promise<Array<B | null>>;
  pipeline<A, B, C>(
    items: readonly A[],
    first: Stage<A, A, B>,
    second: Stage<B, A, C>,
  ): Promise<Array<C | null>>;
  pipeline<A, B, C, D>(
    items: readonly A[],
    first: Stage<A, A, B>,
    second: Stage<B, A, C>,
    third: Stage<C, A, D>,
  ): Promise<Array<D | null>>;
  pipeline<A, B, C, D, E>(
    items: readonly A[],
    first: Stage<A, A, B>,
    second: Stage<B, A, C>,
    third: Stage<C, A, D>,
    fourth: Stage<D, A, E>,
  ): Promise<Array<E | null>>;
  pipeline<A>(items: readonly A[], ...stages: Array<Stage<unknown, A, unknown>>): Promise<unknown[]>;

  /** One typed question about a state, answered with probabilities. Throws on failure. */
  judge<Q extends Question>(state: unknown, question: Q): Promise<AnswerFor<Q>>;
  /** Many questions about one state in one request, answered under the same ids. */
  judge<const Questions extends Record<string, Question>>(
    state: unknown,
    questions: Questions,
  ): Promise<AnswersFor<Questions>>;

  /** Scores every item on every question, one request each, and returns them best first. */
  rank<Item, Id extends string>(
    items: readonly Item[],
    questions: Readonly<Record<Id, RankQuestion>>,
    opts?: RankOptions<Id>,
  ): Promise<Ranking<Item, Id>>;

  /** Which label fits the state best, and how the probability is spread over all of them. */
  match<Label extends string>(
    state: unknown,
    criteria: readonly Label[] | Readonly<Record<Label, string | null>>,
  ): Promise<{ label: Label; probabilities: Record<Label, number> }>;

  /** A named context file the model manages itself; names are unique per run. */
  context(name: string, options: ContextOptions): ContextFile;

  /** Whatever `run()` was given as `args`, verbatim. */
  args: Args;
}

/** A heddle script: the default export of the module `run()` is pointed at. */
export type Script<Args = unknown, Result = unknown> = (
  w: Workflow<Args>,
) => Result | Promise<Result>;

/**
 * One settled model call as `run({onCall})` observes it: live or replayed, with the usage it
 * cost when it ran (a replayed call reports the usage its journal entry recorded).
 */
export interface CallReport {
  kind: "agent" | "judge";
  status: "ok" | "error";
  replayed: boolean;
  usage: Usage[];
}
