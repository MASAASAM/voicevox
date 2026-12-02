export interface ReconnectingSseOptions<T> {
  url: string;
  signal?: AbortSignal;
  /** Process a parsed JSON event. Return true when a terminal event was handled and reading should stop. */
  onEvent: (event: T) => boolean;
  /** Called when the connection drops or stalls and an automatic reconnect is scheduled. */
  onReconnecting?: (attempt: number) => void;
  /** Factory for domain-specific errors on fatal HTTP errors or exhausted reconnect attempts. */
  createError: (message: string, httpStatus?: number) => Error;
  /** Max consecutive failed connection attempts before giving up (default: 60). */
  maxConsecutiveFailures?: number;
  /** Max silence duration (ms) waiting for data or server keepalive before reconnecting (default: 45000). */
  stallTimeoutMs?: number;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

/**
 * Consumes a Server-Sent Events stream over fetch() with automatic reconnection
 * on transient disconnects, proxy timeouts, or half-open sockets after sleep.
 */
export async function consumeReconnectingSse<T>(
  options: ReconnectingSseOptions<T>
): Promise<void> {
  const {
    url,
    signal,
    onEvent,
    onReconnecting,
    createError,
    maxConsecutiveFailures = 60,
    stallTimeoutMs = 45000,
  } = options;

  let consecutiveFailures = 0;
  let reconnectCount = 0;

  while (true) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const attemptController = new AbortController();
    let stalled = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;

    const clearStallTimer = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };

    const armStallTimer = () => {
      clearStallTimer();
      stallTimer = setTimeout(() => {
        stalled = true;
        attemptController.abort();
      }, stallTimeoutMs);
    };

    const onOuterAbort = () => {
      clearStallTimer();
      attemptController.abort();
    };
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let receivedAnyBytes = false;

    try {
      armStallTimer();
      const res = await fetch(url, {
        cache: 'no-store',
        signal: attemptController.signal,
      });

      if (res.status === 404 || res.status === 400) {
        throw createError(
          'サーバー上の処理ジョブが見つかりませんでした（サーバーが再起動された可能性があります）。',
          res.status
        );
      }

      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }

      // Connected cleanly: reset failure counter
      consecutiveFailures = 0;
      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        armStallTimer();
        const { value, done } = await reader.read();
        clearStallTimer();

        if (done) {
          break;
        }

        receivedAnyBytes = true;
        consecutiveFailures = 0;
        buffer += decoder.decode(value, { stream: true });

        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() ?? '';

        for (const block of blocks) {
          const dataLines = block
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim());
          if (dataLines.length === 0) continue;

          let parsed: T;
          try {
            parsed = JSON.parse(dataLines.join('\n')) as T;
          } catch {
            continue;
          }

          const finished = onEvent(parsed);
          if (finished) {
            return;
          }
        }
      }

      // Flush any trailing buffered event if the server ended cleanly right after a terminal frame
      const trailing = buffer.trim();
      if (trailing) {
        const dataLines = trailing
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim());
        if (dataLines.length > 0) {
          try {
            const parsed = JSON.parse(dataLines.join('\n')) as T;
            if (onEvent(parsed)) {
              return;
            }
          } catch {
            // ignore incomplete trailing frame; reconnect will fetch full snapshot
          }
        }
      }

      // Stream ended before terminal event (e.g. proxy time limit) -> reconnect seamlessly
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      reconnectCount += 1;
      onReconnecting?.(reconnectCount);
      await sleepAbortable(receivedAnyBytes ? 1000 : 2000, signal);
    } catch (err) {
      clearStallTimer();

      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      // Re-throw fatal domain errors produced by onEvent or 404/400 status
      if (
        !stalled &&
        !isAbortError(err) &&
        err instanceof Error &&
        (err.name === 'TranscribeApiError' || err.name === 'VideoApiError')
      ) {
        throw err;
      }

      consecutiveFailures += 1;
      reconnectCount += 1;

      if (consecutiveFailures > maxConsecutiveFailures) {
        throw createError(
          'サーバーとの進捗通信が切断され、再接続に失敗しました。サーバーが稼働しているかご確認ください。'
        );
      }

      onReconnecting?.(reconnectCount);
      const backoffMs = Math.min(5000, 1000 * consecutiveFailures);
      await sleepAbortable(backoffMs, signal);
    } finally {
      clearStallTimer();
      signal?.removeEventListener('abort', onOuterAbort);
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          // ignore reader cancel failure
        }
      }
    }
  }
}
