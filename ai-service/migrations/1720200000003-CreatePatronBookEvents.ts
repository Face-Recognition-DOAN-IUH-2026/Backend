import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreatePatronBookEvents1720200000003 implements MigrationInterface {
  name = 'CreatePatronBookEvents1720200000003';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "patron_book_events" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "student_code" character varying(50) NOT NULL,
        "patron_id" character varying(100),
        "book_id" character varying(100) NOT NULL,
        "isbn" character varying(30),
        "event_type" character varying(30) NOT NULL,
        "dwell_ms" integer,
        "source" character varying(20) NOT NULL DEFAULT 'web',
        "slot_type" character varying(20),
        "created_at" timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "PK_patron_book_events_id" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_patron_book_events_student_created"
      ON "patron_book_events" ("student_code", "created_at" DESC)
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_patron_book_events_book_event"
      ON "patron_book_events" ("book_id", "event_type")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_patron_book_events_book_event"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_patron_book_events_student_created"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "patron_book_events"`);
  }
}
