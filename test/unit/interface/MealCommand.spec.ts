import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { container } from 'tsyringe';
import type { App } from '@slack/bolt';
import sharp from 'sharp';
import { registerMenuCommand } from '@interface/slack/commands/MenuCommand';
import * as images from '@infrastructure/image/menuImage';
import { Result } from '@shared/types/Result';
import { MenuPostBuilder } from '../../fixtures/builders';

const weekly = readFileSync('test/fixtures/week.jpg');
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function command(day: number, text: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`2026-12-${day}T10:00:00+09:00`));
  const post = new MenuPostBuilder().thisWeek().build();
  vi.spyOn(container, 'resolve').mockReturnValue({ execute: async () => Result.ok({ post }) });
  vi.spyOn(images, 'downloadImage').mockResolvedValue(weekly);
  const filesUploadV2 = vi.fn().mockResolvedValue({ files: [{ files: [{ id: 'F1' }] }] });
  const register = vi.fn(), respond = vi.fn();
  registerMenuCommand({ command: register, client: { filesUploadV2 } } as unknown as App);
  await register.mock.calls[0][1]({ command: { text }, ack: vi.fn(), respond });
  expect(respond).toHaveBeenCalledOnce();
  expect(respond.mock.calls[0][0].response_type).toBe('ephemeral');
  return { filesUploadV2, message: respond.mock.calls[0][0] };
}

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
