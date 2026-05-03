import CanceledError from '../cancel/CanceledError.js';
import AxiosError from '../core/AxiosError.js';
import utils from '../utils.js';

const composeSignals = (signals, timeout) => {
  const { length } = (signals = signals ? signals.filter(Boolean) : []);

  if (timeout || length) {
    let controller = new AbortController();

    let aborted;

    const onabort = function (reason) {
      if (!aborted) {
        aborted = true;
        unsubscribe();
        const err = reason instanceof Error ? reason : this.reason;
        controller.abort(createAbortError(err));
      }
    };

    let timer = createTimeoutTimer(timeout, onabort);

    const unsubscribe = () => {
      if (signals) {
        clearTimeoutTimer(timer);
        timer = null;
        unsubscribeSignals(signals, onabort);
        signals = null;
      }
    };

    subscribeSignals(signals, onabort);

    const { signal } = controller;

    signal.unsubscribe = () => utils.asap(unsubscribe);

    return signal;
  }
};

const createAbortError = (err) => {
  if (err instanceof AxiosError) {
    return err;
  }
  const message = err instanceof Error ? err.message : err;
  return new CanceledError(message);
};

const createTimeoutTimer = (timeout, onabort) => {
  if (!timeout) {
    return null;
  }
  return setTimeout(() => {
    const error = new AxiosError(`timeout of ${timeout}ms exceeded`, AxiosError.ETIMEDOUT);
    onabort(error);
  }, timeout);
};

const clearTimeoutTimer = (timer) => {
  if (timer) {
    clearTimeout(timer);
  }
};

const unsubscribeSignals = (signals, onabort) => {
  signals.forEach((signal) => {
    if (signal.unsubscribe) {
      signal.unsubscribe(onabort);
    } else {
      signal.removeEventListener('abort', onabort);
    }
  });
};

const subscribeSignals = (signals, onabort) => {
  signals.forEach((signal) => signal.addEventListener('abort', onabort));
};

export default composeSignals;