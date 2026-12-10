const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const InternshipReview = require("../models/review");
const Company = require("../models/company");
const JobRole = require("../models/jobRole");
const TechSkill = require("../models/techSkill");

const ALLOWED_WORK_MODES = new Set(["On-site", "Hybrid", "Remote"]);
const ALLOWED_DIFFICULTIES = new Set(["ง่าย", "ปานกลาง", "ยาก"]);
const MAX_REVIEW_IMAGES = 4;
const MAX_DATA_IMAGE_LENGTH = 7_500_000; // ~5MB binary image in Base64
const DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const CASE_INSENSITIVE_COLLATION = { locale: "en", strength: 2 };

function handleRouteError(res, context, err) {
    console.error(`[reviewRoutes:${context}]`, err?.name || "Error", err?.message || err);
    if (err?.name === "ValidationError" || err?.name === "CastError") {
        return res.status(400).json({ message: "ข้อมูลไม่ถูกต้องตามรูปแบบที่ระบบกำหนด" });
    }
    return res.status(500).json({ message: "เกิดข้อผิดพลาดของระบบฐานข้อมูล กรุณาลองใหม่อีกครั้ง" });
}

function isValidDataImage(value) {
    return typeof value === "string" && value.length <= MAX_DATA_IMAGE_LENGTH && DATA_IMAGE_RE.test(value.trim());
}

function normalizeInterviewQuestions(raw) {
    if (!Array.isArray(raw)) return [];
    const cleaned = [];
    for (const q of raw) {
        const title = String(q?.question_title ?? q?.text ?? "").trim();
        if (!title) continue;
        const diff = ALLOWED_DIFFICULTIES.has(q?.difficulty) ? q.difficulty : "ง่าย";
        cleaned.push({
            question_no: cleaned.length + 1,
            question_title: title.slice(0, 500),
            difficulty: diff
        });
    }
    return cleaned;
}

function normalizeReviewImages(rawImagesField, rawSingleImageField, allowedExistingImages = null) {
    const collected = [];
    if (Array.isArray(rawImagesField)) {
        for (const img of rawImagesField) {
            const src = typeof img === "string" ? img : img?.image;
            if (typeof src === "string" && src.trim() !== "") {
                collected.push(src.trim());
            }
        }
    } else if (typeof rawSingleImageField === "string" && rawSingleImageField.trim() !== "") {
        collected.push(rawSingleImageField.trim());
    }

    if (collected.length > MAX_REVIEW_IMAGES) {
        return { error: `อัปโหลดรูปภาพได้สูงสุด ${MAX_REVIEW_IMAGES} รูป` };
    }
    for (const src of collected) {
        const isUnchangedStored = allowedExistingImages instanceof Set && allowedExistingImages.has(src);
        if (!isUnchangedStored && !isValidDataImage(src)) {
            return { error: "รองรับเฉพาะไฟล์รูปภาพ (PNG, JPG, WEBP, GIF) ขนาดไม่เกิน 5MB ต่อรูป" };
        }
    }

    return {
        images: collected.map((imgData, idx) => ({
            image_id: idx + 1,
            image: imgData
        }))
    };
}

async function resolveCompany(companyName, industryType = "") {
    const cleanName = String(companyName || "").trim();
    const cleanIndustry = String(industryType || "").trim();
    if (!cleanName) return { company_id: null, company_name: "", industry_type: cleanIndustry };

    for (let attempt = 0; attempt < 3; attempt++) {
        const existing = await Company.findOne({ company_name: cleanName }).collation(CASE_INSENSITIVE_COLLATION);
        if (existing) {
            if (!existing.industry_type && cleanIndustry) {
                existing.industry_type = cleanIndustry;
                await existing.save();
            }
            return {
                company_id: existing.company_id,
                company_name: existing.company_name,
                industry_type: cleanIndustry || existing.industry_type || ""
            };
        }

        const [lastCompany, lastReviewCompany] = await Promise.all([
            Company.findOne().sort({ company_id: -1 }),
            InternshipReview.findOne({ company_id: { $ne: null } }).sort({ company_id: -1 })
        ]);
        const nextCompanyId = Math.max(lastCompany?.company_id || 0, lastReviewCompany?.company_id || 0) + 1;

        try {
            const created = await Company.create({
                company_id: nextCompanyId,
                company_name: cleanName,
                industry_type: cleanIndustry
            });
            return {
                company_id: created.company_id,
                company_name: created.company_name,
                industry_type: created.industry_type
            };
        } catch (err) {
            if (err?.code === 11000 && attempt < 2) continue;
            throw err;
        }
    }
}

