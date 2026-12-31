const db = require("../config/db");
const examModel = require("../models/examModel");
const examAttemptModel = require("../models/examAttemptModel");
const userAnswerModel = require("../models/userAnswerModel");
const QuestionModel = require("../models/questionModel");
const User = require("../models/userModel");
const subscriptionModel = require("../models/subscriptionModel");
const subscriptionService = require("../services/subscriptionService");
const quotaService = require("../services/quotaService");
const ExcelJS = require("exceljs"); // Import exceljs

// Pass percentage required to pass the exam (configurable per exam in a future iteration)
// ✅ UPDATED: Pass percentage required to pass the exam changed to 90%
const DEFAULT_PASS_PERCENTAGE = 90;

/**
 * POST /api/exams/:id/start
 * Creates a new exam_attempt record and returns the attemptId.
 * The frontend must store this and pass it in the submit payload.
 */
exports.startExam = async (req, res) => {
  try {
    const examId = parseInt(req.params.id);
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    // 1. Verify exam exists
    const exam = await examModel.getExamById(examId);
    if (!exam) {
      return res
        .status(404)
        .json({ success: false, message: "Exam not found" });
    }
    if (exam.status !== "published") {
      return res
        .status(403)
        .json({ success: false, message: "Exam is not available" });
    }

    // 2. Check referral required (Phase 3 gate)
    const hasReferral = await User.hasReferral(userId);
    if (!hasReferral) {
      return res.status(428).json({
        success: false,
        code: "REFERRAL_REQUIRED",
        message: "Referral details required",
      });
    }

    // 3. Lazy Free-tier fallback if user's paid plan expired before hourly cron (F-10)
    const minTierRequired = exam.min_tier_level || 0;
    let userSubscription = await subscriptionModel.getActiveByUserId(userId);
    if (!userSubscription) {
      await subscriptionService.ensureFreeSubscription(userId, null, {
        note: "Auto-provisioned Free fallback on exam start",
        skipIfBlocked: true,
      });
      userSubscription = await subscriptionModel.getActiveByUserId(userId);
    }

    if (!userSubscription) {
      return res.status(403).json({
        success: false,
        code: "NO_SUBSCRIPTION",
        message: "No active subscription found. Please subscribe to take exams.",
      });
    }

    if (userSubscription.tier_level < minTierRequired) {
      return res.status(403).json({
        success: false,
        code: "TIER_REQUIRED",
        message: `This exam requires ${getTierName(minTierRequired)} subscription`,
        required_tier: minTierRequired,
        user_tier: userSubscription.tier_level,
      });
    }

    // 4. Consume quota + create attempt inside ONE transaction so DB failures never burn quota (F-29c)
    const connection = await db.getConnection();
    let quotaResult;
    let attemptId;

    try {
      await connection.beginTransaction();

      quotaResult = await quotaService.checkAndConsumeQuota(userId, connection, {
        minTierRequired,
      });

      if (!quotaResult.allowed) {
        await connection.rollback();

        if (quotaResult.code === "NO_SUBSCRIPTION") {
          return res.status(403).json({
            success: false,
            code: "NO_SUBSCRIPTION",
            message: "No active subscription found. Please subscribe to take exams.",
          });
        }

        if (quotaResult.code === "TIER_REQUIRED") {
          return res.status(403).json({
            success: false,
            code: "TIER_REQUIRED",
            message: `This exam requires ${getTierName(minTierRequired)} subscription`,
            required_tier: minTierRequired,
            user_tier: quotaResult.tier_level,
          });
        }

        return res.status(403).json({
          success: false,
          code: "QUOTA_EXCEEDED",
          message:
            "Monthly attempt limit reached. Upgrade your plan for more attempts.",
          quota: {
            used: quotaResult.used,
            limit: quotaResult.limit,
            tier_level: quotaResult.tier_level,
          },
        });
      }

      attemptId = await examAttemptModel.createAttempt(
        {
          user_id: userId,
          exam_id: examId,
          total_marks: exam.total_marks,
          subscription_id: quotaResult.subscription_id,
        },
        connection,
      );

      await connection.commit();
    } catch (txErr) {
      await connection.rollback();
      throw txErr;
    } finally {
      connection.release();
    }

    return res.status(201).json({
      success: true,
      attemptId,
      quota: {
        used: quotaResult.used,
        limit: quotaResult.limit,
        remaining: quotaResult.limit - quotaResult.used,
      },
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: "Failed to start exam",
      error: error.message,
    });
  }
};

