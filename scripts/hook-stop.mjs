import { finishHook, readHookStdin } from '../lib/hook-io.mjs';
import { getDataDir } from '../lib/config.mjs';
import { recordStopTelemetry } from '../lib/guard.mjs';

async function main() {
  try {
    const payload = await readHookStdin(1200);
    if (payload.conversationId && payload.transcriptPath) {
      recordStopTelemetry(getDataDir(), payload);
    }
    finishHook({});
  } catch (err) {
    process.stderr.write(`[agy-ctx-guard:Stop] ${err?.message || err}\n`);
    finishHook({});
  }
}

main();
