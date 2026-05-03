import utils from '../utils.js';
import httpAdapter from './http.js';
import xhrAdapter from './xhr.js';
import * as fetchAdapter from './fetch.js';
import AxiosError from '../core/AxiosError.js';

/**
 * Known adapters mapping.
 * Provides environment-specific adapters for Axios:
 * - `http` for Node.js
 * - `xhr` for browsers
 * - `fetch` for fetch API-based requests
 *
 * @type {Object<string, Function|Object>}
 */
const knownAdapters = {
  http: httpAdapter,
  xhr: xhrAdapter,
  fetch: {
    get: fetchAdapter.getFetch,
  },
};

// Assign adapter names for easier debugging and identification
utils.forEach(knownAdapters, (fn, value) => {
  if (fn) {
    try {
      // Null-proto descriptors so a polluted Object.prototype.get cannot turn
      // these data descriptors into accessor descriptors on the way in.
      Object.defineProperty(fn, 'name', { __proto__: null, value });
    } catch (e) {
      // eslint-disable-next-line no-empty
    }
    Object.defineProperty(fn, 'adapterName', { __proto__: null, value });
  }
});

/**
 * Render a rejection reason string for unknown or unsupported adapters
 *
 * @param {string} reason
 * @returns {string}
 */
const renderReason = (reason) => `- ${reason}`;

/**
 * Check if the adapter is resolved (function, null, or false)
 *
 * @param {Function|null|false} adapter
 * @returns {boolean}
 */
const isResolvedHandle = (adapter) =>
  utils.isFunction(adapter) || adapter === null || adapter === false;

/**
 * Resolve adapter from known adapters by name
 *
 * @param {string} nameOrAdapter
 * @returns {{adapter: Function|Object|undefined, id: string}}
 */
function resolveAdapterByName(nameOrAdapter) {
  const id = String(nameOrAdapter).toLowerCase();
  const adapter = knownAdapters[id];
  
  if (adapter === undefined) {
    throw new AxiosError(`Unknown adapter '${id}'`);
  }
  
  return { adapter, id };
}

/**
 * Try to get a functional adapter from the adapter object
 *
 * @param {Function|Object} adapter
 * @param {Object} config
 * @returns {Function|null|false}
 */
function getFunctionalAdapter(adapter, config) {
  if (utils.isFunction(adapter)) {
    return adapter;
  }
  
  if (adapter && adapter.get) {
    return adapter.get(config);
  }
  
  return null;
}

/**
 * Build error message for no suitable adapter
 *
 * @param {Object} rejectedReasons
 * @param {number} length
 * @returns {string}
 */
function buildErrorMessage(rejectedReasons, length) {
  const reasons = Object.entries(rejectedReasons).map(
    ([id, state]) =>
      `adapter ${id} ` +
      (state === false ? 'is not supported by the environment' : 'is not available in the build')
  );

  let suffix;
  if (!length) {
    suffix = 'as no adapter specified';
  } else if (reasons.length > 1) {
    suffix = 'since :\n' + reasons.map(renderReason).join('\n');
  } else {
    suffix = ' ' + renderReason(reasons[0]);
  }

  return `There is no suitable adapter to dispatch the request ` + suffix;
}

/**
 * Get the first suitable adapter from the provided list.
 * Tries each adapter in order until a supported one is found.
 * Throws an AxiosError if no adapter is suitable.
 *
 * @param {Array<string|Function>|string|Function} adapters - Adapter(s) by name or function.
 * @param {Object} config - Axios request configuration
 * @throws {AxiosError} If no suitable adapter is available
 * @returns {Function} The resolved adapter function
 */
function getAdapter(adapters, config) {
  adapters = utils.isArray(adapters) ? adapters : [adapters];

  const { length } = adapters;
  let nameOrAdapter;
  let adapter;

  const rejectedReasons = {};

  for (let i = 0; i < length; i++) {
    nameOrAdapter = adapters[i];
    let id;

    adapter = nameOrAdapter;

    if (!isResolvedHandle(nameOrAdapter)) {
      const resolved = resolveAdapterByName(nameOrAdapter);
      adapter = resolved.adapter;
      id = resolved.id;
    }

    const functionalAdapter = getFunctionalAdapter(adapter, config);
    
    if (functionalAdapter) {
      adapter = functionalAdapter;
      break;
    }

    rejectedReasons[id || '#' + i] = adapter;
  }

  if (!adapter) {
    const errorMessage = buildErrorMessage(rejectedReasons, length);
    throw new AxiosError(errorMessage, 'ERR_NOT_SUPPORT');
  }

  return adapter;
}

/**
 * Exports Axios adapters and utility to resolve an adapter
 */
export default {
  /**
   * Resolve an adapter from a list of adapter names or functions.
   * @type {Function}
   */
  getAdapter,

  /**
   * Exposes all known adapters
   * @type {Object<string, Function|Object>}
   */
  adapters: knownAdapters,
};