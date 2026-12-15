import {
  Entity,
  PrimaryColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';

export interface AchievementTierDef {
  tier: 'bronze' | 'silver' | 'gold' | 'diamond';
  target: number;
}

export interface AchievementSeasonConfig {
  seasonId: string;
  startDate: string;
  endDate: string;
}

@Entity({ name: 'achievement_definitions' })
export class AchievementDefinition {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  code!: string;

  @Column({ name: 'group_name', type: 'varchar', length: 32 })
  groupName!: string;

  @Column({ type: 'varchar', length: 120 })
  name!: string;

  @Column({ type: 'text' })
  description!: string;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  tiers!: AchievementTierDef[];

  @Column({ name: 'is_seasonal', type: 'boolean', default: false })
  isSeasonal!: boolean;

  @Column({ name: 'season_config', type: 'jsonb', nullable: true })
  seasonConfig!: AchievementSeasonConfig | null;

  @Column({ name: 'definition_version', type: 'int', default: 1 })
  definitionVersion!: number;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive!: boolean;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