async function resolveJobRole(jobName) {
    const cleanName = String(jobName || "").trim();
    if (!cleanName) return { job_id: null, job_name: "" };

    for (let attempt = 0; attempt < 3; attempt++) {
        const existing = await JobRole.findOne({ job_name: cleanName }).collation(CASE_INSENSITIVE_COLLATION);
        if (existing) {
            return { job_id: existing.job_id, job_name: existing.job_name };
        }

        const [lastJob, lastReviewJob] = await Promise.all([
            JobRole.findOne().sort({ job_id: -1 }),
            InternshipReview.findOne({ job_id: { $ne: null } }).sort({ job_id: -1 })
        ]);
        const nextJobId = Math.max(lastJob?.job_id || 0, lastReviewJob?.job_id || 0) + 1;

        try {
            const created = await JobRole.create({
                job_id: nextJobId,
                job_name: cleanName
            });
            return { job_id: created.job_id, job_name: created.job_name };
        } catch (err) {
            if (err?.code === 11000 && attempt < 2) continue;
            throw err;
        }
    }
}

async function resolveTechSkills(rawSkills = []) {
    const cleanNames = [...new Set((Array.isArray(rawSkills) ? rawSkills : []).map((s) => String(s || "").trim()).filter(Boolean))];
    const skillIds = [];
    const skillNames = [];

    for (const name of cleanNames) {
        let doc = null;
        for (let attempt = 0; attempt < 3; attempt++) {
            doc = await TechSkill.findOne({ skill_name: name }).collation(CASE_INSENSITIVE_COLLATION);
            if (doc) break;
            const lastSkill = await TechSkill.findOne().sort({ skill_id: -1 });
            const nextSkillId = (lastSkill?.skill_id || 0) + 1;
            try {
                doc = await TechSkill.create({ skill_id: nextSkillId, skill_name: name });
                break;
            } catch (err) {
                if (err?.code === 11000 && attempt < 2) continue;
                throw err;
            }
        }
        if (doc) {
            skillIds.push(doc.skill_id);
            skillNames.push(doc.skill_name);
        }
    }

    return { skill_ids: skillIds, skills: skillNames };
}

// Helper: ค้นหารีวิวจาก review_id (1, 2, 3...) หรือ MongoDB _id
async function findReviewByIdParam(idParam) {
    const numId = Number(idParam);
    if (Number.isInteger(numId) && numId > 0) {
        const byNum = await InternshipReview.findOne({ review_id: numId });
        if (byNum) return byNum;
    }
    if (mongoose.Types.ObjectId.isValid(idParam)) {
        return await InternshipReview.findById(idParam);
    }
    return null;
}

