import { AppDataSource } from '../../data-source';
import { AccessLog } from '../../entities/AccessLog';
import { AccessRecognitionDaily } from '../../entities/AccessRecognitionDaily';
import { ACTIVE_CAMERA_IDS } from '../../contracts';
import { toUtcDateStr } from '../../../../shared/utils/date';

const logRepo = () => AppDataSource.getRepository(AccessLog);
const dailyRepo = () => AppDataSource.getRepository(AccessRecognitionDaily);

/** Thống kê tần suất lượt vào/ra theo từng ngày trong khoảng thời gian chỉ định, mặc định 7 ngày gần nhất. */
export async function getFrequency(options?: { days?: number; dateFrom?: string; dateTo?: string }) {
  const days = options?.days ?? 7;
  let since: Date;
  let until: Date;
  if (options?.dateFrom) {
    since = new Date(options.dateFrom);
    since.setHours(0, 0, 0, 0);
    until = options?.dateTo ? new Date(options.dateTo) : new Date();
    until.setHours(23, 59, 59, 999);
  } else {
    since = new Date();
    since.setDate(since.getDate() - Math.max(1, Math.min(days, 31)));
    until = new Date();
  }
  const rows = await logRepo()
    .createQueryBuilder('log')
    .select(`DATE_TRUNC('day', log.accessTime)`, 'date')
    .addSelect('log.accessType', 'access_type')
    .addSelect('COUNT(*)', 'count')
    .where('log.accessTime >= :since', { since })
    .andWhere('log.accessTime <= :until', { until })
    .andWhere('log.cameraId IN (:...cameraIds)', { cameraIds: ACTIVE_CAMERA_IDS })
    .groupBy('date')
    .addGroupBy('log.accessType')
    .orderBy('date', 'ASC')
    .getRawMany();
  return rows.map((row) => ({
    date: row.date,
    access_type: row.access_type,
    count: Number(row.count),
  }));
}

/** Tổng hợp dữ liệu nhận diện (granted, spoof, no_match, độ tin cậy trung bình) theo từng camera cho một ngày và lưu vào bảng tổng hợp ngày. */
export async function rollupRecognition(dateStr: string): Promise<{
  date: string;
  cameras: Array<{
    camera_id: string;
    granted: number;
    spoof: number;
    no_match: number;
    other: number;
    avg_confidence: number | null;
  }>;
}> {
  const targetDate = dateStr.trim();
  const startOfDay = new Date(`${targetDate}T00:00:00.000Z`);
  const endOfDay = new Date(`${targetDate}T23:59:59.999Z`);

  const rawRows: Array<{
    camera_id: string;
    granted: string | number;
    spoof: string | number;
    no_match: string | number;
    other: string | number;
    avg_confidence: string | number | null;
  }> = await logRepo()
    .createQueryBuilder('log')
    .select('log.camera_id', 'camera_id')
    .addSelect(`SUM(CASE WHEN log.status IN ('granted', 'success') THEN 1 ELSE 0 END)`, 'granted')
    .addSelect(`SUM(CASE WHEN log.status = 'spoof' THEN 1 ELSE 0 END)`, 'spoof')
    .addSelect(`SUM(CASE WHEN log.status IN ('no_match', 'unknown') THEN 1 ELSE 0 END)`, 'no_match')
    .addSelect(`SUM(CASE WHEN log.status NOT IN ('granted', 'success', 'spoof', 'no_match', 'unknown') THEN 1 ELSE 0 END)`, 'other')
    .addSelect(`AVG(CASE WHEN log.confidence IS NOT NULL THEN log.confidence ELSE NULL END)`, 'avg_confidence')
    .where('log.access_time >= :startOfDay', { startOfDay })
    .andWhere('log.access_time <= :endOfDay', { endOfDay })
    .andWhere('log.camera_id IN (:...cameraIds)', { cameraIds: ACTIVE_CAMERA_IDS })
    .groupBy('log.camera_id')
    .getRawMany();

  const cameraResults: Array<{
    camera_id: string;
    granted: number;
    spoof: number;
    no_match: number;
    other: number;
    avg_confidence: number | null;
  }> = [];

  for (const row of rawRows) {
    const granted = Number(row.granted) || 0;
    const spoof = Number(row.spoof) || 0;
    const noMatch = Number(row.no_match) || 0;
    const other = Number(row.other) || 0;
    const avgConfidence = row.avg_confidence !== null && row.avg_confidence !== undefined ? Number(row.avg_confidence) : null;

    cameraResults.push({
      camera_id: row.camera_id,
      granted,
      spoof,
      no_match: noMatch,
      other,
      avg_confidence: avgConfidence,
    });

    await dailyRepo()
      .createQueryBuilder()
      .insert()
      .into(AccessRecognitionDaily)
      .values({
        statDate: targetDate,
        cameraId: row.camera_id,
        granted,
        spoof,
        noMatch,
        other,
        avgConfidence,
        updatedAt: new Date(),
      })
      .orUpdate(['granted', 'spoof', 'no_match', 'other', 'avg_confidence', 'updated_at'], ['stat_date', 'camera_id'])
      .execute();
  }

  return {
    date: targetDate,
    cameras: cameraResults,
  };
}

