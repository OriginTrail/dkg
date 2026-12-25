import { LocalModelContextLimitError } from './model-response.js';
import { parseAndValidateToolArguments, toOpenAiTool, type McpToolDefinition, type OpenAiToolDefinition } from './schema.js';
import type { InteractionTrace } from './text-trace.js';

type RecoveryMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
};

type RecoveryToolCall = { function: { name: string; arguments?: unknown } };

/**
 * A call the runtime answers itself, by putting the question to the user. A
 * turn that must show evidence may not end in prose, so a model that lost the
 * identifier with the history needs a call of its own to ask for it.
 */
const ASK_USER: McpToolDefinition = {
  name: 'local_llm_ask_user',
  description: 'Ask the user for an identifier that the request needs and that is not in this conversation. '
    + 'Never answer the request or state a fact with it.',
  inputSchema: {
    type: 'object',
    properties: { question: { type: 'string', description: 'The question to the user, with a question mark.' } },
    required: ['question'],
    additionalProperties: false,
  },
};
const ASK_USER_TOOL = toOpenAiTool(ASK_USER);
/** Question marks of the scripts that have their own. */
const QUESTION_MARK = /[?\uFF1F\u061F]/u;

/** Per-turn recovery after explicit pre-inference context rejection. */
export class ContextRecovery {
  private historyRemoved: boolean;
  private finalOnlyUsed = false;
  /** Whether the model may ask the user: history went before any tool of this turn returned a result. */
  private mayAsk = false;

  constructor(hasPriorHistory: boolean, private trace: InteractionTrace) {
    this.historyRemoved = !hasPriorHistory;
  }

  /** Returns true when subsequent inference must use current evidence only. */
  async recover(
    error: unknown,
    messages: RecoveryMessage[],
    currentSystemContext: string,
    hasEvidence: boolean,
    hasTools: boolean,
  ): Promise<boolean> {
    if (!(error instanceof LocalModelContextLimitError)) throw error;
    if (!this.historyRemoved) {
      this.mayAsk = hasTools && !hasEvidence;
      // Preserve graph scope, the current question and completed tool results.
      messages[0] = {
        role: 'system',
        content: currentSystemContext
          + '\n\nEarlier conversation history was omitted to fit this request. '
          + 'Do not guess entities referred to only in earlier turns; ask for the missing identifier if needed'
          + (this.mayAsk ? `, with ${ASK_USER.name}.` : '.'),
      };
      this.historyRemoved = true;
      await this.trace.write('CONTEXT RECOVERY', {
        action: 'omit-prior-history', contextTokens: error.contextTokens,
      });
      return false;
    }
    if (hasEvidence && hasTools && !this.finalOnlyUsed) {
      // Drop tool schemas, retaining the evidence instead of dispatching again.
      this.finalOnlyUsed = true;
      messages.push({
        role: 'user',
        content: 'The model context limit was reached. Answer concisely from the current tool results only. '
          + 'If the requested list or count is not fully supported, explicitly report a partial answer and what is missing. '
          + 'Do not infer absent facts or repeat tool calls.',
      });
      await this.trace.write('CONTEXT RECOVERY', {
        action: 'finish-from-current-evidence', contextTokens: error.contextTokens,
      });
      return true;
    }
    throw error;
  }

  /** The tools of a request, with the one that asks the user where the model may ask. */
  withAskTool(tools: OpenAiToolDefinition[]): OpenAiToolDefinition[] {
    return this.mayAsk && tools.length > 0 ? [...tools, ASK_USER_TOOL] : tools;
  }

  /** The question a response puts to the user, when its one tool call asks one and the model may ask. */
  question(toolCalls: readonly RecoveryToolCall[]): string | undefined {
    const [call] = toolCalls;
    if (!this.mayAsk || toolCalls.length !== 1 || call.function.name !== ASK_USER.name) return undefined;
    const parsed = parseAndValidateToolArguments(call.function.arguments, ASK_USER);
    const question = parsed.ok ? String(parsed.args.question).trim() : '';
    return QUESTION_MARK.test(question) ? question : undefined;
  }

  /** Why a call that names none of the MCP tools offered cannot run. */
  refusal(name: string): string {
    return this.mayAsk && name === ASK_USER.name
      ? `${name} takes one question to the user, with a question mark.`
      : `The model requested unavailable tool '${name}'.`;
  }
}
