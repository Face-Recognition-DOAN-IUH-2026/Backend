import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
} from 'typeorm';

@Entity({ name: 'achievement_unlocks' })
export class AchievementUnlock {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId!: string;

  @Column({ name: 'achievement_code', type: 'varchar', length: 64 })
  achievementCode!: string;

  @Column({ type: 'varchar', length: 16 })
  tier!: 'bronze' | 'silver' | 'gold' | 'diamond';

  @Column({ name: 'season_id', type: 'varchar', length: 32, default: 'GLOBAL' })
  seasonId!: string;

  @CreateDateColumn({ name: 'unlocked_at', type: 'timestamptz' })
  unlockedAt!: Date;

  @Column({ name: 'event_id', type: 'varchar', length: 128 })
  eventId!: string;

  @Column({ name: 'definition_version', type: 'int', default: 1 })
  definitionVersion!: number;
}
