import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  VersionColumn,
} from 'typeorm';

@Entity({ name: 'user_achievements' })
export class UserAchievement {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId!: string;

  @Column({ name: 'achievement_code', type: 'varchar', length: 64 })
  achievementCode!: string;

  @Column({ name: 'current_tier', type: 'varchar', length: 16, nullable: true })
  currentTier!: 'bronze' | 'silver' | 'gold' | 'diamond' | null;

  @Column({ name: 'current_value', type: 'int', default: 0 })
  currentValue!: number;

  @Column({ name: 'target_value', type: 'int', default: 0 })
  targetValue!: number;

  @Column({ type: 'varchar', length: 20, default: 'LOCKED' })
  status!: string;

  @Column({ name: 'streak_count', type: 'int', default: 0 })
  streakCount!: number;

  @Column({ name: 'best_streak', type: 'int', default: 0 })
  bestStreak!: number;

  @Column({ name: 'grace_used_at', type: 'timestamptz', nullable: true })
  graceUsedAt!: Date | null;

  @Column({ name: 'last_qualified_at', type: 'timestamptz', nullable: true })
  lastQualifiedAt!: Date | null;

  @Column({ name: 'unlocked_at', type: 'timestamptz', nullable: true })
  unlockedAt!: Date | null;

  @Column({ name: 'risk_since', type: 'timestamptz', nullable: true })
  riskSince!: Date | null;

  @Column({ name: 'recovered_at', type: 'timestamptz', nullable: true })
  recoveredAt!: Date | null;

  @Column({ name: 'is_showcased', type: 'boolean', default: false })
  isShowcased!: boolean;

  @Column({ name: 'showcase_order', type: 'smallint', nullable: true })
  showcaseOrder!: number | null;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  metadata!: Record<string, any>;

  @VersionColumn()
  version!: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
