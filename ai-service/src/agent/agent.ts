import { nvidiaClient } from '../clients/nvidia';
import type { NativeToolCall } from '../clients/nvidia';
import { ToolDef, getToolDefsForRole, toOpenAITools, bindToolArgs } from '../tools/registry';
import { retrieve } from '../rag/retriever';
import { evaluateEvidence, validateCitations } from '../rag/evidenceGate';
import { MemoryService } from '../services/MemoryService';
import { TTSClient } from '../clients/TTSClient';
import { buildSystemPrompt, UserContext } from './promptBuilder';
import {
  formatScheduleJson,
  sanitizeNaturalResponse,
  parseToolCalls,
  summariseToolResults,
  parseBookCard,
} from './responseParser';

export { buildSystemPrompt, formatScheduleJson, sanitizeNaturalResponse, parseToolCalls };
export type { UserContext };

type ChatRole = 'system' | 'user' | 'assistant';

export interface AgentState {
  messages: Array<{ role: ChatRole; content: string }>;
  toolCalls: Array<{ name: string; args: Record<string, any> }>;
  toolResults: Array<{ name: string; result: any }>;
  requiresConfirmation: boolean;
  confirmationAction: string | null;
  sessionId: string;
}

/** Xử lý tin nhắn chat thông thường: truy xuất ngữ cảnh RAG, kiểm tra ngưỡng bằng chứng, chạy vòng lặp gọi công cụ tối đa 3 bước và trả về câu trả lời đã kiểm chứng trích dẫn. */
export async function processMessage(
  message: string,
  sessionId: string,
  role: string,
  sessionHistory?: Array<{ role: string; content: string }>,
  userContext?: UserContext,
  toolDefs?: ToolDef[],
): Promise<{
  response: string;
  requiresConfirmation?: boolean;
  pendingTool?: { name: string; args: Record<string, any>; description: string };
  toolResults?: any[];
  sessionId: string;
}> {
  const availableTools = toolDefs && toolDefs.length > 0
    ? toolDefs
    : getToolDefsForRole(role);

  const contextDocs = await retrieve(message, 5, role);
  const evidenceCheck = evaluateEvidence(message, contextDocs);
  if (!evidenceCheck.passed && evidenceCheck.abstainMessage) {
    return {
      response: evidenceCheck.abstainMessage,
      sessionId,
    };
  }

  const systemPrompt = buildSystemPrompt(contextDocs, userContext, availableTools);

  const messages: Array<{ role: ChatRole; content: string }> = [
    { role: 'system', content: systemPrompt },
  ];

  if (sessionHistory && sessionHistory.length > 0) {
    for (const msg of sessionHistory.slice(-10)) {
      if (msg.role === 'user' || msg.role === 'assistant') {
        messages.push({ role: msg.role as ChatRole, content: msg.content });
      }
    }
  }

  messages.push({ role: 'user', content: message });

  let maxIterations = 3;
  let toolResults: Array<{ name: string; result: any }> = [];

  while (maxIterations > 0) {
    maxIterations--;

    let response = '';
    let nativeToolCalls: NativeToolCall[] = [];
    let usedNativeStream = false;

    if (typeof (nvidiaClient as any).streamChatCompletion === 'function' && availableTools.length > 0) {
      const stream = nvidiaClient.streamChatCompletion(messages, {
        temperature: contextDocs.length > 0 ? 0.3 : 0.7,
        maxTokens: 1024,
        tools: toOpenAITools(availableTools),
      });
      if (stream && typeof (stream as any)[Symbol.asyncIterator] === 'function') {
        usedNativeStream = true;
        for await (const event of stream) {
          if (event.type === 'done') {
            response = event.content || '';
            nativeToolCalls = event.toolCalls || [];
          }
        }
      }
    }

    if (!usedNativeStream) {
      response = await nvidiaClient.createChatCompletion(messages, {
        temperature: contextDocs.length > 0 ? 0.3 : 0.7,
        maxTokens: 1024,
      });
    }

    if (response.trim()) {
      messages.push({ role: 'assistant', content: response });
    }

    const toolCalls: Array<{ name: string; args: Record<string, any>; native: boolean }> =
      nativeToolCalls.length > 0
        ? nativeToolCalls.map(tc => ({ name: tc.name, args: tc.args, native: true }))
        : parseToolCalls(response || '').map(tc => ({ name: tc.name, args: tc.args, native: false }));

    if (toolCalls.length === 0) {
      let finalResponse = sanitizeNaturalResponse(response || '');
      if (!finalResponse && toolResults.length > 0) {
        finalResponse = summariseToolResults(toolResults) || 'Đã truy vấn xong thông tin cho bạn.';
      }
      if (!finalResponse) {
        finalResponse = 'Xin lỗi, tôi chưa thể diễn giải thông tin này lúc này. Vui lòng thử hỏi lại rõ hơn.';
      }
      finalResponse = formatScheduleJson(finalResponse);
      finalResponse = validateCitations(finalResponse, contextDocs).text;
      return {
        response: finalResponse,
        toolResults: toolResults.length > 0 ? toolResults : undefined,
        sessionId,
      };
    }

    const callsToProcess = toolCalls.slice(0, 1);

    for (const call of callsToProcess) {
      const tool = availableTools.find(t => t.name === call.name);

      if (!tool) {
        toolResults.push({
          name: call.name,
          result: { error: `Unknown tool: ${call.name}. Access denied for role: ${role}` },
        });
        messages.push({
          role: 'user',
          content: `[He thong] Tool "${call.name}" không tồn tại hoac ban khong co quyen su dung. Chi su dung cac tool: ${availableTools.map(t => t.name).join(', ')}`,
        });
        continue;
      }

      try {
        const fn = tool.func as (...args: any[]) => any;

        let result: any;
        if (tool.injectUserId && userContext) {
          result = await fn(userContext.userId);
        } else if (call.native) {
          result = await fn(...bindToolArgs(tool, call.args));
        } else {
          const argValues = Object.values(call.args);
          result = await fn(...argValues);
        }

        toolResults.push({ name: call.name, result });

        const resultStr = JSON.stringify(result, null, 2);
        let resultForPrompt = resultStr;
        if (call.name === 'get_library_hours') {
          resultForPrompt = `Thứ Hai - Thứ Sáu: 06:30 - 21:00\nThứ Bảy - Chủ Nhật: 08:00 - 19:30\n(Lưu ý: Giờ mở cửa có thể thay đổi vào ngày lễ và kỳ nghỉ đặc biệt)`;
          if (contextDocs.length > 0) {
            resultForPrompt += `\n(Luu y bo sung: Kiem tra Knowledge Base Context de cap nhat neu co lich mo cua dac biet hoac quy dinh moi nhat.)`;
          }
        }
        messages.push({
          role: 'user',
          content: `[He thong] Ket qua tu tool "${call.name}":\n${resultForPrompt}\n\nDua tren ket qua tren, tra loi nguoi dung bang tieng Viet tu nhien (TUYET DOI KHONG tra ve raw JSON hay ma nguon). Neu da co du thong tin, tong hop va tra loi. Neu can them thong tin, goi tool tiep theo.`,
        });
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : 'Unknown error';
        toolResults.push({ name: call.name, result: { error: errorMsg } });
        messages.push({
          role: 'user',
          content: `[He thong] Loi khi goi tool "${call.name}": ${errorMsg}`,
        });
      }
    }
  }

  return {
    response: 'Da dat den gioi han so buoc xu ly. Vui long thu lai voi cau hoi ngan hon.',
    toolResults,
    sessionId,
  };
}

