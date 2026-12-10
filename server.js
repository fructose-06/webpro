require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("path");
const { Pool } = require("pg");
const mongoose = require("mongoose");
const InternshipReview = require("./models/review");
const reviewRoutes = require("./routes/reviewRoutes");
const { argon2, randomBytes, timingSafeEqual } = require("node:crypto");
const { promisify } = require("node:util");
const deriveKey = promisify(argon2);

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware พื้นฐาน
app.use(cors());
const guestFiles = new Set([
    "/login.html", "/register.html",
    "/images/logo-icon.png", "/images/login-bg.png",
    "/css/login.css", "/css/register.css",
    "/js/login.js", "/js/register.js",
    "/forgot.html", "/css/forgot.css", "/js/forgot.js"
]);

app.use((req, res, next) => {
    const readsFile = req.method === "GET" || req.method === "HEAD";
    if (readsFile && guestFiles.has(req.path)) return next();

    res.set("Cache-Control", "private, no-store");
    if (req.method === "POST" &&
        ["/api/auth/register", "/api/auth/login", "/api/auth/forgot", "/api/auth/reset"].includes(req.path)) return next();
    const session = activeSession(req);
    if (session) {
        req.user = session.profile;
        return next();
    }
    if (readsFile && !/^\/api(?:\/|$)/i.test(req.path)) return res.redirect("/login.html");
    return res.sendStatus(401);
});

app.get("/", (req, res) => res.redirect("/home.html"));

app.use(express.json({ limit: "25mb" })); // ให้อ่านข้อมูล JSON และรูปภาพหลายรูปที่ส่งมาจากหน้าเว็บได้

// 1. เชื่อมต่อ PostgreSQL (SQL)
const pgPool = new Pool({
    host: process.env.PG_HOST,
    port: process.env.PG_PORT,
    user: process.env.PG_USER,
    password: process.env.PG_PASSWORD,
    database: process.env.PG_DATABASE,
});

pgPool
    .connect()
    .then((client) => {
        console.log("Connected to PostgreSQL (internsight_db)");
        client.release();
    })
    .catch((err) => {
        console.error("PostgreSQL connection error:", err.message);
    });

async function hashPassword(password) {
    const salt = randomBytes(16);
    const digest = await deriveKey("argon2id", {
        message: Buffer.from(password), nonce: salt, memory: 19456,
        passes: 2, parallelism: 1, tagLength: 32
    });
    const encode = (bytes) => bytes.toString("base64").replace(/=+$/, "");
    return `$argon2id$v=19$m=19456,t=2,p=1$${encode(salt)}$${encode(digest)}`;
}

async function matchesPassword(password, storedHash) {
    const parts = storedHash?.split("$");
    if (storedHash && (parts.length !== 6 || parts[1] !== "argon2id" ||
        parts[2] !== "v=19" || parts[3] !== "m=19456,t=2,p=1")) {
        throw new Error("unsupported_password_hash");
    }
    const salt = storedHash ? Buffer.from(parts[4], "base64") : Buffer.alloc(16);
    const expected = storedHash ? Buffer.from(parts[5], "base64") : Buffer.alloc(32);
    const actual = await deriveKey("argon2id", {
        message: Buffer.from(password), nonce: salt, memory: 19456,
        passes: 2, parallelism: 1, tagLength: 32
    });
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

app.post("/api/auth/register", async (req, res) => {
    const { studentId, email, admissionYear, password } = req.body || {};
    const address = typeof email === "string" ? email.trim().toLowerCase() : "";
    if (typeof studentId !== "string" || studentId.length !== 11 || !/^[0-9]{2}0905004[0-9]{2}$/.test(studentId)) {
        return res.status(400).json({ message: "รหัสนักศึกษาต้องมี 11 หลัก รูปแบบ ??0905004?? โดย ? เป็นตัวเลข 0–9 เช่น 67090500400" });
    }
    if (!Number.isInteger(admissionYear) || admissionYear < 2503 ||
        admissionYear > new Date().getFullYear() + 543 ||
        !/^[^\s@]+@[^\s@]+$/.test(address) || address.length > 100 ||
        typeof password !== "string" || password.length < 8 || password.length > 1024 ||
        !/[a-z]/i.test(password) || !/[0-9]/.test(password)) {
        return res.status(400).json({ message: "กรุณาตรวจรหัสนักศึกษา ปีที่เข้า อีเมล และรหัสผ่าน (อย่างน้อย 8 ตัวอักษร มีทั้งตัวอักษรและตัวเลข)" });
    }

    try {
        const hash = await hashPassword(password);
        await pgPool.query(
            "INSERT INTO public.users (student_code, admission_year, email, password_hash) VALUES ($1, $2, $3, $4)",
            [studentId, admissionYear, address, hash]
        );
        return res.status(201).json({ message: "สร้างบัญชีสำเร็จ" });
    } catch (error) {
        if (error.code === "23505") {
            return res.status(409).json({ message: "รหัสนักศึกษาหรืออีเมลนี้สมัครบัญชีแล้ว" });
        }
        console.error({ event: "registration_failed", code: error.code || error.name });
        return res.status(500).json({ message: "บันทึกบัญชีไม่ได้ กรุณาลองอีกครั้ง" });
    }
});

// เก็บสถานะการเข้าสู่ระบบและ OTP ชั่วคราวเฉพาะช่วงที่เซิร์ฟเวอร์ทำงาน
const sessions = new Map();
const otps = new Map();
const sessionLimitMs = 24 * 60 * 60 * 1000;
function sessionKey(req) {
    return /(?:^|; *)internsight_sid=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || "")?.[1];
}
function activeSession(req) {
    const session = sessions.get(sessionKey(req));
    return session && session.until > Date.now() ? session : null;
}
app.locals.activeSession = activeSession; // ใช้ดึง Session ของผู้ใช้ที่ Login อยู่

