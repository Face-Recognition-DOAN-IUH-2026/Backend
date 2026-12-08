import { randomUUID } from 'crypto';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
}

export interface PendingConfirmation {
  action: string;
  toolName: string;
  toolArgs: Record<string, any>;
  description: string;
}

export interface ChatSession {
  id: string;
  messages: ChatMessage[];
  patronId?: string;
  pendingConfirmation?: PendingConfirmation;
}

class SessionStore {
  private sessions = new Map<string, ChatSession>();

  /** Tạo mới trong SessionStore. */
  create(patronId?: string): ChatSession {
    const session: ChatSession = {
      id: randomUUID(),
      messages: [],
      patronId,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  /** Lấy thông tin trong SessionStore. */
  get(id: string): ChatSession | undefined {
    return this.sessions.get(id);
  }

  /** Lấy thông tin phiên chat theo ID nếu không bị giới hạn hoặc thuộc đúng mã độc giả sở hữu. */
  getOwned(id: string, patronId: string): ChatSession | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    if (session.patronId && session.patronId !== patronId) return undefined;
    return session;
  }

  /** Thêm một tin nhắn mới vào lịch sử hội thoại của phiên chat theo ID. */
  addMessage(id: string, message: ChatMessage): ChatSession | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;

    session.messages.push(message);
    return session;
  }

  /** Cập nhật hoặc xóa trạng thái chờ xác nhận thao tác nhạy cảm của phiên chat. */
  setConfirmation(id: string, confirmation: PendingConfirmation | undefined): ChatSession | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;

    session.pendingConfirmation = confirmation;
    return session;
  }

  /** Xóa trong SessionStore. */
  delete(id: string): boolean {
    return this.sessions.delete(id);
  }
}

export const sessionStore = new SessionStore();
export default sessionStore;