/**
 * Helper: Get tier name from level
 */
function getTierName(tierLevel) {
  const names = {
    0: "Free",
    1: "Smart Prep",
    2: "Ultimate Success",
  };
  return names[tierLevel] || "Unknown";
}

/**
 * GET /api/v1/exam/:id/eligibility
 * Read-only eligibility check run BEFORE entering fullscreen mode.
 * Does NOT consume quota or create an exam_attempts record.
 */
exports.checkExamEligibility = async (req, res) => {
  try {
    const examId = parseInt(req.params.id, 10);
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (!Number.isInteger(examId) || examId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid exam ID" });
    }

    // 1. Verify exam exists and is published
    const exam = await examModel.getExamById(examId);
    if (!exam) {
      return res
        .status(404)
        .json({ success: false, message: "Exam not found" });
    }
    if (exam.status !== "published") {
      return res
        .status(403)
        .json({ success: false, message: "Exam is not available" });
    }

    // 2. Check referral required
    const hasReferral = await User.hasReferral(userId);
    if (!hasReferral) {
      return res.status(428).json({
        success: false,
        eligible: false,
        code: "REFERRAL_REQUIRED",
        message: "Referral details required",
      });
    }

    // 3. Lazy Free-tier fallback if user's paid plan expired before hourly cron (F-10)
    const minTierRequired = exam.min_tier_level || 0;
    let userSubscription = await subscriptionModel.getActiveByUserId(userId);
    if (!userSubscription) {
      await subscriptionService.ensureFreeSubscription(userId, null, {
        note: "Auto-provisioned Free fallback on eligibility check",
        skipIfBlocked: true,
      });
      userSubscription = await subscriptionModel.getActiveByUserId(userId);
    }

    if (!userSubscription) {
      return res.status(403).json({
        success: false,
        eligible: false,
        code: "NO_SUBSCRIPTION",
        message: "No active subscription found. Please subscribe to take exams.",
      });
    }

    if (userSubscription.tier_level < minTierRequired) {
      return res.status(403).json({
        success: false,
        eligible: false,
        code: "TIER_REQUIRED",
        message: `This exam requires ${getTierName(minTierRequired)} subscription`,
        required_tier: minTierRequired,
        required_tier_name: getTierName(minTierRequired),
        user_tier: userSubscription.tier_level,
      });
    }

    // 4. Read-only quota check (does NOT increment attempts_count)
    const quotaStatus = await quotaService.getQuotaStatus(userId);
    if (quotaStatus.limit > 0 && quotaStatus.used >= quotaStatus.limit) {
      return res.status(403).json({
        success: false,
        eligible: false,
        code: "QUOTA_EXCEEDED",
        message:
          "Monthly attempt limit reached. Upgrade your plan for more attempts.",
        quota: {
          used: quotaStatus.used,
          limit: quotaStatus.limit,
          tier_level: quotaStatus.tier_level,
        },
      });
    }

    return res.json({
      success: true,
      eligible: true,
      required_tier: minTierRequired,
      required_tier_name: getTierName(minTierRequired),
      user_tier: userSubscription.tier_level,
      quota: {
        used: quotaStatus.used,
        limit: quotaStatus.limit,
        remaining: quotaStatus.remaining,
      },
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: "Failed to check exam eligibility",
      error: error.message,
    });
  }
};

