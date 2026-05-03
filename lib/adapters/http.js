import utils from '../utils.js';
import settle from '../core/settle.js';
import buildFullPath from '../core/buildFullPath.js';
import buildURL from '../helpers/buildURL.js';
import { getProxyForUrl } from 'proxy-from-env';
import http from 'http';
import https from 'https';
import http2 from 'http2';
import util from 'util';
import { resolve as resolvePath } from 'path';
import followRedirects from 'follow-redirects';
import zlib from 'zlib';
import { VERSION } from '../env/data.js';
import transitionalDefaults from '../defaults/transitional.js';
import AxiosError from '../core/AxiosError.js';
import CanceledError from '../cancel/CanceledError.js';
import platform from '../platform/index.js';
import fromDataURI from '../helpers/fromDataURI.js';
import stream from 'stream';
import AxiosHeaders from '../core/AxiosHeaders.js';
import AxiosTransformStream from '../helpers/AxiosTransformStream.js';
import { EventEmitter } from 'events';
import formDataToStream from '../helpers/formDataToStream.js';
import readBlob from '../helpers/readBlob.js';
import ZlibHeaderTransformStream from '../helpers/ZlibHeaderTransformStream.js';
import callbackify from '../helpers/callbackify.js';
import shouldBypassProxy from '../helpers/shouldBypassProxy.js';
import {
  progressEventReducer,
  progressEventDecorator,
  asyncDecorator,
} from '../helpers/progressEventReducer.js';
import estimateDataURLDecodedBytes from '../helpers/estimateDataURLDecodedBytes.js';

const zlibOptions = {
  flush: zlib.constants.Z_SYNC_FLUSH,
  finishFlush: zlib.constants.Z_SYNC_FLUSH,
};

const brotliOptions = {
  flush: zlib.constants.BROTLI_OPERATION_FLUSH,
  finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
};

const isBrotliSupported = utils.isFunction(zlib.createBrotliDecompress);

const { http: httpFollow, https: httpsFollow } = followRedirects;

const isHttps = /https:?/;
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

// Symbols used to bind a single 'error' listener to a pooled socket and track
// the request currently owning that socket across keep-alive reuse (issue #10780).
const kAxiosSocketListener = Symbol('axios.http.socketListener');
const kAxiosCurrentReq = Symbol('axios.http.currentReq');

const supportedProtocols = platform.protocols.map((protocol) => {
  return protocol + ':';
});

// Node's WHATWG URL parser returns `username` and `password` percent-encoded.
// Decode before composing the `auth` option so credentials such as
// `my%40email.com:pass` are sent as `my@email.com:pass`. Falls back to the
// original value for malformed input so a bad encoding never throws.
const decodeURIComponentSafe = (value) => {
  if (!utils.isString(value)) {
    return value;
  }

  try {
    return decodeURIComponent(value);
  } catch (error) {
    return value;
  }
};

const flushOnFinish = (stream, [throttled, flush]) => {
  stream.on('end', flush).on('error', flush);

  return throttled;
};

function findMatchingSession(authoritySessions, options) {
  const len = authoritySessions.length;
  for (let i = 0; i < len; i++) {
    const [sessionHandle, sessionOptions] = authoritySessions[i];
    if (
      !sessionHandle.destroyed &&
      !sessionHandle.closed &&
      util.isDeepStrictEqual(sessionOptions, options)
    ) {
      return sessionHandle;
    }
  }
  return null;
}

function createSessionRemover(sessions, authority) {
  let removed;
  let authoritySessions;

  return function removeSession(session) {
    if (removed) {
      return;
    }

    removed = true;

    const entries = authoritySessions;
    const len = entries.length;
    let i = len;

    while (i--) {
      if (entries[i][0] === session) {
        if (len === 1) {
          delete sessions[authority];
        } else {
          entries.splice(i, 1);
        }
        if (!session.closed) {
          session.close();
        }
        return;
      }
    }
  };
}

function wrapSessionRequest(session, sessionTimeout, removeSession) {
  const originalRequestFn = session.request;
  let timer;
  let streamsCount = 0;

  session.request = function () {
    const stream = originalRequestFn.apply(this, arguments);

    streamsCount++;

    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    stream.once('close', () => {
      if (!--streamsCount) {
        timer = setTimeout(() => {
          timer = null;
          removeSession();
        }, sessionTimeout);
      }
    });

    return stream;
  };
}

