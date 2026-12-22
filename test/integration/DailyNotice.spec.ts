import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { DailyNotice } from '@infrastructure/scheduling/DailyNotice';
import { MenuPostRepository } from '@infrastructure/persistence/prisma/MenuPostRepository';
import { disconnectPrisma, getPrismaClient } from '@infrastructure/persistence/prisma/PrismaClient';
import { SlackBotService } from '@infrastructure/slack/SlackBotService';
import * as images from '@infrastructure/image/menuImage';
import { MenuPostBuilder } from '../fixtures/builders';

const weekly = readFileSync('test/fixtures/week.jpg');
const posts = new MenuPostRepository();
const uploadV2 = vi.fn(), postMessage = vi.fn();
const slack = { getSlackApp: () => ({ client: { files: { uploadV2 }, chat: { postMessage } } }) } as unknown as SlackBotService;
const run = () => new DailyNotice(posts, slack).execute('test');
const at = (time: string) => vi.setSystemTime(new Date(`2026-12-${time}:00+09:00`));
const save = () => posts.save(new MenuPostBuilder().thisWeek().build());

describe('일일 알림과 주차 선택', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.spyOn(images, 'downloadImage').mockResolvedValue(weekly);
    const db = getPrismaClient();
    await db.dailyNotice.deleteMany();
    await db.deliveryHistory.deleteMany();
    await db.menuPost.deleteMany();
  });
  afterEach(async () => {
    await disconnectPrisma();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('월요일 11시 지연 안내와 늦게 도착한 점심은 재기동·동시 실행에도 각각 한 번이다', async () => {
    at('21T10:59');
    await run();
    expect(postMessage).not.toHaveBeenCalled();
    at('21T11:00');
    await run();
    expect(postMessage).toHaveBeenCalledOnce();
    await disconnectPrisma();
    at('21T11:15');
    await run();
    expect(uploadV2).not.toHaveBeenCalled();
    at('21T13:59');
    await save();
    await Promise.all([run(), run()]);
    await disconnectPrisma();
    await run();
    expect(postMessage).toHaveBeenCalledOnce();
    expect(uploadV2).toHaveBeenCalledOnce();
    expect(uploadV2.mock.calls[0][0].initial_comment).toContain('12/21(월)');
    expect(await sharp(uploadV2.mock.calls[0][0].file).metadata()).toMatchObject({ format: 'png' });
  });

  it('11:15 전, 14시 이후, 휴무일, 주말은 생략하고 다음 운영일은 별도로 보낸다', async () => {
    at('21T11:14');
    await save();
    for (const time of ['21T11:14', '21T14:00', '25T11:15', '26T11:15']) {
      at(time);
      await run();
    }
    expect(uploadV2).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
    for (const time of ['22T11:15', '23T11:15']) { at(time); await run(); }
    expect(uploadV2).toHaveBeenCalledTimes(2);
    expect(uploadV2.mock.calls[0][0].initial_comment).toContain('12/22(화)');
  });

  it('격자선이 없는 그림은 원본 그대로 한 번 보낸다', async () => {
    at('22T11:15');
    await save();
    const file = await sharp(weekly).extract({ left: 0, top: 0, width: 500, height: 500 }).jpeg().toBuffer();
    vi.mocked(images.downloadImage).mockResolvedValue(file);
    await run();
    expect(uploadV2.mock.calls[0][0].file).toBe(file);
    expect(uploadV2.mock.calls[0][0].initial_comment).toContain('원본');
  });

  it('금요일 선게시된 다음 주 표는 월요일부터 캐시에서 선택한다', async () => {
    at('18T18:00');
    await save();
    await posts.save(new MenuPostBuilder().withPostId('early').withTitle('[12/21-12/25]').build());
    expect((await posts.findThisWeek())?.postId.value).toBe('test-post-123');
    at('21T07:00');
    expect((await posts.findThisWeek())?.postId.value).toBe('early');
  });
});
