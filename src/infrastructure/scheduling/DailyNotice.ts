import { inject, injectable } from 'tsyringe';
import Holidays from 'date-holidays';
import { IMenuPostRepository } from '@domain/repositories';
import { getPrismaClient } from '@infrastructure/persistence/prisma/PrismaClient';
import { SlackBotService } from '@infrastructure/slack/SlackBotService';
import { cropMenu, downloadImage } from '@infrastructure/image/menuImage';
import { getMenuSendNotBefore, seoulTime } from '@shared/menuSendPolicy';

const holidays = new Holidays('KR', { types: ['public'], timezone: 'Asia/Seoul' });

@injectable()
export class DailyNotice {
  constructor(
    @inject(IMenuPostRepository) private readonly posts: IMenuPostRepository,
    @inject(SlackBotService) private readonly slack: SlackBotService
  ) {}

  async execute(channel: string): Promise<void> {
    const instant = new Date();
    const now = seoulTime(instant);
    const day = now.getUTCDay();
    const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
    if (day < 1 || day > 5 || minutes < 660 || Date.now() < getMenuSendNotBefore().getTime()) return;
    const lunch = minutes >= 675 && minutes < 840;
    if (!lunch && day !== 1) return;
    const post = await this.posts.findThisWeek();
    if (post ? !lunch : day !== 1 || holidays.isHoliday(instant)) return;

    const date = now.toISOString().slice(0, 10);
    const kind = post ? 'lunch' : 'delay';
    const db = getPrismaClient();
    const where = { channel_date_kind: { channel, date, kind } };
    if (await db.dailyNotice.findUnique({ where })) return;
    const image = post && await cropMenu(await downloadImage(post.imageUrl.value), day, '점심');
    if (image?.kind === 'closed') return;
    if (image && seoulTime().getUTCHours() >= 14) return;

    // Neither app creation nor staging file bytes can publish a channel message.
    const client = this.slack.getSlackApp().client;
    let fileId: string | undefined;
    if (image) {
      const filename = `lunch-${date}.${image.kind === 'crop' ? 'png' : 'jpg'}`;
      const ticket = await client.files.getUploadURLExternal({ filename, length: image.file.length });
      if (!ticket.upload_url || !ticket.file_id) throw new Error('Slack 업로드 URL 발급 실패');
      const response = await fetch(ticket.upload_url, {
        method: 'POST',
        body: image.file as Buffer<ArrayBuffer>,
        headers: { 'Content-Type': 'application/octet-stream' },
        signal: AbortSignal.timeout(20_000),
      });
      await response.body?.cancel();
      if (response.status !== 200) throw new Error(`Slack 파일 업로드 실패: HTTP ${response.status}`);
      if (seoulTime().getUTCHours() >= 14) return;
      fileId = ticket.file_id;
    }

    // Only the winner may share. Keep the claim if Slack might have accepted the request.
    const claimed = await db.$executeRaw`INSERT OR IGNORE INTO daily_notices (channel, date, kind)
      VALUES (${channel}, ${date}, ${kind})`;
    if (!claimed) return;
    try {
      if (!fileId) {
        await client.chat.postMessage({ channel, text: '이번 주 식단표가 아직 확인되지 않았습니다. 게시되면 알려드릴게요.' });
        return;
      }
      const label = `${now.getUTCMonth() + 1}/${now.getUTCDate()}(${'일월화수목금토'[day]})`;
      await client.files.completeUploadExternal({
        channel_id: channel,
        files: [{ id: fileId }],
        initial_comment: `🍱 오늘 점심 11:30–14:00 · ${label}${image?.kind === 'original' ? ' (주간표 원본)' : ''}`,
      });
    } catch (error) {
      const { code, data } = error as { code?: string; data?: { error?: string } };
      // Slack's internal_error / fatal_error may follow partial success; never replay them.
      if (code === 'slack_webapi_rate_limited_error' || (code === 'slack_webapi_platform_error' &&
        ['invalid_auth', 'not_authed', 'token_revoked', 'missing_scope', 'channel_not_found',
          'not_in_channel', 'is_archived', 'invalid_arguments', 'ratelimited'].includes(data?.error ?? ''))) {
        await db.dailyNotice.delete({ where });
      }
      throw error;
    }
  }
}
