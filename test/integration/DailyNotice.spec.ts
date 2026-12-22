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
const getUploadURLExternal = vi.fn();
const completeUploadExternal = vi.fn(), postMessage = vi.fn();
const upload = vi.fn();
const slack = {
  getSlackApp: () => ({ client: { files: { getUploadURLExternal, completeUploadExternal }, chat: { postMessage } } }),
} as unknown as SlackBotService;
const run = () => new DailyNotice(posts, slack).execute('test');
const at = (time: string) => vi.setSystemTime(new Date(`2026-12-${time}:00+09:00`));
const save = () => posts.save(new MenuPostBuilder().thisWeek().build());

describe('일일 알림과 주차 선택', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.spyOn(images, 'downloadImage').mockResolvedValue(weekly);
    getUploadURLExternal.mockResolvedValue({ upload_url: 'https://example.org/upload', file_id: 'F1' });
    vi.stubGlobal('fetch', upload.mockImplementation(async () => new Response(null, { status: 200 })));
    const db = getPrismaClient();
    await db.dailyNotice.deleteMany();
    await db.deliveryHistory.deleteMany();
    await db.menuPost.deleteMany();
  });
  afterEach(async () => {
    await disconnectPrisma();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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
    expect(completeUploadExternal).not.toHaveBeenCalled();
    at('21T13:59');
    await save();
    await Promise.all([run(), run()]);
    await disconnectPrisma();
    await run();
    expect(postMessage).toHaveBeenCalledOnce();
    expect(completeUploadExternal).toHaveBeenCalledOnce();
    expect(completeUploadExternal.mock.calls[0][0].initial_comment).toContain('12/21(월)');
    expect(await sharp(upload.mock.calls[0][1].body).metadata()).toMatchObject({ format: 'png' });
    expect(completeUploadExternal).toHaveBeenCalledWith(expect.objectContaining({
      channel_id: 'test', files: [{ id: 'F1' }],
    }));
  });

  it('11:15 전, 14시 이후, 휴무일, 주말은 생략하고 다음 운영일은 별도로 보낸다', async () => {
    at('21T11:14');
    await save();
    for (const time of ['21T11:14', '21T14:00', '25T11:15', '26T11:15']) {
      at(time);
      await run();
    }
    expect(completeUploadExternal).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
    for (const time of ['22T11:15', '23T11:15']) { at(time); await run(); }
    expect(completeUploadExternal).toHaveBeenCalledTimes(2);
    expect(completeUploadExternal.mock.calls[0][0].initial_comment).toContain('12/22(화)');
  });

  it('격자선이 없는 그림은 원본 그대로 한 번 보낸다', async () => {
    at('22T11:15');
    await save();
    const file = await sharp(weekly).extract({ left: 0, top: 0, width: 500, height: 500 }).jpeg().toBuffer();
    vi.mocked(images.downloadImage).mockResolvedValue(file);
    await run();
    expect(Buffer.from(upload.mock.calls[0][1].body).equals(file)).toBe(true);
    expect(completeUploadExternal.mock.calls[0][0].initial_comment).toContain('원본');
  });

  it.each(['URL 발급', '파일 업로드'])('%s 실패 후 재시작하면 다음 확인에서 점심을 한 번 공유한다', async stage => {
    at('22T11:15');
    await save();
    if (stage === 'URL 발급') getUploadURLExternal.mockRejectedValueOnce(new Error('temporary'));
    else upload.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(run()).rejects.toThrow();
    expect(completeUploadExternal).not.toHaveBeenCalled();
    expect(await getPrismaClient().dailyNotice.count()).toBe(0);
    await disconnectPrisma();
    at('22T11:20');
    await run();
    at('22T12:00');
    await run();
    expect(completeUploadExternal).toHaveBeenCalledOnce();
  });

  it('파일을 전송하는 사이 14시가 되면 공유하지 않는다', async () => {
    at('22T13:59');
    await save();
    upload.mockImplementationOnce(async () => {
      at('22T14:00');
      return new Response(null, { status: 200 });
    });
    await run();
    expect(completeUploadExternal).not.toHaveBeenCalled();
    expect(await getPrismaClient().dailyNotice.count()).toBe(0);
  });

  it('Slack 앱 생성 실패 뒤 재시작해도 지연 안내를 한 번 보낸다', async () => {
    at('21T11:00');
    vi.spyOn(slack, 'getSlackApp').mockImplementationOnce(() => { throw new Error('app'); });
    await expect(run()).rejects.toThrow('app');
    expect(await getPrismaClient().dailyNotice.count()).toBe(0);
    await disconnectPrisma();
    at('21T11:10');
    await run();
    at('21T11:15');
    await run();
    expect(postMessage).toHaveBeenCalledOnce();
  });

  it.each([
    ['slack_webapi_rate_limited_error', 2],
    ['slack_webapi_http_error', 1],
    ['slack_webapi_request_error', 1],
  ] as const)('%s 후 재시작하면 지연 안내 시도는 총 %i회다', async (code, attempts) => {
    at('21T11:00');
    postMessage.mockRejectedValueOnce({ code });
    await expect(run()).rejects.toMatchObject({ code });
    await disconnectPrisma();
    at('21T11:10');
    await run();
    expect(postMessage).toHaveBeenCalledTimes(attempts);
  });

  it.each(['점심', '지연 안내'])('%s 공유 결과가 불명확하면 재시작해도 다시 보내지 않는다', async kind => {
    at('21T11:15');
    if (kind === '점심') await save();
    const share = kind === '점심' ? completeUploadExternal : postMessage;
    share.mockRejectedValueOnce(new Error('timeout'));
    await expect(run()).rejects.toThrow('timeout');
    await disconnectPrisma();
    at('21T11:20');
    await run();
    expect(share).toHaveBeenCalledOnce();
  });

  describe.each(['점심', '지연 안내'])('%s 공유 실패 후 재시작', kind => {
    it.each([
      ['missing_scope', 2],
      ['no_permission', 2],
      ['posting_to_channel_denied', 2],
      ['internal_error', 1],
      ['fatal_error', 1],
      ['request_timeout', 1],
      ['service_unavailable', 1],
    ] as const)('%s 응답이면 공유 시도는 총 %i회다', async (error, attempts) => {
      at('21T11:15');
      if (kind === '점심') await save();
      const share = kind === '점심' ? completeUploadExternal : postMessage;
      share.mockRejectedValueOnce({ code: 'slack_webapi_platform_error', data: { ok: false, error } });
      await expect(run()).rejects.toMatchObject({ data: { error } });
      await disconnectPrisma();
      at('21T11:20');
      await run();
      await run();
      expect(share).toHaveBeenCalledTimes(attempts);
    });
  });

  it.each([
    '2026-08-17', '2026-10-05', '2027-02-08', '2027-03-01', '2027-05-03', '2027-07-19',
    '2027-08-16', '2027-10-04', '2027-10-11', '2027-12-27',
  ])('월요일 공휴일 %s에는 표가 없어도 지연 안내가 없다', async date => {
    vi.setSystemTime(new Date(`${date}T11:00:00+09:00`));
    await run();
    expect(postMessage).not.toHaveBeenCalled();
    expect(await getPrismaClient().dailyNotice.count()).toBe(0);
    expect(upload).not.toHaveBeenCalled();
  });

  it('공휴일이라도 표에 운영으로 표시되면 점심을 보낸다', async () => {
    vi.setSystemTime(new Date('2026-08-17T11:15:00+09:00'));
    await save();
    await run();
    expect(completeUploadExternal).toHaveBeenCalledOnce();
    expect(postMessage).not.toHaveBeenCalled();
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
