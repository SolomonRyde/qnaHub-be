const express = require("express");
const router = express.Router();
const { authenticateToken } = require("../middleware/auth");
const subscriptionController = require("../controllers/subscriptionController");

router.get("/me", authenticateToken, subscriptionController.getSubscription);

module.exports = router;
