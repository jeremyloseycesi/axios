'use strict';

import utils from '../utils.js';
import AxiosError from '../core/AxiosError.js';
// temporary hotfix to avoid circular references until AxiosURLSearchParams is refactored
import PlatformFormData from '../platform/node/classes/FormData.js';

/**
 * Determines if the given thing is a array or js object.
 *
 * @param {string} thing - The object or array to be visited.
 *
 * @returns {boolean}
 */
function isVisitable(thing) {
  return utils.isPlainObject(thing) || utils.isArray(thing);
}

/**
 * It removes the brackets from the end of a string
 *
 * @param {string} key - The key of the parameter.
 *
 * @returns {string} the key without the brackets.
 */
function removeBrackets(key) {
  return utils.endsWith(key, '[]') ? key.slice(0, -2) : key;
}

/**
 * It takes a path, a key, and a boolean, and returns a string
 *
 * @param {string} path - The path to the current key.
 * @param {string} key - The key of the current object being iterated over.
 * @param {string} dots - If true, the key will be rendered with dots instead of brackets.
 *
 * @returns {string} The path to the current key.
 */
function renderKey(path, key, dots) {
  if (!path) return key;
  return path
    .concat(key)
    .map(function each(token, i) {
      // eslint-disable-next-line no-param-reassign
      token = removeBrackets(token);
      return !dots && i ? '[' + token + ']' : token;
    })
    .join(dots ? '.' : '');
}

/**
 * If the array is an array and none of its elements are visitable, then it's a flat array.
 *
 * @param {Array<any>} arr - The array to check
 *
 * @returns {boolean}
 */
function isFlatArray(arr) {
  return utils.isArray(arr) && !arr.some(isVisitable);
}

const predicates = utils.toFlatObject(utils, {}, null, function filter(prop) {
  return /^is[A-Z]/.test(prop);
});

/**
 * Determines the appropriate key format based on indexes option
 *
 * @param {Boolean|null} indexes - The indexes option
 * @param {string} key - The base key
 * @param {number} index - The array index
 * @param {boolean} dots - Whether to use dot notation
 *
 * @returns {string} The formatted key
 */
function getIndexedKey(indexes, key, index, dots) {
  if (indexes === true) {
    return renderKey([key], index, dots);
  }
  if (indexes === null) {
    return key;
  }
  return key + '[]';
}

/**
 * Handles React Native Blob values
 *
 * @param {FormData} formData - The FormData object
 * @param {*} value - The value to check
 * @param {Array} path - The current path
 * @param {string} key - The current key
 * @param {boolean} dots - Whether to use dot notation
 * @param {Function} convertValue - The value converter function
 *
 * @returns {boolean} true if handled, false otherwise
 */
function handleReactNativeBlob(formData, value, path, key, dots, convertValue) {
  if (utils.isReactNative(formData) && utils.isReactNativeBlob(value)) {
    formData.append(renderKey(path, key, dots), convertValue(value));
    return true;
  }
  return false;
}

/**
 * Handles object values with special formatting
 *
 * @param {*} value - The value to check
 * @param {string} key - The current key
 * @param {boolean} metaTokens - Whether to use meta tokens
 *
 * @returns {Object} Object with modified key and value, or null if not handled
 */
function handleObjectFormatting(value, key, metaTokens) {
  if (value && typeof value === 'object' && utils.endsWith(key, '{}')) {
    const newKey = metaTokens ? key : key.slice(0, -2);
    const newValue = JSON.stringify(value);
    return { key: newKey, value: newValue, handled: true };
  }
  return { key, value, handled: false };
}

/**
 * Handles flat array values
 *
 * @param {FormData} formData - The FormData object
 * @param {*} value - The value to check
 * @param {string} key - The current key
 * @param {boolean} dots - Whether to use dot notation
 * @param {Boolean|null} indexes - The indexes option
 * @param {Function} convertValue - The value converter function
 *
 * @returns {boolean} true if handled, false otherwise
 */
function handleFlatArray(formData, value, key, dots, indexes, convertValue) {
  let arr = value;
  const isFlatArrayValue = utils.isArray(value) && isFlatArray(value);
  const isFileListOrBracketKey = (utils.isFileList(value) || utils.endsWith(key, '[]')) && (arr = utils.toArray(value));
  
  if (isFlatArrayValue || isFileListOrBracketKey) {
    const cleanKey = removeBrackets(key);
    
    arr.forEach(function each(el, index) {
      if (!(utils.isUndefined(el) || el === null)) {
        const indexedKey = getIndexedKey(indexes, cleanKey, index, dots);
        formData.append(indexedKey, convertValue(el));
      }
    });
    return true;
  }
  return false;
}

