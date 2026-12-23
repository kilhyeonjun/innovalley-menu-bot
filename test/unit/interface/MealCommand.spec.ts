import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, expect, it, vi, type Mock } from 'vitest';
import { container } from 'tsyringe';
import type { App } from '@slack/bolt';
import sharp from 'sharp';
import { registerMenuCommand } from '@interface/slack/commands/MenuCommand';
import * as images from '@infrastructure/image/menuImage';
import { Result } from '@shared/types/Result';
import { MenuPostBuilder } from '../../fixtures/builders';

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));

const weekly = readFileSync('test/fixtures/week.jpg');
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function command(day: number, text: string, respond = vi.fn(), attempts = 1) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`2026-12-${day}T10:00:00+09:00`));
  const post = new MenuPostBuilder().thisWeek().build();
  vi.spyOn(container, 'resolve').mockReturnValue({ execute: async () => Result.ok({ post }) });
  vi.spyOn(images, 'downloadImage').mockResolvedValue(weekly);
  const filesUploadV2 = vi.fn().mockResolvedValue({ files: [{ files: [{ id: 'F1' }] }] });
  const register = vi.fn();
  registerMenuCommand({ command: register, client: { filesUploadV2 } } as unknown as App);
  await register.mock.calls[0][1]({ command: { text }, ack: vi.fn(), respond });
  expect(respond).toHaveBeenCalledTimes(attempts);
  for (const [message] of respond.mock.calls) expect(message.response_type).toBe('ephemeral');
  return { filesUploadV2, message: respond.mock.calls[attempts - 1][0], post };
}

const privateUrl = 'https://example.invalid/private-reply';
function rejected(data: string) {
  return Object.assign(new Error(`Request failed with status code 500: ${privateUrl}`), {
    code: 'ERR_BAD_RESPONSE',
    config: { url: privateUrl },
    response: { status: 500, data },
  });
}

async function lunch(respond: Mock, attempts: number) {
  vi.spyOn(images, 'cropMenu').mockResolvedValue({ kind: 'crop', file: weekly });
  const result = await command(22, '점심', respond, attempts);
  expect(result.filesUploadV2).toHaveBeenCalledOnce();
  return result;
}

it('invalid_blocks 뒤 잠시 기다렸다가 같은 파일 ID로 성공한다', async () => {
  const respond = vi.fn().mockRejectedValueOnce(rejected('invalid_blocks')).mockResolvedValue(undefined);
  await lunch(respond, 2);
  expect(vi.mocked(wait).mock.calls).toEqual([[1000], [3000]]);
  for (const [message] of respond.mock.calls) {
    expect(message.blocks).toMatchObject([{ type: 'image', slack_file: { id: 'F1' } }]);
  }
});

it('계속 거절되면 주간 원본을 요청자에게만 보여 준다', async () => {
  const respond = vi.fn(async message => {
    if (message.blocks?.[0]?.slack_file) throw rejected('invalid_blocks');
  });
  const { message, post } = await lunch(respond, 4);
  expect(vi.mocked(wait).mock.calls).toEqual([[1000], [3000], [6000]]);
  expect(message.blocks).toContainEqual(expect.objectContaining({ type: 'image', image_url: post.imageUrl.value }));
});

it('원본과 오류 안내도 거절되면 응답은 5회 이내이며 로그에 주소를 남기지 않는다', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const respond = vi.fn().mockRejectedValue(rejected('invalid_blocks'));
  const { message } = await lunch(respond, 5);
  expect(message.text).toContain('오류가 발생했습니다');
  expect(log).toHaveBeenCalledWith('[MenuCommand]', {
    code: 'ERR_BAD_RESPONSE', status: 500, message: 'Request failed with status code 500: [URL]',
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain(privateUrl);
});

it('다른 HTTP 500 오류는 재시도나 원본 대체 없이 기존 오류 안내로 답한다', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const respond = vi.fn().mockRejectedValueOnce(rejected('internal_error')).mockResolvedValue(undefined);
  const { message } = await lunch(respond, 2);
  expect(message.text).toBe('식단표 조회 중 오류가 발생했습니다.');
  expect(JSON.stringify(log.mock.calls)).not.toContain(privateUrl);
});

// The three-meal image has one date header, not three.
it.each([['조식', 406], ['점심', 670], ['석식', 290], ['내일', 1238]] as const)(
  '%s 조회는 채널에 파일을 공유하지 않고 요청한 행만 표시한다', async (meal, height) => {
    const { filesUploadV2, message } = await command(22, meal);
    const upload = filesUploadV2.mock.calls[0][0];
    expect(upload).not.toHaveProperty('channel_id');
    const result = await sharp(upload.file).metadata();
    expect(Math.abs(result.height - height)).toBeLessThan(8);
    expect(message.blocks).toMatchObject([{ type: 'image', slack_file: { id: 'F1' } }]);
  });

it.each([[24, '내일', '휴무'], [25, '내일', '없습니다'], [26, '점심', '없습니다'], [22, '야식', '사용법']] as const)(
  '%i일 %s 조회는 파일 없이 안내한다', async (day, meal, reason) => {
    const { message, filesUploadV2 } = await command(day, meal);
    expect(message.text).toContain(reason);
    expect(filesUploadV2).not.toHaveBeenCalled();
  });
