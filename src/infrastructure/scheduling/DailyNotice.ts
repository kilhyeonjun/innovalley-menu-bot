import { inject, injectable } from 'tsyringe';
import { IMenuPostRepository } from '@domain/repositories';
import { getPrismaClient } from '@infrastructure/persistence/prisma/PrismaClient';
import { SlackBotService } from '@infrastructure/slack/SlackBotService';
import { cropMenu, downloadImage } from '@infrastructure/image/menuImage';
import { getMenuSendNotBefore, seoulTime } from '@shared/menuSendPolicy';

@injectable()
export class DailyNotice {
  constructor(
    @inject(IMenuPostRepository) private readonly posts: IMenuPostRepository,
    @inject(SlackBotService) private readonly slack: SlackBotService
  ) {}

  async execute(channel: string): Promise<void> {
    const now = seoulTime();
    const day = now.getUTCDay();
    const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
    if (day < 1 || day > 5 || minutes < 660 || Date.now() < getMenuSendNotBefore().getTime()) return;
    const lunch = minutes >= 675 && minutes < 840;
    if (!lunch && day !== 1) return;
    const post = await this.posts.findThisWeek();
    if (post ? !lunch : day !== 1) return;

    const date = now.toISOString().slice(0, 10);
    const kind = post ? 'lunch' : 'delay';
    const db = getPrismaClient();
    const where = { channel_date_kind: { channel, date, kind } };
    if (await db.dailyNotice.findUnique({ where })) return;
    const image = post && await cropMenu(await downloadImage(post.imageUrl.value), day, '점심');
    if (image?.kind === 'closed') return;
    if (image && seoulTime().getUTCHours() >= 14) return;

    // Claim before the external call. An ambiguous Slack timeout must not post twice on restart.
    const claimed = await db.$executeRaw`INSERT OR IGNORE INTO daily_notices (channel, date, kind)
      VALUES (${channel}, ${date}, ${kind})`;
    if (!claimed) return;
    const client = this.slack.getSlackApp().client;
    if (!image) {
      await client.chat.postMessage({ channel, text: '이번 주 식단표가 아직 확인되지 않았습니다. 게시되면 알려드릴게요. (휴무일일 수 있습니다.)' });
      return;
    }
    const label = `${now.getUTCMonth() + 1}/${now.getUTCDate()}(${'일월화수목금토'[day]})`;
    await client.files.uploadV2({
      channel_id: channel,
      file: image.file,
      filename: `lunch-${date}.${image.kind === 'crop' ? 'png' : 'jpg'}`,
      initial_comment: `🍱 오늘 점심 11:30–14:00 · ${label}${image.kind === 'original' ? ' (주간표 원본)' : ''}`,
    });
  }
}
