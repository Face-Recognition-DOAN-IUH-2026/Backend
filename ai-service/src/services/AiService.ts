import { z } from 'zod';
import { AppDataSource } from '../data-source';
import { AiInsight } from '../entities/AiInsight';
import { AiRun } from '../entities/AiRun';
import { PatronBookEvent, type RecommendationEventType, type RecommendationSlotType } from '../entities/PatronBookEvent';
import { config } from '../config';
import { HttpError } from '../../../shared/error-handler';
import { OpenRouterClient } from '../clients/OpenRouterClient';
import { retrieve } from '../rag/retriever';
import { DataCollector } from './DataCollector';
import { AiInsightDto, BookRecommendationResponse, CommandCenterSummary, InsightExplanation, LibraryOperationsSnapshot } from './types';
import { buildForYouFeed, type CoBorrowStat, type TrendingBookStat } from './recommendations/RecommendationEngine';
import { getServiceToken } from '../../../shared/auth';

const insightRepo = () => AppDataSource.getRepository(AiInsight);
const runRepo = () => AppDataSource.getRepository(AiRun);
const eventRepo = () => AppDataSource.getRepository(PatronBookEvent);

const chatSchema = z.object({ question: z.string().min(1).max(1000) });

const recommendationEventSchema = z.object({
  student_code: z.string().min(1).max(50),
  patron_id: z.string().max(100).optional(),
  book_id: z.string().min(1).max(100),
  isbn: z.string().max(30).optional(),
  event_type: z.enum(['impression', 'view', 'dwell', 'click', 'waitlist', 'like', 'dismiss', 'borrow']),
  dwell_ms: z.number().int().min(0).max(3600000).optional(),
  source: z.enum(['web', 'mobile']).optional(),
  slot_type: z.enum(['personalized', 'cohort', 'trending', 'explore']).optional(),
});

export interface RecommendBooksOptions {
  limit?: number;
  offset?: number;
  excludeIds?: string[];
}

/** Chuyển đổi entity `AiInsight` từ cơ sở dữ liệu sang DTO trả về cho API. */
function dto(entity: AiInsight): AiInsightDto {
  return {
    id: entity.id,
    category: entity.category as any,
    severity: entity.severity as any,
    title: entity.title,
    summary: entity.summary,
    evidence: entity.evidence || [],
    recommended_actions: entity.recommendedActions || [],
    reason: entity.reason || '',
    confidence: entity.confidence ?? 0.85,
    alternatives: entity.alternatives || [],
    status: entity.status as any,
    generated_at: entity.generatedAt.toISOString(),
  };
}

/** Rút gọn ảnh chụp vận hành thư viện để chỉ giữ các chỉ số tổng hợp chính. */
function compactSnapshot(snapshot: LibraryOperationsSnapshot) {
  return {
    active_patrons: snapshot.active_patrons,
    today_entries: snapshot.today_entries,
    today_exits: snapshot.today_exits,
    active_borrows: snapshot.active_borrows,
    overdue_borrows: snapshot.overdue_borrows,
    scheduled_staff_today: snapshot.scheduled_staff_today,
  };
}

export class AiService {
  private collector = new DataCollector();
  private openRouter = new OpenRouterClient();

  /** Lấy tóm tắt trung tâm điều hành AI từ cache nếu còn hạn, hoặc chạy phân tích mới và fallback về cache cũ khi gặp lỗi. */
  async getSummary(token: string, force = false): Promise<CommandCenterSummary> {
    if (!force) {
      const cached = await this.getCachedSummary();
      if (cached) return cached;
    }
    try {
      return await this.generateSummary(token);
    } catch (error) {
      const cached = await this.getCachedSummary(true);
      if (cached) return cached;
      throw error;
    }
  }

