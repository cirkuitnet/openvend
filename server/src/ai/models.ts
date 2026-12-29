import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import OpenAI from 'openai';
import { z } from 'zod';

export type AiProvider = 'openai' | 'claude' | 'custom';

export interface Connection {
  provider: AiProvider;
  /** For `custom`: where its OpenAI-compatible API lives, usually ending in /v1. */
  baseUrl: string | null;
  apiKey: string | null;
  /** For `custom`: what a proxy in front of it asks for. */
  headers?: ExtraHeaders;
}

export type ExtraHeaders = Record<string, string>;

export interface ModelChoice {
  id: string;
  name: string;
}

export interface Question<T extends z.ZodObject> {
  instructions: string;
  text: string;
  /** JPEG. */
  images?: Buffer[];
  answer: T;
  /** For keys a model leaves out, which small ones do. */
  blank: z.infer<T>;
  /** Stops the model when nobody waits for the answer any more. */
  signal?: AbortSignal | undefined;
}

/** Something the person can act on, already in words for them. */
export class AiError extends Error {
  /** Asking again changes nothing until a person does something. */
  readonly lasting: boolean;

  constructor(message: string, options: { cause?: unknown; lasting?: boolean } = {}) {
    super(message, options);
    this.lasting = options.lasting ?? false;
  }
}

const SUGGESTED = { openai: 'gpt-6.2-sol', claude: 'claude-opus-5-6', custom: null } as const;
/** A model at home may first have to load, and then think on slow hardware. */
const TIMEOUT_MS = { openai: 120_000, claude: 120_000, custom: 300_000 } as const;
const LIST_TIMEOUT_MS = 15_000;
const REACH_TIMEOUT_MS = 10_000;
const MAX_TOKENS = 16_000;

/** Talks to OpenAI, Claude, or any server with an OpenAI-compatible API. */
export class ModelClient {
  constructor(
    private readonly connection: Connection,
    private readonly fetchImpl: typeof fetch,
  ) {}

  /** The models on offer, the suggested one first. Also proves that the address and key work. */
  async models(): Promise<ModelChoice[]> {
    const { provider } = this.connection;
    return this.explain(async () => {
      const found: ModelChoice[] = [];
      if (provider === 'claude') {
        for await (const m of this.claude().models.list({}, { timeout: LIST_TIMEOUT_MS })) {
          found.push({ id: m.id, name: m.display_name });
        }
      } else {
        for await (const m of this.openai().models.list({ timeout: LIST_TIMEOUT_MS })) found.push({ id: m.id, name: m.id });
      }
      const usable = provider === 'openai' ? found.filter((m) => isChatModel(m.id)) : found;
      const first = SUGGESTED[provider];
      return usable.sort((a, b) => Number(b.id === first) - Number(a.id === first));
    });
  }

  async ask<T extends z.ZodObject>(model: string, q: Question<T>): Promise<z.infer<T>> {
    const text = await this.explain(() =>
      this.connection.provider === 'claude' ? this.askClaude(model, q) : this.askOpenAi(model, q),
    );
    const parsed = q.answer.safeParse(withBlanks(readJson(text), q.blank));
    if (!parsed.success) throw new AiError('The AI answered with something OpenVend can’t use. Try again, or pick another model.', { lasting: true });
    return parsed.data as z.infer<T>;
  }

  private async askClaude<T extends z.ZodObject>(model: string, q: Question<T>): Promise<string> {
    const res = await this.claude().messages.create({
      model,
      max_tokens: MAX_TOKENS,
      system: q.instructions,
      messages: [
        {
          role: 'user',
          content: [
            ...(q.images ?? []).map((image) => ({
              type: 'image' as const,
              source: { type: 'base64' as const, media_type: 'image/jpeg' as const, data: image.toString('base64') },
            })),
            { type: 'text', text: q.text },
          ],
        },
      ],
      output_config: { format: zodOutputFormat(q.answer) },
    }, { signal: q.signal });
    if (res.stop_reason === 'refusal') throw new AiError('The AI declined to answer this one.', { lasting: true });
    if (res.stop_reason !== 'end_turn') throw new AiError('The AI didn’t finish its answer. Try again.', { lasting: true });
    return res.content.findLast((b) => b.type === 'text')?.text ?? '';
  }