class Http2Sessions {
  constructor() {
    this.sessions = Object.create(null);
  }

  getSession(authority, options) {
    options = {
      sessionTimeout: 1000,
      ...options
    };

    let authoritySessions = this.sessions[authority];

    if (authoritySessions) {
      const existingSession = findMatchingSession(authoritySessions, options);
      if (existingSession) {
        return existingSession;
      }
    }

    const session = http2.connect(authority, options);

    const removeSession = createSessionRemover(this.sessions, authority);

    const { sessionTimeout } = options;

    if (sessionTimeout != null) {
      wrapSessionRequest(session, sessionTimeout, removeSession);
    }

    session.once('close', removeSession);

    const entry = [session, options];

    if (authoritySessions) {
      authoritySessions.push(entry);
    } else {
      authoritySessions = this.sessions[authority] = [entry];
    }

    return session;
  }
}

const http2Sessions = new Http2Sessions();

/**
 * If the proxy or config beforeRedirects functions are defined, call them with the options
 * object.
 *
 * @param {Object<string, any>} options - The options object that was passed to the request.
 *
 * @returns {Object<string, any>}
 */
function dispatchBeforeRedirect(options, responseDetails, requestDetails) {
  if (options.beforeRedirects.proxy) {
    options.beforeRedirects.proxy(options);
  }
  if (options.beforeRedirects.config) {
    options.beforeRedirects.config(options, responseDetails, requestDetails);
  }
}

function shouldUseProxy(configProxy, location) {
  if (configProxy || configProxy === false) {
    return configProxy;
  }

  const proxyUrl = getProxyForUrl(location);
  if (proxyUrl && !shouldBypassProxy(location)) {
    return new URL(proxyUrl);
  }

  return null;
}

function removeProxyAuthHeaders(options) {
  if (!options.headers) return;

  for (const name of Object.keys(options.headers)) {
    if (name.toLowerCase() === 'proxy-authorization') {
      delete options.headers[name];
    }
  }
}

function readProxyField(proxy, key) {
  const isProxyURL = proxy instanceof URL;
  return isProxyURL || utils.hasOwnProp(proxy, key) ? proxy[key] : undefined;
}

function resolveProxyAuth(proxy) {
  const proxyUsername = readProxyField(proxy, 'username');
  const proxyPassword = readProxyField(proxy, 'password');
  let proxyAuth = utils.hasOwnProp(proxy, 'auth') ? proxy.auth : undefined;

  if (proxyUsername) {
    proxyAuth = (proxyUsername || '') + ':' + (proxyPassword || '');
  }

  if (!proxyAuth) {
    return null;
  }

  const authIsObject = typeof proxyAuth === 'object';
  const authUsername =
    authIsObject && utils.hasOwnProp(proxyAuth, 'username') ? proxyAuth.username : undefined;
  const authPassword =
    authIsObject && utils.hasOwnProp(proxyAuth, 'password') ? proxyAuth.password : undefined;
  const validProxyAuth = Boolean(authUsername || authPassword);

  if (validProxyAuth) {
    return (authUsername || '') + ':' + (authPassword || '');
  } else if (authIsObject) {
    throw new AxiosError('Invalid proxy authorization', AxiosError.ERR_BAD_OPTION, { proxy });
  }

  return proxyAuth;
}

function setProxyAuthHeader(options, proxyAuth) {
  const base64 = Buffer.from(proxyAuth, 'utf8').toString('base64');
  options.headers['Proxy-Authorization'] = 'Basic ' + base64;
}

function ensureHostHeader(options) {
  let hasUserHostHeader = false;
  for (const name of Object.keys(options.headers)) {
    if (name.toLowerCase() === 'host') {
      hasUserHostHeader = true;
      break;
    }
  }
  if (!hasUserHostHeader) {
    options.headers.host = options.hostname + (options.port ? ':' + options.port : '');
  }
}

function applyProxySettings(options, proxy, location) {
  const proxyAuth = resolveProxyAuth(proxy);

  if (proxyAuth) {
    setProxyAuthHeader(options, proxyAuth);
  }

  ensureHostHeader(options);

  const proxyHost = readProxyField(proxy, 'hostname') || readProxyField(proxy, 'host');
  options.hostname = proxyHost;
  options.host = proxyHost;
  options.port = readProxyField(proxy, 'port');
  options.path = location;
  const proxyProtocol = readProxyField(proxy, 'protocol');
  if (proxyProtocol) {
    options.protocol = proxyProtocol.includes(':') ? proxyProtocol : `${proxyProtocol}:`;
  }
}

