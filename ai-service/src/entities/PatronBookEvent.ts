import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

export type RecommendationEventType =
  | 'impression'
  | 'view'
  | 'dwell'
  | 'click'
  | 'waitlist'
  | 'like'
  | 'dismiss'
  | 'borrow';

export type RecommendationSlotType =
  | 'personalized'
  | 'cohort'
  | 'trending'
  | 'explore';

@Entity({ name: 'patron_book_events' })
@Index('idx_patron_book_events_student_created', ['studentCode', 'createdAt'])
@Index('idx_patron_book_events_book_event', ['bookId', 'eventType'])
export class PatronBookEvent {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'student_code', type: 'varchar', length: 50 })
  studentCode!: string;

  @Column({ name: 'patron_id', type: 'varchar', length: 100, nullable: true })
  patronId!: string | null;

  @Column({ name: 'book_id', type: 'varchar', length: 100 })
  bookId!: string;

  @Column({ name: 'isbn', type: 'varchar', length: 30, nullable: true })
  isbn!: string | null;

  @Column({ name: 'event_type', type: 'varchar', length: 30 })
  eventType!: RecommendationEventType;

  @Column({ name: 'dwell_ms', type: 'int', nullable: true })
  dwellMs!: number | null;

  @Column({ name: 'source', type: 'varchar', length: 20, default: 'web' })
  source!: string;

  @Column({ name: 'slot_type', type: 'varchar', length: 20, nullable: true })
  slotType!: RecommendationSlotType | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt!: Date;
}
