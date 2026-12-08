import { User } from '../entities/User.entity';
import { UserRepository, USER_SELECT_COLUMNS } from './UserRepository';

export class PatronRepository extends UserRepository {
  /** Tìm kiếm patrons (PatronRepository). */
  async findPatrons(options?: {
    query?: string;
    status?: string;
    skip?: number;
    limit?: number;
  }): Promise<[User[], number]> {
    const qb = this.repo
      .createQueryBuilder('user')
      .select(USER_SELECT_COLUMNS)
      .where('user.role = :role', { role: 'patron' });

    if (options?.query) {
      qb.andWhere(
        '(user.fullName ILIKE :q OR user.studentCode ILIKE :q OR user.cardNumber ILIKE :q)',
        { q: `%${options.query}%` },
      );
    }

    if (options?.status) {
      qb.andWhere('user.status = :status', { status: options.status });
    }

    return qb
      .skip(options?.skip ?? 0)
      .take(options?.limit ?? 20)
      .orderBy('user.createdAt', 'DESC')
      .getManyAndCount();
  }

  /** Lấy thông tin active patrons (PatronRepository). */
  async getActivePatrons(): Promise<User[]> {
    return this.repo
      .createQueryBuilder('user')
      .select(USER_SELECT_COLUMNS)
      .where('user.role = :role', { role: 'patron' })
      .andWhere('user.currentStatus = :currentStatus', { currentStatus: 'inside' })
      .andWhere('user.status = :status', { status: 'active' })
      .getMany();
  }

  /** Đếm số lượng active patrons (PatronRepository). */
  async countActivePatrons(): Promise<number> {
    return this.repo.count({ where: { role: 'patron', status: 'active' } });
  }

  /** Đếm số lượng active inside (PatronRepository). */
  async countActiveInside(): Promise<number> {
    return this.repo.count({
      where: { role: 'patron', currentStatus: 'inside', status: 'active' },
    });
  }

  /** Cập nhật current status (PatronRepository). */
  async updateCurrentStatus(
    id: string,
    status: string,
    lastEntryAt?: Date,
    lastEntryCamera?: string,
  ): Promise<void> {
    await this.repo.update(id, {
      currentStatus: status,
      lastEntryAt: lastEntryAt ?? null,
      lastEntryCamera: lastEntryCamera ?? null,
    });
  }
}