/**
 * Helper: Safely parse question_ids JSON stored on exam_attempts.
 */
function parseStoredQuestionIds(raw) {
  if (!raw) return null;
  try {
    const parsed = Array.isArray(raw) ? raw : JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const ids = parsed
      .map((id) => parseInt(id, 10))
      .filter((id) => Number.isInteger(id) && id > 0);
    return ids.length > 0 ? ids : null;
  } catch {
    return null;
  }
}

/**
 * GET /api/exams/:id/questions
 * Returns shuffled questions for an exam WITHOUT correct_answer or explanation.
 * Security: answers are evaluated server-side only.
 */
exports.getExamQuestions = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const examId = parseInt(req.params.id, 10);
    if (!Number.isInteger(examId) || examId <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid exam ID" });
    }

    const exam = await examModel.getExamById(examId);
    if (!exam) {
      return res
        .status(404)
        .json({ success: false, message: "Exam not found" });
    }
    if (exam.status !== "published") {
      return res
        .status(403)
        .json({ success: false, message: "Exam is not available" });
    }

    // F-13: Require an active in_progress attempt owned by this user for this exam
    // (blocks Free/expired/refunded scraping AND prevents paid users from bypassing quota).
    const activeAttempt = await examAttemptModel.getActiveAttempt(
      userId,
      examId,
    );
    if (!activeAttempt) {
      return res.status(403).json({
        success: false,
        code: "NO_ACTIVE_ATTEMPT",
        message: "Start an exam attempt before loading questions.",
      });
    }

    // Reuse persisted question_ids if already assigned for this attempt
    const storedIds = parseStoredQuestionIds(activeAttempt.question_ids);
    let questions;
    if (storedIds) {
      questions = await QuestionModel.getQuestionsByIdsForExam(
        examId,
        storedIds,
      );
    } else {
      // ✅ PASS THE LIMIT: Fetch only 'no_of_questions' randomly selected questions
      questions = await QuestionModel.getQuestionsForExam(
        examId,
        exam.no_of_questions,
      );
      const servedIds = questions.map((q) => q.id);
      if (servedIds.length > 0) {
        await examAttemptModel.saveAttemptQuestionIds(
          activeAttempt.id,
          servedIds,
        );
      }
    }

    return res.json({
      success: true,
      data: questions,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch questions",
      error: error.message,
    });
  }
};

/**
 * POST /api/exams/submit
 * Body:
 * {
 *   attemptId: 45,
 *   answers: { "101": "A", "102": "C", "103": "D" }
 * }
 * Evaluates answers server-side, persists results, and returns the score summary.
 */