// Helper: ดึงชื่อล่าสุดจาก PostgreSQL (public.users) มาอัปเดตให้โพสต์และคอมเมนต์ที่ไม่ใช่ไม่ระบุตัวตน
async function attachCurrentAuthorNames(pgPool, docs) {
    if (!pgPool || !docs) return docs;
    const list = Array.isArray(docs) ? docs : [docs];
    const userIds = new Set();

    for (const doc of list) {
        if (doc?.user_id && !doc.is_anonymous) userIds.add(Number(doc.user_id));
        if (Array.isArray(doc?.comments)) {
            for (const c of doc.comments) {
                if (c?.author_id) userIds.add(Number(c.author_id));
            }
        }
    }

    if (userIds.size === 0) return docs;

    try {
        const { rows } = await pgPool.query(
            "SELECT user_id, user_name, profile_image FROM public.users WHERE user_id = ANY($1::int[])",
            [[...userIds]]
        );
        const userMap = new Map();
        for (const row of rows) {
            userMap.set(Number(row.user_id), {
                name: row.user_name && String(row.user_name).trim() ? String(row.user_name).trim() : null,
                image: row.profile_image || null
            });
        }

        for (const doc of list) {
            if (!doc) continue;
            if (doc.user_id && !doc.is_anonymous && userMap.has(Number(doc.user_id))) {
                const info = userMap.get(Number(doc.user_id));
                if (info.name) doc.author_name = info.name;
                if (typeof doc.set === "function") {
                    doc.set("author_image", info.image, { strict: false });
                } else {
                    doc.author_image = info.image;
                }
            }
            if (Array.isArray(doc.comments)) {
                for (const c of doc.comments) {
                    if (c?.author_id && userMap.has(Number(c.author_id))) {
                        const info = userMap.get(Number(c.author_id));
                        if (info.name) c.author_name = info.name;
                        if (typeof c.set === "function") {
                            c.set("author_image", info.image, { strict: false });
                        } else {
                            c.author_image = info.image;
                        }
                    }
                }
            }
        }
    } catch (err) {
        console.error("attachCurrentAuthorNames error:", err.message);
    }

    return docs;
}

// 1. สร้างรีวิวใหม่ (POST /api/reviews)
router.post("/", async (req, res) => {
    try {
        const currentUserId = Number(req.user?.userId);
        if (!Number.isInteger(currentUserId) || currentUserId <= 0) {
            return res.sendStatus(401);
        }

        const companyName = String(req.body?.company_name || "").trim();
        const jobName = String(req.body?.job_name || "").trim();
        const industryType = String(req.body?.industry_type || "").trim();
        const description = String(req.body?.description || "").trim();
        const pros = String(req.body?.pros || "").trim();
        const cons = String(req.body?.cons || "").trim();
        const workMode = String(req.body?.work_mode || "On-site").trim();
        const dailyPay = String(req.body?.daily_pay ?? "").trim();
        const isAnonymous = Boolean(req.body?.is_anonymous);
        const skillsArr = Array.isArray(req.body?.skills)
            ? req.body.skills.map((s) => String(s || "").trim()).filter(Boolean)
            : [];

        if (!companyName || !jobName || !industryType || skillsArr.length === 0 || !description || !pros || !cons) {
            return res.status(400).json({ message: "กรุณากรอกข้อมูลสำคัญให้ครบถ้วน (บริษัท ตำแหน่ง ประเภท ทักษะ ประสบการณ์ ข้อดี และข้อเสีย)" });
        }
        if (!ALLOWED_WORK_MODES.has(workMode)) {
            return res.status(400).json({ message: "รูปแบบการทำงานต้องเป็น On-site, Hybrid หรือ Remote เท่านั้น" });
        }
        if (dailyPay !== "" && !/^\d+$/.test(dailyPay)) {
            return res.status(400).json({ message: "ค่าตอบแทนต่อวันต้องเป็นตัวเลขจำนวนเต็มที่ไม่ติดลบ" });
        }

        const ratingCulture = Number(req.body?.rating_culture);
        const ratingWorkload = Number(req.body?.rating_workload);
        const ratingMentor = Number(req.body?.rating_mentor);
        const validRating = (v) => Number.isInteger(v) && v >= 1 && v <= 5;
        if (!validRating(ratingCulture) || !validRating(ratingWorkload) || !validRating(ratingMentor)) {
            return res.status(400).json({ message: "คะแนนดาวทั้ง 3 หัวข้อต้องเป็นจำนวนเต็มระหว่าง 1 ถึง 5" });
        }

        const numberedQuestions = normalizeInterviewQuestions(req.body?.interview_questions);
        const imageResult = normalizeReviewImages(req.body?.images, req.body?.image);
        if (imageResult.error) {
            return res.status(400).json({ message: imageResult.error });
        }

        const [resolvedCompany, resolvedJob, resolvedSkills] = await Promise.all([
            resolveCompany(companyName, industryType),
            resolveJobRole(jobName),
            resolveTechSkills(skillsArr)
        ]);

        let savedReview = null;
        for (let attempt = 0; attempt < 3; attempt++) {
            const lastReview = await InternshipReview.findOne({ review_id: { $ne: null } }).sort({ review_id: -1 });
            const nextId = lastReview && lastReview.review_id ? lastReview.review_id + 1 : 1;

            const newReview = new InternshipReview({
                review_id: nextId,
                user_id: currentUserId,
                author_name: isAnonymous
                    ? "ผู้ไม่ประสงค์ออกนาม"
                    : (req.user.userName || "สมาชิก Internsight"),
                company_id: resolvedCompany.company_id,
                company_name: resolvedCompany.company_name || companyName,
                industry_type: resolvedCompany.industry_type || industryType,
                job_id: resolvedJob.job_id,
                job_name: resolvedJob.job_name || jobName,
                skill_ids: resolvedSkills.skill_ids,
                skills: resolvedSkills.skills,
                images: imageResult.images,
                is_anonymous: isAnonymous,
                description,
                work_mode: workMode,
                rating_culture: ratingCulture,
                rating_workload: ratingWorkload,
                rating_mentor: ratingMentor,
                pros,
                cons,
                daily_pay: dailyPay,
                likes: 0,
                upvoted_by: [],
                bookmarked_by: [],
                interview_questions: numberedQuestions,
                comments: []
            });

            try {
                savedReview = await newReview.save();
                break;
            } catch (err) {
                if (err?.code === 11000 && attempt < 2) continue;
                throw err;
            }
        }
        res.status(201).json(savedReview);
    } catch (err) {
        return handleRouteError(res, "createReview", err);
    }
});

