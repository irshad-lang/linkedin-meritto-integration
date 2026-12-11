const express = require('express');
const controller = require('../controllers/auth.controller');

const router = express.Router();
router.get('/linkedin', controller.start);
router.get('/linkedin/callback', controller.callback);

module.exports = router;