exports.submitExam = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    const { attemptId, answers } = req.body;
    if (!attemptId || typeof answers !== "object" || answers === null) {
      return res.status(400).json({
        success: false,
        message: "attemptId and answers are required",
      });
    }
    // 1. Validate attempt exists
    const attempt = await examAttemptModel.getAttemptById(attemptId);
    if (!attempt) {
      return res
        .status(404)
        .json({ success: false, message: "Attempt not found" });
    }
    // 2. Validate ownership
    if (attempt.user_id !== userId) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }
    // 3. Prevent double submission
    if (attempt.status === "submitted") {
      return res.status(409).json({
        success: false,
        message: "Exam already submitted",
      });
    }
    // 4. Fetch exam
    const exam = await examModel.getExamById(attempt.exam_id);
    if (!exam) {
      return res
        .status(404)
        .json({ success: false, message: "Exam not found" });
    }
    // ✅ FIX: The true total questions is defined by the exam configuration,
    // NOT by how many questions the user happened to answer.
    const totalQuestions = exam.no_of_questions;
    // 5. Fetch correct answers (server-side only)
    // Prefer server-persisted question_ids so skipped questions are tracked securely.
    // Fall back to submitted answer keys for legacy attempts created before migration 008.
    const storedQuestionIds = parseStoredQuestionIds(attempt.question_ids);
    const submittedQuestionIds = Object.keys(answers)
      .map((id) => parseInt(id, 10))
      .filter((id) => Number.isInteger(id) && id > 0);
    const questionIds = storedQuestionIds || submittedQuestionIds;
    const correctAnswers = await QuestionModel.getCorrectAnswersForExam(
      attempt.exam_id,
      questionIds,
    );
    // 6. Evaluate answers (preserving served order and recording skipped questions)
    let correct_count = 0;
    let wrong_count = 0;
    const userAnswerRows = [];
    for (const questionId of questionIds) {
      const correctAnswer = correctAnswers[questionId];
      if (!correctAnswer) continue;

      const rawSelected =
        answers[String(questionId)] ?? answers[questionId] ?? null;
      const selectedAnswer =
        typeof rawSelected === "string" && rawSelected.trim()
          ? rawSelected.trim().toUpperCase()
          : null;

      if (selectedAnswer) {
        const isCorrect = selectedAnswer === correctAnswer.toUpperCase();
        if (isCorrect) {
          correct_count++;
        } else {
          wrong_count++;
        }
        userAnswerRows.push({
          attempt_id: attemptId,
          question_id: questionId,
          selected_answer: selectedAnswer,
          is_correct: isCorrect,
        });
      } else {
        userAnswerRows.push({
          attempt_id: attemptId,
          question_id: questionId,
          selected_answer: null,
          is_correct: false,
        });
      }
    }
    // ✅ FIX: Calculate unanswered questions correctly based on the exam's total length
    const validAnsweredCount = correct_count + wrong_count;
    const unanswered_count = Math.max(0, totalQuestions - validAnsweredCount);
    // 7. Calculate score and percentage
    const pointsPerQuestion = exam.points_per_question || 1;
    const score = correct_count * pointsPerQuestion;
    const percentage =
      totalQuestions > 0
        ? parseFloat(((correct_count / totalQuestions) * 100).toFixed(2))
        : 0;
    const passed = percentage >= DEFAULT_PASS_PERCENTAGE;
    // 8. Save user_answers (bulk insert)
    if (userAnswerRows.length > 0) {
      await userAnswerModel.insertAnswers(userAnswerRows);
    }
    // 9. Update exam_attempts with results
    await examAttemptModel.updateAttemptResult(attemptId, {
      score,
      percentage,
      correct_count,
      wrong_count,
      unanswered_count,
      passed,
    });
    // 10. Return result summary
    return res.json({
      success: true,
      score,
      percentage,
      correct: correct_count,
      wrong: wrong_count,
      unanswered: unanswered_count,
      passed,
      totalQuestions, // ✅ Now correctly reflects the actual exam length
      totalMarks: exam.total_marks,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: "Failed to submit exam",
      error: error.message,
    });
  }
};

/**
 * GET /api/exams/result/:attemptId
 * Returns the result for a completed exam attempt.
 * Only the owner of the attempt may access it.
 */
