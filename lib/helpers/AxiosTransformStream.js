'use strict';

import stream from 'stream';
import utils from '../utils.js';

const kInternals = Symbol('internals');

class AxiosTransformStream extends stream.Transform {
  constructor(options) {
    options = utils.toFlatObject(
      options,
      {
        maxRate: 0,
        chunkSize: 64 * 1024,
        minChunkSize: 100,
        timeWindow: 500,
        ticksRate: 2,
        samplesCount: 15,
      },
      null,
      (prop, source) => {
        return !utils.isUndefined(source[prop]);
      }
    );

    super({
      readableHighWaterMark: options.chunkSize,
    });

    const internals = (this[kInternals] = {
      timeWindow: options.timeWindow,
      chunkSize: options.chunkSize,
      maxRate: options.maxRate,
      minChunkSize: options.minChunkSize,
      bytesSeen: 0,
      isCaptured: false,
      notifiedBytesLoaded: 0,
      ts: Date.now(),
      bytes: 0,
      onReadCallback: null,
    });

    this.on('newListener', (event) => {
      if (event === 'progress') {
        if (!internals.isCaptured) {
          internals.isCaptured = true;
        }
      }
    });
  }

  _read(size) {
    const internals = this[kInternals];

    if (internals.onReadCallback) {
      internals.onReadCallback();
    }

    return super._read(size);
  }

  _pushChunk(_chunk, _callback) {
    const internals = this[kInternals];
    const bytes = Buffer.byteLength(_chunk);
    internals.bytesSeen += bytes;
    internals.bytes += bytes;

    internals.isCaptured && this.emit('progress', internals.bytesSeen);

    if (this.push(_chunk)) {
      process.nextTick(_callback);
    } else {
      internals.onReadCallback = () => {
        internals.onReadCallback = null;
        process.nextTick(_callback);
      };
    }
  }

  _calculateRateLimit(internals, timeWindow, bytesThreshold) {
    const now = Date.now();
    const passed = now - internals.ts;

    if (!internals.ts || passed >= timeWindow) {
      internals.ts = now;
      const bytesLeft = bytesThreshold - internals.bytes;
      internals.bytes = bytesLeft < 0 ? -bytesLeft : 0;
      return { bytesLeft: bytesThreshold - internals.bytes, passed: 0 };
    }

    return { bytesLeft: bytesThreshold - internals.bytes, passed };
  }

  _splitChunk(_chunk, maxChunkSize, minChunkSize) {
    const chunkSize = Buffer.byteLength(_chunk);
    
    if (maxChunkSize && chunkSize > maxChunkSize && chunkSize - maxChunkSize > minChunkSize) {
      return {
        current: _chunk.subarray(0, maxChunkSize),
        remainder: _chunk.subarray(maxChunkSize)
      };
    }

    return { current: _chunk, remainder: null };
  }

  _transformChunk(_chunk, _callback, internals, config) {
    const { maxRate, timeWindow, bytesThreshold, minChunkSize, readableHighWaterMark } = config;

    if (!maxRate) {
      const { current, remainder } = this._splitChunk(_chunk, readableHighWaterMark, minChunkSize);
      this._pushChunk(
        current,
        remainder ? () => process.nextTick(_callback, null, remainder) : _callback
      );
      return;
    }

    const { bytesLeft, passed } = this._calculateRateLimit(internals, timeWindow, bytesThreshold);

    if (bytesLeft <= 0) {
      setTimeout(() => _callback(null, _chunk), timeWindow - passed);
      return;
    }

    const maxChunkSize = bytesLeft < readableHighWaterMark ? bytesLeft : readableHighWaterMark;
    const { current, remainder } = this._splitChunk(_chunk, maxChunkSize, minChunkSize);

    this._pushChunk(
      current,
      remainder ? () => process.nextTick(_callback, null, remainder) : _callback
    );
  }

  _transform(chunk, encoding, callback) {
    const internals = this[kInternals];
    const maxRate = internals.maxRate;
    const timeWindow = internals.timeWindow;
    const divider = 1000 / timeWindow;
    const bytesThreshold = maxRate / divider;
    const minChunkSize =
      internals.minChunkSize !== false
        ? Math.max(internals.minChunkSize, bytesThreshold * 0.01)
        : 0;

    const config = {
      maxRate,
      timeWindow,
      bytesThreshold,
      minChunkSize,
      readableHighWaterMark: this.readableHighWaterMark
    };

    const transformNextChunk = (err, _chunk) => {
      if (err) {
        return callback(err);
      }

      if (_chunk) {
        this._transformChunk(_chunk, transformNextChunk, internals, config);
      } else {
        callback(null);
      }
    };

    this._transformChunk(chunk, transformNextChunk, internals, config);
  }
}

export default AxiosTransformStream;