app.use(express.static(path.join(__dirname, "private"), { cacheControl: false, index: false }));

app.use(express.static(path.join(__dirname, "public"))); // ให้เปิดไฟล์ HTML ในโฟลเดอร์ public ได้

setInterval(() => {
    const now = Date.now();
    for (const [key, session] of sessions) {
        if (session.until <= now) sessions.delete(key);
    }
    for (const [uid, otpEntry] of otps) {
        if (otpEntry.expires <= now) otps.delete(uid);
    }
}, 60000).unref();

app.use("/api/auth", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
});

app.post("/api/auth/login", async (req, res) => {
    const { studentId, password } = req.body || {};
    if (typeof studentId !== "string" || !/^[0-9]{1,20}$/.test(studentId) ||
        typeof password !== "string" || !password.length || password.length > 1024) {
        return res.status(400).json({ message: "กรุณาตรวจรหัสนักศึกษาและรหัสผ่าน" });
    }
    try {
        const { rows } = await pgPool.query(
            "SELECT user_id, student_code, user_name, profile_image, password_hash FROM public.users WHERE student_code = $1",
            [studentId]
        );
        const user = rows[0];
        if (!await matchesPassword(password, user?.password_hash) || !user) {
            return res.status(401).json({ message: "รหัสนักศึกษาหรือรหัสผ่านไม่ถูกต้อง" });
        }
        sessions.delete(sessionKey(req));
        const key = randomBytes(32).toString("hex");
        const profile = {
            userId: user.user_id,
            studentCode: user.student_code,
            userName: user.user_name,
            profileImage: user.profile_image || null
        };
        sessions.set(key, { profile, until: Date.now() + sessionLimitMs });
        res.cookie("internsight_sid", key, { httpOnly: true, sameSite: "lax", secure: req.secure, path: "/" });
        return res.sendStatus(204);
    } catch (error) {
        console.error({ event: "login_failed", code: error.code || error.name });
        return res.status(500).json({ message: "เข้าสู่ระบบไม่ได้ กรุณาลองอีกครั้ง" });
    }
});

app.get("/api/auth/me", (req, res) => {
    const session = activeSession(req);
    if (!session) return res.sendStatus(401);
    return res.json(session.profile);
});

app.get("/api/settings", async (req, res) => {
    const { userId } = req.user;
    const result = await pgPool.query(
        "SELECT student_code, email, user_name, profile_image FROM public.users WHERE user_id = $1", [userId]
    );
    if (!result.rowCount) return res.sendStatus(401);
    return res.json(result.rows[0]);
});

