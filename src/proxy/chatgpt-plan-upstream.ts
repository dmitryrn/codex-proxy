import { resource, type ChatGPTPlan } from '../auth/chatgpt-plan.js';
import { ResponsesUpstream } from './responses-upstream.js';
import { normalizeCodexSystemRoles } from './codex-input-normalizer.js';
import { CodexApiError, type CodexResponsesRequest } from './codex-types.js';
import { parseSSEStream } from './codex-sse.js';

export class ChatGPTPlanUpstream {
  readonly tag = 'chatgpt-plan';
  constructor(private plan: ChatGPTPlan, private enabled = () => true) {}

  async createResponse(req: CodexResponsesRequest, signal: AbortSignal) {
    if (!this.enabled()) throw new CodexApiError(403, 'ChatGPT plan is unavailable.');
    if (req.previous_response_id) throw new CodexApiError(400, 'Send full input history for ChatGPT plan requests.');
    const upstream = new ResponsesUpstream(this.tag, await this.plan.access(), resource);
    return upstream.createResponse({ ...req, input: normalizeCodexSystemRoles(req.input),
      store: false, stream: true, metadata: undefined, safety_identifier: undefined, truncation: undefined }, signal);
  }

  async *parseStream(response: Response) { yield* parseSSEStream(response); }
}
