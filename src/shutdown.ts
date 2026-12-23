/** On deploy the host sends SIGTERM: finish current work, close connections, then exit. */
export function onShutdown(close: () => Promise<unknown>) {
  let closing = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, async () => {
      if (closing) return;
      closing = true;
      try {
        await close();
        process.exit(0);
      } catch (err) {
        console.error('Shutdown failed:', err);
        process.exit(1);
      }
    });
  }
}