exports.getResult = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId)
      return res.status(401).json({ success: false, message: "Unauthorized" });

    const attemptId = parseInt(req.params.attemptId);
    const attempt = await examAttemptModel.getAttemptById(attemptId);

    if (!attempt)
      return res
        .status(404)
        .json({ success: false, message: "Result not found" });

    if (attempt.user_id !== userId)
      return res.status(403).json({ success: false, message: "Forbidden" });

    if (attempt.status !== "submitted")
      return res
        .status(400)
        .json({ success: false, message: "Exam has not been submitted yet" });

    // ✅ Fetch exam to get the true total questions for the response payload
    const exam = await examModel.getExamById(attempt.exam_id);
    const totalQuestions = exam
      ? exam.no_of_questions
      : attempt.correct_count + attempt.wrong_count + attempt.unanswered_count;

    // ── Gate answer review by current active subscription tier ──
    // Tier 0 (Free): score & breakdown only; no questions/answers/explanations.
    // Tier 1 (Smart Prep) & Tier 2 (Ultimate Success): full review incl. skipped.
    const activeSubscription = await subscriptionModel.getActiveByUserId(userId);
    const planTier = activeSubscription ? activeSubscription.tier_level : 0;
    const canViewAnswerReview = planTier >= 1;

    const answerReview = canViewAnswerReview
      ? await userAnswerModel.getAnswersByAttempt(attemptId)
      : [];

    return res.json({
      success: true,
      data: {
        attemptId: attempt.id,
        examId: attempt.exam_id,
        score: attempt.score,
        percentage: attempt.percentage,
        correct: attempt.correct_count,
        wrong: attempt.wrong_count,
        unanswered: attempt.unanswered_count,
        passed: attempt.passed === 1 || attempt.passed === true,
        totalMarks: attempt.total_marks,
        totalQuestions, // ✅ Explicitly send total questions to the frontend
        startTime: attempt.start_time,
        endTime: attempt.end_time,
        planTier,
        planName: getTierName(planTier),
        canViewAnswerReview,
        answerReview,
      },
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch result",
      error: error.message,
    });
  }
};

/**
 * GET /api/exams/my-attempts
 * Returns a list of exam attempts for the logged-in user.
 */
exports.getMyAttempts = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 5;
    const offset = (page - 1) * limit;
    // Fetch attempts
    const attempts = await examAttemptModel.getUserAttempts(
      userId,
      limit,
      offset,
    );
    // Fetch total count for pagination
    const total = await examAttemptModel.countUserAttempts(userId);
    return res.json({
      success: true,
      data: attempts,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch attempts",
      error: error.message,
    });
  }
};

/**
 * ─── ADMIN ───────────────────────────────────────────────────────────────
 * GET /api/exams/admin/attempts
 * Returns a paginated, filterable, sortable list of EVERY user's exam
 * attempts, plus aggregate stats for the dashboard's stat cards.
 * Query params:
 * page, limit, search (user name/email/exam title), status,
 * passed ("true" | "false"), examId, sort ("created_at:desc", etc.)
 */
exports.getAllAttemptsAdmin = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const offset = (page - 1) * limit;
    const {
      search = "",
      status = null,
      passed = null,
      examId = null,
      referralSource = null,
      sort = "created_at:desc",
      startDate = null,
      endDate = null,
    } = req.query;

    const filters = {
      search,
      status: status || null,
      passed: passed === null || passed === "" ? null : passed === "true",
      examId: examId ? parseInt(examId) : null,
      referralSource: referralSource || null,
      sort,
      startDate,
      endDate,
    };

    const [attempts, total, stats] = await Promise.all([
      examAttemptModel.getAllAttemptsAdmin({ ...filters, limit, offset }),
      examAttemptModel.countAllAttemptsAdmin(filters),
      examAttemptModel.getAttemptStatsAdmin(),
    ]);

    return res.json({
      success: true,
      data: attempts,
      stats: {
        totalAttempts: stats.total_attempts || 0,
        submittedCount: stats.submitted_count || 0,
        inProgressCount: stats.in_progress_count || 0,
        passedCount: stats.passed_count || 0,
        failedCount: stats.failed_count || 0,
        avgPercentage: stats.avg_percentage
          ? parseFloat(Number(stats.avg_percentage).toFixed(2))
          : 0,
      },
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch exam attempts",
      error: error.message,
    });
  }
};

/**
 * GET /api/exams/admin/attempts/:attemptId
 * Returns full detail for a single attempt (any user), including the
 * per-question answer review. Used by the admin detail/review modal.
 */
exports.getAttemptDetailAdmin = async (req, res) => {
  try {
    const attemptId = parseInt(req.params.attemptId);
    const attempt = await examAttemptModel.getAttemptByIdAdmin(attemptId);
    if (!attempt) {
      return res
        .status(404)
        .json({ success: false, message: "Attempt not found" });
    }
    const answerReview = await userAnswerModel.getAnswersByAttempt(attemptId);
    return res.json({
      success: true,
      data: {
        ...attempt,
        passed: attempt.passed === 1 || attempt.passed === true,
        answerReview,
      },
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch attempt detail",
      error: error.message,
    });
  }
};