/**
 * If the proxy or config afterRedirects functions are defined, call them with the options
 *
 * @param {http.ClientRequestArgs} options
 * @param {AxiosProxyConfig} configProxy configuration from Axios options object
 * @param {string} location
 *
 * @returns {http.ClientRequestArgs}
 */
function setProxy(options, configProxy, location, isRedirect) {
  const proxy = shouldUseProxy(configProxy, location);

  if (isRedirect) {
    removeProxyAuthHeaders(options);
  }

  if (proxy) {
    applyProxySettings(options, proxy, location);
  }

  options.beforeRedirects.proxy = function beforeRedirect(redirectOptions) {
    setProxy(redirectOptions, configProxy, redirectOptions.href, true);
  };
}

const isHttpAdapterSupported =
  typeof process !== 'undefined' && utils.kindOf(process) === 'process';

// temporary hotfix

const wrapAsync = (asyncExecutor) => {
  return new Promise((resolve, reject) => {
    let onDone;
    let isDone;

    const done = (value, isRejected) => {
      if (isDone) return;
      isDone = true;
      onDone?.(value, isRejected);
    };

    const _resolve = (value) => {
      done(value);
      resolve(value);
    };

    const _reject = (reason) => {
      done(reason, true);
      reject(reason);
    };

    asyncExecutor(_resolve, _reject, (onDoneHandler) => (onDone = onDoneHandler)).catch(_reject);
  });
};

const resolveFamily = ({ address, family }) => {
  if (!utils.isString(address)) {
    throw TypeError('address must be a string');
  }
  return {
    address,
    family: family || (address.indexOf('.') < 0 ? 6 : 4),
  };
};

const buildAddressEntry = (address, family) =>
  resolveFamily(utils.isObject(address) ? address : { address, family });

const http2Transport = {
  request(options, cb) {
    const authority =
      options.protocol +
      '//' +
      options.hostname +
      ':' +
      (options.port || (options.protocol === 'https:' ? 443 : 80));

    const { http2Options, headers } = options;

    const session = http2Sessions.getSession(authority, http2Options);

    const { HTTP2_HEADER_SCHEME, HTTP2_HEADER_METHOD, HTTP2_HEADER_PATH, HTTP2_HEADER_STATUS } =
      http2.constants;

    const http2Headers = {
      [HTTP2_HEADER_SCHEME]: options.protocol.replace(':', ''),
      [HTTP2_HEADER_METHOD]: options.method,
      [HTTP2_HEADER_PATH]: options.path,
    };

    utils.forEach(headers, (header, name) => {
      name.charAt(0) !== ':' && (http2Headers[name] = header);
    });

    const req = session.request(http2Headers);

    req.once('response', (responseHeaders) => {
      const response = req; //duplex

      responseHeaders = { ...responseHeaders };

      const status = responseHeaders[HTTP2_HEADER_STATUS];

      delete responseHeaders[HTTP2_HEADER_STATUS];

      response.headers = responseHeaders;

      response.statusCode = +status;

      cb(response);
    });

    return req;
  },
};

function handleDataProtocol(config, resolve, reject, method, responseType, responseEncoding) {
  if (config.maxContentLength > -1) {
    const dataUrl = String(config.url || buildFullPath(config.baseURL, config.url, config.allowAbsoluteUrls) || '');
    const estimated = estimateDataURLDecodedBytes(dataUrl);

    if (estimated > config.maxContentLength) {
      return reject(
        new AxiosError(
          'maxContentLength size of ' + config.maxContentLength + ' exceeded',
          AxiosError.ERR_BAD_RESPONSE,
          config
        )
      );
    }
  }

  if (method !== 'GET') {
    return settle(resolve, reject, {
      status: 405,
      statusText: 'method not allowed',
      headers: {},
      config,
    });
  }

  let convertedData;

  try {
    convertedData = fromDataURI(config.url, responseType === 'blob', {
      Blob: config.env?.Blob,
    });
  } catch (err) {
    throw AxiosError.from(err, AxiosError.ERR_BAD_REQUEST, config);
  }

  if (responseType === 'text') {
    convertedData = convertedData.toString(responseEncoding);

    if (!responseEncoding || responseEncoding === 'utf8') {
      convertedData = utils.stripBOM(convertedData);
    }
  } else if (responseType === 'stream') {
    convertedData = stream.Readable.from(convertedData);
  }

  return settle(resolve, reject, {
    data: convertedData,
    status: 200,
    statusText: 'OK',
    headers: new AxiosHeaders(),
    config,
  });
}

