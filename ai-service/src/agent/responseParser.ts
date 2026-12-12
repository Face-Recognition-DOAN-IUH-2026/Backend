/** Chuyển đổi chuỗi JSON chứa lịch mở cửa thư viện (`schedule`) trong phản hồi của mô hình thành văn bản tiếng Việt dễ đọc. */
export function formatScheduleJson(text: string): string {
  if (!text) return text;

  const scheduleJsonMatch = text.match(/\{[\s\S]*?"schedule"\s*:\s*\[[\s\S]*?\][\s\S]*?\}/);
  if (scheduleJsonMatch) {
    try {
      const parsed = JSON.parse(scheduleJsonMatch[0]);
      if (Array.isArray(parsed.schedule)) {
        let formatted = '🕒 **Giờ mở cửa thư viện IUH:**\n';
        for (const item of parsed.schedule) {
          let days = (item.days || item.day || '').trim();
          days = days
            .replace(/Monday\s*-\s*Friday/i, 'Thứ Hai - Thứ Sáu')
            .replace(/Saturday\s*-\s*Sunday/i, 'Thứ Bảy - Chủ Nhật')
            .replace(/Monday/i, 'Thứ Hai')
            .replace(/Tuesday/i, 'Thứ Ba')
            .replace(/Wednesday/i, 'Thứ Tư')
            .replace(/Thursday/i, 'Thứ Năm')
            .replace(/Friday/i, 'Thứ Sáu')
            .replace(/Saturday/i, 'Thứ Bảy')
            .replace(/Sunday/i, 'Chủ Nhật');
          const hours = item.hours || item.time || '';
          formatted += `• **${days}**: ${hours}\n`;
        }
        if (parsed.note) {
          formatted += `\n📌 *Lưu ý: ${parsed.note}*`;
        }
        let replaced = text.replace(scheduleJsonMatch[0], formatted.trim());
        replaced = replaced.replace(/```(?:json)?\s*\n?\s*```/g, '').trim();
        return replaced;
      }
    } catch (error) {
      console.warn('[Agent] schedule JSON parse failed, returning raw text:', (error as Error).message);
    }
  }
  return text;
}

/** Trích xuất các khối JSON cân bằng dấu ngoặc nhọn từ phản hồi văn bản của mô hình, bỏ qua payload `:::book_card`. */
function extractBalancedJsonObjects(text: string): Array<{ raw: string; start: number; end: number }> {
  const results: Array<{ raw: string; start: number; end: number }> = [];
  let i = 0;

  while (i < text.length) {
    if (text[i] === '{') {
      const prefix = text.slice(Math.max(0, i - 20), i);
      const isBookCard = /:::book_card\s*$/.test(prefix);

      let depth = 0;
      let inString = false;
      let escaped = false;
      let j = i;

      while (j < text.length) {
        const ch = text[j];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
        } else {
          if (ch === '"') {
            inString = true;
          } else if (ch === '{') {
            depth++;
          } else if (ch === '}') {
            depth--;
            if (depth === 0) {
              if (!isBookCard) {
                results.push({ raw: text.slice(i, j + 1), start: i, end: j + 1 });
              }
              i = j;
              break;
            }
          }
        }
        j++;
      }
    }
    i++;
  }

  return results;
}

/** Chuẩn hóa toàn bộ khóa của đối tượng JSON về chữ thường và loại bỏ khoảng trắng thừa để phân tích lời gọi công cụ ổn định hơn. */
function normalizeJsonKeys(obj: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k.trim().toLowerCase()] = v;
  }
  return out;
}

/** Làm sạch phản hồi tự nhiên của mô hình bằng cách loại bỏ các khối JSON hoặc thẻ gọi công cụ bị rò rỉ ra văn bản trả về cho người dùng. */
export function sanitizeNaturalResponse(text: string): string {
  if (!text) return '';
  let cleaned = text;

  cleaned = cleaned.replace(/```(?:json)?\s*([\s\S]*?)```/gi, (full, inner: string) => {
    if (/\{\s*"\s*(?:tool|name)\s*"/i.test(inner) || /functions\.\w+/i.test(inner)) {
      return '';
    }
    return full;
  });

  const objects = extractBalancedJsonObjects(cleaned);
  for (let idx = objects.length - 1; idx >= 0; idx--) {
    const item = objects[idx];
    try {
      const parsed = JSON.parse(item.raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const norm = normalizeJsonKeys(parsed);
        if (typeof norm.tool === 'string' || (typeof norm.name === 'string' && norm.arguments !== undefined)) {
          cleaned = cleaned.slice(0, item.start) + cleaned.slice(item.end);
        }
      }
    } catch {
      // Ignore non-JSON braces
    }
  }

  cleaned = cleaned
    .replace(/functions\.\w+<\|tool_call_argument_begin\|>[\s\S]*?<\|tool_call_end\|>/g, '')
    .replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|\})/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return cleaned;
}