app.put("/api/settings/profile", async (req, res) => {
    const { name, profileImage } = req.body || {};
    if (typeof name !== "string" || name.trim().length > 100) {
        return res.status(400).json({ message: "กรุณาตรวจชื่อที่แสดง" });
    }
    const { userId } = req.user;
    const cleanImage = typeof profileImage === "string" && profileImage.trim() !== "" ? profileImage.trim() : null;
    if (cleanImage !== null && !reviewRoutes.isValidDataImage(cleanImage)) {
        const currentRow = await pgPool.query("SELECT profile_image FROM public.users WHERE user_id = $1", [userId]);
        const existingImage = currentRow.rows[0]?.profile_image || null;
        if (cleanImage !== existingImage) {
            return res.status(400).json({ message: "รูปโปรไฟล์ต้องเป็นไฟล์รูปภาพ (JPG, PNG, WEBP, GIF) ขนาดไม่เกิน 5MB" });
        }
    }
    const userName = name.trim() || null;
    const result = await pgPool.query(
        "UPDATE public.users SET user_name = $1, profile_image = $2 WHERE user_id = $3",
        [userName, cleanImage, userId]
    );
    if (!result.rowCount) return res.sendStatus(401);
    for (const session of sessions.values()) {
        if (session.profile.userId === userId) {
            session.profile.userName = userName;
            session.profile.profileImage = cleanImage;
        }
    }

    // ซิงค์ชื่อผู้เขียนรีวิวและคอมเมนต์ใน MongoDB (เฉพาะโพสต์ที่ไม่ใช่โหมดไม่ระบุตัวตน)
    const displayAuthor = userName || "สมาชิก Internsight";
    await Promise.all([
        InternshipReview.updateMany(
            { user_id: userId, is_anonymous: { $ne: true } },
            { $set: { author_name: displayAuthor } }
        ),
        InternshipReview.updateMany(
            { "comments.author_id": userId },
            { $set: { "comments.$[c].author_name": displayAuthor } },
            { arrayFilters: [{ "c.author_id": userId }] }
        )
    ]).catch((err) => console.error("Mongo author sync error:", err.message));

    return res.sendStatus(204);
});

app.put("/api/settings/password", async (req, res) => {
    const { current, replacement } = req.body || {};
    if (typeof current !== "string" || !current.length || current.length > 1024 ||
        typeof replacement !== "string" || replacement.length < 8 || replacement.length > 1024 ||
        !/[a-z]/i.test(replacement) || !/[0-9]/.test(replacement) || current === replacement) {
        return res.status(400).json({ message: "ตรวจรหัสผ่านใหม่ตามเงื่อนไขบนฟอร์ม" });
    }
    const { userId } = req.user;
    const result = await pgPool.query("SELECT password_hash FROM public.users WHERE user_id = $1", [userId]);
    const previous = result.rows[0]?.password_hash;
    if (!previous || !await matchesPassword(current, previous)) {
        return res.status(403).json({ message: "รหัสผ่านปัจจุบันไม่ถูกต้อง" });
    }
    const updated = await pgPool.query(
        "UPDATE public.users SET password_hash = $1 WHERE user_id = $2 AND password_hash = $3",
        [await hashPassword(replacement), userId, previous]
    );
    if (!updated.rowCount) return res.status(409).json({ message: "ข้อมูลบัญชีเปลี่ยนแล้ว กรุณาลองใหม่" });
    for (const [key, session] of sessions) {
        if (session.profile.userId === userId && key !== sessionKey(req)) sessions.delete(key);
    }
    return res.sendStatus(204);
});

app.use("/api/settings", (error, req, res, next) => {
    console.error({ event: "settings_failed", code: error.code || error.name });
    res.status(500).json({ message: "ติดต่อฐานข้อมูลไม่ได้ กรุณาตรวจการตั้งค่าฐานข้อมูล" });
});

// npm install nodemailer ก่อน)
const nodemailer = require("nodemailer");

const mailer = process.env.GMAIL_USER
    ? nodemailer.createTransport({
          service: "gmail",
          auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD }
      })
    : null;