/**
 * ─── ADMIN EXPORT ────────────────────────────────────────────────────────
 * GET /api/exams/admin/attempts/export
 * Exports filtered exam attempts to Excel.
 */
exports.exportAttemptsAdmin = async (req, res) => {
  try {
    const {
      search = "",
      status = null,
      passed = null,
      examId = null,
      referralSource = null,
      sort = "created_at:desc",
      startDate = null,
      endDate = null,
    } = req.query;

    const filters = {
      search,
      status: status || null,
      passed: passed === null || passed === "" ? null : passed === "true",
      examId: examId ? parseInt(examId) : null,
      referralSource: referralSource || null,
      sort,
      startDate,
      endDate,
    };

    // Fetch all matching records (no pagination)
    const attempts = await examAttemptModel.exportAttemptsAdmin(filters);

    // Create workbook and worksheet
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("Exam Attempts");

    // Define columns
    worksheet.columns = [
      { header: "Attempt ID", key: "id", width: 10 },
      { header: "User Name", key: "user_name", width: 25 },
      { header: "Email", key: "user_email", width: 30 },
      { header: "Exam Title", key: "exam_title", width: 30 },
      { header: "Difficulty", key: "difficulty", width: 15 },
      { header: "Status", key: "status", width: 15 },
      { header: "Score", key: "score", width: 10 },
      { header: "Total Marks", key: "total_marks", width: 15 },
      { header: "Percentage", key: "percentage", width: 15 },
      { header: "Result", key: "result", width: 10 },
      { header: "Started At", key: "start_time", width: 20 },
      { header: "Submitted At", key: "end_time", width: 20 },
      { header: "Duration (min)", key: "duration", width: 15 },
      { header: "Created At", key: "created_at", width: 20 },
    ];

    // Style header row
    worksheet.getRow(1).font = { bold: true };
    worksheet.getRow(1).fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFE0E0E0" },
    };

    // Format date helper
    const formatDate = (dateStr) => {
      if (!dateStr) return "";
      const d = new Date(dateStr);
      return d.toLocaleString(); // Or custom format like d.toISOString().split('T')[0]
    };

    // Add data rows
    attempts.forEach((attempt) => {
      // Calculate duration if start and end times exist
      let duration = "";
      if (attempt.start_time && attempt.end_time) {
        const start = new Date(attempt.start_time);
        const end = new Date(attempt.end_time);
        const diffMs = end - start;
        duration = Math.round(diffMs / 60000); // minutes
      }

      worksheet.addRow({
        id: attempt.id,
        user_name: attempt.user_name,
        user_email: attempt.user_email,
        exam_title: attempt.exam_title,
        difficulty: attempt.difficulty,
        status: attempt.status,
        score: attempt.score,
        total_marks: attempt.total_marks,
        percentage: attempt.percentage ? `${attempt.percentage}%` : "0%",
        result: attempt.passed ? "Passed" : "Failed",
        start_time: formatDate(attempt.start_time),
        end_time: formatDate(attempt.end_time),
        duration: duration,
        created_at: formatDate(attempt.created_at),
      });
    });

    // Auto-size columns (optional, can be heavy for large datasets, but good for UX)
    worksheet.columns.forEach((column) => {
      column.width = Math.max(10, column.header.length, 15);
    });

    // Set response headers for download
    const today = new Date().toISOString().split("T")[0];
    const filename = `exam_attempts_${today}.xlsx`;

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

    // Write to response
    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    console.error(error);
    // If headers haven't been sent yet, send JSON error
    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        message: "Failed to export exam attempts",
        error: error.message,
      });
    }
  }
};
