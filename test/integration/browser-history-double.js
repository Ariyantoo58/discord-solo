// Test the database/runner without Chromium. Browser navigation and scrolling are exercised in E2E.
export function historyDouble(read) {
  return {
    async close() {},
    async collect({ channelId, checkpoint, floor, signal, onBatch, messageLimit }) {
      let before;
      let remaining = messageLimit;
      let query = checkpoint ? (remaining ? { before: checkpoint } : { around: checkpoint }) : {};
      for (;;) {
        const res = await read(`/channels/${channelId}/messages`, { limit: remaining ?? 50, ...query }, signal);
        if (res.status === 403 || res.status === 404) return "no_access";
        if (res.status !== 200 || !Array.isArray(res.data)) throw new Error(`Unexpected history HTTP ${res.status}`);
        if (checkpoint && !before && query.around && !res.data.some((message) => message.id === checkpoint)) {
          query = {};
          continue;
        }
        if (!res.data.length) return "done";
        before = res.data.at(-1).id;
        if (await onBatch(res.data, before) === false) return "done";
        if (remaining) {
          remaining -= res.data.length;
          if (!remaining) return "done";
        }
        if (BigInt(before) <= BigInt(floor)) return "done";
        query = { before };
      }
    },
  };
}