  /** Liệt kê tối đa 100 insight AI mới nhất theo bộ lọc trạng thái, danh mục và mức độ nghiêm trọng. */
  async listInsights(filters: { status?: string; category?: string; severity?: string }) {
    const where: any = {};
    if (filters.status) where.status = filters.status;
    if (filters.category) where.category = filters.category;
    if (filters.severity) where.severity = filters.severity;
    const items = await insightRepo().find({
      where,
      order: { generatedAt: 'DESC' },
      take: 100,
    });
    return { items: items.map(dto), total: items.length };
  }

  /** Đánh dấu một insight AI là đã bỏ qua (`dismissed`) và trả về DTO đã cập nhật. */
  async dismissInsight(id: string) {
    const insight = await insightRepo().findOneBy({ id });
    if (!insight) throw new HttpError(404, 'Insight not found');
    insight.status = 'dismissed';
    return dto(await insightRepo().save(insight));
  }

  /** Ghi nhận một hoặc nhiều tín hiệu hành vi để cập nhật hồ sơ sở thích For-You. */
  async recordRecommendationEvents(body: unknown): Promise<{ recorded: number }> {
    const rawItems = Array.isArray((body as any)?.events) ? (body as any).events : [body];
    const valid = rawItems
      .slice(0, 50)
      .map((item: unknown) => recommendationEventSchema.safeParse(item))
      .filter((r: any): r is { success: true; data: z.infer<typeof recommendationEventSchema> } => r.success)
      .map((r: any) => r.data);

    if (valid.length === 0) {
      throw new HttpError(400, 'No valid recommendation events provided');
    }

    const entities = valid.map((e: z.infer<typeof recommendationEventSchema>) =>
      eventRepo().create({
        studentCode: e.student_code,
        patronId: e.patron_id || null,
        bookId: e.book_id,
        isbn: e.isbn || null,
        eventType: e.event_type as RecommendationEventType,
        dwellMs: e.dwell_ms ?? null,
        source: e.source || 'web',
        slotType: (e.slot_type || null) as RecommendationSlotType | null,
      }),
    );

    await eventRepo().save(entities);
    return { recorded: entities.length };
  }

  /** Gợi ý sách theo mô hình For-You đa tín hiệu (sở thích có time-decay, co-borrow, trending, explore). */
  async recommendBooks(
    token: string,
    studentCode: string,
    options: RecommendBooksOptions = {},
  ): Promise<BookRecommendationResponse> {
    const [historyRes, booksRes, events] = await Promise.all([
      this.fetchInternal(`${config.borrowServiceUrl}/borrow/internal/patrons/${studentCode}/history`),
      this.fetchWithAuth(`${config.borrowServiceUrl}/borrow/books?skip=0&limit=200`, token),
      this.safeLoadPatronEvents(studentCode),
    ]);

    const patronHistory = Array.isArray(historyRes) ? historyRes : [];
    const availableBooks = Array.isArray(booksRes?.items)
      ? booksRes.items
      : (Array.isArray(booksRes) ? booksRes : []);

    const patronName = patronHistory.length > 0
      ? (patronHistory[0] as any)?.patron_name || (patronHistory[0] as any)?.patron?.name || studentCode
      : studentCode;

    const seedIds = Array.from(
      new Set([
        ...patronHistory.map((r: any) => r.book_id || r.book?.id).filter(Boolean),
        ...events
          .filter((e) => e.eventType === 'like' || e.eventType === 'waitlist' || e.eventType === 'borrow')
          .map((e) => e.bookId),
      ]),
    ).slice(0, 15);

    const trendingUrl = seedIds.length > 0
      ? `${config.borrowServiceUrl}/borrow/internal/books/trending-stats?days=30&limit=80&seedBookIds=${encodeURIComponent(seedIds.join(','))}`
      : `${config.borrowServiceUrl}/borrow/internal/books/trending-stats?days=30&limit=80`;
    const trendingRes = await this.fetchInternal(trendingUrl);
    const trending: TrendingBookStat[] = Array.isArray(trendingRes?.trending) ? trendingRes.trending : [];
    const coBorrowed: CoBorrowStat[] = Array.isArray(trendingRes?.co_borrowed) ? trendingRes.co_borrowed : [];

    const feed = buildForYouFeed({
      catalog: availableBooks,
      history: patronHistory,
      events,
      trending,
      coBorrowed,
      limit: options.limit ?? 12,
      offset: options.offset ?? 0,
      excludeIds: options.excludeIds,
    });

    return {
      patron_id: studentCode,
      patron_name: patronName,
      recommendations: feed.recommendations,
      generated_at: new Date().toISOString(),
      model: 'for-you-hybrid-v1',
      total_candidates: feed.totalCandidates,
      has_more: feed.hasMore,
    };
  }