/** Thống kê số lượt vào, ra và tổng lượt hợp lệ theo từng giờ (0–23h) trong ngày được chọn. */
export async function getHourlyStats(dateStr?: string): Promise<Array<{ hour: number; entries: number; exits: number; total: number }>> {
  let targetDate = dateStr?.trim();
  if (!targetDate) {
    targetDate = toUtcDateStr();
  }

  const startOfDay = new Date(`${targetDate}T00:00:00.000Z`);
  const endOfDay = new Date(`${targetDate}T23:59:59.999Z`);

  const rows: Array<{ hour: number | string; access_type: string; count: number | string }> = await logRepo()
    .createQueryBuilder('log')
    .select(`EXTRACT(HOUR FROM log.access_time)`, 'hour')
    .addSelect('log.access_type', 'access_type')
    .addSelect('COUNT(*)', 'count')
    .where('log.access_time >= :startOfDay', { startOfDay })
    .andWhere('log.access_time <= :endOfDay', { endOfDay })
    .andWhere('log.camera_id IN (:...cameraIds)', { cameraIds: ACTIVE_CAMERA_IDS })
    .andWhere(`log.status IN ('granted', 'success')`)
    .groupBy('hour')
    .addGroupBy('log.access_type')
    .getRawMany();

  const buckets = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    entries: 0,
    exits: 0,
    total: 0,
  }));

  for (const r of rows) {
    const h = Number(r.hour);
    const count = Number(r.count) || 0;
    if (h >= 0 && h < 24) {
      if (r.access_type === 'entry') {
        buckets[h].entries += count;
      } else if (r.access_type === 'exit') {
        buckets[h].exits += count;
      }
      buckets[h].total += count;
    }
  }

  return buckets;
}