export interface CompanionMessageInput {
  message?: string;
  sessionId: string;
  role: string;
  patronId: string;
  sessionHistory?: Array<{ role: string; content: string }>;
}

export interface CompanionChunk {
  type: 'text_delta' | 'text' | 'audio' | 'viseme' | 'tool_result' | 'book_card' | 'companion_done';
  data: any;
}

interface CompanionToolCall {
  name: string;
  args: Record<string, any>;
  /** true = native function call (bind by schema); false = regex-detected tool JSON */
  native: boolean;
}

/** Xử lý tin nhắn ở chế độ Companion dạng stream: phát từng phần văn bản, thực thi công cụ, tổng hợp giọng nói kèm viseme và lưu ký ức dài hạn cho độc giả. */
export async function* processCompanionMessage(
  input: CompanionMessageInput,
): AsyncGenerator<CompanionChunk> {
  const memoryService = new MemoryService();
  const ttsClient = new TTSClient();

  const message = input.message || '';

  let memories: Record<string, string> = {};
  try {
    memories = await memoryService.getMemoriesForPatron(input.patronId);
  } catch (e) {
    console.warn('[Companion] getMemoriesForPatron failed, using empty:', (e as Error).message);
    memories = {};
  }
  const memoryContext = Object.entries(memories)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');

  const contextDocs = await retrieve(message, 5, input.role);
  const availableTools = getToolDefsForRole(input.role);

  const evidenceCheck = evaluateEvidence(message, contextDocs);
  if (!evidenceCheck.passed && evidenceCheck.abstainMessage) {
    const abstainText = evidenceCheck.abstainMessage;
    const ttsResult = await ttsClient.synthesizeSpeech(abstainText);
    yield { type: 'text', data: { content: abstainText, final: true } };
    yield { type: 'audio', data: { audioBase64: ttsResult.audioBase64, durationMs: ttsResult.durationMs } };
    yield { type: 'viseme', data: { visemes: ttsResult.visemes } };
    yield { type: 'companion_done', data: { sessionId: input.sessionId } };
    return;
  }

  let systemPrompt = buildSystemPrompt(contextDocs, {
    userId: input.patronId,
    email: '',
    role: input.role,
  }, availableTools);

  if (memoryContext) {
    systemPrompt += `\n\nLong-term Memory:\n${memoryContext}`;
  }

  const messages: Array<{ role: ChatRole; content: string }> = [
    { role: 'system', content: systemPrompt },
  ];

  if (input.sessionHistory && input.sessionHistory.length > 0) {
    for (const msg of input.sessionHistory.slice(-10)) {
      if (msg.role === 'user' || msg.role === 'assistant') {
        messages.push({ role: msg.role as ChatRole, content: msg.content });
      }
    }
  }

  messages.push({ role: 'user', content: message });

  let maxIterations = 3;
  let toolResults: Array<{ name: string; result: any }> = [];

  while (maxIterations > 0) {
    maxIterations--;

    // ---- Native function calling with graceful degradation ------------------
    // The client yields tokens as they arrive. A tool-call answer produces no visible
    // text (native `tool_calls` live in a separate field, and the degraded path buffers
    // server-side), so tool-call JSON can never reach the UI as a `text_delta`.
    let fullText = '';
    let nativeToolCalls: NativeToolCall[] = [];
    let streamedSoFar = '';
    let suppressDeltas = false;

    for await (const event of nvidiaClient.streamChatCompletion(messages, {
      temperature: contextDocs.length > 0 ? 0.3 : 0.7,
      maxTokens: 2048,
      tools: toOpenAITools(availableTools),
    })) {
      if (event.type === 'text_delta') {
        streamedSoFar += event.content;
        if (suppressDeltas) continue;
        if (/\{\s*"\s*tool\s*"/i.test(streamedSoFar) || streamedSoFar.includes('functions.') || streamedSoFar.includes('<tool_call>')) {
          suppressDeltas = true;
          continue;
        }
        yield { type: 'text_delta', data: { content: event.content } };
      } else {
        fullText = event.content;
        nativeToolCalls = event.toolCalls;
      }
    }

    if (fullText.trim()) messages.push({ role: 'assistant', content: fullText });

    // Native calls bind arguments by declared schema order; regex-detected calls keep
    // the legacy `Object.values()` contract.
    const toolCalls: CompanionToolCall[] =
      nativeToolCalls.length > 0
        ? nativeToolCalls.map(tc => ({ name: tc.name, args: tc.args, native: true }))
        : parseToolCalls(fullText || '').map(tc => ({ name: tc.name, args: tc.args, native: false }));

    // A native tool call may legitimately arrive with EMPTY content — so the branch on
    // tool calls only, never on whether text was produced.
    if (toolCalls.length === 0) {
      const sanitized = sanitizeNaturalResponse(fullText || '');
      const formatted = formatScheduleJson(
        sanitized ||
          summariseToolResults(toolResults) ||
          'Xin lỗi, tôi chưa thể diễn giải thông tin này lúc này. Vui lòng thử lại.',
      );
      const finalResponse = validateCitations(formatted, contextDocs).text;

      const ttsResult = await ttsClient.synthesizeSpeech(finalResponse);

      // `final: true` marks this chunk as the authoritative full answer so clients can
      // replace whatever they streamed token-by-token instead of appending to it.
      yield { type: 'text', data: { content: finalResponse, final: true } };
      yield { type: 'audio', data: { audioBase64: ttsResult.audioBase64, durationMs: ttsResult.durationMs } };
      yield { type: 'viseme', data: { visemes: ttsResult.visemes } };

      const bookCard = parseBookCard(finalResponse);
      if (bookCard) {
        yield { type: 'book_card', data: bookCard };
      }

      memoryService.consolidateNewMemories(input.patronId, [
        { role: 'user', content: message },
        { role: 'assistant', content: finalResponse },
      ]).catch(() => {});

      yield { type: 'companion_done', data: { sessionId: input.sessionId } };
      return;
    }

    const callsToProcess = toolCalls.slice(0, 1);

    for (const call of callsToProcess) {
      const tool = availableTools.find(t => t.name === call.name);

      if (!tool) {
        toolResults.push({
          name: call.name,
          result: { error: `Unknown tool: ${call.name}. Access denied for role: ${input.role}` },
        });
        messages.push({
          role: 'user',
          content: `[He thong] Tool "${call.name}" không tồn tại hoac ban khong co quyen su dung. Chi su dung cac tool: ${availableTools.map(t => t.name).join(', ')}`,
        });
        continue;
      }

      try {
        const fn = tool.func as (...args: any[]) => any;

        let result: any;
        if (tool.injectUserId) {
          // Server-side identity always wins — never trust a model-supplied id.
          result = await fn(input.patronId);
        } else if (call.native) {
          // Native function call: bind by declared schema order and validate required args.
          result = await fn(...bindToolArgs(tool, call.args));
        } else {
          // Legacy regex-detected tool JSON.
          result = await fn(...Object.values(call.args));
        }

        toolResults.push({ name: call.name, result });

        yield { type: 'tool_result', data: { name: call.name, result } };

        const resultStr = JSON.stringify(result, null, 2);
        let resultForPrompt = resultStr;
        if (call.name === 'get_library_hours') {
          resultForPrompt = `Thứ Hai - Thứ Sáu: 06:30 - 21:00\nThứ Bảy - Chủ Nhật: 08:00 - 19:30\n(Lưu ý: Giờ mở cửa có thể thay đổi vào ngày lễ và kỳ nghỉ đặc biệt)`;
          if (contextDocs.length > 0) {
            resultForPrompt += `\n(Luu y bo sung: Kiem tra Knowledge Base Context de cap nhat neu co lich mo cua dac biet hoac quy dinh moi nhat.)`;
          }
        }
        messages.push({
          role: 'user',
          content: `[He thong] Ket qua tu tool "${call.name}":\n${resultForPrompt}\n\nDua tren ket qua tren, tra loi nguoi dung bang tieng Viet tu nhien (TUYET DOI KHONG tra ve raw JSON hay ma nguon). Neu da co du thong tin, tong hop va tra loi. Neu can them thong tin, goi tool tiep theo.`,
        });
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : 'Unknown error';
        const errorResult = { error: errorMsg };
        toolResults.push({ name: call.name, result: errorResult });
        // Surface a structured error to the client instead of failing the whole turn.
        yield { type: 'tool_result', data: { name: call.name, result: errorResult } };
        messages.push({
          role: 'user',
          content: `[He thong] Loi khi goi tool "${call.name}": ${errorMsg}`,
        });
      }
    }
  }

  yield { type: 'text', data: { content: 'Da dat den gioi han so buoc xu ly. Vui long thu lai voi cau hoi ngan hon.', final: true } };
  yield { type: 'companion_done', data: { sessionId: input.sessionId } };
}

export default { processMessage, processCompanionMessage };