// 2. ดึงรีวิวทั้งหมด (GET /api/reviews — ไม่ดึง Base64 images เพื่อให้หน้า Home/Filter โหลดเร็ว)
router.get("/", async (req, res) => {
    try {
        const reviews = await InternshipReview.find().select("-images").sort({ created_at: -1 });
        await attachCurrentAuthorNames(req.app.locals.pgPool, reviews);
        res.json(reviews);
    } catch (err) {
        return handleRouteError(res, "listReviews", err);
    }
});

router.get("/bookmarks", async (req, res) => {
    try {
        const userId = Number(req.user?.userId);
        if (!Number.isInteger(userId) || userId <= 0) {
            return res.sendStatus(401);
        }
        let reviews = await InternshipReview.find({ "bookmarked_by.user_id": userId }).select("-images");
        reviews.sort((a, b) => {
            const aBookmark = a.bookmarked_by.find(
                x => x.user_id === userId
            );
            const bBookmark = b.bookmarked_by.find(
                x => x.user_id === userId
            );
            return (
                new Date(bBookmark?.created_at || 0) -
                new Date(aBookmark?.created_at || 0)
            );
        });

        await attachCurrentAuthorNames(req.app.locals.pgPool, reviews);
        res.json(reviews);
    } catch (err) {
        return handleRouteError(res, "listBookmarks", err);
    }
});

