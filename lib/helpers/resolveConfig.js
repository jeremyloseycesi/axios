import platform from '../platform/index.js';
import utils from '../utils.js';
import isURLSameOrigin from './isURLSameOrigin.js';
import cookies from './cookies.js';
import buildFullPath from '../core/buildFullPath.js';
import mergeConfig from '../core/mergeConfig.js';
import AxiosHeaders from '../core/AxiosHeaders.js';
import buildURL from './buildURL.js';

const FORM_DATA_CONTENT_HEADERS = ['content-type', 'content-length'];

function setFormDataHeaders(headers, formHeaders, policy) {
  if (policy !== 'content-only') {
    headers.set(formHeaders);
    return;
  }

  Object.entries(formHeaders).forEach(([key, val]) => {
    if (FORM_DATA_CONTENT_HEADERS.includes(key.toLowerCase())) {
      headers.set(key, val);
    }
  });
}

/**
 * Encode a UTF-8 string to a Latin-1 byte string for use with btoa().
 * This is a modern replacement for the deprecated unescape(encodeURIComponent(str)) pattern.
 *
 * @param {string} str The string to encode
 *
 * @returns {string} UTF-8 bytes as a Latin-1 string
 */
const encodeUTF8 = (str) =>
  encodeURIComponent(str).replace(/%([0-9A-F]{2})/gi, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16))
  );

/**
 * Handle HTTP basic authentication by setting the Authorization header
 *
 * @param {AxiosHeaders} headers The headers object
 * @param {Object} auth The auth configuration
 */
function handleBasicAuth(headers, auth) {
  if (!auth) return;
  
  headers.set(
    'Authorization',
    'Basic ' +
      btoa((auth.username || '') + ':' + (auth.password ? encodeUTF8(auth.password) : ''))
  );
}

/**
 * Handle FormData headers based on platform and configuration
 *
 * @param {AxiosHeaders} headers The headers object
 * @param {*} data The request data
 * @param {Function} own Function to get own properties
 */
function handleFormDataHeaders(headers, data, own) {
  if (!utils.isFormData(data)) return;

  if (platform.hasStandardBrowserEnv || platform.hasStandardBrowserWebWorkerEnv) {
    headers.setContentType(undefined); // browser handles it
  } else if (utils.isFunction(data.getHeaders)) {
    // Node.js FormData (like form-data package)
    setFormDataHeaders(headers, data.getHeaders(), own('formDataHeaderPolicy'));
  }
}

/**
 * Handle XSRF token for standard browser environments
 *
 * @param {AxiosHeaders} headers The headers object
 * @param {Object} newConfig The configuration object
 * @param {*} withXSRFToken The XSRF token configuration
 * @param {string} xsrfHeaderName The XSRF header name
 * @param {string} xsrfCookieName The XSRF cookie name
 */
function handleXSRFToken(headers, newConfig, withXSRFToken, xsrfHeaderName, xsrfCookieName) {
  if (!platform.hasStandardBrowserEnv) return;

  let shouldSendToken = withXSRFToken;
  
  if (utils.isFunction(withXSRFToken)) {
    shouldSendToken = withXSRFToken(newConfig);
  }

  // Strict boolean check — prevents proto-pollution gadgets (e.g. Object.prototype.withXSRFToken = 1)
  // and misconfigurations (e.g. "false") from short-circuiting the same-origin check and leaking
  // the XSRF token cross-origin.
  const shouldSendXSRF =
    shouldSendToken === true || (shouldSendToken == null && isURLSameOrigin(newConfig.url));

  if (shouldSendXSRF) {
    const xsrfValue = xsrfHeaderName && xsrfCookieName && cookies.read(xsrfCookieName);

    if (xsrfValue) {
      headers.set(xsrfHeaderName, xsrfValue);
    }
  }
}

export default (config) => {
  const newConfig = mergeConfig({}, config);

  // Read only own properties to prevent prototype pollution gadgets
  // (e.g. Object.prototype.baseURL = 'https://evil.com').
  const own = (key) => (utils.hasOwnProp(newConfig, key) ? newConfig[key] : undefined);

  const data = own('data');
  const withXSRFToken = own('withXSRFToken');
  const xsrfHeaderName = own('xsrfHeaderName');
  const xsrfCookieName = own('xsrfCookieName');
  let headers = own('headers');
  const auth = own('auth');
  const baseURL = own('baseURL');
  const allowAbsoluteUrls = own('allowAbsoluteUrls');
  const url = own('url');

  newConfig.headers = headers = AxiosHeaders.from(headers);

  newConfig.url = buildURL(
    buildFullPath(baseURL, url, allowAbsoluteUrls),
    config.params,
    config.paramsSerializer
  );

  handleBasicAuth(headers, auth);
  handleFormDataHeaders(headers, data, own);
  handleXSRFToken(headers, newConfig, withXSRFToken, xsrfHeaderName, xsrfCookieName);

  return newConfig;
};