app.post("/api/auth/forgot", async (req, res) => {
    const { studentId } = req.body || {};
    res.json({ message: "ถ้ามีรหัสนักศึกษานี้ในระบบ เราส่ง OTP ไปที่อีเมลที่ลงทะเบียนไว้แล้ว" });
    if (typeof studentId !== "string" || !/^[0-9]{1,20}$/.test(studentId)) return;
    try {
        const { rows } = await pgPool.query(
            "SELECT user_id, email FROM public.users WHERE student_code = $1", [studentId]
        );
        if (!rows[0]) return;
        const code = String(require("node:crypto").randomInt(100000, 1000000));
        otps.set(rows[0].user_id, { code, expires: Date.now() + 5 * 60 * 1000, tries: 0 });
        const text = `รหัส OTP ของคุณคือ ${code} (หมดอายุใน 5 นาที)`;
        if (mailer) {
            await mailer.sendMail({ from: process.env.GMAIL_USER, to: rows[0].email, subject: "OTP รีเซ็ตรหัสผ่าน", text });
        } else {
            console.log("[OTP]", rows[0].email, code);
        }
    } catch (error) {
        console.error("forgot failed:", error.message);
    }
});

app.post("/api/auth/reset", async (req, res) => {
    const { studentId, otp, replacement } = req.body || {};
    if (typeof studentId !== "string" || !/^[0-9]{1,20}$/.test(studentId) ||
        typeof replacement !== "string" || replacement.length < 8 || replacement.length > 1024 ||
        !/[a-z]/i.test(replacement) || !/[0-9]/.test(replacement)) {
        return res.status(400).json({ message: "ตรวจรหัสนักศึกษาและเงื่อนไขรหัสผ่านใหม่" });
    }
    try {
        const { rows } = await pgPool.query(
            "SELECT user_id FROM public.users WHERE student_code = $1", [studentId]
        );
        const entry = rows[0] && otps.get(rows[0].user_id);
        const otpInput = Buffer.from(String(otp || "").trim());
        const otpExpected = Buffer.from(entry?.code || "000000");
        const otpMatched = Boolean(entry) && otpInput.length === otpExpected.length && timingSafeEqual(otpInput, otpExpected);
        if (!entry || Date.now() > entry.expires || entry.tries >= 5 || !otpMatched) {
            if (entry) entry.tries++;
            return res.status(400).json({ message: "OTP ไม่ถูกต้องหรือหมดอายุ" });
        }
        otps.delete(rows[0].user_id);
        await pgPool.query("UPDATE public.users SET password_hash = $1 WHERE user_id = $2",
            [await hashPassword(replacement), rows[0].user_id]);
        // ยกเลิก Session เก่าทั้งหมดของบัญชีนี้ทันทีหลังรีเซ็ตรหัสผ่าน
        for (const [key, session] of sessions) {
            if (session.profile.userId === rows[0].user_id) sessions.delete(key);
        }
        return res.sendStatus(204);
    } catch (error) {
        console.error("reset failed:", error.message);
        return res.status(500).json({ message: "รีเซ็ตรหัสผ่านไม่ได้ กรุณาลองอีกครั้ง" });
    }
});

app.post("/api/auth/logout", (req, res) => {
    sessions.delete(sessionKey(req));
    res.clearCookie("internsight_sid", { path: "/", httpOnly: true, sameSite: "lax", secure: req.secure });
    return res.sendStatus(204);
});

// 2. เชื่อมต่อ MongoDB (NoSQL)
mongoose
    .connect(process.env.MONGO_URI)
    .then(() => {
        console.log("Connected to MongoDB (internsight_nosql)");
    })
    .catch((err) => {
        console.error("MongoDB connection error:", err.message);
    });

app.get("/api/me/reviews", async (req, res) => {
    try {
        const reviews = await InternshipReview.find({ user_id: req.user.userId })
            .select("_id review_id user_id company_name job_name work_mode daily_pay description is_anonymous created_at author_name skills rating_culture rating_workload rating_mentor interview_questions.question_no comments.comment_no likes pros cons upvoted_by bookmarked_by.user_id")
            .sort({ created_at: -1, _id: -1 }).lean();
        for (const review of reviews) {
            review.bookmarked_by = review.bookmarked_by?.filter(entry => entry.user_id === req.user.userId) || [];
            if (!review.is_anonymous && req.user.userName) {
                review.author_name = req.user.userName;
            }
            if (!review.is_anonymous && req.user.profileImage) {
                review.author_image = req.user.profileImage;
            }
        }
        return res.json({ reviews });
    } catch (error) {
        console.error({ event: "my_reviews_failed", type: error.name });
        return res.status(500).json({ message: "โหลดรีวิวของคุณไม่ได้" });
    }
});

