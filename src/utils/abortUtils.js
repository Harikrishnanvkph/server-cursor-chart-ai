/**
 * Shared AbortSignal helpers for LLM requests, web search providers, and bounded image resolution.
 */

export function combineAbortSignals(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timeoutId = null;

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason || new DOMException('Request aborted', 'AbortError'));
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason || new DOMException('Request aborted', 'AbortError'));
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timeoutId = setTimeout(() => {
          controller.abort(new DOMException(`Operation timed out after ${timeoutMs}ms`, 'TimeoutError'));
        }, timeoutMs);
      }
    }
  } else if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      controller.abort(new DOMException(`Operation timed out after ${timeoutMs}ms`, 'TimeoutError'));
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    controller,
    cleanup: () => {
      if (timeoutId) clearTimeout(timeoutId);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    }
  };
}

export function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason || new DOMException('Request aborted', 'AbortError'));
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason || new DOMException('Request aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    Promise.resolve(promise).then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

export function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason || new DOMException('Request aborted', 'AbortError');
  }
}

/**
 * Normalize upstream LLM SDK/fetch errors so caller cancellations stay AbortError (499),
 * upstream timeouts become TimeoutError (504), and HTTP 401/402/429/5xx aren't double-wrapped.
 */
export function classifyAdapterError(serviceLabel, error, parentSignal = null) {
  if (parentSignal?.aborted) {
    const abortErr = new Error('Request cancelled');
    abortErr.name = 'AbortError';
    return abortErr;
  }

  const msg = String(error?.message || '');
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || /timed?\s*out/i.test(msg)) {
    const timeoutErr = new Error(`${serviceLabel} API request timed out after 120 seconds.`);
    timeoutErr.name = 'TimeoutError';
    timeoutErr.status = 504;
    timeoutErr.isEnhanced = true;
    return timeoutErr;
  }

  if (error?.status === 401) {
    const authErr = new Error(`Invalid ${serviceLabel} API key`);
    authErr.status = 401;
    authErr.isEnhanced = true;
    return authErr;
  }
  if (error?.status === 402) {
    const billingErr = new Error(`${serviceLabel} insufficient credits`);
    billingErr.status = 402;
    billingErr.isEnhanced = true;
    return billingErr;
  }
  if (error?.status === 429) {
    const rateErr = new Error(`${serviceLabel} API rate limit exceeded. Please try again in a moment.`);
    rateErr.status = 429;
    rateErr.isEnhanced = true;
    return rateErr;
  }
  if (error?.status >= 500) {
    const serverErr = new Error(`${serviceLabel} API server error. Please try again later.`);
    serverErr.status = error.status;
    serverErr.isEnhanced = true;
    return serverErr;
  }

  return error;
}