// 2.2 ดึงตัวเลือกที่มีอยู่ใน Database สำหรับหน้าเขียนรีวิว (GET /api/reviews/options)
router.get("/options", async (req, res) => {
    try {
        const [
            masterCompanies,
            masterJobs,
            masterSkills,
            rawCompanies,
            rawPositions,
            rawIndustries,
            rawSkills,
            companyIndustryDocs
        ] = await Promise.all([
            Company.find({}, { company_id: 1, company_name: 1, industry_type: 1, _id: 0 }),
            JobRole.find({}, { job_id: 1, job_name: 1, _id: 0 }),
            TechSkill.find({}, { skill_id: 1, skill_name: 1, _id: 0 }),
            InternshipReview.distinct("company_name"),
            InternshipReview.distinct("job_name"),
            InternshipReview.distinct("industry_type"),
            InternshipReview.distinct("skills"),
            InternshipReview.find(
                { company_name: { $ne: "" }, industry_type: { $ne: "" } },
                { company_name: 1, industry_type: 1, _id: 0 }
            ).sort({ created_at: -1 })
        ]);

        const cleanSort = (arr) =>
            [...new Set((arr || []).map((v) => String(v || "").trim()).filter(Boolean))].sort((a, b) =>
                a.localeCompare(b, "th")
            );

        const companyIndustries = {};
        for (const c of masterCompanies) {
            const cName = String(c.company_name || "").trim();
            const ind = String(c.industry_type || "").trim();
            if (cName && ind) companyIndustries[cName] = ind;
        }
        for (const doc of companyIndustryDocs) {
            const cName = String(doc.company_name || "").trim();
            const ind = String(doc.industry_type || "").trim();
            if (cName && ind && !companyIndustries[cName]) {
                companyIndustries[cName] = ind;
            }
        }

        res.json({
            companies: cleanSort([...masterCompanies.map((c) => c.company_name), ...rawCompanies]),
            positions: cleanSort([...masterJobs.map((j) => j.job_name), ...rawPositions]),
            industries: cleanSort([...masterCompanies.map((c) => c.industry_type), ...rawIndustries]),
            skills: cleanSort([...masterSkills.map((s) => s.skill_name), ...rawSkills]),
            companyIndustries
        });
    } catch (err) {
        return handleRouteError(res, "getOptions", err);
    }
});

// 3. ดึงรีวิวรายตัวตาม review_id หรือ _id (GET /api/reviews/:id)
router.get("/:id", async (req, res) => {
    try {
        const review = await findReviewByIdParam(req.params.id);
        if (!review) {
            return res.status(404).json({ message: "ไม่พบข้อมูลรีวิวนี้" });
        }
        await attachCurrentAuthorNames(req.app.locals.pgPool, review);
        res.json(review);
    } catch (err) {
        return handleRouteError(res, "getReview", err);
    }
});