/** Phân tích phản hồi văn bản của mô hình để trích xuất danh sách lời gọi công cụ từ JSON chuẩn, định dạng NIM hoặc thẻ `<tool_call>`. */
export function parseToolCalls(assistantMessage: string): Array<{ name: string; args: Record<string, any> }> {
  const toolCalls: Array<{ name: string; args: Record<string, any> }> = [];

  for (const item of extractBalancedJsonObjects(assistantMessage)) {
    try {
      const parsed = JSON.parse(item.raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const norm = normalizeJsonKeys(parsed);
      const toolName =
        typeof norm.tool === 'string'
          ? norm.tool.trim()
          : (typeof norm.name === 'string' && norm.arguments !== undefined ? norm.name.trim() : '');
      if (toolName) {
        const args = norm.arguments && typeof norm.arguments === 'object' && !Array.isArray(norm.arguments)
          ? norm.arguments
          : {};
        toolCalls.push({ name: toolName, args });
      }
    } catch (error) {
      console.warn('[Agent] tool-call JSON parse failed:', (error as Error).message);
    }
  }

  if (toolCalls.length > 0) return toolCalls;

  let match: RegExpExecArray | null;
  const nimRegex = /functions\.(\w+)<\|tool_call_argument_begin\|>(\{[^<]*\})<\|tool_call_end\|>/g;
  while ((match = nimRegex.exec(assistantMessage)) !== null) {
    try {
      const args = JSON.parse(match[2]);
      toolCalls.push({ name: match[1], args });
    } catch (error) {
      console.warn('[Agent] NIM tool-call JSON parse failed:', (error as Error).message);
    }
  }

  if (toolCalls.length > 0) return toolCalls;

  const tagRegex = /<tool_call>\s*(\w+)\s*\{\s*([^}]+)\s*\}/g;
  while ((match = tagRegex.exec(assistantMessage)) !== null) {
    const toolName = match[1];
    const argsStr = match[2];
    const args: Record<string, any> = {};

    const argRegex = /"(\w+)":\s*(?:"([^"]*)"|(\d+)|(\w+))/g;
    let argMatch;
    while ((argMatch = argRegex.exec(argsStr)) !== null) {
      const key = argMatch[1];
      const strValue = argMatch[2];
      const numValue = argMatch[3];
      const boolValue = argMatch[4];
      args[key] = strValue ?? (numValue ? parseInt(numValue, 10) : (boolValue === 'true' ? true : boolValue === 'false' ? false : boolValue));
    }

    toolCalls.push({ name: toolName, args });
  }

  if (toolCalls.length > 0) return toolCalls;

  const bareJsonMatch = assistantMessage.match(/^\s*(\{[^}]+\})\s*$/);
  if (bareJsonMatch) {
    try {
      const parsed = JSON.parse(bareJsonMatch[1]);
      if (parsed.isbn_or_title || parsed.query || parsed.isbn || parsed.title) {
        if (parsed.isbn_or_title) {
          toolCalls.push({ name: 'lookup_book', args: { isbn_or_query: parsed.isbn_or_title } });
        } else if (parsed.query) {
          toolCalls.push({ name: 'search_books', args: { query: parsed.query } });
        }
      }
    } catch (error) {
      console.warn('[Agent] bare tool JSON parse failed:', (error as Error).message);
    }
  }

  return toolCalls;
}

/** Human-readable summary used when the model produced no usable final answer. */
export function summariseToolResults(toolResults: Array<{ name: string; result: any }>): string | null {
  const summary = toolResults
    .filter((t) => t.result?.success && t.result?.data)
    .map((t) => {
      const data = t.result.data;
      if (t.name === 'get_operations_summary' && typeof data === 'object') {
        const inside = data.patrons_inside ?? 0;
        const entries = data.today_entries ?? 0;
        const exits = data.today_exits ?? 0;
        const overdue = data.total_overdue_borrows ?? 0;
        return `Hiện có ${inside} bạn đọc đang ở trong thư viện (hôm nay có ${entries} lượt vào, ${exits} lượt ra và ${overdue} phiếu mượn quá hạn).`;
      }
      if (Array.isArray(data)) {
        return data.length === 0
          ? `Không tìm thấy kết quả phù hợp.`
          : `Tìm thấy ${data.length} kết quả phù hợp.`;
      }
      return `Đã tra cứu thông tin thành công.`;
    })
    .join('\n');

  return summary || 'Đã tra cứu xong thông tin.';
}

/** Parse the `:::book_card {…}` block a tool answer may embed, if present. */
export function parseBookCard(finalResponse: string): Record<string, any> | null {
  if (!finalResponse.includes(':::book_card')) return null;
  const match = finalResponse.match(/:::book_card\s*(\{.*?\})/s);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch (error) {
    console.warn('[Agent] book_card JSON parse failed:', (error as Error).message);
    return null;
  }
}