const editableReviewFields = [
    "company_name", "job_name", "industry_type", "daily_pay", "work_mode", "skills", "images",
    "description", "pros", "cons", "rating_culture", "rating_workload", "rating_mentor",
    "interview_questions", "is_anonymous"
];

app.get("/api/me/reviews/:id", async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.sendStatus(404);
    try {
        const review = await InternshipReview.findOne({ _id: req.params.id, user_id: req.user.userId })
            .select(editableReviewFields.join(" ")).lean();
        return review ? res.json(review) : res.sendStatus(404);
    } catch (error) {
        console.error({ event: "get_my_review_failed", type: error.name });
        return res.status(500).json({ message: "โหลดข้อมูลรีวิวเพื่อแก้ไขไม่ได้" });
    }
});

app.patch("/api/me/reviews/:id", async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.sendStatus(404);
    const changes = Object.fromEntries(editableReviewFields.filter(key => Object.hasOwn(req.body || {}, key))
        .map(key => [key, req.body[key]]));
    if (!Object.keys(changes).length) return res.sendStatus(400);

    try {
        if (Object.hasOwn(changes, "work_mode")) {
            const wm = String(changes.work_mode || "").trim();
            if (!reviewRoutes.ALLOWED_WORK_MODES.has(wm)) {
                return res.status(400).json({ message: "รูปแบบการทำงานต้องเป็น On-site, Hybrid หรือ Remote เท่านั้น" });
            }
            changes.work_mode = wm;
        }
        if (Object.hasOwn(changes, "daily_pay")) {
            const dp = String(changes.daily_pay ?? "").trim();
            if (dp !== "" && !/^\d+$/.test(dp)) {
                return res.status(400).json({ message: "ค่าตอบแทนต่อวันต้องเป็นตัวเลขจำนวนเต็มที่ไม่ติดลบ" });
            }
            changes.daily_pay = dp;
        }
        for (const rKey of ["rating_culture", "rating_workload", "rating_mentor"]) {
            if (Object.hasOwn(changes, rKey)) {
                const v = Number(changes[rKey]);
                if (!Number.isInteger(v) || v < 1 || v > 5) {
                    return res.status(400).json({ message: "คะแนนดาวต้องเป็นจำนวนเต็มระหว่าง 1 ถึง 5" });
                }
                changes[rKey] = v;
            }
        }
        for (const textKey of ["company_name", "job_name", "industry_type", "description", "pros", "cons"]) {
            if (Object.hasOwn(changes, textKey)) {
                const cleaned = String(changes[textKey] || "").trim();
                if (!cleaned) {
                    return res.status(400).json({ message: "กรุณากรอกข้อมูลสำคัญให้ครบถ้วน" });
                }
                changes[textKey] = cleaned;
            }
        }
        if (Object.hasOwn(changes, "interview_questions")) {
            changes.interview_questions = reviewRoutes.normalizeInterviewQuestions(changes.interview_questions);
        }
        if (Object.hasOwn(changes, "images")) {
            const existingDoc = await InternshipReview.findOne(
                { _id: req.params.id, user_id: req.user.userId },
                { images: 1 }
            ).lean();
            if (!existingDoc) return res.sendStatus(404);
            const existingImgSet = new Set((existingDoc.images || []).map((item) => item?.image).filter(Boolean));
            const imageResult = reviewRoutes.normalizeReviewImages(changes.images, null, existingImgSet);
            if (imageResult.error) {
                return res.status(400).json({ message: imageResult.error });
            }
            changes.images = imageResult.images;
        }
        if (Object.hasOwn(changes, "company_name")) {
            const resolvedCompany = await reviewRoutes.resolveCompany(changes.company_name, changes.industry_type);
            changes.company_id = resolvedCompany.company_id;
            changes.company_name = resolvedCompany.company_name || changes.company_name;
            if (resolvedCompany.industry_type && !changes.industry_type) {
                changes.industry_type = resolvedCompany.industry_type;
            }
        }
        if (Object.hasOwn(changes, "job_name")) {
            const resolvedJob = await reviewRoutes.resolveJobRole(changes.job_name);
            changes.job_id = resolvedJob.job_id;
            changes.job_name = resolvedJob.job_name || changes.job_name;
        }
        if (Object.hasOwn(changes, "skills")) {
            const resolvedSkills = await reviewRoutes.resolveTechSkills(changes.skills);
            if (resolvedSkills.skills.length === 0) {
                return res.status(400).json({ message: "กรุณาระบุทักษะอย่างน้อย 1 ทักษะ" });
            }
            changes.skill_ids = resolvedSkills.skill_ids;
            changes.skills = resolvedSkills.skills;
        }
        if (Object.hasOwn(changes, "is_anonymous")) {
            changes.is_anonymous = Boolean(changes.is_anonymous);
            changes.author_name = changes.is_anonymous
                ? "ผู้ไม่ประสงค์ออกนาม"
                : (req.user.userName || "สมาชิก Internsight");
        }

        const result = await InternshipReview.updateOne(
            { _id: req.params.id, user_id: req.user.userId }, { $set: changes }, { runValidators: true }
        );
        return res.sendStatus(result.matchedCount ? 204 : 404);
    } catch (error) {
        console.error({ event: "update_review_failed", type: error.name, message: error.message });
        return res.status(500).json({ message: "อัปเดตรีวิวไม่ได้" });
    }
});