function prepareFormData(data, headers, own) {
  if (utils.isSpecCompliantForm(data)) {
    const userBoundary = headers.getContentType(/boundary=([-_\w\d]{10,70})/i);

    return formDataToStream(
      data,
      (formHeaders) => {
        headers.set(formHeaders);
      },
      {
        tag: `axios-${VERSION}-boundary`,
        boundary: userBoundary?.[1],
      }
    );
  } else if (
    utils.isFormData(data) &&
    utils.isFunction(data.getHeaders) &&
    data.getHeaders !== Object.prototype.getHeaders
  ) {
    setFormDataHeaders(headers, data.getHeaders(), own('formDataHeaderPolicy'));

    if (!headers.hasContentLength()) {
      try {
        const knownLength = await util.promisify(data.getLength).call(data);
        Number.isFinite(knownLength) &&
          knownLength >= 0 &&
          headers.setContentLength(knownLength);
        /*eslint no-empty:0*/
      } catch (e) {}
    }
  }
  return data;
}

async function prepareData(data, headers, config, own) {
  data = await prepareFormData(data, headers, own);

  if (utils.isBlob(data) || utils.isFile(data)) {
    data.size && headers.setContentType(data.type || 'application/octet-stream');
    headers.setContentLength(data.size || 0);
    return stream.Readable.from(readBlob(data));
  } else if (data && !utils.isStream(data)) {
    if (Buffer.isBuffer(data)) {
      // Nothing to do...
    } else if (utils.isArrayBuffer(data)) {
      data = Buffer.from(new Uint8Array(data));
    } else if (utils.isString(data)) {
      data = Buffer.from(data, 'utf-8');
    } else {
      throw new AxiosError(
        'Data after transformation must be a string, an ArrayBuffer, a Buffer, or a Stream',
        AxiosError.ERR_BAD_REQUEST,
        config
      );
    }

    headers.setContentLength(data.length, false);

    if (config.maxBodyLength > -1 && data.length > config.maxBodyLength) {
      throw new AxiosError(
        'Request body larger than maxBodyLength limit',
        AxiosError.ERR_BAD_REQUEST,
        config
      );
    }
  }

  return data;
}

function applyUploadProgress(data, headers, onUploadProgress, maxUploadRate) {
  const contentLength = utils.toFiniteNumber(headers.getContentLength());

  if (data && (onUploadProgress || maxUploadRate)) {
    if (!utils.isStream(data)) {
      data = stream.Readable.from(data, { objectMode: false });
    }

    data = stream.pipeline(
      [
        data,
        new AxiosTransformStream({
          maxRate: utils.toFiniteNumber(maxUploadRate),
        }),
      ],
      utils.noop
    );

    if (onUploadProgress) {
      data.on(
        'progress',
        flushOnFinish(
          data,
          progressEventDecorator(
            contentLength,
            progressEventReducer(asyncDecorator(onUploadProgress), false, 3)
          )
        )
      );
    }
  }

  return data;
}

function buildAuth(config, parsed) {
  const configAuth = config.auth;
  if (configAuth) {
    const username = configAuth.username || '';
    const password = configAuth.password || '';
    return username + ':' + password;
  }

  if (parsed.username) {
    const urlUsername = decodeURIComponentSafe(parsed.username);
    const urlPassword = decodeURIComponentSafe(parsed.password);
    return urlUsername + ':' + urlPassword;
  }

  return null;
}

function createRequestOptions(config, parsed, headers, auth, path, lookup, family, http2Options) {
  const method = config.method.toUpperCase();

  const options = {
    ...Object.create(null),
    path,
    method: method,
    headers: headers.toJSON(),
    agents: { http: config.httpAgent, https: config.httpsAgent },
    auth,
    protocol: parsed.protocol || supportedProtocols[0],
    family,
    beforeRedirect: dispatchBeforeRedirect,
    beforeRedirects: Object.create(null),
    http2Options,
  };

  if (!utils.isUndefined(lookup)) {
    options.lookup = lookup;
  }

  return options;
}

