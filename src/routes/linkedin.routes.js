const express = require('express');
const controller = require('../controllers/linkedin.controller');

const router = express.Router();
router.get('/linkedin', controller.challenge);
router.post(
  '/linkedin',
  express.raw({ type: 'application/json', limit: '256kb' }),
  controller.receive
);

module.exports = router;
