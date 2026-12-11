const pino = require('pino');
const config = require('../config/env');

const logger = pino({
  level: config.logLevel,
  base: { component: 'linkedin-meritto' },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'accessToken',
      'clientSecret',
      'secretKey',
      'accessKey',
      'email',
      'mobile',
      'name',
      'body'
    ],
    censor: '[REDACTED]'
  }
});

module.exports = logger;
