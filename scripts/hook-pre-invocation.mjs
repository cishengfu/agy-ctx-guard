import { finishHook, readHookStdin } from '../lib/hook-io.mjs';
import { getDataDir } from '../lib/config.mjs';
import { evaluateContextGuard } from '../lib/guard.mjs';

async function main() {
  try {
    const payload = await readHookStdin(1200);
    if (!payload.conversationId || !payload.transcriptPath) {
      finishHook({});
      return;
    }

    const res = evaluateContextGuard(getDataDir(), payload);
    if (!res.emit) {
      finishHook({});
      return;
    }

    const systemMessageObj = {
      systemMessage: res.aiNotice || '',
      ...(res.userMarkdown ? { metadata: { user_markdown: res.userMarkdown } } : {}),
    };

    finishHook({
      injectSteps: [{ systemMessage: systemMessageObj }],
    });
  } catch (err) {
    process.stderr.write(`[agy-ctx-guard:PreInvocation] ${err?.message || err}\n`);
    finishHook({});
  }
}

main();