// 4. กดถูกใจ / ยกเลิกถูกใจรีวิว / UPVOTES (POST /api/reviews/:id/like)
router.post("/:id/like", async (req, res) => {
    try {
        const userId = Number(req.user?.userId);
        if (!Number.isInteger(userId) || userId <= 0) {
            return res.sendStatus(401);
        }

        const review = await findReviewByIdParam(req.params.id);
        if (!review) {
            return res.status(404).json({ message: "ไม่พบข้อมูลรีวิวนี้" });
        }

        const uniqueUpvoters = [...new Set((Array.isArray(review.upvoted_by) ? review.upvoted_by : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
        const idx = uniqueUpvoters.indexOf(userId);
        if (idx >= 0) {
            uniqueUpvoters.splice(idx, 1);
        } else {
            uniqueUpvoters.push(userId);
        }
        review.upvoted_by = uniqueUpvoters;
        review.likes = uniqueUpvoters.length;

        await review.save();
        await attachCurrentAuthorNames(req.app.locals.pgPool, review);
        res.json(review);
    } catch (err) {
        return handleRouteError(res, "toggleLike", err);
    }
});

// 4.1 บันทึก / ยกเลิกบันทึกรีวิว / BOOKMARKS (POST /api/reviews/:id/bookmark)
router.post("/:id/bookmark", async (req, res) => {
    try {
        const userId = Number(req.user?.userId);
        if (!Number.isInteger(userId) || userId <= 0) {
            return res.status(401).json({ message: "กรุณาเข้าสู่ระบบก่อนบันทึกรีวิว" });
        }

        const review = await findReviewByIdParam(req.params.id);
        if (!review) {
            return res.status(404).json({ message: "ไม่พบข้อมูลรีวิวนี้" });
        }

        if (!Array.isArray(review.bookmarked_by)) {
            review.bookmarked_by = [];
        }

        const idx = review.bookmarked_by.findIndex((b) => Number(b.user_id) === userId);
        if (idx >= 0) {
            review.bookmarked_by.splice(idx, 1);
        } else {
            review.bookmarked_by.push({ user_id: userId, created_at: new Date() });
        }

        await review.save();
        await attachCurrentAuthorNames(req.app.locals.pgPool, review);
        res.json(review);
    } catch (err) {
        return handleRouteError(res, "toggleBookmark", err);
    }
});

// 5. เพิ่มความคิดเห็นในรีวิว / HAS_COMMENT & REPLIES_TO (POST /api/reviews/:id/comments)
router.post("/:id/comments", async (req, res) => {
    try {
        const currentUserId = Number(req.user?.userId);
        if (!Number.isInteger(currentUserId) || currentUserId <= 0) {
            return res.sendStatus(401);
        }

        const { content, parent_comment_no } = req.body || {};
        const trimmed = String(content || "").trim();
        if (!trimmed) {
            return res.status(400).json({ message: "กรุณากรอกข้อความคิดเห็น" });
        }
        if (trimmed.length > 500) {
            return res.status(400).json({ message: "ความคิดเห็นต้องไม่เกิน 500 ตัวอักษร" });
        }
        const review = await findReviewByIdParam(req.params.id);
        if (!review) {
            return res.status(404).json({ message: "ไม่พบข้อมูลรีวิวนี้" });
        }

        let parentNo = null;
        if (parent_comment_no !== null && parent_comment_no !== undefined && parent_comment_no !== "") {
            parentNo = Number(parent_comment_no);
            const parentExists = (review.comments || []).some((c) => c.comment_no === parentNo);
            if (!Number.isInteger(parentNo) || parentNo <= 0 || !parentExists) {
                return res.status(400).json({ message: "ไม่พบความคิดเห็นหลักที่ต้องการตอบกลับ" });
            }
        }

        // รันเลข comment_no (Partial Key ของ Weak Entity REVIEW_COMMENT)
        const maxCommentNo = (review.comments || []).reduce(
            (max, c) => (c.comment_no && c.comment_no > max ? c.comment_no : max),
            0
        );
        const nextCommentNo = maxCommentNo + 1;

        review.comments.push({
            comment_no: nextCommentNo,
            parent_comment_no: parentNo,
            author_id: currentUserId,
            author_name: req.user.userName || `User - ${req.user.studentCode || currentUserId}`,
            content: trimmed,
            likes: 0,
            liked_by: [],
            is_edited: false
        });
        await review.save();
        await attachCurrentAuthorNames(req.app.locals.pgPool, review);
        res.status(201).json(review);
    } catch (err) {
        return handleRouteError(res, "createComment", err);
    }
});

// 6. แก้ไขความคิดเห็น (PUT /api/reviews/:id/comments/:commentNo)
router.put("/:id/comments/:commentNo", async (req, res) => {
    try {
        const currentUserId = Number(req.user?.userId);
        if (!Number.isInteger(currentUserId) || currentUserId <= 0) {
            return res.sendStatus(401);
        }

        const { content } = req.body || {};
        const trimmed = String(content || "").trim();
        if (!trimmed) {
            return res.status(400).json({ message: "กรุณากรอกข้อความคิดเห็น" });
        }
        if (trimmed.length > 500) {
            return res.status(400).json({ message: "ความคิดเห็นต้องไม่เกิน 500 ตัวอักษร" });
        }
        const review = await findReviewByIdParam(req.params.id);
        if (!review) {
            return res.status(404).json({ message: "ไม่พบข้อมูลรีวิวนี้" });
        }
        const commentNo = Number(req.params.commentNo);
        const targetComment = (review.comments || []).find((c) => c.comment_no === commentNo);
        if (!targetComment) {
            return res.status(404).json({ message: "ไม่พบความคิดเห็นนี้" });
        }
        if (!targetComment.author_id || Number(targetComment.author_id) !== currentUserId) {
            return res.status(403).json({ message: "คุณไม่มีสิทธิ์แก้ไขความคิดเห็นนี้" });
        }
        targetComment.content = trimmed;
        targetComment.is_edited = true;
        targetComment.updated_at = new Date();
        await review.save();
        await attachCurrentAuthorNames(req.app.locals.pgPool, review);
        res.json(review);
    } catch (err) {
        return handleRouteError(res, "updateComment", err);
    }
});

// 7. ลบความคิดเห็นและคำตอบย่อยทั้งหมด (DELETE /api/reviews/:id/comments/:commentNo)
router.delete("/:id/comments/:commentNo", async (req, res) => {
    try {
        const currentUserId = Number(req.user?.userId);
        if (!Number.isInteger(currentUserId) || currentUserId <= 0) {
            return res.sendStatus(401);
        }

        const review = await findReviewByIdParam(req.params.id);
        if (!review) {
            return res.status(404).json({ message: "ไม่พบข้อมูลรีวิวนี้" });
        }
        const commentNo = Number(req.params.commentNo);
        const targetComment = (review.comments || []).find((c) => c.comment_no === commentNo);
        if (!targetComment) {
            return res.status(404).json({ message: "ไม่พบความคิดเห็นนี้" });
        }
        if (!targetComment.author_id || Number(targetComment.author_id) !== currentUserId) {
            return res.status(403).json({ message: "คุณไม่มีสิทธิ์ลบความคิดเห็นนี้" });
        }

        // รวบรวม comment_no ที่ต้องลบ (รวมคำตอบย่อยแบบ recursive)
        const toDelete = new Set([commentNo]);
        let added = true;
        while (added) {
            added = false;
            for (const c of review.comments || []) {
                if (c.parent_comment_no && toDelete.has(c.parent_comment_no) && !toDelete.has(c.comment_no)) {
                    toDelete.add(c.comment_no);
                    added = true;
                }
            }
        }
        review.comments = (review.comments || []).filter((c) => !toDelete.has(c.comment_no));
        await review.save();
        await attachCurrentAuthorNames(req.app.locals.pgPool, review);
        res.json(review);
    } catch (err) {
        return handleRouteError(res, "deleteComment", err);
    }
});

// 8. กดถูกใจ / ยกเลิกถูกใจความคิดเห็น (POST /api/reviews/:id/comments/:commentNo/like)
router.post("/:id/comments/:commentNo/like", async (req, res) => {
    try {
        const currentUserId = Number(req.user?.userId);
        if (!Number.isInteger(currentUserId) || currentUserId <= 0) {
            return res.sendStatus(401);
        }

        const review = await findReviewByIdParam(req.params.id);
        if (!review) {
            return res.status(404).json({ message: "ไม่พบข้อมูลรีวิวนี้" });
        }
        const commentNo = Number(req.params.commentNo);
        const targetComment = (review.comments || []).find((c) => c.comment_no === commentNo);
        if (!targetComment) {
            return res.status(404).json({ message: "ไม่พบความคิดเห็นนี้" });
        }

        const uniqueLikers = [...new Set((Array.isArray(targetComment.liked_by) ? targetComment.liked_by : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
        const idx = uniqueLikers.indexOf(currentUserId);
        if (idx >= 0) {
            uniqueLikers.splice(idx, 1);
        } else {
            uniqueLikers.push(currentUserId);
        }
        targetComment.liked_by = uniqueLikers;
        targetComment.likes = uniqueLikers.length;

        await review.save();
        await attachCurrentAuthorNames(req.app.locals.pgPool, review);
        res.json(review);
    } catch (err) {
        return handleRouteError(res, "toggleCommentLike", err);
    }
});

router.ALLOWED_WORK_MODES = ALLOWED_WORK_MODES;
router.isValidDataImage = isValidDataImage;
router.normalizeInterviewQuestions = normalizeInterviewQuestions;
router.normalizeReviewImages = normalizeReviewImages;
router.resolveCompany = resolveCompany;
router.resolveJobRole = resolveJobRole;
router.resolveTechSkills = resolveTechSkills;

module.exports = router;