  private async safeLoadPatronEvents(studentCode: string): Promise<PatronBookEvent[]> {
    try {
      return await eventRepo().find({
        where: { studentCode },
        order: { createdAt: 'DESC' },
        take: 300,
      });
    } catch {
      return [];
    }
  }

  /** Gửi yêu cầu GET kèm JWT của người dùng tới dịch vụ nội bộ, trả về mảng rỗng nếu lỗi hoặc quá thời gian. */
  private async fetchWithAuth(url: string, token: string): Promise<any> {
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return [];
      return await res.json();
    } catch {
      return [];
    }
  }

  /** Gửi yêu cầu GET nội bộ kèm service token của `ai-service`, trả về mảng rỗng nếu thất bại. */
  private async fetchInternal(url: string): Promise<any> {
    try {
      const res = await fetch(url, {
        headers: { 'Authorization': `Bearer ${getServiceToken('ai-service', config.jwtSecret)}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) return [];
      return await res.json();
    } catch {
      return [];
    }
  }

  /** Trả về giải thích chi tiết và chuỗi suy luận (`reasoning_trace`) cho một insight theo ID. */
  async explainInsight(id: string): Promise<InsightExplanation> {
    const insight = await insightRepo().findOneBy({ id });
    if (!insight) throw new HttpError(404, 'Insight not found');

    const run = insight.runId ? await runRepo().findOneBy({ id: insight.runId }) : null;
    const reasoningTrace = run?.reasoningTrace || buildReasoningTrace(insight);

    return {
      id: insight.id,
      title: insight.title,
      category: insight.category as any,
      severity: insight.severity as any,
      summary: insight.summary,
      evidence: insight.evidence || [],
      reason: insight.reason || '',
      confidence: insight.confidence ?? 0.85,
      alternatives: insight.alternatives || [],
      recommended_actions: insight.recommendedActions || [],
      reasoning_trace: reasoningTrace,
      generated_at: insight.generatedAt.toISOString(),
    };
  }

  /** Trả lời câu hỏi quản trị của người dùng dựa trên ảnh chụp vận hành hiện tại, insight đang mở và tài liệu RAG. */
  async chat(token: string, body: unknown) {
    const { question } = chatSchema.parse(body);
    const [snapshot, kbDocs] = await Promise.all([
      this.collector.collect(token),
      retrieve(question, 5, 'admin').catch(() => []),
    ]);
    const insights = (await insightRepo().find({ where: { status: 'open' }, order: { generatedAt: 'DESC' }, take: 10 })).map(dto);
    const answer = await this.openRouter.chat(question, snapshot, insights, kbDocs);
    return { ...answer, generated_at: new Date().toISOString() };
  }

  /** Lấy kết quả tóm tắt từ lần chạy AI thành công gần nhất trong CSDL nếu chưa quá thời hạn cấu hình. */
  private async getCachedSummary(ignoreAge = false): Promise<CommandCenterSummary | null> {
    const latestRun = await runRepo().findOne({ where: { status: 'success' }, order: { createdAt: 'DESC' } });
    if (!latestRun) return null;
    if (!ignoreAge) {
      const ageMs = Date.now() - latestRun.createdAt.getTime();
      if (ageMs > config.ai.refreshMinutes * 60_000) return null;
    }
    const insights = await insightRepo().find({
      where: { runId: latestRun.id, status: 'open' },
      order: { generatedAt: 'DESC' },
    });
    const snapshot = latestRun.snapshot as any;
    return {
      generated_at: latestRun.createdAt.toISOString(),
      model: latestRun.model,
      headline: insights[0]?.title || 'AI Command Center sẵn sàng',
      operational_score: Number(snapshot.operational_score || 80),
      insights: insights.map(dto),
      snapshot: compactSnapshot(snapshot as LibraryOperationsSnapshot),
    };
  }

  /** Thu thập dữ liệu vận hành, gọi mô hình AI phân tích, rồi lưu phiên chạy và các insight mới vào CSDL. */
  private async generateSummary(token: string): Promise<CommandCenterSummary> {
    const snapshot = await this.collector.collect(token);
    const run = runRepo().create({
      model: config.ai.mockMode ? 'mock' : config.openRouter.model,
      status: 'running',
      snapshot: snapshot as unknown as Record<string, unknown>,
    } as Partial<AiRun>);
    const savedRun = await runRepo().save(run);
    try {
      const { result, usage, latencyMs } = await this.openRouter.analyze(snapshot);
      savedRun.status = 'success';
      savedRun.latencyMs = latencyMs;
      savedRun.promptTokens = usage?.prompt_tokens ?? null;
      savedRun.completionTokens = usage?.completion_tokens ?? null;
      savedRun.snapshot = { ...snapshot, operational_score: result.operational_score };
      await runRepo().save(savedRun);

      const entities = result.insights.slice(0, 8).map((item) => insightRepo().create({
        category: item.category,
        severity: item.severity,
        title: item.title,
        summary: item.summary,
        evidence: item.evidence || [],
        recommendedActions: item.recommended_actions || [],
        reason: item.reason || '',
        confidence: item.confidence ?? 0.85,
        alternatives: item.alternatives || [],
        status: 'open',
        runId: savedRun.id,
      }));
      const savedInsights = await insightRepo().save(entities);
      return {
        generated_at: savedRun.createdAt.toISOString(),
        model: savedRun.model,
        headline: result.headline,
        operational_score: result.operational_score,
        insights: savedInsights.map(dto),
        snapshot: compactSnapshot(snapshot),
      };
    } catch (error: any) {
      savedRun.status = 'error';
      savedRun.errorMessage = error?.message || 'AI analysis failed';
      await runRepo().save(savedRun);
      throw error;
    }
  }
}

export const aiService = new AiService();

/** Tạo chuỗi văn bản trình bày từng bước suy luận của insight khi bản ghi `AiRun` không lưu sẵn trace. */
function buildReasoningTrace(insight: AiInsight): string {
  const lines: string[] = [];
  lines.push(`=== Reasoning Trace for: ${insight.title} ===`);
  lines.push(`Category: ${insight.category}`);
  lines.push(`Severity: ${insight.severity}`);
  lines.push(`Confidence: ${(insight.confidence * 100).toFixed(0)}%`);
  lines.push('');
  lines.push('1. Data Sources Analyzed:');
  for (const ev of insight.evidence || []) {
    lines.push(`   - ${ev.label}: ${ev.value}`);
  }
  lines.push('');
  lines.push('2. Assessment:');
  lines.push(`   ${insight.reason || insight.summary}`);
  lines.push('');
  lines.push('3. Alternatives Considered:');
  for (const alt of insight.alternatives || []) {
    lines.push(`   - ${alt}`);
  }
  lines.push('');
  lines.push('4. Recommended Actions:');
  for (const action of insight.recommendedActions || []) {
    lines.push(`   - ${action}`);
  }
  return lines.join('\n');
}
