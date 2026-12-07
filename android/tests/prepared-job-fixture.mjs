// Insert an existing prepared job through the fixture's legacy Native operation.
// The new picker returns a draft, while these regressions still exercise prepared jobs.
export async function seedPreparedJob(page, number = 1) {
  const id = `ready-${number}`;
  await page.evaluate((id) => {
    window.Native.postMessage(JSON.stringify({
      id: `fixture-${id}`,
      method: 'pickVideo',
      params: { cloudMode: 'personal', settings: window.mockNative.settings },
    }));
  }, id);
  await page.waitForFunction((id) => window.mockNative.jobs.some((item) => item.id === id), id);
  await page.evaluate(() => window.nativeEvent({ type: 'status' }));
}