/** Lấy chuỗi thống kê độ chính xác nhận diện khuôn mặt theo từng ngày, kết hợp dữ liệu tổng hợp quá khứ và log trực tiếp hôm nay. */
export async function getRecognitionStats(days = 30): Promise<Array<{
  date: string;
  granted: number;
  spoof: number;
  no_match: number;
  other: number;
  avg_confidence: number | null;
  accuracy: number;
}>> {
  const clampedDays = Math.min(Math.max(Number(days) || 30, 1), 90);
  const now = new Date();
  const todayStr = toUtcDateStr(now);

  // Fetch rolled-up records for past days
  let pastEntities: AccessRecognitionDaily[] = [];
  try {
    pastEntities = await dailyRepo().find();
  } catch {
    pastEntities = [];
  }

  const rolledMap = new Map<string, { granted: number; spoof: number; no_match: number; other: number; confSum: number; confCount: number }>();
  for (const row of pastEntities) {
    const rawDate = row.statDate as unknown;
    const dStr = rawDate instanceof Date ? toUtcDateStr(rawDate) : String(rawDate || '').slice(0, 10);
    if (dStr >= todayStr) continue;

    const existing = rolledMap.get(dStr) || { granted: 0, spoof: 0, no_match: 0, other: 0, confSum: 0, confCount: 0 };
    existing.granted += Number(row.granted) || 0;
    existing.spoof += Number(row.spoof) || 0;
    existing.no_match += Number(row.noMatch) || 0;
    existing.other += Number(row.other) || 0;
    if (row.avgConfidence != null) {
      existing.confSum += Number(row.avgConfidence);
      existing.confCount += 1;
    }
    rolledMap.set(dStr, existing);
  }

  // Today live logs calculation
  const startOfToday = new Date(`${todayStr}T00:00:00.000Z`);
  const endOfToday = new Date(`${todayStr}T23:59:59.999Z`);

  let todayLive = {
    granted: 0,
    spoof: 0,
    no_match: 0,
    other: 0,
    avg_confidence: null as number | null,
  };

  try {
    const todayLogRaw = await logRepo()
      .createQueryBuilder('log')
      .select(`SUM(CASE WHEN log.status IN ('granted', 'success') THEN 1 ELSE 0 END)`, 'granted')
      .addSelect(`SUM(CASE WHEN log.status = 'spoof' THEN 1 ELSE 0 END)`, 'spoof')
      .addSelect(`SUM(CASE WHEN log.status IN ('no_match', 'unknown') THEN 1 ELSE 0 END)`, 'no_match')
      .addSelect(`SUM(CASE WHEN log.status NOT IN ('granted', 'success', 'spoof', 'no_match', 'unknown') THEN 1 ELSE 0 END)`, 'other')
      .addSelect(`AVG(CASE WHEN log.confidence IS NOT NULL THEN log.confidence ELSE NULL END)`, 'avg_confidence')
      .where('log.access_time >= :startOfToday', { startOfToday })
      .andWhere('log.access_time <= :endOfToday', { endOfToday })
      .andWhere('log.camera_id IN (:...cameraIds)', { cameraIds: ACTIVE_CAMERA_IDS })
      .getRawOne();

    if (todayLogRaw) {
      todayLive = {
        granted: Number(todayLogRaw.granted) || 0,
        spoof: Number(todayLogRaw.spoof) || 0,
        no_match: Number(todayLogRaw.no_match) || 0,
        other: Number(todayLogRaw.other) || 0,
        avg_confidence: todayLogRaw.avg_confidence != null ? Number(todayLogRaw.avg_confidence) : null,
      };
    }
  } catch {
    // Degrade gracefully if DB query fails
  }

  const results: Array<{
    date: string;
    granted: number;
    spoof: number;
    no_match: number;
    other: number;
    avg_confidence: number | null;
    accuracy: number;
  }> = [];

  for (let i = clampedDays - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dKey = toUtcDateStr(d);

    let itemData: {
      granted: number;
      spoof: number;
      no_match: number;
      other: number;
      avg_confidence: number | null;
    };

    if (dKey === todayStr) {
      itemData = todayLive;
    } else {
      const rolled = rolledMap.get(dKey);
      if (rolled) {
        itemData = {
          granted: rolled.granted,
          spoof: rolled.spoof,
          no_match: rolled.no_match,
          other: rolled.other,
          avg_confidence: rolled.confCount > 0 ? rolled.confSum / rolled.confCount : null,
        };
      } else {
        itemData = { granted: 0, spoof: 0, no_match: 0, other: 0, avg_confidence: null };
      }
    }

    const denom = itemData.granted + itemData.spoof + itemData.no_match;
    const accuracy = denom > 0 ? itemData.granted / denom : 0;

    results.push({
      date: dKey,
      ...itemData,
      accuracy,
    });
  }

  return results;
}