function configureSocketPath(options, config, reject) {
  if (typeof config.socketPath !== 'string') {
    return reject(
      new AxiosError('socketPath must be a string', AxiosError.ERR_BAD_OPTION_VALUE, config)
    );
  }

  if (config.allowedSocketPaths != null) {
    const allowed = Array.isArray(config.allowedSocketPaths)
      ? config.allowedSocketPaths
      : [config.allowedSocketPaths];

    const resolvedSocket = resolvePath(config.socketPath);
    const isAllowed = allowed.some(
      (entry) => typeof entry === 'string' && resolvePath(entry) === resolvedSocket
    );

    if (!isAllowed) {
      return reject(
        new AxiosError(
          `socketPath "${config.socketPath}" is not permitted by allowedSocketPaths`,
          AxiosError.ERR_BAD_OPTION_VALUE,
          config
        )
      );
    }
  }

  options.socketPath = config.socketPath;
  return true;
}

function configureHostAndProxy(options, config, parsed) {
  options.hostname = parsed.hostname.startsWith('[')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  options.port = parsed.port;
  setProxy(
    options,
    config.proxy,
    parsed.protocol + '//' + parsed.hostname + (parsed.port ? ':' + parsed.port : '') + options.path
  );
}

function selectTransport(config, options, isHttp2, own) {
  const isHttpsRequest = isHttps.test(options.protocol);
  options.agent = isHttpsRequest ? config.httpsAgent : config.httpAgent;

  if (isHttp2) {
    return http2Transport;
  }

  const configTransport = own('transport');
  if (configTransport) {
    return { transport: configTransport, isNative: false };
  }

  if (config.maxRedirects === 0) {
    return { transport: isHttpsRequest ? https : http, isNative: true };
  }

  if (config.maxRedirects) {
    options.maxRedirects = config.maxRedirects;
  }

  const configBeforeRedirect = own('beforeRedirect');
  if (configBeforeRedirect) {
    options.beforeRedirects.config = configBeforeRedirect;
  }

  return { transport: isHttpsRequest ? httpsFollow : httpFollow, isNative: false };
}

function setupDecompression(res, method, config, streams) {
  if (config.decompress !== false && res.headers['content-encoding']) {
    if (method === 'HEAD' || res.statusCode === 204) {
      delete res.headers['content-encoding'];
    }

    const encoding = (res.headers['content-encoding'] || '').toLowerCase();
    switch (encoding) {
      /*eslint default-case:0*/
      case 'gzip':
      case 'x-gzip':
      case 'compress':
      case 'x-compress':
        streams.push(zlib.createUnzip(zlibOptions));
        delete res.headers['content-encoding'];
        break;
      case 'deflate':
        streams.push(new ZlibHeaderTransformStream());
        streams.push(zlib.createUnzip(zlibOptions));
        delete res.headers['content-encoding'];
        break;
      case 'br':
        if (isBrotliSupported) {
          streams.push(zlib.createBrotliDecompress(brotliOptions));
          delete res.headers['content-encoding'];
        }
    }
  }
}

function createStreamResponse(config, responseStream, lastRequest, resolve, reject) {
  if (config.maxContentLength > -1) {
    const limit = config.maxContentLength;
    const source = responseStream;
    async function* enforceMaxContentLength() {
      let totalResponseBytes = 0;
      for await (const chunk of source) {
        totalResponseBytes += chunk.length;
        if (totalResponseBytes > limit) {
          throw new AxiosError(
            'maxContentLength size of ' + limit + ' exceeded',
            AxiosError.ERR_BAD_RESPONSE,
            config,
            lastRequest
          );
        }
        yield chunk;
      }
    }
    responseStream = stream.Readable.from(enforceMaxContentLength(), {
      objectMode: false,
    });
  }

  const response = {
    status: res.statusCode,
    statusText: res.statusMessage,
    headers: new AxiosHeaders(res.headers),
    config,
    request: lastRequest,
    data: responseStream,
  };

  settle(resolve, reject, response);
}

