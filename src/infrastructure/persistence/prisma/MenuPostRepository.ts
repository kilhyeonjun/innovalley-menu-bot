import { injectable } from 'tsyringe';
import { MenuPost } from '@domain/entities';
import { IMenuPostRepository } from '@domain/repositories';
import { getPrismaClient } from './PrismaClient';

/**
 * 식단표 게시물 Repository Prisma 구현체
 */
@injectable()
export class MenuPostRepository implements IMenuPostRepository {
  private get prisma() {
    return getPrismaClient();
  }

  async save(post: MenuPost): Promise<MenuPost> {
    const data = post.toPersistence();

    const saved = await this.prisma.menuPost.upsert({
      where: { postId: data.postId },
      create: data,
      update: data,
    });

    return MenuPost.fromPersistence(saved);
  }

  async findByPostId(postId: string): Promise<MenuPost | null> {
    const found = await this.prisma.menuPost.findUnique({
      where: { postId },
    });

    return found ? MenuPost.fromPersistence(found) : null;
  }

  async findLatest(): Promise<MenuPost | null> {
    const found = await this.prisma.menuPost.findFirst({
      orderBy: { publishedAt: 'desc' },
    });

    return found ? MenuPost.fromPersistence(found) : null;
  }

  async findThisWeek(): Promise<MenuPost | null> {
    // Include early posts from the previous week, not the same MM/DD a year ago.
    const now = new Date();
    const candidates = await this.findByDateRange(new Date(now.getTime() - 14 * 86400000), now);
    return candidates.find(post => post.getWeekRange() && post.isThisWeek()) ?? null;
  }

  async findByDateRange(startDate: Date, endDate: Date): Promise<MenuPost[]> {
    const found = await this.prisma.menuPost.findMany({
      where: {
        publishedAt: {
          gte: startDate,
          lte: endDate,
        },
      },
      orderBy: { publishedAt: 'desc' },
    });

    return found.map((p) => MenuPost.fromPersistence(p));
  }
}
