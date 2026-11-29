// Vendored verbatim from discord-servers @ 6fb48947: src/utils/operation-deadline.js (see UPSTREAM.md).
export class OperationDeadlineError extends Error {
  constructor(label, timeoutMs) {
    super(`${label || "operation"}_deadline_exceeded`);
    this.name = "OperationDeadlineError";
    this.code = "OPERATION_DEADLINE_EXCEEDED";
    this.label = label || "operation";
    this.timeoutMs = timeoutMs;
  }
}

export async function withOperationDeadline(operation, { timeoutMs, label = "operation", onTimeout } = {}) {
  if (typeof operation !== "function") throw new TypeError("operation_required");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return operation();

  let timer = null;
  let settled = false;
  const operationPromise = Promise.resolve().then(operation);
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      const error = new OperationDeadlineError(label, timeoutMs);
      error.onTimeoutPromise = Promise.resolve().then(() => onTimeout?.(error));
      // The operation still rejects immediately at the deadline. Attach a noop
      // handler so callers that do not coordinate cleanup never leak a rejection;
      // callers that do care can await error.onTimeoutPromise explicitly.
      error.onTimeoutPromise.catch(() => {});
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    return await Promise.race([operationPromise, timeoutPromise]);
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
  }
}

export function isOperationDeadlineError(error) {
  return error?.code === "OPERATION_DEADLINE_EXCEEDED";
}
