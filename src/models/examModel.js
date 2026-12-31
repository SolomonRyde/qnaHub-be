const db = require("../config/db");

const examModel = {
  createExam: async (examData) => {
    const topicsCoveredValue = Array.isArray(examData.topics_covered)
      ? JSON.stringify(examData.topics_covered)
      : examData.topics_covered || null;

    const query = `
      INSERT INTO exams 
      (exam_title, slug, total_marks, duration_minutes, no_of_questions, 
       exam_code, description, cover_image_path, industry_id, category_id, 
       sub_category_id, points_per_question, difficulty, status, is_featured, topics_covered, min_tier_level)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    const values = [
      examData.exam_title,
      examData.slug,
      examData.total_marks,
      examData.duration_minutes,
      examData.no_of_questions,
      examData.exam_code,
      examData.description,
      examData.cover_image_path,
      examData.industry_id,
      examData.category_id,
      examData.sub_category_id,
      examData.points_per_question,
      examData.difficulty,
      examData.status || "draft",
      examData.is_featured || 0,
      topicsCoveredValue,
      examData.min_tier_level ?? 0,
    ];

    const [result] = await db.execute(query, values);
    return result.insertId;
  },

  updateExam: async (id, examData) => {
    const topicsCoveredValue = Array.isArray(examData.topics_covered)
      ? JSON.stringify(examData.topics_covered)
      : examData.topics_covered !== undefined
        ? examData.topics_covered
        : null;

    const query = `
      UPDATE exams 
      SET exam_title = ?, slug = ?, total_marks = ?, duration_minutes = ?,
          no_of_questions = ?, exam_code = ?, description = ?, 
          cover_image_path = ?, industry_id = ?, category_id = ?,
          sub_category_id = ?, points_per_question = ?, difficulty = ?,
          status = ?, is_featured = ?, topics_covered = ?, min_tier_level = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `;
    const values = [
      examData.exam_title,
      examData.slug,
      examData.total_marks,
      examData.duration_minutes,
      examData.no_of_questions,
      examData.exam_code,
      examData.description,
      examData.cover_image_path,
      examData.industry_id,
      examData.category_id,
      examData.sub_category_id,
      examData.points_per_question,
      examData.difficulty,
      examData.status,
      examData.is_featured,
      topicsCoveredValue,
      examData.min_tier_level ?? 0,
      id,
    ];

    const [result] = await db.execute(query, values);
    return result.affectedRows > 0;
  },

  deleteExam: async (id) => {
    const query = `DELETE FROM exams WHERE id = ?`;
    const [result] = await db.execute(query, [id]);
    return result.affectedRows > 0;
  },

  findExamById: async (id) => {
    const query = `
    SELECT 
      e.id, e.exam_title, e.slug, e.total_marks, e.duration_minutes,
      e.no_of_questions, e.exam_code, e.description, e.cover_image_path,
      e.industry_id, e.category_id, e.sub_category_id,
      e.points_per_question, e.difficulty, e.status, e.is_featured,
      e.topics_covered, e.created_at, e.updated_at, e.min_tier_level,
      i.industry_name,
      c.category_name,
      s.sub_category_name
    FROM exams e
    LEFT JOIN industries i ON i.id = e.industry_id
    LEFT JOIN categories c ON c.id = e.category_id
    LEFT JOIN subcategories s ON s.id = e.sub_category_id
    WHERE e.id = ?
  `;
    const [rows] = await db.execute(query, [id]);

    if (!rows[0]) return null;

    if (rows[0].topics_covered && typeof rows[0].topics_covered === "string") {
      try {
        rows[0].topics_covered = JSON.parse(rows[0].topics_covered);
      } catch (e) {
        rows[0].topics_covered = [];
      }
    }

    return rows[0];
  },

  /**
   * Alias used during exam start, evaluation, and result calculation.
   * Identical to findExamById but semantically named for exam-engine contexts.
   */
  getExamById: async (id) => {
    return examModel.findExamById(id);
  },

  findExamBySlug: async (slug) => {
    const query = `
    SELECT 
      e.id, e.exam_title, e.slug, e.total_marks, e.duration_minutes,
      e.no_of_questions, e.exam_code, e.description, e.cover_image_path,
      e.industry_id, e.category_id, e.sub_category_id,
      e.points_per_question, e.difficulty, e.status, e.is_featured,
      e.topics_covered, e.created_at, e.updated_at, e.min_tier_level,
      i.industry_name,
      c.category_name,
      s.sub_category_name
    FROM exams e
    LEFT JOIN industries i ON i.id = e.industry_id
    LEFT JOIN categories c ON c.id = e.category_id
    LEFT JOIN subcategories s ON s.id = e.sub_category_id
    WHERE e.slug = ? AND e.status = 'published'
  `;
    const [rows] = await db.execute(query, [slug]);

    if (!rows[0]) return null;

    if (rows[0].topics_covered && typeof rows[0].topics_covered === "string") {
      try {
        rows[0].topics_covered = JSON.parse(rows[0].topics_covered);
      } catch (e) {
        rows[0].topics_covered = [];
      }
    }

    return rows[0];
  },

  getPaginatedExams: async (filters) => {
    const {
      page = 1,
      limit = 12,
      search = "",
      industry = null,
      category = null,
      subcategory = null,
      difficulty = null,
      status = "published",
      featured = null,
      sort = "latest",
    } = filters;

    const offset = (page - 1) * limit;

    let query = `
      SELECT 
        e.id, e.exam_title, e.slug, e.exam_code, e.total_marks, e.duration_minutes,
        e.no_of_questions, e.points_per_question, e.description, e.cover_image_path,
        e.difficulty, e.status, e.is_featured, e.topics_covered, e.min_tier_level,
        e.industry_id, e.category_id, e.sub_category_id,
        i.industry_name,
        c.category_name,
        s.sub_category_name
      FROM exams e
      LEFT JOIN industries i ON i.id = e.industry_id
      LEFT JOIN categories c ON c.id = e.category_id
      LEFT JOIN subcategories s ON s.id = e.sub_category_id
      WHERE 1=1
    `;

    const values = [];

    if (status) {
      query += " AND e.status = ?";
      values.push(status);
    }
    if (industry) {
      query += " AND e.industry_id = ?";
      values.push(industry);
    }
    if (category) {
      query += " AND e.category_id = ?";
      values.push(category);
    }
    if (subcategory) {
      query += " AND e.sub_category_id = ?";
      values.push(subcategory);
    }
    if (difficulty) {
      query += " AND e.difficulty = ?";
      values.push(difficulty);
    }
    if (featured !== null) {
      query += " AND e.is_featured = ?";
      values.push(featured ? 1 : 0);
    }
    if (search) {
      query += " AND (e.exam_title LIKE ? OR e.description LIKE ?)";
      const searchTerm = `%${search}%`;
      values.push(searchTerm, searchTerm);
    }

    switch (sort) {
      case "latest":
        query += " ORDER BY e.created_at DESC";
        break;
      case "oldest":
        query += " ORDER BY e.created_at ASC";
        break;
      case "difficulty":
        query +=
          ' ORDER BY FIELD(e.difficulty, "easy", "intermediate", "hard")';
        break;
      default:
        query += " ORDER BY e.created_at DESC";
    }

    query += " LIMIT ? OFFSET ?";
    values.push(limit, offset);

    const [rows] = await db.execute(query, values);

    const parsedRows = rows.map((row) => {
      if (row.topics_covered && typeof row.topics_covered === "string") {
        try {
          row.topics_covered = JSON.parse(row.topics_covered);
        } catch (e) {
          row.topics_covered = [];
        }
      }
      return row;
    });

    let countQuery = `SELECT COUNT(*) as total FROM exams e WHERE 1=1`;
    const countValues = [];

    if (status) {
      countQuery += " AND e.status = ?";
      countValues.push(status);
    }
    if (industry) {
      countQuery += " AND e.industry_id = ?";
      countValues.push(industry);
    }
    if (category) {
      countQuery += " AND e.category_id = ?";
      countValues.push(category);
    }
    if (subcategory) {
      countQuery += " AND e.sub_category_id = ?";
      countValues.push(subcategory);
    }
    if (difficulty) {
      countQuery += " AND e.difficulty = ?";
      countValues.push(difficulty);
    }
    if (featured !== null) {
      countQuery += " AND e.is_featured = ?";
      countValues.push(featured ? 1 : 0);
    }
    if (search) {
      countQuery += " AND (e.exam_title LIKE ? OR e.description LIKE ?)";
      const searchTerm = `%${search}%`;
      countValues.push(searchTerm, searchTerm);
    }

    const [countResult] = await db.execute(countQuery, countValues);
    const total = countResult[0].total;

    return {
      exams: parsedRows,
      pagination: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / limit),
      },
    };
  },

  // ✅ UPDATED: getAdminPaginatedExams with full sorting support
  getAdminPaginatedExams: async (filters) => {
    const {
      page = 1,
      limit = 12,
      search = "",
      status = null,
      difficulty = null,
      featured = null,
      sort = "created_at:desc", // ✅ Default sort
    } = filters;

    const offset = (page - 1) * limit;

    let query = `
      SELECT 
        e.id, e.exam_title, e.slug, e.exam_code, e.total_marks, e.duration_minutes,
        e.no_of_questions, e.points_per_question, e.description, e.cover_image_path,
        e.difficulty, e.status, e.is_featured, e.topics_covered, e.min_tier_level,
        e.industry_id, e.category_id, e.sub_category_id,
        i.industry_name,
        c.category_name,
        s.sub_category_name
      FROM exams e
      LEFT JOIN industries i ON i.id = e.industry_id
      LEFT JOIN categories c ON c.id = e.category_id
      LEFT JOIN subcategories s ON s.id = e.sub_category_id
      WHERE 1=1
    `;

    const values = [];

    if (status) {
      query += " AND e.status = ?";
      values.push(status);
    }
    if (difficulty) {
      query += " AND e.difficulty = ?";
      values.push(difficulty);
    }
    if (featured !== null) {
      query += " AND e.is_featured = ?";
      values.push(featured ? 1 : 0);
    }
    if (search) {
      query += " AND (e.exam_title LIKE ? OR e.description LIKE ?)";
      const searchTerm = `%${search}%`;
      values.push(searchTerm, searchTerm);
    }

    // ✅ Dynamic sorting based on sort parameter
    switch (sort) {
      case "created_at:asc":
        query += " ORDER BY e.created_at ASC";
        break;
      case "created_at:desc":
        query += " ORDER BY e.created_at DESC";
        break;
      case "exam_title:asc":
        query += " ORDER BY e.exam_title ASC";
        break;
      case "exam_title:desc":
        query += " ORDER BY e.exam_title DESC";
        break;
      default:
        query += " ORDER BY e.created_at DESC";
    }

    query += " LIMIT ? OFFSET ?";
    values.push(limit, offset);

    const [rows] = await db.execute(query, values);

    const parsedRows = rows.map((row) => {
      if (row.topics_covered && typeof row.topics_covered === "string") {
        try {
          row.topics_covered = JSON.parse(row.topics_covered);
        } catch (e) {
          row.topics_covered = [];
        }
      }
      return row;
    });

    // Count query (no sorting needed for COUNT)
    let countQuery = `SELECT COUNT(*) as total FROM exams e WHERE 1=1`;
    const countValues = [];

    if (status) {
      countQuery += " AND e.status = ?";
      countValues.push(status);
    }
    if (difficulty) {
      countQuery += " AND e.difficulty = ?";
      countValues.push(difficulty);
    }
    if (featured !== null) {
      countQuery += " AND e.is_featured = ?";
      countValues.push(featured ? 1 : 0);
    }
    if (search) {
      countQuery += " AND (e.exam_title LIKE ? OR e.description LIKE ?)";
      const searchTerm = `%${search}%`;
      countValues.push(searchTerm, searchTerm);
    }

    const [countResult] = await db.execute(countQuery, countValues);
    const total = countResult[0].total;

    return {
      exams: parsedRows,
      pagination: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / limit),
      },
    };
  },

  updateExamStatus: async (id, status) => {
    const query = `
      UPDATE exams 
      SET status = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `;
    const [result] = await db.execute(query, [status, id]);
    return result.affectedRows > 0;
  },

  toggleFeatured: async (id, isFeatured) => {
    const query = `
      UPDATE exams 
      SET is_featured = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `;
    const [result] = await db.execute(query, [isFeatured ? 1 : 0, id]);
    return result.affectedRows > 0;
  },

  getIndustries: async () => {
    const [rows] = await db.execute(
      "SELECT id, industry_name FROM industries ORDER BY industry_name",
    );
    return rows;
  },

  getCategoriesByIndustry: async (industryId) => {
    const [rows] = await db.execute(
      "SELECT id, category_name FROM categories WHERE industry_id = ? ORDER BY category_name",
      [industryId],
    );
    return rows;
  },

  getSubcategoriesByCategory: async (categoryId) => {
    const [rows] = await db.execute(
      "SELECT id, sub_category_name FROM subcategories WHERE category_id = ? ORDER BY sub_category_name",
      [categoryId],
    );
    return rows;
  },

  getExamAnalytics: async (industryId = null) => {
    let query = `
      SELECT
        COUNT(*) as total_exams,
        SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END) as published_count,
        SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) as draft_count,
        SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) as archived_count,
        SUM(CASE WHEN is_featured = 1 THEN 1 ELSE 0 END) as featured_count,
        AVG(duration_minutes) as avg_duration,
        AVG(no_of_questions) as avg_questions
      FROM exams
      WHERE 1=1
    `;
    const values = [];

    if (industryId) {
      query += " AND industry_id = ?";
      values.push(industryId);
    }

    const [rows] = await db.execute(query, values);
    return rows[0];
  },

  /**
   * Get published exams filtered by user's tier level
   * Used for exam listing pages with tier-based access control
   */
  getPublishedExamsByTier: async (userTierLevel, filters = {}) => {
    const {
      page = 1,
      limit = 12,
      search = "",
      industry = null,
      category = null,
      subcategory = null,
      difficulty = null,
      sort = "latest",
    } = filters;

    const offset = (page - 1) * limit;

    let query = `
      SELECT
        e.id, e.exam_title, e.slug, e.exam_code, e.total_marks, e.duration_minutes,
        e.no_of_questions, e.points_per_question, e.description, e.cover_image_path,
        e.difficulty, e.status, e.is_featured, e.topics_covered, e.min_tier_level,
        e.industry_id, e.category_id, e.sub_category_id,
        i.industry_name,
        c.category_name,
        s.sub_category_name
      FROM exams e
      LEFT JOIN industries i ON i.id = e.industry_id
      LEFT JOIN categories c ON c.id = e.category_id
      LEFT JOIN subcategories s ON s.id = e.sub_category_id
      WHERE e.status = 'published' AND e.min_tier_level <= ?
    `;

    const values = [userTierLevel];

    if (industry) {
      query += " AND e.industry_id = ?";
      values.push(industry);
    }
    if (category) {
      query += " AND e.category_id = ?";
      values.push(category);
    }
    if (subcategory) {
      query += " AND e.sub_category_id = ?";
      values.push(subcategory);
    }
    if (difficulty) {
      query += " AND e.difficulty = ?";
      values.push(difficulty);
    }
    if (search) {
      query += " AND (e.exam_title LIKE ? OR e.description LIKE ?)";
      const searchTerm = `%${search}%`;
      values.push(searchTerm, searchTerm);
    }

    switch (sort) {
      case "latest":
        query += " ORDER BY e.created_at DESC";
        break;
      case "oldest":
        query += " ORDER BY e.created_at ASC";
        break;
      case "difficulty":
        query +=
          ' ORDER BY FIELD(e.difficulty, "easy", "intermediate", "hard")';
        break;
      default:
        query += " ORDER BY e.created_at DESC";
    }

    query += " LIMIT ? OFFSET ?";
    values.push(limit, offset);

    const [rows] = await db.execute(query, values);

    const parsedRows = rows.map((row) => {
      if (row.topics_covered && typeof row.topics_covered === "string") {
        try {
          row.topics_covered = JSON.parse(row.topics_covered);
        } catch (e) {
          row.topics_covered = [];
        }
      }
      return row;
    });

    return parsedRows;
  },

  /**
   * Check if user can access a specific exam based on tier level
   * Returns { allowed: boolean, requiredTier: number, userTier: number }
   */
  canUserAccessExam: async (examId, userTierLevel) => {
    const query = `SELECT min_tier_level FROM exams WHERE id = ? AND status = 'published'`;
    const [rows] = await db.execute(query, [examId]);

    if (!rows[0]) {
      return {
        allowed: false,
        requiredTier: null,
        userTier: userTierLevel,
        reason: "Exam not found",
      };
    }

    const requiredTier = rows[0].min_tier_level || 0;
    const allowed = userTierLevel >= requiredTier;

    return {
      allowed,
      requiredTier,
      userTier: userTierLevel,
    };
  },
};

module.exports = examModel;