app.delete("/api/me/reviews/:id", async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.sendStatus(404);
    try {
        const result = await InternshipReview.deleteOne({ _id: req.params.id, user_id: req.user.userId });
        return res.sendStatus(result.deletedCount ? 204 : 404);
    } catch (error) {
        console.error({ event: "delete_review_failed", type: error.name });
        return res.status(500).json({ message: "ลบรีวิวไม่ได้ กรุณาลองใหม่อีกครั้ง" });
    }
});

// ดูโปรไฟล์สาธารณะและรีวิวของสมาชิกตาม user_id (ซ่อนรีวิวที่เปิดโหมดไม่ระบุตัวตนหากไม่ใช่เจ้าของ)
app.get("/api/users/:userId/profile", async (req, res) => {
    const targetUserId = Number(req.params.userId);
    if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
        return res.status(404).json({ message: "ไม่พบข้อมูลผู้ใช้งานนี้" });
    }
    try {
        const { rows } = await pgPool.query(
            "SELECT user_id, student_code, admission_year, user_name, profile_image FROM public.users WHERE user_id = $1",
            [targetUserId]
        );
        if (!rows.length) {
            return res.status(404).json({ message: "ไม่พบข้อมูลผู้ใช้งานนี้" });
        }
        const target = rows[0];
        const isOwner = Number(req.user.userId) === targetUserId;
        const filter = isOwner ? { user_id: targetUserId } : { user_id: targetUserId, is_anonymous: { $ne: true } };

        const reviews = await InternshipReview.find(filter)
            .select("_id review_id user_id company_name job_name work_mode daily_pay description is_anonymous created_at author_name skills rating_culture rating_workload rating_mentor interview_questions.question_no comments.comment_no likes pros cons bookmarked_by.user_id upvoted_by")
            .sort({ created_at: -1, _id: -1 })
            .lean();

        const displayName = target.user_name || "สมาชิก Internsight";
        for (const review of reviews) {
            review.bookmarked_by = review.bookmarked_by?.filter((entry) => entry.user_id === req.user.userId) || [];
            if (!review.is_anonymous) {
                review.author_name = displayName;
                review.author_image = target.profile_image || null;
            }
        }

        return res.json({
            user: {
                userId: target.user_id,
                studentCode: target.student_code,
                admissionYear: target.admission_year,
                userName: target.user_name,
                profileImage: target.profile_image
            },
            isOwner,
            reviews
        });
    } catch (error) {
        console.error({ event: "public_profile_failed", type: error.name });
        return res.status(500).json({ message: "โหลดข้อมูลโปรไฟล์ไม่ได้" });
    }
});

app.locals.pgPool = pgPool;
app.use("/api/reviews", reviewRoutes);

// ป้องกันไม่ให้ Express ส่ง HTML Stack Trace หลุดกลับไปที่ Client บนเส้นทาง /api
app.use("/api", (error, req, res, next) => {
    console.error({ event: "api_unhandled_error", path: req.path, type: error?.name, code: error?.code });
    if (error?.type === "entity.too.large") {
        return res.status(413).json({ message: "ขนาดข้อมูลหรือรูปภาพใหญ่เกินที่ระบบรองรับ" });
    }
    return res.status(500).json({ message: "เกิดข้อผิดพลาดภายในระบบ กรุณาลองใหม่อีกครั้ง" });
});

// เริ่มรัน Server
app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}/login.html`);
});
