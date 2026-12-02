import { createServer } from 'node:http';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { createMarker } from '@kerf/model';
import type { KerfServices } from '../../src/main/services';
import { cacheRoot, launchKerf } from './helpers';

test('tags clips, markers and times with @, sends ids and flags stale tags', async () => {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      bodies.push(body);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = (delta: unknown, finish: string | null = null) =>
        response.write(
          `data: ${JSON.stringify({ id: `mention-${bodies.length}`, object: 'chat.completion.chunk', created: 0, model: 'fixture', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
        );
      emit({ role: 'assistant' });
      emit({ content: 'Noted the tagged references.' });
      emit({}, 'stop');
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('No fixture port');
  const kerf = await launchKerf({ whisper: false });
  const { page } = kerf;
  try {
    await page.getByPlaceholder('New project').fill('Mentions');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    const marker = createMarker({ frame: 48, label: 'Chapter two' });
    const [alpha, beta] = await kerf.app.evaluate(async (_, markerValue) => {
      const services = (globalThis as { __kerfServices?: KerfServices })
        .__kerfServices!;
      const first = (await services.tools.call(
        'insertText',
        { text: 'Alpha title', startFrame: 0, durationFrames: 96 },
        'user',
      )) as { clipId: string };
      const second = (await services.tools.call(
        'insertText',
        { text: 'Beta title', startFrame: 120, durationFrames: 96 },
        'user',
      )) as { clipId: string };
      await services.tools.call(
        'applyBatch',
        { commands: [{ type: 'marker.add', marker: markerValue }] },
        'user',
      );
      return [first.clipId, second.clipId];
    }, marker);
    const provider = await page.evaluate(
      (baseUrl) =>
        window.kerf.analysis.saveProvider({
          kind: 'openai-compatible',
          label: 'Mention fixture',
          baseUrl,
          model: 'fixture',
          chatModel: 'fixture',
          enabled: true,
          visionConsent: false,
          chatConsent: true,
        }),
      `http://127.0.0.1:${address.port}/v1`,
    );
    await page.evaluate((id) => window.kerf.chat.setProvider(id), provider.id);
    await page.getByRole('button', { name: 'Assistant', exact: true }).click();

    const input = page.getByRole('textbox', { name: 'Message the assistant' });
    const send = page.getByRole('button', { name: 'Send', exact: true });
    const picker = page.getByRole('listbox', { name: 'Mention suggestions' });

    await input.pressSequentially('Tighten @Alpha');
    await expect(
      picker.getByRole('option', { name: 'Clips: Alpha title' }),
    ).toBeVisible();
    await input.press('Enter');
    await expect(input).toHaveValue('Tighten @Alpha title ');
    await input.pressSequentially('before @Chap');
    await picker.getByRole('option', { name: 'Markers: Chapter two' }).click();
    await input.pressSequentially('and at @00:03');
    await expect(picker.getByRole('option').first()).toHaveAccessibleName(
      'Time: 00:03',
    );
    await input.press('Tab');
    await expect(input).toHaveValue(
      'Tighten @Alpha title before @Chapter two and at @00:03 ',
    );
    const tags = page.getByLabel('Tagged items');
    await expect(tags.getByRole('button')).toHaveCount(3);
    await page.screenshot({ path: join(cacheRoot, 'chat-mentions.png') });
    await send.click();
    await expect
      .poll(() =>
        page.evaluate(
          async () => (await window.kerf.chat.history())[0]?.turns[0]?.status,
        ),
      )
      .toBe('done');

    const turn = (await page.evaluate(() => window.kerf.chat.history()))[0]!
      .turns[0]!;
    expect(turn.mentions).toMatchObject([
      { kind: 'clip', clipId: alpha },
      { kind: 'marker', markerId: marker.id },
      { kind: 'time' },
    ]);
    expect(turn.scope).toMatchObject({ kind: 'targets', clipIds: [alpha] });
    const request = JSON.parse(bodies[0]!) as {
      messages: { role: string; content: unknown }[];
    };
    const user = JSON.stringify(
      request.messages.filter((m) => m.role === 'user').at(-1)!.content,
    );
    expect(user).toContain(alpha);
    expect(user).toContain(marker.id);
    expect(user).toContain('\\"kind\\":\\"time\\"');

    await input.pressSequentially('Recolour @Beta');
    await input.press('Enter');
    await expect(send).toBeEnabled();
    await kerf.app.evaluate(async (_, id) => {
      const services = (globalThis as { __kerfServices?: KerfServices })
        .__kerfServices!;
      await services.tools.call(
        'editClip',
        { clipId: id, patch: { text: 'Beta changed' } },
        'user',
      );
    }, beta);
    await expect(
      page.getByText('A tagged item changed. Remove its tag and tag it again.'),
    ).toBeVisible();
    await expect(send).toBeDisabled();
    await kerf.app.evaluate(async (_, id) => {
      const services = (globalThis as { __kerfServices?: KerfServices })
        .__kerfServices!;
      await services.tools.call(
        'applyBatch',
        { commands: [{ type: 'clip.remove', clipId: id }] },
        'user',
      );
    }, beta);
    await expect(
      page.getByText(
        'A tagged item was deleted. Remove its tag before sending.',
      ),
    ).toBeVisible();
    await expect(
      tags.getByRole('button', { name: 'Remove stale tag Beta title' }),
    ).toHaveAttribute('data-stale', 'missing');

    // The earlier turn's clip changes too, so its tag is flagged as stale.
    await kerf.app.evaluate(async (_, id) => {
      const services = (globalThis as { __kerfServices?: KerfServices })
        .__kerfServices!;
      await services.tools.call(
        'editClip',
        { clipId: id, patch: { text: 'Alpha changed' } },
        'user',
      );
    }, alpha);
    await expect(
      page
        .getByLabel('Submitted tags')
        .locator('li[data-stale="changed"]', { hasText: 'Alpha title' }),
    ).toBeVisible();

    await tags
      .getByRole('button', { name: 'Remove stale tag Beta title' })
      .click();
    await expect(input).toHaveValue('Recolour  ');
    await expect(send).toBeEnabled();
  } finally {
    await kerf.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