function handleBufferedResponse(responseStream, config, lastRequest, resolve, reject, response, rejected, abort) {
  const responseBuffer = [];
  let totalResponseBytes = 0;

  responseStream.on('data', function handleStreamData(chunk) {
    responseBuffer.push(chunk);
    totalResponseBytes += chunk.length;

    if (config.maxContentLength > -1 && totalResponseBytes > config.maxContentLength) {
      rejected = true;
      responseStream.destroy();
      abort(
        new AxiosError(
          'maxContentLength size of ' + config.maxContentLength + ' exceeded',
          AxiosError.ERR_BAD_RESPONSE,
          config,
          lastRequest
        )
      );
    }
  });

  responseStream.on('aborted', function handlerStreamAborted() {
    if (rejected) {
      return;
    }

    const err = new AxiosError(
      'stream has been aborted',
      AxiosError.ERR_BAD_RESPONSE,
      config,
      lastRequest,
      response
    );
    responseStream.destroy(err);
    reject(err);
  });

  responseStream.on('error', function handleStreamError(err) {
    if (rejected) return;
    reject(AxiosError.from(err, null, config, lastRequest, response));
  });

  responseStream.on('end', function handleStreamEnd() {
    try {
      let responseData =
        responseBuffer.length === 1 ? responseBuffer[0] : Buffer.concat(responseBuffer);
      if (config.responseType !== 'arraybuffer') {
        responseData = responseData.toString(config.responseEncoding);
        if (!config.responseEncoding || config.responseEncoding === 'utf8') {
          responseData = utils.stripBOM(responseData);
        }
      }
      response.data = responseData;
    } catch (err) {
      return reject(AxiosError.from(err, null, config, response.request, response));
    }
    settle(resolve, reject, response);
  });
}

function handleResponse(res, config, req, resolve, reject, onDownloadProgress, maxDownloadRate, responseType, abort, rejected, clearConnectPhaseTimer) {
  clearConnectPhaseTimer();

  if (req.destroyed) return;

  const streams = [res];

  const responseLength = utils.toFiniteNumber(res.headers['content-length']);

  if (onDownloadProgress || maxDownloadRate) {
    const transformStream = new AxiosTransformStream({
      maxRate: utils.toFiniteNumber(maxDownloadRate),
    });

    if (onDownloadProgress) {
      transformStream.on(
        'progress',
        flushOnFinish(
          transformStream,
          progressEventDecorator(
            responseLength,
            progressEventReducer(asyncDecorator(onDownloadProgress), true, 3)
          )
        )
      );
    }

    streams.push(transformStream);
  }

  let responseStream = res;
  const lastRequest = res.req || req;

  setupDecompression(res, config.method.toUpperCase(), config, streams);

  responseStream = streams.length > 1 ? stream.pipeline(streams, utils.noop) : streams[0];

  const response = {
    status: res.statusCode,
    statusText: res.statusMessage,
    headers: new AxiosHeaders(res.headers),
    config,
    request: lastRequest,
  };

  if (responseType === 'stream') {
    createStreamResponse(config, responseStream, lastRequest, resolve, reject);
  } else {
    handleBufferedResponse(responseStream, config, lastRequest, resolve, reject, response, rejected, abort);
  }
}

function setupRequestTimeout(config, req, abort, isDone, createTimeoutError, isNativeTransport, connectPhaseTimer) {
  if (!config.timeout) {
    req.setTimeout(0);
    return;
  }

  const timeout = parseInt(config.timeout, 10);

  if (Number.isNaN(timeout)) {
    abort(
      new AxiosError(
        'error trying to parse `config.timeout` to int',
        AxiosError.ERR_BAD_OPTION_VALUE,
        config,
        req
      )
    );
    return;
  }

  const handleTimeout = function handleTimeout() {
    if (isDone) return;
    abort(createTimeoutError());
  };

  if (isNativeTransport && timeout > 0) {
    connectPhaseTimer = setTimeout(handleTimeout, timeout);
  }

  req.setTimeout(timeout, handleTimeout);
}

function handleStreamUpload(data, config, req, abort) {
  let ended = false;
  let errored = false;

  data.on('end', () => {
    ended = true;
  });

  data.once('error', (err) => {
    errored = true;
    req.destroy(err);
  });

  data.on('close', () => {
    if (!ended && !errored) {
      abort(new CanceledError('Request stream has been aborted', config, req));
    }
  });

  let uploadStream = data;
  if (config.maxBodyLength > -1 && config.maxRedirects === 0) {
    const limit = config.maxBodyLength;
    let bytesSent = 0;
    uploadStream = stream.pipeline(
      [
        data,
        new stream.Transform({
          transform(chunk, _enc, cb) {
            bytesSent += chunk.length;