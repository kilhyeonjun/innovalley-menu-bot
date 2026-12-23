import { setTimeout as wait } from 'node:timers/promises';
import { container } from 'tsyringe';
import { App } from '@slack/bolt';
import { GetCurrentMenuUseCase } from '@application/use-cases';
import { SlackMessageBuilder } from '@infrastructure/slack';
import { cropMenu, downloadImage, Meal } from '@infrastructure/image/menuImage';
import { getMenuSendNotBefore, seoulTime } from '@shared/menuSendPolicy';

function responseOf(error: unknown) {
  if (error && typeof error === 'object' && 'response' in error) {
    const response = error.response;
    if (response && typeof response === 'object') return response;
  }
}

function logError(error: unknown): void {
  const response = responseOf(error);
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  // Axios includes the private response URL in its request config and sometimes its message.
  console.error('[MenuCommand]', {
    code: typeof code === 'string' ? code : undefined,
    status: response && 'status' in response && typeof response.status === 'number' ? response.status : undefined,
    message: error instanceof Error ? error.message.replace(/https?:\/\/\S+/gi, '[URL]') : undefined,
  });
}

export function registerMenuCommand(app: App): void {
  app.command('/식단', async ({ command, ack, respond }) => {
    await ack();
    const reply = (text: string) => respond({ response_type: 'ephemeral', text });
    try {
      if (Date.now() < getMenuSendNotBefore().getTime()) {
        await respond({ response_type: 'ephemeral', blocks: SlackMessageBuilder.buildErrorBlocks('발송 시작 전입니다') });
        return;
      }
      const meal = command.text?.trim() || '';
      if (meal && !['점심', '조식', '석식', '내일'].includes(meal)) {
        await reply('사용법: /식단 [점심 | 조식 | 석식 | 내일]');
        return;
      }
      const today = seoulTime().getUTCDay();
      const day = today + (meal === '내일' ? 1 : 0);
      if (meal && (today === 0 || day > 5)) {
        await reply('해당 날짜에는 메뉴가 없습니다.');
        return;
      }
      const result = await container.resolve(GetCurrentMenuUseCase).execute();
      if (result.isError()) {
        await reply('이번 주 식단표를 확인할 수 없습니다.');
        return;
      }
      const { post } = result.value;
      if (meal) {
        const image = await cropMenu(await downloadImage(post.imageUrl.value), day, meal as Meal);
        if (image.kind === 'closed') {
          await reply('해당 날짜는 휴무입니다. 메뉴가 없습니다.');
          return;
        }
        if (image.kind === 'crop') {
          // No channel_id: only the ephemeral image block references this private file.
          const upload = await app.client.filesUploadV2({ file: image.file, filename: `menu-${day}.png` });
          const id = upload.files?.[0]?.files?.[0]?.id;
          if (!id) throw new Error('Slack 파일 ID 누락');
          // Reserve two of Slack's five responses for the weekly fallback and error notice.
          for (const delay of [0, 500, 1500]) {
            if (delay) await wait(delay);
            try {
              await respond({ response_type: 'ephemeral', blocks: [
                { type: 'image', slack_file: { id }, alt_text: meal === '내일' ? '내일 세 끼' : `오늘 ${meal}` },
              ] });
              return;
            } catch (error) {
              const response = responseOf(error);
              if (!response || !('data' in response) || response.data !== 'invalid_blocks') throw error;
            }
          }
        }
      }
      await respond({ response_type: 'ephemeral', blocks: SlackMessageBuilder.buildMenuBlocks(post) });
    } catch (error) {
      logError(error);
      await reply('식단표 조회 중 오류가 발생했습니다.').catch(logError);
    }
  });
}