/**
 * Convert a data object to FormData
 *
 * @param {Object} obj
 * @param {?Object} [formData]
 * @param {?Object} [options]
 * @param {Function} [options.visitor]
 * @param {Boolean} [options.metaTokens = true]
 * @param {Boolean} [options.dots = false]
 * @param {?Boolean} [options.indexes = false]
 *
 * @returns {Object}
 **/

/**
 * It converts an object into a FormData object
 *
 * @param {Object<any, any>} obj - The object to convert to form data.
 * @param {string} formData - The FormData object to append to.
 * @param {Object<string, any>} options
 *
 * @returns
 */
function toFormData(obj, formData, options) {
  if (!utils.isObject(obj)) {
    throw new TypeError('target must be an object');
  }

  // eslint-disable-next-line no-param-reassign
  formData = formData || new (PlatformFormData || FormData)();

  // eslint-disable-next-line no-param-reassign
  options = utils.toFlatObject(
    options,
    {
      metaTokens: true,
      dots: false,
      indexes: false,
    },
    false,
    function defined(option, source) {
      // eslint-disable-next-line no-eq-null,eqeqeq
      return !utils.isUndefined(source[option]);
    }
  );

  const metaTokens = options.metaTokens;
  // eslint-disable-next-line no-use-before-define
  const visitor = options.visitor || defaultVisitor;
  const dots = options.dots;
  const indexes = options.indexes;
  const _Blob = options.Blob || (typeof Blob !== 'undefined' && Blob);
  const maxDepth = options.maxDepth === undefined ? 100 : options.maxDepth;
  const useBlob = _Blob && utils.isSpecCompliantForm(formData);

  if (!utils.isFunction(visitor)) {
    throw new TypeError('visitor must be a function');
  }

  function convertValue(value) {
    if (value === null) return '';

    if (utils.isDate(value)) {
      return value.toISOString();
    }

    if (utils.isBoolean(value)) {
      return value.toString();
    }

    if (!useBlob && utils.isBlob(value)) {
      throw new AxiosError('Blob is not supported. Use a Buffer instead.');
    }

    if (utils.isArrayBuffer(value) || utils.isTypedArray(value)) {
      return useBlob && typeof Blob === 'function' ? new Blob([value]) : Buffer.from(value);
    }

    return value;
  }

  /**
   * Default visitor.
   *
   * @param {*} value
   * @param {String|Number} key
   * @param {Array<String|Number>} path
   * @this {FormData}
   *
   * @returns {boolean} return true to visit the each prop of the value recursively
   */
  function defaultVisitor(value, key, path) {
    // Handle React Native Blob
    if (handleReactNativeBlob(formData, value, path, key, dots, convertValue)) {
      return false;
    }

    // Handle non-path object values
    if (!path && typeof value === 'object') {
      // Handle object formatting (e.g., keys ending with '{}')
      const formatted = handleObjectFormatting(value, key, metaTokens);
      if (formatted.handled) {
        key = formatted.key;
        value = formatted.value;
      } else if (handleFlatArray(formData, value, key, dots, indexes, convertValue)) {
        return false;
      }
    }

    if (isVisitable(value)) {
      return true;
    }

    formData.append(renderKey(path, key, dots), convertValue(value));

    return false;
  }

  const stack = [];

  const exposedHelpers = Object.assign(predicates, {
    defaultVisitor,
    convertValue,
    isVisitable,
  });

  function build(value, path, depth = 0) {
    if (utils.isUndefined(value)) return;

    if (depth > maxDepth) {
      throw new AxiosError(
        'Object is too deeply nested (' + depth + ' levels). Max depth: ' + maxDepth,
        AxiosError.ERR_FORM_DATA_DEPTH_EXCEEDED
      );
    }

    if (stack.indexOf(value) !== -1) {
      throw Error('Circular reference detected in ' + path.join('.'));
    }

    stack.push(value);

    utils.forEach(value, function each(el, key) {
      const result =
        !(utils.isUndefined(el) || el === null) &&
        visitor.call(formData, el, utils.isString(key) ? key.trim() : key, path, exposedHelpers);

      if (result === true) {
        build(el, path ? path.concat(key) : [key], depth + 1);
      }
    });

    stack.pop();
  }

  if (!utils.isObject(obj)) {
    throw new TypeError('data must be an object');
  }

  build(obj);

  return formData;
}

export default toFormData;