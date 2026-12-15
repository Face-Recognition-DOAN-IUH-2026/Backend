import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateAchievementSystemTables1771300000000 implements MigrationInterface {
  name = 'CreateAchievementSystemTables1771300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS achievement_definitions (
        code varchar(64) PRIMARY KEY,
        group_name varchar(32) NOT NULL,
        name varchar(120) NOT NULL,
        description text NOT NULL,
        tiers jsonb NOT NULL DEFAULT '[]'::jsonb,
        is_seasonal boolean NOT NULL DEFAULT false,
        season_config jsonb,
        definition_version int NOT NULL DEFAULT 1,
        is_active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS user_achievements (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id uuid NOT NULL,
        achievement_code varchar(64) NOT NULL REFERENCES achievement_definitions(code) ON DELETE CASCADE,
        current_tier varchar(16),
        current_value int NOT NULL DEFAULT 0,
        target_value int NOT NULL DEFAULT 0,
        status varchar(20) NOT NULL DEFAULT 'LOCKED',
        streak_count int NOT NULL DEFAULT 0,
        best_streak int NOT NULL DEFAULT 0,
        grace_used_at timestamptz,
        last_qualified_at timestamptz,
        unlocked_at timestamptz,
        risk_since timestamptz,
        recovered_at timestamptz,
        is_showcased boolean NOT NULL DEFAULT false,
        showcase_order smallint,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        version int NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (user_id, achievement_code)
      );
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_user_achievements_user ON user_achievements(user_id);`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS achievement_events (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        event_id varchar(128) NOT NULL UNIQUE,
        user_id uuid NOT NULL,
        achievement_code varchar(64) NOT NULL,
        source_type varchar(32) NOT NULL,
        source_id varchar(64) NOT NULL,
        event_type varchar(40) NOT NULL,
        delta_value int NOT NULL DEFAULT 0,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_achievement_events_user ON achievement_events(user_id, created_at DESC);`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS achievement_unlocks (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id uuid NOT NULL,
        achievement_code varchar(64) NOT NULL,
        tier varchar(16) NOT NULL,
        season_id varchar(32) NOT NULL DEFAULT 'GLOBAL',
        unlocked_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        event_id varchar(128) NOT NULL,
        definition_version int NOT NULL DEFAULT 1,
        UNIQUE (user_id, achievement_code, tier, season_id)
      );
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_achievement_unlocks_user ON achievement_unlocks(user_id, unlocked_at DESC);`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS achievement_notifications (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id uuid NOT NULL,
        achievement_code varchar(64) NOT NULL,
        tier varchar(16) NOT NULL,
        type varchar(32) NOT NULL,
        status varchar(20) NOT NULL DEFAULT 'PENDING',
        acknowledged_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_achievement_notif_user_status ON achievement_notifications(user_id, status);`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS achievement_outbox (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        event_id varchar(128) NOT NULL UNIQUE,
        event_type varchar(40) NOT NULL,
        payload jsonb NOT NULL,
        status varchar(20) NOT NULL DEFAULT 'PENDING',
        retry_count int NOT NULL DEFAULT 0,
        next_retry_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_error text,
        created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        processed_at timestamptz
      );
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_achievement_outbox_pending ON achievement_outbox(status, next_retry_at);`);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS user_reading_sessions (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id uuid NOT NULL,
        book_id uuid,
        session_date date NOT NULL,
        started_at timestamptz NOT NULL,
        duration_sec int NOT NULL,
        source varchar(32) NOT NULL DEFAULT 'APP_SUMMARY',
        created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (user_id, session_date)
      );
    `);

    const definitions: Array<[string, string, string, string, string, boolean, string | null]> = [
      [
        'ON_TIME_MASTER',
        'HABIT',
        'Bậc Thầy Đúng Hạn',
        'Duy trì chuỗi trả sách đúng hạn liên tiếp để giữ vững thói quen đọc kỷ luật.',
        JSON.stringify([
          { tier: 'bronze', target: 5 },
          { tier: 'silver', target: 10 },
          { tier: 'gold', target: 20 },
          { tier: 'diamond', target: 50 },
        ]),
        false,
        null,
      ],
      [
        'KNOWLEDGE_BOOKWORM',
        'PROGRESSION',
        'Thần Sách Tri Thức',
        'Hoàn tất đọc nhiều đầu sách duy nhất (không tính mượn lặp lại cùng một cuốn).',
        JSON.stringify([
          { tier: 'bronze', target: 5 },
          { tier: 'silver', target: 15 },
          { tier: 'gold', target: 30 },
          { tier: 'diamond', target: 100 },
        ]),
        false,
        null,
      ],
      [
        'GENRE_EXPLORER',
        'EXPLORATION',
        'Nhà Khám Phá',
        'Mở rộng tri thức bằng việc hoàn tất sách thuộc nhiều thể loại khác nhau.',
        JSON.stringify([
          { tier: 'bronze', target: 2 },
          { tier: 'silver', target: 3 },
          { tier: 'gold', target: 5 },
          { tier: 'diamond', target: 10 },
        ]),
        false,
        null,
      ],
      [
        'EXAM_WARRIOR',
        'SEASONAL',
        'Chiến Binh Mùa Thi',
        'Hoàn thành các lượt mượn trả đúng hạn trong chiến dịch mùa thi được cấu hình.',
        JSON.stringify([
          { tier: 'bronze', target: 3 },
          { tier: 'silver', target: 5 },
          { tier: 'gold', target: 8 },
          { tier: 'diamond', target: 12 },
        ]),
        true,
        JSON.stringify({ seasonId: '2026-HK1', startDate: '2026-12-01', endDate: '2026-12-31' }),
      ],
      [
        'TRUST_GUARDIAN',
        'TRUST',
        'Hộ Vệ Uy Tín',
        'Duy trì Điểm Uy Tín trong vùng Tốt qua các lượt hoàn tất mượn trả.',
        JSON.stringify([
          { tier: 'bronze', target: 5 },
          { tier: 'silver', target: 15 },
          { tier: 'gold', target: 30 },
          { tier: 'diamond', target: 60 },
        ]),
        false,
        null,
      ],
      [
        'NIGHT_READER',
        'ENGAGEMENT',
        'Chuyên Cần Đọc Đêm',
        'Duy trì các phiên đọc hợp lệ vào buổi tối/đêm trên nhiều ngày khác nhau.',
        JSON.stringify([
          { tier: 'bronze', target: 3 },
          { tier: 'silver', target: 7 },
          { tier: 'gold', target: 14 },
          { tier: 'diamond', target: 30 },
        ]),
        false,
        null,
      ],
    ];

    for (const [code, groupName, name, description, tiers, isSeasonal, seasonConfig] of definitions) {
      await queryRunner.query(
        `INSERT INTO achievement_definitions (code, group_name, name, description, tiers, is_seasonal, season_config)
         SELECT $1::varchar, $2::varchar, $3::varchar, $4::text, $5::jsonb, $6::boolean, $7::jsonb
         WHERE NOT EXISTS (SELECT 1 FROM achievement_definitions WHERE code = $1::varchar)`,
        [code, groupName, name, description, tiers, isSeasonal, seasonConfig],
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS user_reading_sessions;`);
    await queryRunner.query(`DROP TABLE IF EXISTS achievement_outbox;`);
    await queryRunner.query(`DROP TABLE IF EXISTS achievement_notifications;`);
    await queryRunner.query(`DROP TABLE IF EXISTS achievement_unlocks;`);
    await queryRunner.query(`DROP TABLE IF EXISTS achievement_events;`);
    await queryRunner.query(`DROP TABLE IF EXISTS user_achievements;`);
    await queryRunner.query(`DROP TABLE IF EXISTS achievement_definitions;`);
  }
}