  private async askOpenAi<T extends z.ZodObject>(model: string, q: Question<T>): Promise<string> {
    const schema = z.toJSONSchema(q.answer);
    const custom = this.connection.provider === 'custom';
    const request: OpenAI.ChatCompletionCreateParamsNonStreaming = {
      model,
      messages: [
        {
          role: 'system',
          // Not every server enforces a schema, so say it in words too.
          content: custom
            ? `${q.instructions}\n\nAnswer with one JSON object and nothing else. It follows this JSON Schema:\n${JSON.stringify(schema)}`
            : q.instructions,
        },
        {
          role: 'user',
          content: [
            ...(q.images ?? []).map((image) => ({
              type: 'image_url' as const,
              image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}` },
            })),
            { type: 'text', text: q.text },
          ],
        },
      ],
    };
    const structured = {
      ...request,
      response_format: { type: 'json_schema' as const, json_schema: { name: 'answer', strict: true, schema } },
    };
    const send = async (body: OpenAI.ChatCompletionCreateParamsNonStreaming) => {
      const choice = (await this.openai().chat.completions.create(body, { signal: q.signal })).choices?.[0];
      if (choice?.message.refusal) throw new AiError('The AI declined to answer this one.', { lasting: true });
      if (choice?.finish_reason === 'length') throw new AiError('The AI didn’t finish its answer. Try again.', { lasting: true });
      return choice?.message.content ?? '';
    };
    if (!custom) return send({ ...structured, max_completion_tokens: MAX_TOKENS });

    // An answer may take minutes, but a server that is there lists its models at once. Without this,
    // people would wait just as long for one that is off or behind a VPN that isn't connected.
    await this.reach();

    // Servers differ in what they accept: start with everything that helps, then ask for less.
    // Long thinking takes minutes at home and adds nothing here. Ollama reads the first switch,
    // llama.cpp and vLLM the second.
    const quick = { reasoning_effort: 'none' as const, chat_template_kwargs: { enable_thinking: false } };
    const attempts = [{ ...structured, ...quick }, structured, request];
    for (const [i, body] of attempts.entries()) {
      try {
        return await send({ ...body, max_tokens: MAX_TOKENS });
      } catch (err) {
        const refused = err instanceof OpenAI.BadRequestError || err instanceof OpenAI.UnprocessableEntityError;
        if (!refused || i === attempts.length - 1) throw err;
      }
    }
    throw new Error('unreachable');
  }

  /** Throws if nobody answers. Any answer will do, also an error. */
  private async reach(): Promise<void> {
    try {
      await this.openai().models.list({ timeout: REACH_TIMEOUT_MS, maxRetries: 0 });
    } catch (err) {
      if (err instanceof OpenAI.APIConnectionTimeoutError) throw new OpenAI.APIConnectionError({ cause: err });
      if (err instanceof OpenAI.APIConnectionError) throw err;
    }
  }

  private openai(): OpenAI {
    const { provider, baseUrl, apiKey, headers } = this.connection;
    return new OpenAI({
      // The SDK insists on a key; servers at home ignore it. Null: don't pick these up from the environment.
      apiKey: apiKey ?? 'none',
      organization: null,
      project: null,
      baseURL: baseUrl ?? 'https://api.openai.com/v1',
      defaultHeaders: headers,
      // The headers would go along to wherever it points, such as the sign-in page of a proxy.
      fetchOptions: { redirect: 'manual' },
      timeout: TIMEOUT_MS[provider],
      maxRetries: 1,
      fetch: this.fetchImpl,
      logLevel: 'off',
    });
  }

  private claude(): Anthropic {
    return new Anthropic({
      apiKey: this.connection.apiKey,
      authToken: null,
      baseURL: 'https://api.anthropic.com',
      timeout: TIMEOUT_MS.claude,
      maxRetries: 1,
      fetch: this.fetchImpl,
      logLevel: 'off',
    });
  }

  /** Provider errors in words that say what to do. */
  private async explain<R>(run: () => Promise<R>): Promise<R> {
    const { provider, baseUrl, headers } = this.connection;
    const name = provider === 'openai' ? 'OpenAI' : provider === 'claude' ? 'Claude' : 'The AI server';
    try {
      return await run();
    } catch (err) {
      if (err instanceof OpenAI.APIConnectionTimeoutError || err instanceof Anthropic.APIConnectionTimeoutError) {
        throw new AiError(`${name} took too long to answer.`, { cause: err });
      }
      if (err instanceof OpenAI.APIConnectionError || err instanceof Anthropic.APIConnectionError) {
        throw new AiError(
          provider === 'custom'
            ? `Couldn’t reach an AI server at ${baseUrl}. Is it on, is the address right, and is the network or VPN to it connected?`
            : `Couldn’t reach ${name}.`,
          { cause: err },
        );
      }
      if (err instanceof OpenAI.APIError || err instanceof Anthropic.APIError) {
        const status = err.status as number | undefined;
        const said = messageOf(err.error) ?? `error ${status ?? ''}`.trim();
        if (status === 401 || status === 403) {
          const secrets = Object.keys(headers ?? {}).length ? 'API key or the headers' : 'API key';
          throw new AiError(`${name} didn’t accept the ${secrets}.`, { cause: err, lasting: true });
        }
        if (status && status >= 300 && status < 400) {
          throw new AiError(`${name} sends OpenVend on to another address, maybe to sign in. Check the address and the headers.`, { cause: err, lasting: true });
        }
        if (status === 429) throw new AiError(`${name} says you reached a limit: ${said}`, { cause: err });
        if (status && status >= 500) throw new AiError(`${name} has a problem right now: ${said}`, { cause: err });
        throw new AiError(`${name} refused the request: ${said}`, { cause: err, lasting: true });
      }
      throw err;
    }
  }
}

/** OpenAI lists everything it has: speech, pictures, embeddings, ... */
function isChatModel(id: string): boolean {
  return /^(gpt-|o\d|chatgpt)/.test(id) && !/audio|realtime|image|transcribe|tts|search|instruct|codex|live/.test(id);
}

/** Both providers wrap their message: `{ error: { message } }`, or the inner part alone. */
function messageOf(body: unknown): string | null {
  const parts = z.object({ message: z.string().optional(), error: z.unknown().optional() }).safeParse(body);
  if (!parts.success) return null;
  const said = parts.data.message ?? (typeof parts.data.error === 'string' ? parts.data.error : messageOf(parts.data.error));
  return said ? said.slice(0, 300) : null;
}

/** The JSON object in an answer. Models without a schema wrap it in thoughts, prose or a code block. */
function readJson(text: string): unknown {
  const answer = text.replace(/^[\s\S]*<\/think>/, '');
  try {
    return JSON.parse(answer.slice(answer.indexOf('{'), answer.lastIndexOf('}') + 1));
  } catch {
    return null;
  }
}

function withBlanks(value: unknown, blank: object): unknown {
  return value && typeof value === 'object' ? { ...blank, ...value } : value;
}
