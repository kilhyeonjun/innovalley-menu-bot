import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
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

async function command(day: number, text: string, postMessage = vi.fn(), respond = vi.fn().mockResolvedValue(undefined)) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`2026-12-${day}T10:00:00+09:00`));
  const post = new MenuPostBuilder().thisWeek().build();
  vi.spyOn(container, 'resolve').mockReturnValue({ execute: async () => Result.ok({ post }) });
  vi.spyOn(images, 'downloadImage').mockResolvedValue(weekly);
  const filesUploadV2 = vi.fn().mockResolvedValue({ files: [{ files: [{ id: 'F1' }] }] });
  const register = vi.fn();
  registerMenuCommand({ command: register, client: { filesUploadV2, chat: { postMessage } } } as unknown as App);
  await register.mock.calls[0][1]({
    command: { text, user_id: 'U_TEST', channel_id: 'C_TEST' }, ack: vi.fn(), respond,
  });
  expect(respond).toHaveBeenCalledOnce();
  const message = respond.mock.calls[0][0];
  expect(message.response_type).toBe('ephemeral');
  if (postMessage.mock.calls.length) expect(filesUploadV2).toHaveBeenCalledOnce();
  return { filesUploadV2, postMessage, message, post };
}

function rejected(error: string) {
  return { code: 'slack_webapi_platform_error', data: { ok: false, error } };
}

it('invalid_blocks 뒤 같은 파일 ID로 요청자 DM에 재시도한다', async () => {
  const postMessage = vi.fn().mockRejectedValueOnce(rejected('invalid_blocks')).mockResolvedValue({});
  const { message } = await command(22, '점심', postMessage);
  expect(vi.mocked(wait).mock.calls).toEqual([[1000], [3000]]);
  expect(postMessage).toHaveBeenCalledTimes(2);
  for (const [dm] of postMessage.mock.calls) {
    expect(dm).toMatchObject({ channel: 'U_TEST', blocks: [{ slack_file: { id: 'F1' } }] });
  }
  expect(message.text).toBe('봇 DM으로 보냈습니다.');
});

it.each([['invalid_blocks', 3], ['cannot_dm_bot', 1]] as const)(
  '%s 거절은 DM %i회 후 주간 원본으로 대체하고 원인을 기록한다', async (reason, attempts) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const postMessage = vi.fn().mockRejectedValue(rejected(reason));
    const { message, post } = await command(22, '점심', postMessage);
    expect(postMessage).toHaveBeenCalledTimes(attempts);
    expect(vi.mocked(wait).mock.calls).toEqual([[1000], [3000], [6000]].slice(0, attempts));
    expect(message.blocks).toContainEqual(expect.objectContaining({ type: 'image', image_url: post.imageUrl.value }));
    expect(log).toHaveBeenCalledWith('[MenuCommand]', expect.objectContaining({ code: reason }));
  });

it('DM 결과를 모르면 재전송이나 원본 대체 없이 오류를 안내한다', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const postMessage = vi.fn().mockRejectedValue({ code: 'slack_webapi_request_error' });
  const { message } = await command(22, '점심', postMessage);
  expect(postMessage).toHaveBeenCalledOnce();
  expect(message.text).toBe('식단표 조회 중 오류가 발생했습니다.');
});

it('DM 성공 안내가 실패해도 재전송이나 원본 대체 없이 로그에서 주소를 가린다', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const url = 'https://example.invalid/private-reply';
  const respond = vi.fn().mockRejectedValue(Object.assign(new Error(`Request failed: ${url}`), {
    code: 'ERR_BAD_RESPONSE', config: { url }, response: { status: 500 },
  }));
  const { message, postMessage } = await command(22, '점심', vi.fn(), respond);
  expect(postMessage).toHaveBeenCalledOnce();
  expect(message.text).toBe('봇 DM으로 보냈습니다.');
  expect(log).toHaveBeenCalledWith('[MenuCommand]', {
    code: 'ERR_BAD_RESPONSE', status: 500, message: 'Request failed: [URL]',
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain(url);
});

it('조식 한식과 self라면 사이 선이 없어도 운영일의 식단만 자른다', async () => {
  const withoutDivider = await sharp(weekly).composite([{
    input: { create: { width: 50, height: 10, channels: 3, background: 'white' } },
    left: 80, top: 179,
  }]).png().toBuffer();
  for (const meal of ['점심', '석식', '내일'] as const) {
    const result = await images.cropMenu(withoutDivider, 2, meal);
    expect(result.kind).toBe('crop');
    if (result.kind === 'crop') {
      const { height } = await sharp(result.file).metadata();
      expect(Math.abs(height - { 점심: 670, 석식: 290, 내일: 1238 }[meal])).toBeLessThan(8);
    }
  }
  expect(await images.cropMenu(withoutDivider, 5, '점심')).toEqual({ kind: 'closed' });
});

// The three-meal image has one date header, not three.
it.each([['조식', 406], ['점심', 670], ['석식', 290], ['내일', 1238]] as const)(
  '%s 조회는 채널에 파일을 공유하지 않고 요청한 행만 표시한다', async (meal, height) => {
    const { filesUploadV2, postMessage, message } = await command(22, meal);
    const upload = filesUploadV2.mock.calls[0][0];
    expect(upload).not.toHaveProperty('channel_id');
    const result = await sharp(upload.file).metadata();
    expect(Math.abs(result.height - height)).toBeLessThan(8);
    const text = meal === '내일' ? '내일 세 끼' : `오늘 ${meal}`;
    expect(postMessage).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith({
      channel: 'U_TEST', text, blocks: [{ type: 'image', slack_file: { id: 'F1' }, alt_text: text }],
    });
    expect(message).toEqual({ response_type: 'ephemeral', text: '봇 DM으로 보냈습니다.' });
  });

it.each([[24, '내일', '휴무'], [25, '내일', '없습니다'], [26, '점심', '없습니다'], [22, '야식', '사용법']] as const)(
  '%i일 %s 조회는 파일 없이 안내한다', async (day, meal, reason) => {
    const { message, filesUploadV2, postMessage } = await command(day, meal);
    expect(postMessage).not.toHaveBeenCalled();
    expect(message.text).toContain(reason);
    expect(filesUploadV2).not.toHaveBeenCalled();
  });
