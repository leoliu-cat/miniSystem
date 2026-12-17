import express from "express";
import cors from "cors";
import nodemailer from "nodemailer";
import { createServer as createViteServer } from "vite";
import { Pool } from "pg";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import crypto from "crypto";
import path from "path";
import fs from "fs";
import multer from "multer";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import https from "https";
import dns from "dns";
import { setupWebsiteTables, mountWebsiteApi } from "./src/api-website";

if (dns.setDefaultResultOrder) {
  dns.setDefaultResultOrder("ipv4first");
}

/**
 * Resolves the given hostname to an IPv4 address.
 * If resolution fails, it returns the original hostname.
 */
async function getIpv4Host(hostname: string | undefined): Promise<string> {
  if (!hostname) return '';
  try {
    return await new Promise<string>((resolve, reject) => {
      dns.resolve4(hostname, (err, addresses) => {
        if (err || !addresses || addresses.length === 0) resolve(hostname);
        else resolve(addresses[0]);
      });
    });
  } catch (e) {
    return hostname;
  }
}

const SECRET_KEY = process.env.JWT_SECRET || "super-secret-key-for-dev";

// Ensure fonts directory exists and download a Chinese font if needed
const fontDir = path.join(process.cwd(), "fonts");
if (!fs.existsSync(fontDir)) {
  fs.mkdirSync(fontDir, { recursive: true });
}
const fontPath = path.join(fontDir, "NotoSansTC-Regular.otf");

function downloadFont() {
  if (!fs.existsSync(fontPath)) {
    console.log("Downloading Chinese font for PDF generation...");
    const file = fs.createWriteStream(fontPath);
    // Using a reliable CDN for Noto Sans CJK TC Regular
    https.get("https://cdn.jsdelivr.net/gh/googlefonts/noto-cjk@main/Sans/OTF/TraditionalChinese/NotoSansCJKtc-Regular.otf", function(response) {
      response.pipe(file);
      file.on("finish", () => {
        file.close();
        console.log("Font downloaded successfully.");
      });
    }).on("error", (err) => {
      fs.unlink(fontPath, () => {});
      console.error("Error downloading font:", err.message);
    });
  }
}
downloadFont();

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(cors());
  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ limit: '5mb', extended: true }));

  const DATA_DIR = process.env.DATA_DIR || process.cwd();

  // Configure multer for PDF uploads (in memory for R2)
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024 } // 100MB limit
  });


  const isPg = !!process.env.DATABASE_URL;
  const isS3 = !!process.env.R2_ENDPOINT;

  let pool: any;
  let db: any;
  let s3: any;

  // --- Simple In-Memory Cache System ---
  interface CacheEntry {
    data: any;
    timestamp: number;
  }
  const memCache: Record<string, CacheEntry> = {};
  const CACHE_TTL = 5 * 60 * 1000;

  const getCache = (key: string) => {
    const entry = memCache[key];
    if (entry && Date.now() - entry.timestamp < CACHE_TTL) return entry.data;
    return null;
  };

  const setCache = (key: string, data: any) => {
    memCache[key] = { data, timestamp: Date.now() };
  };

  const invalidateCache = (prefix: string) => {
    for (const key in memCache) {
      if (key.startsWith(prefix)) delete memCache[key];
    }
  };

  const invalidateCacheBySql = (sql: string) => {
    const s = sql.toUpperCase();
    if (s.includes('WEDDINGS') || s.includes('ORDERS') || s.includes('MARKETING_EMAIL_LOGS')) invalidateCache('weddings_');
    if (s.includes('DESIGNERS')) invalidateCache('designers_');
    if (s.includes('EXPENSES')) invalidateCache('expenses_');
    if (s.includes('INCOMES')) invalidateCache('incomes_');
    if (s.includes('SETTINGS')) invalidateCache('settings');
    if (s.includes('TEMPLATES')) invalidateCache('templates_');
    if (s.includes('QUOTATIONS')) invalidateCache('quotations_');
  };

  if (isS3) {
    let endpoint = process.env.R2_ENDPOINT!;
    if (!endpoint.startsWith('http')) {
      endpoint = `https://${endpoint}`;
    }
    s3 = new S3Client({
      region: "auto",
      endpoint,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY!,
        secretAccessKey: process.env.R2_SECRET_KEY!,
      }
    });
  } else {
    const localTemplatesDir = path.join(DATA_DIR, 'templates');
    if (!fs.existsSync(localTemplatesDir)) {
      fs.mkdirSync(localTemplatesDir, { recursive: true });
    }

    s3 = {
      send: async (command: any) => {
        const input = command.input || {};
        const filePath = input.Key ? path.join(localTemplatesDir, input.Key) : null;

        if (command instanceof PutObjectCommand) {
          fs.writeFileSync(filePath!, input.Body);
          return {};
        } else if (command instanceof GetObjectCommand) {
          if (!fs.existsSync(filePath!)) {
            const err: any = new Error('NoSuchKey');
            err.name = 'NoSuchKey';
            throw err;
          }
          const size = fs.statSync(filePath!).size;
          return {
            ContentType: input.Key.endsWith('.svgz') ? 'image/svg+xml' : 'application/pdf',
            ContentLength: size,
            Body: fs.createReadStream(filePath!)
          };
        } else if (command instanceof DeleteObjectCommand) {
          if (fs.existsSync(filePath!)) fs.unlinkSync(filePath!);
          return {};
        }
      }
    };
  }

  if (isPg) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false }
    });
    db = {
      prepare: (sql: string) => {
        return {
          get: async (...args: any[]) => {
            let pgSql = sql;
            let idx = 1;
            pgSql = pgSql.replace(/\?/g, () => `\$${idx++}`);
            const { rows } = await pool.query(pgSql, args);
            return rows[0];
          },
          all: async (...args: any[]) => {
            let pgSql = sql;
            let idx = 1;
            pgSql = pgSql.replace(/\?/g, () => `\$${idx++}`);
            const { rows } = await pool.query(pgSql, args);
            return rows;
          },
          run: async (...args: any[]) => {
            let pgSql = sql;
            let idx = 1;
            pgSql = pgSql.replace(/\?/g, () => `\$${idx++}`);
            if (pgSql.trim().toUpperCase().startsWith('INSERT') && !pgSql.toUpperCase().includes('RETURNING')) {
              pgSql += ' RETURNING *';
            }
            const result = await pool.query(pgSql, args);
            invalidateCacheBySql(sql);
            return { lastInsertRowid: (result.rows[0]?.id || 0), changes: result.rowCount };
          }
        };
      },
      exec: async (sql: string) => {
        const pgSql = sql.replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'SERIAL PRIMARY KEY')
                         .replace(/DATETIME/g, 'TIMESTAMP');
        await pool.query(pgSql);
        invalidateCacheBySql(sql);
      },
      transaction: async (cb: () => Promise<void>) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          // Temporarily monkey-patch the pool to use this client inside the callback
          const originalQuery = pool.query.bind(pool);
          pool.query = client.query.bind(client) as any;
          
          try {
            await cb();
            await client.query('COMMIT');
          } catch(err) {
            await client.query('ROLLBACK');
            throw err;
          } finally {
            pool.query = originalQuery;
          }
        } finally {
          client.release();
        }
      },
      pragma: async (cmd: string) => {
         console.log('Skipping pragma:', cmd);
         return [];
      }
    };
  } else {
    const { default: DatabaseConstructor } = await import('better-sqlite3');
    const sqliteDb = new DatabaseConstructor(path.join(DATA_DIR, "weddings.db"));
    sqliteDb.pragma('journal_mode = WAL');
    
    db = {
      prepare: (sql: string) => {
        const stmt = sqliteDb.prepare(sql);
        return {
          get: async (...args: any[]) => stmt.get(...args),
          all: async (...args: any[]) => stmt.all(...args),
          run: async (...args: any[]) => {
             const info = stmt.run(...args);
             if (info && info.lastInsertRowid && typeof info.lastInsertRowid === 'bigint') {
                info.lastInsertRowid = Number(info.lastInsertRowid);
             }
             invalidateCacheBySql(sql);
             return info;
          }
        };
      },
      exec: async (sql: string) => {
        sqliteDb.exec(sql);
        invalidateCacheBySql(sql);
      },
      transaction: async (cb: () => Promise<void>) => {
        sqliteDb.exec('BEGIN');
        try {
          await cb();
          sqliteDb.exec('COMMIT');
        } catch (err) {
          sqliteDb.exec('ROLLBACK');
          throw err;
        }
      },
      pragma: async (cmd: string) => sqliteDb.pragma(cmd)
    };
  }

  try {
    await db.exec(`
    CREATE TABLE IF NOT EXISTS weddings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      groom_name_zh TEXT,
      groom_name_en TEXT,
      bride_name_zh TEXT,
      bride_name_en TEXT,
      wedding_date TEXT,
      wedding_day_of_week TEXT,
      wedding_time TEXT,
      venue_name TEXT,
      venue_address TEXT,
      template_id TEXT,
      contact_source TEXT,
      social_id TEXT,
      groom_father_name TEXT,
      groom_mother_name TEXT,
      bride_father_name TEXT,
      bride_mother_name TEXT,
      grandparents_names TEXT,
      schedule_tea_ceremony TEXT,
      schedule_wedding_ceremony TEXT,
      schedule_welcome_reception TEXT,
      schedule_lunch_banquet TEXT,
      schedule_dinner_banquet TEXT,
      schedule_seeing_off TEXT,
      schedule_custom_1_label TEXT,
      schedule_custom_1_time TEXT,
      schedule_custom_2_label TEXT,
      schedule_custom_2_time TEXT,
      invitation_quantity INTEGER,
      envelope_sender_address TEXT,
      envelope_address_en TEXT,
      envelope_address_zh TEXT,
      receiver_name TEXT,
      receiver_phone TEXT,
      receiver_address TEXT,
      email TEXT,
      mobile_carrier TEXT,
      tax_id TEXT,
      discovery_source TEXT,
      discovery_source_other TEXT,
      schedule_unconfirmed INTEGER,
      wax_seal_style TEXT,
      wax_seal_color TEXT,
      envelope_color TEXT,
      envelope_foil_position TEXT,
      envelope_foil_extra_side INTEGER DEFAULT 0,
      envelope_logo TEXT,
      designer_id INTEGER,
      status TEXT DEFAULT '新進訂單',
      order_code TEXT,
      payment_date TEXT,
      amount INTEGER,
      design_deadline TEXT,
      delivery_date TEXT,
      tracking_number TEXT,
      processing_options TEXT,
      bank_last_5 TEXT,
      tax INTEGER,
      invoice_number TEXT,
      tags TEXT,
      order_type TEXT DEFAULT 'invitation',
      unsubscribed INTEGER DEFAULT 0,
      notes TEXT,
      is_printed INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS templates (
      id TEXT PRIMARY KEY,
      name TEXT,
      filename TEXT,
      filename_back TEXT,
      nas_url TEXT,
      nas_smb TEXT,
      category TEXT,
      editable_fields TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS designers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      role TEXT DEFAULT 'designer'
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS quotations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_name TEXT,
      ig_handle TEXT,
      email TEXT,
      phone TEXT,
      wedding_date TEXT,
      delivery_date TEXT,
      quotation_data TEXT,
      total_amount INTEGER,
      status TEXT DEFAULT 'pending',
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS marketing_email_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wedding_id INTEGER,
      sent_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      expense_date TEXT NOT NULL,
      item_name TEXT NOT NULL,
      amount INTEGER NOT NULL,
      category TEXT NOT NULL,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS incomes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      income_date TEXT NOT NULL,
      item_name TEXT NOT NULL,
      amount INTEGER NOT NULL,
      tax INTEGER DEFAULT 0,
      bank_last_5 TEXT,
      notes TEXT,
      invoice_number TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS email_verification_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      code TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  try {
    await db.exec(`ALTER TABLE templates ADD COLUMN nas_url TEXT;`);
  } catch(e: any) {
    // Column might already exist
  }
  
  try {
    await db.exec(`ALTER TABLE templates ADD COLUMN nas_smb TEXT;`);
  } catch(e: any) {
    // Column might already exist
  }

  try {
    await db.exec(`ALTER TABLE templates ADD COLUMN category TEXT;`);
  } catch(e: any) {
    // Column might already exist
  }

  try {
    await db.exec(`ALTER TABLE templates ADD COLUMN editable_fields TEXT;`);
  } catch(e: any) {
    // Column might already exist
  }

  try {
    await db.exec(`ALTER TABLE weddings ADD COLUMN is_printed INTEGER DEFAULT 0;`);
  } catch(e: any) {
    // Column might already exist
  }

  // Seed default email template
  const defaultSubjectTemplate = "您的喜帖快遞已寄出 - 訂單 #{{order_id}}";
  const defaultBodyTemplate = "親愛的 {{groom_name}} & {{bride_name}} 您好，\n\n您的喜帖已經寄出囉！\n快遞單號為：{{tracking_number}}\n\n如有任何問題，歡迎隨時與我們聯繫。\n\n祝您 順心\nMini Style Cards";
  
  const defaultMarketingSubject = "專屬優惠通知";
  const defaultMarketingBody = "親愛的 {{groom_name}} & {{bride_name}} 您好，\n\n感謝您選擇 Mini Style Cards！\n\n我們為您準備了專屬優惠，歡迎回購！\n\n祝您 順心\nMini Style Cards\n\n若您不想再收到此類通知，請點擊以下連結退訂：\n{{unsubscribe_link}}";

  const subjectSetting = await db.prepare("SELECT value FROM settings WHERE key = 'email_subject'").get();
  if (!subjectSetting) {
    await db.prepare("INSERT INTO settings (key, value) VALUES ('email_subject', ?)").run(defaultSubjectTemplate);
  }
  const bodySetting = await db.prepare("SELECT value FROM settings WHERE key = 'email_body'").get();
  if (!bodySetting) {
    await db.prepare("INSERT INTO settings (key, value) VALUES ('email_body', ?)").run(defaultBodyTemplate);
  }
  const marketingSubjectSetting = await db.prepare("SELECT value FROM settings WHERE key = 'marketing_email_subject'").get();
  if (!marketingSubjectSetting) {
    await db.prepare("INSERT INTO settings (key, value) VALUES ('marketing_email_subject', ?)").run(defaultMarketingSubject);
  }
  const marketingBodySetting = await db.prepare("SELECT value FROM settings WHERE key = 'marketing_email_body'").get();
  if (!marketingBodySetting) {
    await db.prepare("INSERT INTO settings (key, value) VALUES ('marketing_email_body', ?)").run(defaultMarketingBody);
  }
  const tagsSetting = await db.prepare("SELECT value FROM settings WHERE key = 'recommended_tags'").get();
  if (!tagsSetting) {
    await db.prepare("INSERT INTO settings (key, value) VALUES ('recommended_tags', ?)").run("已買書約,潛在彌月客,VIP,急件,海外客戶,需特別注意");
  }

  try {
    const newColumns = [
      { name: 'contact_source', type: 'TEXT' },
      { name: 'social_id', type: 'TEXT' },
      { name: 'groom_father_name', type: 'TEXT' },
      { name: 'groom_mother_name', type: 'TEXT' },
      { name: 'bride_father_name', type: 'TEXT' },
      { name: 'bride_mother_name', type: 'TEXT' },
      { name: 'grandparents_names', type: 'TEXT' },
      { name: 'schedule_tea_ceremony', type: 'TEXT' },
      { name: 'schedule_wedding_ceremony', type: 'TEXT' },
      { name: 'schedule_welcome_reception', type: 'TEXT' },
      { name: 'schedule_lunch_banquet', type: 'TEXT' },
      { name: 'schedule_dinner_banquet', type: 'TEXT' },
      { name: 'schedule_seeing_off', type: 'TEXT' },
      { name: 'invitation_quantity', type: 'INTEGER' },
      { name: 'envelope_sender_address', type: 'TEXT' },
      { name: 'receiver_name', type: 'TEXT' },
      { name: 'receiver_phone', type: 'TEXT' },
      { name: 'receiver_address', type: 'TEXT' },
      { name: 'email', type: 'TEXT' },
      { name: 'schedule_unconfirmed', type: 'INTEGER' },
      { name: 'wax_seal_style', type: 'TEXT' },
      { name: 'wax_seal_color', type: 'TEXT' },
      { name: 'envelope_color', type: 'TEXT' },
      { name: 'envelope_foil_position', type: 'TEXT' },
      { name: 'envelope_logo', type: 'TEXT' },
      { name: 'designer_id', type: 'INTEGER' },
      { name: 'status', type: "TEXT DEFAULT '新進訂單'" },
      { name: 'order_code', type: 'TEXT' },
      { name: 'payment_date', type: 'TEXT' },
      { name: 'amount', type: 'INTEGER' },
      { name: 'design_deadline', type: 'TEXT' },
      { name: 'delivery_date', type: 'TEXT' },
      { name: 'tracking_number', type: 'TEXT' },
      { name: 'processing_options', type: 'TEXT' },
      { name: 'bank_last_5', type: 'TEXT' },
      { name: 'tax', type: 'INTEGER' },
      { name: 'invoice_number', type: 'TEXT' },
      { name: 'tags', type: 'TEXT' },
      { name: 'order_type', type: "TEXT DEFAULT 'invitation'" },
      { name: 'unsubscribed', type: 'INTEGER DEFAULT 0' },
      { name: 'notes', type: 'TEXT' },
      { name: 'shipped_date', type: 'TEXT' },
      { name: 'mobile_carrier', type: 'TEXT' },
      { name: 'tax_id', type: 'TEXT' },
      { name: 'wedding_day_of_week', type: 'TEXT' },
      { name: 'schedule_custom_1_label', type: 'TEXT' },
      { name: 'schedule_custom_1_time', type: 'TEXT' },
      { name: 'schedule_custom_2_label', type: 'TEXT' },
      { name: 'schedule_custom_2_time', type: 'TEXT' },
      { name: 'envelope_foil_extra_side', type: 'INTEGER DEFAULT 0' },
      { name: 'envelope_address_en', type: 'TEXT' },
      { name: 'envelope_address_zh', type: 'TEXT' },
      { name: 'discovery_source', type: 'TEXT' },
      { name: 'discovery_source_other', type: 'TEXT' }
    ];

    for (const col of newColumns) {
      try {
        await db.exec(`ALTER TABLE weddings ADD COLUMN ${col.name} ${col.type}`);
      } catch (e) {
        // Ignore if column already exists
      }
    }

    // Migration: update existing weddings tax to 5% if it is 0 or NULL
    try {
      await db.exec(`
        UPDATE weddings 
        SET tax = ROUND(amount * 0.05) 
        WHERE tax IS NULL OR tax = 0
      `);
    } catch(e) {}

    try {
      await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_order_code ON weddings(order_code) WHERE order_code IS NOT NULL;");
    } catch(e) {}

    // Migration: delete default templates
    try {
      await db.prepare("DELETE FROM templates WHERE id IN ('template1', 'template2')").run();
    } catch (e) {}

    // Create expenses table
    try {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS expenses (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          expense_date TEXT NOT NULL,
          item_name TEXT NOT NULL,
          amount INTEGER NOT NULL,
          category TEXT NOT NULL,
          notes TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `);
    } catch (e) {}

    // Create incomes table
    try {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS incomes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          income_date TEXT NOT NULL,
          item_name TEXT NOT NULL,
          amount INTEGER NOT NULL,
          tax INTEGER DEFAULT 0,
          bank_last_5 TEXT,
          notes TEXT,
          invoice_number TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `);
    } catch (e) {}

    // Migration: Add invoice_number to incomes if it doesn't exist
    try {
      await db.exec("ALTER TABLE incomes ADD COLUMN invoice_number TEXT");
    } catch(e) {}

    // Migration: Add notes to quotations
    try {
      await db.exec("ALTER TABLE quotations ADD COLUMN notes TEXT");
    } catch(e) {}

    // Migration: Add role column to designers
    try {
      await db.exec("ALTER TABLE designers ADD COLUMN role TEXT DEFAULT 'designer'");
    } catch(e) {}

  } catch (migrationErr) {
    console.warn('Skipping migrations', migrationErr);
  }

  // Seed default templates if none exist
  // Removed default templates as per user request

  // Seed default designers if none exist
  const designerCount = await db.prepare("SELECT COUNT(*) as count FROM designers").get() as any;
  if (designerCount.count == 0) {
    const insertDesigner = db.prepare("INSERT INTO designers (name, username, password) VALUES (?, ?, ?)");
    const defaultPassword = bcrypt.hashSync("password123", 10);
    await insertDesigner.run("Leo", "leo", defaultPassword);
    await insertDesigner.run("Joanne", "joanne", defaultPassword);
  }

  // Ensure admin account exists
  try {
    const adminExists = await db.prepare("SELECT id FROM designers WHERE username = 'admin'").get();
    if (!adminExists) {
      const adminPassword = bcrypt.hashSync("admin123", 10);
      await db.prepare("INSERT INTO designers (name, username, password, role) VALUES (?, ?, ?, ?)").run("管理員", "admin", adminPassword, "admin");
    }
  } catch (e) {
    console.warn("Skipping admin creation:", e);
  }
  
  await setupWebsiteTables(db);
  
  } catch (dbInitErr) {
    console.error("Database initialization failed (quota exceeded or connection error):", dbInitErr);
  }

  // Auth Middleware
  const authenticateToken = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const authHeader = req.headers['authorization'];
    const token = (authHeader && authHeader.split(' ')[1]) || (req.query.token as string);
    if (token == null) {
      console.log("No token provided");
      return res.sendStatus(401);
    }
    jwt.verify(token, SECRET_KEY, (err: any, user: any) => {
      if (err) {
        console.error("JWT Verify Error:", err.message);
        return res.sendStatus(403);
      }
      (req as any).user = user;
      next();
    });
  };

  mountWebsiteApi(app, db, authenticateToken);

  // User Auth API
  app.post("/api/user/register", async (req, res) => {
    try {
      const { email, password } = req.body;
      if (!email || !password) return res.status(400).json({ error: "請提供 Email 與密碼" });
      
      const existingUser = await db.prepare("SELECT * FROM users WHERE email = ?").get(email);
      if (existingUser) return res.status(400).json({ error: "此 Email 已被註冊" });
      
      const hashedPassword = bcrypt.hashSync(password, 10);
      await db.prepare("INSERT INTO users (email, password) VALUES (?, ?)").run(email, hashedPassword);
      
      res.json({ success: true, message: "註冊成功" });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/user/login", async (req, res) => {
    try {
      const { email, password } = req.body;
      const user = await db.prepare("SELECT * FROM users WHERE email = ?").get(email) as any;
      if (!user) return res.status(400).json({ error: "無效的帳號或密碼" });
      
      const validPassword = bcrypt.compareSync(password, user.password);
      if (!validPassword) return res.status(400).json({ error: "無效的帳號或密碼" });
      
      const token = jwt.sign({ id: user.id, email: user.email, role: 'user' }, SECRET_KEY, { expiresIn: '24h' });
      res.json({ token, user: { id: user.id, email: user.email } });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Admin API Routes
  app.post("/api/login", async (req, res) => {
    try {
      const { username, password } = req.body;
      const designer = await db.prepare("SELECT * FROM designers WHERE username = ?").get(username) as any;
      if (!designer) return res.status(400).json({ error: "無效的帳號或密碼" });
      
      const validPassword = bcrypt.compareSync(password, designer.password);
      if (!validPassword) return res.status(400).json({ error: "無效的帳號或密碼" });
      
      const token = jwt.sign({ id: designer.id, name: designer.name, username: designer.username, role: designer.role }, SECRET_KEY, { expiresIn: '24h' });
      res.json({ token, designer: { id: designer.id, name: designer.name, role: designer.role } });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/auth/send-verification-code", async (req, res) => {
    try {
      const { email } = req.body;
      if (!email || typeof email !== "string" || !email.trim()) {
        return res.status(400).json({ error: "Email is required" });
      }
      const normalizedEmail = email.trim();

      // Generate cryptographically secure 6-digit code
      const code = crypto.randomInt(100000, 1000000).toString();
      
      // Expire in 10 minutes
      const expires_at = Date.now() + 10 * 60 * 1000;

      await db.prepare("INSERT INTO email_verification_codes (email, code, expires_at) VALUES (?, ?, ?)").run(normalizedEmail, code, expires_at);

      const subject = "您的網站驗證碼";
      const body = `您的驗證碼是：${code}\n驗證碼有效期限為 10 分鐘，請盡快輸入。`;

      if (process.env.RESEND_API_KEY) {
        console.log("[EMAIL] Sending verification code via Resend API to", normalizedEmail);
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            from: process.env.SMTP_FROM || 'onboarding@resend.dev',
            to: [normalizedEmail],
            subject: subject,
            text: body
          })
        });
        if (!response.ok) {
           throw new Error(`Resend API Error: ${await response.text()}`);
        }
      } else {
        console.log(`[EMAIL] Simulated sending verification code to ${normalizedEmail}`);
      }

      res.json({ success: true, message: "Verification code sent" });
    } catch (error: any) {
      console.error("Error sending verification code:", error);
      res.status(500).json({ error: "Failed to send verification code", details: error.message });
    }
  });

  app.post("/api/auth/verify-code", async (req, res) => {
    try {
      const { email, code } = req.body;
      if (!email || !code || typeof email !== "string" || typeof code !== "string") {
        return res.status(400).json({ error: "Email and code are required" });
      }

      const normalizedEmail = email.trim();
      const normalizedCode = code.trim();
      if (!normalizedEmail || !normalizedCode) {
        return res.status(400).json({ error: "Email and code are required" });
      }

      const record = await db.prepare("SELECT * FROM email_verification_codes WHERE LOWER(email) = LOWER(?) ORDER BY id DESC LIMIT 1").get(normalizedEmail) as any;
      if (!record) {
        return res.status(400).json({ error: "未找到驗證碼記錄，請重新發送" });
      }

      const expectedBuf = Buffer.from(String(record.code), "utf8");
      const providedBuf = Buffer.from(normalizedCode, "utf8");
      const isCodeValid =
        expectedBuf.length === providedBuf.length &&
        crypto.timingSafeEqual(expectedBuf, providedBuf);

      if (!isCodeValid) {
        return res.status(400).json({ error: "驗證碼錯誤" });
      }

      if (Date.now() > Number(record.expires_at)) {
        return res.status(400).json({ error: "驗證碼已過期，請重新發送" });
      }

      // Consume used verification codes so they cannot be replayed
      await db.prepare("DELETE FROM email_verification_codes WHERE LOWER(email) = LOWER(?)").run(normalizedEmail);

      // Find or create website member (mirroring /api/auth/firebase-login)
      let user = await db.prepare("SELECT * FROM website_users WHERE LOWER(email) = LOWER(?)").get(normalizedEmail) as any;

      if (!user) {
        const memberEmail = normalizedEmail.toLowerCase();
        const randomPassword = crypto.randomBytes(16).toString("hex");
        const hashedPassword = await bcrypt.hash(randomPassword, 10);
        const name = memberEmail.split("@")[0];

        const result = await db.prepare(
          "INSERT INTO website_users (email, password, name, phone, address, wedding_date) VALUES (?, ?, ?, ?, ?, ?)"
        ).run(memberEmail, hashedPassword, name, "", "", "");

        user = {
          id: result.lastInsertRowid,
          email: memberEmail,
          name,
          phone: "",
          address: "",
          wedding_date: ""
        };
      } else {
        delete user.password;
      }

      const websiteToken = jwt.sign(
        { id: user.id, email: user.email, isWebsiteUser: true },
        SECRET_KEY,
        { expiresIn: "7d" }
      );

      res.json({ success: true, message: "Verification successful", token: websiteToken, user });
    } catch (error: any) {
      console.error("Error verifying code:", error);
      res.status(500).json({ error: "Failed to verify code" });
    }
  });

  app.get("/api/designers", authenticateToken, async (req, res) => {
    try {
      const cacheKey = "designers_all";
      const cached = getCache(cacheKey);
      if (cached) return res.json(cached);

      const designers = await db.prepare("SELECT id, name, username FROM designers").all();
      setCache(cacheKey, designers);
      res.json(designers);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/designers", authenticateToken, async (req, res) => {
    try {
      const { name, username, password } = req.body;
      if (!name || !username || !password) {
        return res.status(400).json({ error: "請填寫所有欄位" });
      }
      const existing = await db.prepare("SELECT id FROM designers WHERE username = ?").get(username);
      if (existing) {
        return res.status(400).json({ error: "此帳號已存在" });
      }
      const hashedPassword = bcrypt.hashSync(password, 10);
      const info = await db.prepare("INSERT INTO designers (name, username, password) VALUES (?, ?, ?)").run(name, username, hashedPassword);
      res.json({ success: true, id: info.lastInsertRowid });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/designers/:id", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { name, password } = req.body;
      if (!name) {
        return res.status(400).json({ error: "請填寫顯示名稱" });
      }
      
      if (password) {
        const hashedPassword = bcrypt.hashSync(password, 10);
        await db.prepare("UPDATE designers SET name = ?, password = ? WHERE id = ?").run(name, hashedPassword, id);
      } else {
        await db.prepare("UPDATE designers SET name = ? WHERE id = ?").run(name, id);
      }
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/designers/:id", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      await db.prepare("DELETE FROM designers WHERE id = ?").run(id);
      // Also unassign this designer from any weddings
      await db.prepare("UPDATE weddings SET designer_id = NULL WHERE designer_id = ?").run(id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Settings API
  app.get("/api/settings/public", async (req, res) => {
    try {
      const cacheKey = "settings_public";
      const cached = getCache(cacheKey);
      if (cached) return res.json(cached);

      const keys = ['wedding_form_image_a', 'wedding_form_image_b', 'wedding_form_image_c', 'wedding_form_image_e'];
      const placeholders = keys.map(() => '?').join(',');
      const settings = await db.prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`).all(...keys) as any[];
      const settingsMap = settings.reduce((acc, curr) => ({ ...acc, [curr.key]: curr.value }), {});
      
      setCache(cacheKey, settingsMap);
      res.json(settingsMap);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/settings", authenticateToken, async (req, res) => {
    try {
      const cacheKey = "settings_all";
      const cached = getCache(cacheKey);
      if (cached) return res.json(cached);

      const settings = await db.prepare("SELECT key, value FROM settings").all() as any[];
      const settingsMap = settings.reduce((acc, curr) => ({ ...acc, [curr.key]: curr.value }), {});
      
      setCache(cacheKey, settingsMap);
      res.json(settingsMap);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/settings", authenticateToken, async (req, res) => {
    try {
      const { 
        email_subject, 
        email_body, 
        recommended_tags,
        quotation_packages,
        quotation_illustrators,
        quotation_addons,
        quotation_independent_addons,
        quotation_certificates,
        quotation_terms,
        wedding_form_image_a,
        wedding_form_image_b,
        wedding_form_image_c,
        wedding_form_image_e
      } = req.body;
      
      const stmt = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
      
      await db.transaction(async () => {
        if (email_subject !== undefined) await stmt.run('email_subject', email_subject);
        if (email_body !== undefined) await stmt.run('email_body', email_body);
        if (recommended_tags !== undefined) await stmt.run('recommended_tags', recommended_tags);
        if (quotation_packages !== undefined) await stmt.run('quotation_packages', quotation_packages);
        if (quotation_illustrators !== undefined) await stmt.run('quotation_illustrators', quotation_illustrators);
        if (quotation_addons !== undefined) await stmt.run('quotation_addons', quotation_addons);
        if (quotation_independent_addons !== undefined) await stmt.run('quotation_independent_addons', quotation_independent_addons);
        if (quotation_certificates !== undefined) await stmt.run('quotation_certificates', quotation_certificates);
        if (quotation_terms !== undefined) await stmt.run('quotation_terms', quotation_terms);
        if (wedding_form_image_a !== undefined) await stmt.run('wedding_form_image_a', wedding_form_image_a);
        if (wedding_form_image_b !== undefined) await stmt.run('wedding_form_image_b', wedding_form_image_b);
        if (wedding_form_image_c !== undefined) await stmt.run('wedding_form_image_c', wedding_form_image_c);
        if (wedding_form_image_e !== undefined) await stmt.run('wedding_form_image_e', wedding_form_image_e);
      });
      
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/templates", async (req, res) => {
    try {
      const cacheKey = "templates_all";
      const cached = getCache(cacheKey);
      if (cached) return res.json(cached);

      const stmt = db.prepare("SELECT * FROM templates ORDER BY created_at ASC");
      const templates = await stmt.all();
      setCache(cacheKey, templates);
      res.json(templates);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/templates", authenticateToken, upload.single("file"), async (req, res) => {
    try {
      const { name, nas_url, nas_smb, category, editable_fields } = req.body;
      if (!name) {
        return res.status(400).json({ error: "Template name is required" });
      }

      const id = Date.now().toString();
      let filename = null;

      if (req.file) {
        const file = req.file;
        const bucketName = process.env.R2_BUCKET!;
        // Make sure to use correct extension for image
        const ext = file.originalname.split('.').pop()?.toLowerCase() || 'png';
        filename = `template-${id}.${ext}`;
        
        if (isS3) {
          try {
            await s3.send(new PutObjectCommand({
              Bucket: bucketName,
              Key: filename,
              Body: file.buffer,
              ContentType: file.mimetype,
            }));
          } catch (s3Error: any) {
            console.error("S3 Upload Error:", s3Error);
            return res.status(500).json({ error: "Storage upload failed: " + s3Error.message });
          }
        } else {
          try {
            const templateDir = path.join(DATA_DIR, "templates");
            if (!fs.existsSync(templateDir)) {
              fs.mkdirSync(templateDir, { recursive: true });
            }
            fs.writeFileSync(path.join(templateDir, filename), file.buffer);
          } catch (localError: any) {
            console.error("Local Upload Error:", localError);
          }
        }
      }

      const stmt = db.prepare("INSERT INTO templates (id, name, nas_url, nas_smb, category, editable_fields, filename) VALUES (?, ?, ?, ?, ?, ?, ?)");
      await stmt.run(id, name, nas_url || null, nas_smb || null, category || null, editable_fields || null, filename);

      res.json({ success: true, id, name, nas_url, nas_smb, category, editable_fields, filename });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/templates/:id", authenticateToken, upload.single("file"), async (req, res) => {
    try {
      const { id } = req.params;
      const { name, nas_url, nas_smb, category, editable_fields } = req.body;
      if (!name) return res.status(400).json({ error: "Template name is required" });

      const currentTemplate = await db.prepare("SELECT * FROM templates WHERE id = ?").get(id) as any;
      if (!currentTemplate) return res.status(404).json({ error: "Template not found" });

      let newFilename = currentTemplate.filename;

      if (req.file) {
        const file = req.file;
        const bucketName = process.env.R2_BUCKET!;
        const ext = file.originalname.split('.').pop()?.toLowerCase() || 'png';
        newFilename = `template-${Date.now()}.${ext}`;
        
        if (isS3) {
          try {
            await s3.send(new PutObjectCommand({
              Bucket: bucketName,
              Key: newFilename,
              Body: file.buffer,
              ContentType: file.mimetype,
            }));
          } catch (s3Error: any) {
            console.error("S3 Upload Error:", s3Error);
            return res.status(500).json({ error: "Storage upload failed: " + s3Error.message });
          }
        } else {
          try {
            const templateDir = path.join(DATA_DIR, "templates");
            if (!fs.existsSync(templateDir)) {
              fs.mkdirSync(templateDir, { recursive: true });
            }
            fs.writeFileSync(path.join(templateDir, newFilename), file.buffer);
          } catch (localError: any) {
            console.error("Local Upload Error:", localError);
          }
        }
      }

      const stmt = db.prepare("UPDATE templates SET name = ?, nas_url = ?, nas_smb = ?, category = ?, editable_fields = ?, filename = ? WHERE id = ?");
      await stmt.run(name, nas_url || null, nas_smb || null, category || null, editable_fields || null, newFilename, id);
      res.json({ success: true, id, name, nas_url, nas_smb, category, editable_fields, filename: newFilename });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/templates/:id", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const getStmt = db.prepare("SELECT filename FROM templates WHERE id = ?");
      const template = await getStmt.get(id) as any;
      if (template?.filename) {
         try {
           await s3.send(new DeleteObjectCommand({
             Bucket: process.env.R2_BUCKET!,
             Key: template.filename,
           }));
         } catch (e) {
           console.error("Failed to delete from S3:", e);
         }
      }
      const stmt = db.prepare("DELETE FROM templates WHERE id = ?");
      await stmt.run(id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/weddings/:id", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const stmt = db.prepare("DELETE FROM weddings WHERE id = ?");
      await stmt.run(id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // --- New Order Workflow Endpoints ---

  // 1. Admin creates a new order manually
  app.post("/api/admin/orders", authenticateToken, async (req, res) => {
    try {
      const {
        template_id,
        contact_source,
        social_id,
        designer_id,
        payment_date,
        amount,
        design_deadline,
        delivery_date,
        invitation_quantity,
        wax_seal_style,
        wax_seal_color,
        envelope_color,
        envelope_foil_position,
        envelope_logo,
        processing_options,
        order_type,
        notes
      } = req.body;

      // Generate a unique order code (e.g., 8 random uppercase alphanumeric characters)
      const order_code = Math.random().toString(36).substring(2, 10).toUpperCase();

      const stmt = db.prepare(`
        INSERT INTO weddings (
          template_id, contact_source, social_id, designer_id,
          payment_date, amount, design_deadline, delivery_date,
          invitation_quantity, wax_seal_style, wax_seal_color,
          envelope_color, envelope_foil_position, envelope_logo,
          processing_options, order_code, status, order_type, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '等待填寫資料', ?, ?)
      `);

      const info = await stmt.run(
        template_id, contact_source, social_id, designer_id || null,
        payment_date, amount, design_deadline, delivery_date,
        invitation_quantity, wax_seal_style, wax_seal_color,
        envelope_color, envelope_foil_position, envelope_logo,
        processing_options, order_code, order_type || 'invitation', notes
      );

      res.json({ success: true, id: info.lastInsertRowid, order_code });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // 1.5 Duplicate an order
  app.post("/api/orders/:id/duplicate", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const order = await db.prepare("SELECT * FROM weddings WHERE id = ?").get(id) as any;
      
      if (!order) {
        return res.status(404).json({ error: "Order not found" });
      }

      // Generate a new unique order code
      const new_order_code = Math.random().toString(36).substring(2, 10).toUpperCase();

      // Remove fields that shouldn't be copied exactly or are auto-generated
      delete order.id;
      delete order.created_at;
      delete order.updated_at;
      
      // Update specific fields for the new order
      order.order_code = new_order_code;
      order.status = '等待填寫資料';

      const keys = Object.keys(order);
      const values = Object.values(order);
      const placeholders = keys.map(() => '?').join(', ');

      const stmt = db.prepare(`
        INSERT INTO weddings (${keys.join(', ')})
        VALUES (${placeholders})
      `);

      const info = await stmt.run(...values);

      res.json({ success: true, id: info.lastInsertRowid, order_code: new_order_code });
    } catch (error: any) {
      console.error("Error duplicating order:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // 2. Get order details by order_code for the customer form
  app.get("/api/orders/code/:orderCode", async (req, res) => {
    try {
      const { orderCode } = req.params;
      const stmt = db.prepare("SELECT * FROM weddings WHERE order_code = ?");
      const order = await stmt.get(orderCode);

      if (!order) {
        return res.status(404).json({ error: "Order not found" });
      }

      res.json(order);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // 3. Customer submits their details
  app.post("/api/orders/code/:orderCode/details", async (req, res) => {
    try {
      const { orderCode } = req.params;
      const {
        groom_name_zh, groom_name_en, bride_name_zh, bride_name_en,
        wedding_date, wedding_day_of_week, wedding_time, venue_name, venue_address,
        groom_father_name, groom_mother_name, bride_father_name, bride_mother_name,
        grandparents_names, schedule_tea_ceremony, schedule_wedding_ceremony,
        schedule_welcome_reception, schedule_lunch_banquet, schedule_dinner_banquet, schedule_seeing_off,
        schedule_custom_1_label, schedule_custom_1_time, schedule_custom_2_label, schedule_custom_2_time,
        envelope_sender_address, envelope_address_en, envelope_address_zh,
        receiver_name, receiver_phone, receiver_address,
        email, mobile_carrier, tax_id, schedule_unconfirmed,
        invitation_quantity, envelope_color, envelope_foil_position, envelope_foil_extra_side, envelope_logo,
        wax_seal_style, wax_seal_color,
        discovery_source, discovery_source_other
      } = req.body;

      const allowedDiscoverySources = new Set([
        "A. google 搜尋關鍵字(喜帖、婚禮小物)",
        "B. FB",
        "C. IG",
        "D. Threads",
        "E. 親友介紹",
        "F. 其他"
      ]);
      const cleanDiscoverySource = typeof discovery_source === "string" ? discovery_source.trim() : "";
      if (cleanDiscoverySource && !allowedDiscoverySources.has(cleanDiscoverySource)) {
        return res.status(400).json({ error: "無效的問卷選項" });
      }
      const cleanDiscoverySourceOther =
        cleanDiscoverySource === "F. 其他" && typeof discovery_source_other === "string"
          ? discovery_source_other.trim().slice(0, 200)
          : "";

      const stmt = db.prepare(`
        UPDATE weddings SET
          groom_name_zh = ?, groom_name_en = ?, bride_name_zh = ?, bride_name_en = ?,
          wedding_date = ?, wedding_day_of_week = ?, wedding_time = ?, venue_name = ?, venue_address = ?,
          groom_father_name = ?, groom_mother_name = ?, bride_father_name = ?, bride_mother_name = ?,
          grandparents_names = ?, schedule_tea_ceremony = ?, schedule_wedding_ceremony = ?,
          schedule_welcome_reception = ?, schedule_lunch_banquet = ?, schedule_dinner_banquet = ?, schedule_seeing_off = ?,
          schedule_custom_1_label = ?, schedule_custom_1_time = ?, schedule_custom_2_label = ?, schedule_custom_2_time = ?,
          envelope_sender_address = ?, envelope_address_en = ?, envelope_address_zh = ?,
          receiver_name = ?, receiver_phone = ?, receiver_address = ?,
          email = ?, mobile_carrier = ?, tax_id = ?, schedule_unconfirmed = ?,
          invitation_quantity = ?, envelope_color = ?, envelope_foil_position = ?, envelope_foil_extra_side = ?, envelope_logo = ?,
          wax_seal_style = ?, wax_seal_color = ?,
          discovery_source = ?, discovery_source_other = ?,
          status = '新進訂單'
        WHERE order_code = ?
      `);

      const info = await stmt.run(
        groom_name_zh, groom_name_en, bride_name_zh, bride_name_en,
        wedding_date, wedding_day_of_week || "", wedding_time, venue_name, venue_address,
        groom_father_name, groom_mother_name, bride_father_name, bride_mother_name,
        grandparents_names, schedule_tea_ceremony || "", schedule_wedding_ceremony,
        schedule_welcome_reception, schedule_lunch_banquet, schedule_dinner_banquet, schedule_seeing_off || "",
        schedule_custom_1_label || "", schedule_custom_1_time || "", schedule_custom_2_label || "", schedule_custom_2_time || "",
        envelope_sender_address || "", envelope_address_en || "", envelope_address_zh || "",
        receiver_name, receiver_phone, receiver_address,
        email, mobile_carrier || "", tax_id || "", schedule_unconfirmed ? 1 : 0,
        invitation_quantity, envelope_color, envelope_foil_position, envelope_foil_extra_side ? 1 : 0, envelope_logo || "",
        wax_seal_style, wax_seal_color,
        cleanDiscoverySource, cleanDiscoverySourceOther,
        orderCode
      );

      if (info.changes === 0) {
        return res.status(404).json({ error: "Order not found" });
      }

      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // 4. Update order status, tracking, etc. (Admin/Designer)
  app.put("/api/orders/:id", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const data = req.body;
      
      // Filter out fields that shouldn't be updated directly like id, created_at
      const allowedFields = [
        'groom_name_zh', 'groom_name_en', 'bride_name_zh', 'bride_name_en',
        'wedding_date', 'wedding_day_of_week', 'wedding_time', 'venue_name', 'venue_address',
        'template_id', 'contact_source', 'social_id', 'groom_father_name',
        'groom_mother_name', 'bride_father_name', 'bride_mother_name',
        'grandparents_names', 'schedule_tea_ceremony', 'schedule_wedding_ceremony',
        'schedule_welcome_reception', 'schedule_lunch_banquet', 'schedule_dinner_banquet', 'schedule_seeing_off',
        'schedule_custom_1_label', 'schedule_custom_1_time', 'schedule_custom_2_label', 'schedule_custom_2_time',
        'invitation_quantity', 'envelope_sender_address', 'envelope_address_en', 'envelope_address_zh',
        'receiver_name', 'receiver_phone', 'receiver_address', 'email', 'mobile_carrier', 'tax_id',
        'schedule_unconfirmed', 'wax_seal_style', 'wax_seal_color', 'envelope_color',
        'envelope_foil_position', 'envelope_foil_extra_side',
        'envelope_logo', 'designer_id', 'status', 'tracking_number', 'payment_date',
        'amount', 'design_deadline', 'delivery_date', 'processing_options',
        'bank_last_5', 'tax', 'invoice_number', 'tags', 'notes', 'shipped_date',
        'discovery_source', 'discovery_source_other'
      ];

      const updateFields: string[] = [];
      const updateValues: any[] = [];

      for (const key of Object.keys(data)) {
        if (allowedFields.includes(key)) {
          updateFields.push(`${key} = ?`);
          if (key === 'schedule_unconfirmed' || key === 'envelope_foil_extra_side') {
            updateValues.push(data[key] ? 1 : 0);
          } else {
            updateValues.push(data[key]);
          }
        }
      }

      if (updateFields.length === 0) {
        return res.status(400).json({ error: "No valid fields to update" });
      }

      updateValues.push(id);
      const query = `UPDATE weddings SET ${updateFields.join(', ')} WHERE id = ?`;
      
      await db.prepare(query).run(...updateValues);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/orders/:id/status", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { status } = req.body;
      await db.prepare("UPDATE weddings SET status = ? WHERE id = ?").run(status, id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/orders/:id/tracking", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { tracking_number } = req.body;
      await db.prepare("UPDATE weddings SET tracking_number = ? WHERE id = ?").run(tracking_number, id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/orders/:id/send-email", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { subject, body, to } = req.body;

      console.log(`[EMAIL SIMULATION] Sending email to ${to}`);
      console.log(`Subject: ${subject}`);
      console.log(`Body: ${body}`);

      // Try Resend API (HTTPS)
      if (process.env.RESEND_API_KEY) {
        console.log("[EMAIL] Sending via Resend API...");
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            from: process.env.SMTP_FROM || 'onboarding@resend.dev',
            to: to,
            subject: subject,
            text: body
          })
        });
        if (!response.ok) {
          throw new Error(`Resend API Error: ${await response.text()}`);
        }
        return res.json({ success: true, api: 'resend' });
      }

      // Try SendGrid API (HTTPS)
      if (process.env.SENDGRID_API_KEY) {
        console.log("[EMAIL] Sending via SendGrid API...");
        const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${process.env.SENDGRID_API_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            personalizations: [{ to: [{ email: to }] }],
            from: { email: process.env.SMTP_FROM || 'test@example.com' },
            subject: subject,
            content: [{ type: 'text/plain', value: body }]
          })
        });
        if (!response.ok) {
          throw new Error(`SendGrid API Error: ${await response.text()}`);
        }
        return res.json({ success: true, api: 'sendgrid' });
      }

      if (!process.env.SMTP_HOST) {
        console.warn("[EMAIL] No SMTP_HOST configured. Simulation only.");
        return res.json({ success: true, simulated: true });
      }

      try {
        const ipv4Host = await getIpv4Host(process.env.SMTP_HOST);
        const transporter = nodemailer.createTransport({
          host: ipv4Host,
          port: Number(process.env.SMTP_PORT),
          secure: Number(process.env.SMTP_PORT) === 465, // true for 465, false for other ports
          tls: {
            servername: process.env.SMTP_HOST // Required for SNI since we're connecting via IP
          },
          auth: {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS,
          },
          connectionTimeout: 10000,
          greetingTimeout: 10000,
          socketTimeout: 10000,
        });
        await transporter.sendMail({
          from: process.env.SMTP_FROM || process.env.SMTP_USER,
          to,
          subject,
          text: body
        });
        console.log("[EMAIL] Sent successfully via SMTP");
        return res.json({ success: true });
      } catch (error: any) {
        console.error("[EMAIL] Error sending email:", error);
        return res.status(500).json({ error: error.message || "Failed to send email" });
      }
    } catch (error: any) {
      console.error("[EMAIL ERROR]", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/orders/:id/payment", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { payment_date, amount } = req.body;
      const tax = Math.round((amount || 0) * 0.05);
      await db.prepare("UPDATE weddings SET payment_date = ?, amount = ?, tax = ? WHERE id = ?").run(payment_date, amount, tax, id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/orders/:id/dates", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { design_deadline, delivery_date, shipped_date } = req.body;
      
      let query = "UPDATE weddings SET design_deadline = ?, delivery_date = ?";
      const params: any[] = [design_deadline, delivery_date];
      
      if (shipped_date !== undefined) {
        query += ", shipped_date = ?";
        params.push(shipped_date);
      }
      
      query += " WHERE id = ?";
      params.push(id);
      
      await db.prepare(query).run(...params);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/weddings", async (req, res) => {
    try {
      const {
        groom_name_zh,
        groom_name_en,
        bride_name_zh,
        bride_name_en,
        wedding_date,
        wedding_time,
        venue_name,
        venue_address,
        template_id,
        contact_source,
        social_id,
        groom_father_name,
        groom_mother_name,
        bride_father_name,
        bride_mother_name,
        grandparents_names,
        schedule_tea_ceremony,
        schedule_wedding_ceremony,
        schedule_welcome_reception,
        schedule_lunch_banquet,
        schedule_dinner_banquet,
        schedule_seeing_off,
        invitation_quantity,
        envelope_sender_address,
        receiver_name,
        receiver_phone,
        receiver_address,
        email,
        schedule_unconfirmed,
        wax_seal_style,
        wax_seal_color,
        envelope_color,
        envelope_foil_position,
        envelope_logo
      } = req.body;

      const stmt = db.prepare(`
        INSERT INTO weddings (
          groom_name_zh, groom_name_en, bride_name_zh, bride_name_en,
          wedding_date, wedding_time, venue_name, venue_address, template_id,
          contact_source, social_id, groom_father_name, groom_mother_name,
          bride_father_name, bride_mother_name, grandparents_names,
          schedule_tea_ceremony, schedule_wedding_ceremony, schedule_welcome_reception, schedule_lunch_banquet,
          schedule_dinner_banquet, schedule_seeing_off, invitation_quantity,
          envelope_sender_address, receiver_name, receiver_phone, receiver_address,
          email, schedule_unconfirmed, wax_seal_style, wax_seal_color,
          envelope_color, envelope_foil_position, envelope_logo
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const info = await stmt.run(
        groom_name_zh,
        groom_name_en,
        bride_name_zh,
        bride_name_en,
        wedding_date,
        wedding_time || "",
        venue_name,
        venue_address,
        template_id,
        contact_source || "",
        social_id || "",
        groom_father_name || "",
        groom_mother_name || "",
        bride_father_name || "",
        bride_mother_name || "",
        grandparents_names || "",
        schedule_tea_ceremony || "",
        schedule_wedding_ceremony || "",
        schedule_welcome_reception || "",
        schedule_lunch_banquet || "",
        schedule_dinner_banquet || "",
        schedule_seeing_off || "",
        invitation_quantity || "",
        envelope_sender_address || "",
        receiver_name || "",
        receiver_phone || "",
        receiver_address || "",
        email || "",
        schedule_unconfirmed ? 1 : 0,
        wax_seal_style || "",
        wax_seal_color || "",
        envelope_color || "",
        envelope_foil_position || "",
        envelope_logo || ""
      );

      res.json({ success: true, id: info.lastInsertRowid });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // --- Expenses Endpoints ---
  app.get("/api/expenses", authenticateToken, async (req, res) => {
    try {
      const cacheKey = "expenses_all";
      const cached = getCache(cacheKey);
      if (cached) return res.json(cached);

      const stmt = db.prepare("SELECT * FROM expenses ORDER BY expense_date DESC");
      const expenses = await stmt.all();
      setCache(cacheKey, expenses);
      res.json(expenses);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/expenses", authenticateToken, async (req, res) => {
    try {
      const { expense_date, item_name, amount, category, notes } = req.body;
      const stmt = db.prepare(`
        INSERT INTO expenses (expense_date, item_name, amount, category, notes)
        VALUES (?, ?, ?, ?, ?)
      `);
      const info = await stmt.run(expense_date, item_name, amount, category, notes);
      res.json({ success: true, id: info.lastInsertRowid });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/expenses/:id", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { expense_date, item_name, amount, category, notes } = req.body;
      const stmt = db.prepare(`
        UPDATE expenses 
        SET expense_date = ?, item_name = ?, amount = ?, category = ?, notes = ?
        WHERE id = ?
      `);
      await stmt.run(expense_date, item_name, amount, category, notes, id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/expenses/:id", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const stmt = db.prepare("DELETE FROM expenses WHERE id = ?");
      await stmt.run(id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // --- Incomes Endpoints ---
  app.get("/api/incomes", authenticateToken, async (req, res) => {
    try {
      const cacheKey = "incomes_all";
      const cached = getCache(cacheKey);
      if (cached) return res.json(cached);

      const stmt = db.prepare("SELECT * FROM incomes ORDER BY income_date DESC");
      const incomes = await stmt.all();
      setCache(cacheKey, incomes);
      res.json(incomes);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/incomes", authenticateToken, async (req, res) => {
    try {
      const { income_date, item_name, amount, tax, bank_last_5, notes, invoice_number } = req.body;
      const stmt = db.prepare(`
        INSERT INTO incomes (income_date, item_name, amount, tax, bank_last_5, notes, invoice_number)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const result = await stmt.run(income_date, item_name, amount, tax || 0, bank_last_5 || '', notes || '', invoice_number || '');
      res.json({ id: result.lastInsertRowid });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/incomes/:id", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { income_date, item_name, amount, tax, bank_last_5, notes, invoice_number } = req.body;
      const stmt = db.prepare(`
        UPDATE incomes 
        SET income_date = ?, item_name = ?, amount = ?, tax = ?, bank_last_5 = ?, notes = ?, invoice_number = ?
        WHERE id = ?
      `);
      await stmt.run(income_date, item_name, amount, tax || 0, bank_last_5 || '', notes || '', invoice_number || '', id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/incomes/:id", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const stmt = db.prepare("DELETE FROM incomes WHERE id = ?");
      await stmt.run(id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // --- Quotations API ---
  app.get("/api/quotations", authenticateToken, async (req, res) => {
    try {
      const cacheKey = "quotations_all";
      const cached = getCache(cacheKey);
      if (cached) return res.json(cached);

      const stmt = db.prepare("SELECT * FROM quotations ORDER BY created_at DESC");
      const quotations = await stmt.all();
      setCache(cacheKey, quotations);
      res.json(quotations);
    } catch (error) {
      console.error("Error fetching quotations:", error);
      res.status(500).json({ error: "Failed to fetch quotations" });
    }
  });

  app.get("/api/quotations/:id", async (req, res) => {
    try {
      const stmt = db.prepare("SELECT * FROM quotations WHERE id = ?");
      const quotation = await stmt.get(req.params.id);
      if (quotation) {
        res.json(quotation);
      } else {
        res.status(404).json({ error: "Quotation not found" });
      }
    } catch (error) {
      console.error("Error fetching quotation:", error);
      res.status(500).json({ error: "Failed to fetch quotation" });
    }
  });

  app.post("/api/quotations", authenticateToken, async (req, res) => {
    try {
      const { customer_name, ig_handle, email, phone, wedding_date, delivery_date, quotation_data, total_amount, notes } = req.body;
      const stmt = db.prepare(`
        INSERT INTO quotations (customer_name, ig_handle, email, phone, wedding_date, delivery_date, quotation_data, total_amount, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const result = await stmt.run(customer_name, ig_handle, email, phone, wedding_date, delivery_date, quotation_data, total_amount, notes);
      res.json({ success: true, id: result.lastInsertRowid });
    } catch (error) {
      console.error("Error creating quotation:", error);
      res.status(500).json({ error: "Failed to create quotation" });
    }
  });

  app.put("/api/quotations/:id", authenticateToken, async (req, res) => {
    try {
      const {
        customer_name,
        ig_handle,
        email,
        phone,
        wedding_date,
        delivery_date,
        quotation_data,
        total_amount,
        notes
      } = req.body;

      const stmt = db.prepare(`
        UPDATE quotations 
        SET customer_name = ?, ig_handle = ?, email = ?, phone = ?, wedding_date = ?, delivery_date = ?, quotation_data = ?, total_amount = ?, notes = ?
        WHERE id = ?
      `);
      await stmt.run(
        customer_name,
        ig_handle,
        email,
        phone,
        wedding_date,
        delivery_date,
        quotation_data,
        total_amount,
        notes,
        req.params.id
      );
      res.json({ success: true });
    } catch (error) {
      console.error("Error updating quotation:", error);
      res.status(500).json({ error: "Failed to update quotation" });
    }
  });

  app.put("/api/quotations/:id/status", authenticateToken, async (req, res) => {
    try {
      const { status } = req.body;
      const stmt = db.prepare("UPDATE quotations SET status = ? WHERE id = ?");
      await stmt.run(status, req.params.id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error updating quotation status:", error);
      res.status(500).json({ error: "Failed to update quotation status" });
    }
  });

  app.delete("/api/quotations/:id", authenticateToken, async (req, res) => {
    try {
      const stmt = db.prepare("DELETE FROM quotations WHERE id = ?");
      await stmt.run(req.params.id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting quotation:", error);
      res.status(500).json({ error: "Failed to delete quotation" });
    }
  });

  // Marketing Email Endpoint
  app.post("/api/weddings/:id/marketing-email", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { subject, body } = req.body;
      
      const wedding = await db.prepare("SELECT * FROM weddings WHERE id = ?").get(id) as any;
      if (!wedding) {
        return res.status(404).json({ error: "Wedding not found" });
      }

      if (wedding.unsubscribed) {
        return res.status(400).json({ error: "Customer has unsubscribed" });
      }

      const email = wedding.receiver_email || wedding.email;
      if (!email) {
        return res.status(400).json({ error: "No email address found" });
      }

      // Try Resend API (HTTPS)
      if (process.env.RESEND_API_KEY) {
        console.log("[EMAIL] Sending marketing via Resend API...");
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            from: process.env.SMTP_FROM || 'onboarding@resend.dev',
            to: email,
            subject: subject,
            text: body
          })
        });
        if (!response.ok) {
          throw new Error(`Resend API Error: ${await response.text()}`);
        }
        await db.prepare("INSERT INTO marketing_email_logs (wedding_id) VALUES (?)").run(id);
        return res.json({ success: true, api: 'resend' });
      }

      // Try SendGrid API (HTTPS)
      if (process.env.SENDGRID_API_KEY) {
        console.log("[EMAIL] Sending marketing via SendGrid API...");
        const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${process.env.SENDGRID_API_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            personalizations: [{ to: [{ email: email }] }],
            from: { email: process.env.SMTP_FROM || 'test@example.com' },
            subject: subject,
            content: [{ type: 'text/plain', value: body }]
          })
        });
        if (!response.ok) {
          throw new Error(`SendGrid API Error: ${await response.text()}`);
        }
        await db.prepare("INSERT INTO marketing_email_logs (wedding_id) VALUES (?)").run(id);
        return res.json({ success: true, api: 'sendgrid' });
      }

      if (!process.env.SMTP_HOST) {
        console.warn("[EMAIL] No SMTP_HOST configured. Simulation only.");
        await db.prepare("INSERT INTO marketing_email_logs (wedding_id) VALUES (?)").run(id);
        return res.json({ success: true, simulated: true });
      }

      const ipv4Host = await getIpv4Host(process.env.SMTP_HOST);
      const transporter = nodemailer.createTransport({
        host: ipv4Host,
        port: Number(process.env.SMTP_PORT),
        secure: Number(process.env.SMTP_PORT) === 465, // true for 465, false for other ports
        tls: {
          servername: process.env.SMTP_HOST // Required for SNI since we're connecting via IP
        },
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS,
        },
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 10000,
      });

      const mailOptions = {
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: email,
        subject: subject,
        text: body,
      };

      await transporter.sendMail(mailOptions);

      // Log the marketing email
      await db.prepare("INSERT INTO marketing_email_logs (wedding_id) VALUES (?)").run(id);

      res.json({ success: true });
    } catch (error: any) {
      console.error("Error sending marketing email:", error);
      res.status(500).json({ error: error.message || "Failed to send email" });
    }
  });

  // Generic Email Sending Endpoint
  app.post("/api/send-email", authenticateToken, async (req, res) => {
    try {
      const { to, subject, html, text } = req.body;
      if (!to || !subject || (!html && !text)) {
        return res.status(400).json({ error: "Missing required fields: to, subject, and either html or text" });
      }

      const resendKey = process.env.RESEND_API_KEY;
      const sendgridKey = process.env.SENDGRID_API_KEY;
      const smtpHost = process.env.SMTP_HOST;

      if (resendKey) {
        console.log("[EMAIL] Sending via Resend API...");
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${resendKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            from: process.env.SMTP_FROM || 'test@example.com',
            to: Array.isArray(to) ? to : [to],
            subject: subject,
            html: html,
            text: text
          })
        });

        if (!response.ok) {
          const errData = await response.json().catch(() => ({}));
          throw new Error(`Resend API Error: ${response.status} ${JSON.stringify(errData)}`);
        }
        return res.json({ success: true, method: 'resend' });

      } else if (sendgridKey) {
        console.log("[EMAIL] Sending via SendGrid API...");
        const toArray = Array.isArray(to) ? to.map(email => ({ email })) : [{ email: to }];
        const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${sendgridKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            personalizations: [{ to: toArray }],
            from: { email: process.env.SMTP_FROM || 'test@example.com' },
            subject: subject,
            content: [
              html ? { type: 'text/html', value: html } : undefined,
              text ? { type: 'text/plain', value: text } : undefined
            ].filter(Boolean)
          })
        });

        if (!response.ok) {
          const errData = await response.json().catch(() => ({}));
          throw new Error(`SendGrid API Error: ${response.status} ${JSON.stringify(errData)}`);
        }
        return res.json({ success: true, method: 'sendgrid' });

      } else if (!smtpHost) {
        console.warn("[EMAIL] No SMTP_HOST or API Keys configured. Simulation only.");
        return res.json({ success: true, method: 'simulation' });
      }

      console.log("[EMAIL] Sending via general SMTP...");
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: parseInt(process.env.SMTP_PORT || "587"),
        secure: process.env.SMTP_PORT === "465",
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS,
        },
      });

      await transporter.sendMail({
        from: process.env.SMTP_FROM || '"系統通知" <test@example.com>',
        to: Array.isArray(to) ? to.join(', ') : to,
        subject: subject,
        text: text,
        html: html,
      });

      res.json({ success: true, method: 'smtp' });
    } catch (error: any) {
      console.error("[EMAIL ERROR] Error sending email:", error);
      res.status(500).json({ error: error.message || "Failed to send email" });
    }
  });

  // Unsubscribe Endpoint (Public)
  app.get("/api/unsubscribe/:id", async (req, res) => {
    try {
      const { id } = req.params;
      await db.prepare("UPDATE weddings SET unsubscribed = 1 WHERE id = ?").run(id);
      res.send(`
        <html>
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <title>退訂成功</title>
            <style>
              body { font-family: sans-serif; text-align: center; padding: 50px; color: #333; }
              h1 { color: #e11d48; }
            </style>
          </head>
          <body>
            <h1>退訂成功</h1>
            <p>您已成功取消訂閱行銷通知，未來將不會再收到此類信件。</p>
          </body>
        </html>
      `);
    } catch (error) {
      res.status(500).send("退訂失敗，請聯絡客服。");
    }
  });

  // Toggle Unsubscribe Endpoint (Admin)
  app.put("/api/weddings/:id/unsubscribe", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { unsubscribed } = req.body;
      await db.prepare("UPDATE weddings SET unsubscribed = ? WHERE id = ?").run(unsubscribed ? 1 : 0, id);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to update unsubscribe status" });
    }
  });

  // Get Marketing Logs Endpoint
  app.get("/api/weddings/:id/marketing-logs", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const logs = await db.prepare("SELECT * FROM marketing_email_logs WHERE wedding_id = ? ORDER BY sent_at DESC").all(id);
      res.json(logs);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch logs" });
    }
  });

  app.get("/api/weddings", authenticateToken, async (req, res) => {
    try {
      const cacheKey = "weddings_all"; // We can keep a cached version of the summary
      const cached = getCache(cacheKey);
      if (cached) {
        return res.json(cached);
      }

      const stmt = db.prepare(`
        SELECT 
          w.id, w.order_code, w.status, w.contact_source, w.social_id,
          w.groom_name_zh, w.bride_name_zh, w.groom_name_en, w.bride_name_en,
          w.wedding_date, w.payment_date, w.amount, w.design_deadline,
          w.delivery_date, w.shipped_date, w.email, w.tracking_number, w.created_at,
          w.receiver_name, w.receiver_phone, w.receiver_address,
          w.designer_id, w.unsubscribed as marketing_email_optout, w.template_id,
          w.bank_last_5, w.tax, w.invoice_number, w.order_type, w.notes, w.invitation_quantity,
          w.is_printed, w.discovery_source, w.discovery_source_other,
          t.name as template_name,
          t.nas_url as template_nas_url,
          t.nas_smb as template_nas_smb,
          w.tags,
          COALESCE(ml.marketing_count_30d, 0) as marketing_count_30d,
          ml.last_marketing_sent_at
        FROM weddings w 
        LEFT JOIN templates t ON w.template_id = t.id
        LEFT JOIN (
          SELECT 
            wedding_id,
            SUM(CASE WHEN sent_at >= ? THEN 1 ELSE 0 END) as marketing_count_30d,
            MAX(sent_at) as last_marketing_sent_at
          FROM marketing_email_logs
          GROUP BY wedding_id
        ) ml ON w.id = ml.wedding_id
        ORDER BY w.created_at DESC
      `);
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const weddings = await stmt.all(thirtyDaysAgo);
      
      setCache(cacheKey, weddings);
      res.json(weddings);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/weddings/:id", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const stmt = db.prepare(`
        SELECT w.*, 
               t.name as template_name,
               t.nas_url as template_nas_url,
               t.nas_smb as template_nas_smb
        FROM weddings w 
        LEFT JOIN templates t ON w.template_id = t.id
        WHERE w.id = ?
      `);
      const wedding = await stmt.get(id);
      if (!wedding) return res.status(404).json({ error: "Wedding not found" });
      res.json(wedding);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/weddings/:id/assign", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { designer_id } = req.body;
      await db.prepare("UPDATE weddings SET designer_id = ? WHERE id = ?").run(designer_id, id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/weddings/:id/status", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { status } = req.body;
      
      if (status === '已出貨') {
        const today = new Date().toISOString().split('T')[0];
        const current = await db.prepare("SELECT shipped_date FROM weddings WHERE id = ?").get(id) as any;
        if (current && !current.shipped_date) {
            await db.prepare("UPDATE weddings SET status = ?, shipped_date = ? WHERE id = ?").run(status, today, id);
        } else {
            await db.prepare("UPDATE weddings SET status = ? WHERE id = ?").run(status, id);
        }
      } else {
        await db.prepare("UPDATE weddings SET status = ? WHERE id = ?").run(status, id);
      }
      res.json({ success: true, shipped_date: status === '已出貨' ? new Date().toISOString().split('T')[0] : null });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/weddings/:id/is-printed", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { is_printed } = req.body;
      await db.prepare("UPDATE weddings SET is_printed = ? WHERE id = ?").run(is_printed ? 1 : 0, id);
      invalidateCache('weddings_');
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/weddings/:id/download-txt", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const stmt = db.prepare("SELECT * FROM weddings WHERE id = ?");
      const wedding = await stmt.get(id) as any;

      if (!wedding) {
        return res.status(404).json({ error: "Wedding not found" });
      }

      const textLines = [
        `訂單編號：#${wedding.id}`,
        `聯絡來源：${wedding.contact_source || '-'}`,
        `社群帳號：${wedding.social_id || '-'}`,
        '',
        `新郎中文名：${wedding.groom_name_zh || '-'}`,
        `新郎英文名：${wedding.groom_name_en || '-'}`,
        `新娘中文名：${wedding.bride_name_zh || '-'}`,
        `新娘英文名：${wedding.bride_name_en || '-'}`,
        '',
        `婚宴日期：${wedding.wedding_date || '-'}${wedding.wedding_day_of_week ? ` (${wedding.wedding_day_of_week})` : ''}`,
        `婚宴時間：${wedding.wedding_time || '-'}`,
        `場地名稱：${wedding.venue_name || '-'}`,
        `場地地址：${wedding.venue_address || '-'}`,
        '',
        `新郎父親：${wedding.groom_father_name || '-'}`,
        `新郎母親：${wedding.groom_mother_name || '-'}`,
        `新娘父親：${wedding.bride_father_name || '-'}`,
        `新娘母親：${wedding.bride_mother_name || '-'}`,
        `祖父母：${wedding.grandparents_names || '-'}`,
        '',
        ...(wedding.schedule_tea_ceremony ? [`奉茶儀式：${wedding.schedule_tea_ceremony}`] : []),
        `證婚儀式：${wedding.schedule_wedding_ceremony || '-'}`,
        `迎賓酒會：${wedding.schedule_welcome_reception || '-'}`,
        `浪漫午宴：${wedding.schedule_lunch_banquet || '-'}`,
        `浪漫晚宴：${wedding.schedule_dinner_banquet || '-'}`,
        ...(wedding.schedule_seeing_off ? [`禮賓謝客：${wedding.schedule_seeing_off}`] : []),
        ...(wedding.schedule_custom_1_label || wedding.schedule_custom_1_time ? [`${wedding.schedule_custom_1_label || '自訂行程 1'}：${wedding.schedule_custom_1_time || '-'}`] : []),
        ...(wedding.schedule_custom_2_label || wedding.schedule_custom_2_time ? [`${wedding.schedule_custom_2_label || '自訂行程 2'}：${wedding.schedule_custom_2_time || '-'}`] : []),
        '',
        `喜帖數量：${wedding.invitation_quantity || '-'}`,
        `收件人姓名：${wedding.receiver_name || '-'}`,
        `收件人電話：${wedding.receiver_phone || '-'}`,
        `收件人地址：${wedding.receiver_address || '-'}`,
        `Email：${wedding.email || '-'}`,
        `手機載具：${wedding.mobile_carrier || '-'}`,
        `統一編號：${wedding.tax_id || '-'}`,
        `最初認識 MiniStylecards 管道：${wedding.discovery_source ? (wedding.discovery_source_other ? `${wedding.discovery_source} (${wedding.discovery_source_other})` : wedding.discovery_source) : '-'}`,
        '',
        `封蠟款式：${wedding.wax_seal_style || '-'}`,
        `封蠟顏色：${wedding.wax_seal_color || '-'}`,
        `信封顏色：${wedding.envelope_color || '-'}`,
        `信封燙金位置：${wedding.envelope_foil_position || '-'}`,
        `加購一面燙金($6/份)：${wedding.envelope_foil_extra_side ? '是' : '否'}`,
        ...(wedding.envelope_address_en ? [`信封英文地址：${wedding.envelope_address_en}`] : []),
        ...(wedding.envelope_address_zh ? [`信封中文地址：${wedding.envelope_address_zh}`] : []),
        ...(wedding.envelope_sender_address && !wedding.envelope_address_en && !wedding.envelope_address_zh ? [`信封寄件人地址：${wedding.envelope_sender_address}`] : []),
        `信封 Logo：${wedding.envelope_logo || '-'}`,
        '',
        `【加工選項】`
      ];

      if (wedding.processing_options) {
        try {
          const options = JSON.parse(wedding.processing_options);
          const labels: Record<string, string> = {
            "Illustrator": "插畫",
            "Material": "卡片印刷",
            "CardsBronzing": "卡片燙金",
            "Envelope": "信封製作",
            "BackingPaper": "內襯製作",
            "Sticker": "貼紙選擇",
            "WaxStrips": "蠟條(9條1包)",
            "MarriageContract": "結婚書約",
            "Oath": "誓言本",
            "Ribbon": "緞帶",
            "Others": "其他"
          };
          for (const [key, value] of Object.entries(options)) {
            const categoryData = value as any;
            const tags: string[] = Array.isArray(categoryData) ? categoryData : (categoryData.tags || []);
            const quantity: number = categoryData.quantity || 0;
            
            if (tags.length > 0 || quantity > 0) {
              let line = `${labels[key] || key}：`;
              if (tags.length > 0) line += tags.join(', ');
              if (quantity > 0) line += ` (數量: ${quantity})`;
              textLines.push(line);
            }
          }
        } catch (e) {
          textLines.push(`解析錯誤：${wedding.processing_options}`);
        }
      } else {
        textLines.push('無');
      }

      const textContent = textLines.join('\r\n');

      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      const downloadFilename = `invitation_${id}.txt`;
      res.setHeader("Content-Disposition", `attachment; filename="${downloadFilename}"`);
      res.send(textContent);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/weddings/:id/download", authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const stmt = db.prepare("SELECT * FROM weddings WHERE id = ?");
      const wedding = await stmt.get(id) as any;

      if (!wedding) {
        return res.status(404).json({ error: "Wedding not found" });
      }

      // Read PDF Template
      const templateStmt = db.prepare("SELECT * FROM templates WHERE id = ?");
      const template = templateStmt.get(wedding.template_id) as any;

      if (!template) {
        return res.status(404).json({ error: "Template not found in database" });
      }

      const targetFilename = template.filename;
      
      const templatePath = path.join(DATA_DIR, "templates", targetFilename);
      if (!fs.existsSync(templatePath)) {
        return res.status(404).json({ error: "Template file not found" });
      }

      const existingPdfBytes = fs.readFileSync(templatePath);
      
      // Return the original PDF file without modifying it with pdf-lib.
      // This preserves the embedded Illustrator data (PieceInfo) so the text remains fully editable
      // and doesn't get converted to outlines when opened in Illustrator.
      res.setHeader("Content-Type", "application/pdf");
      const downloadFilename = `template_${targetFilename}`;
      res.setHeader("Content-Disposition", `attachment; filename="${downloadFilename}"`);
      res.send(existingPdfBytes);
    } catch (error: any) {
      console.error("Download error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // ==========================================
  // Image Upload for Admin
  // ==========================================
  app.post("/api/admin/upload", authenticateToken, (req, res, next) => {
    upload.single("file")(req, res, (err) => {
      if (err) {
        console.error("Upload error:", err.message);
        return res.status(400).json({ error: "檔案上傳失敗: " + err.message });
      }
      next();
    });
  }, async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      const file = req.file;
      const parsedPath = path.parse(file.originalname);
      let targetFilename = file.originalname;
      const autoRename = req.query.autoRename === 'true';
      
      if (isS3) {
        try {
          const bucketName = process.env.R2_BUCKET!;

          try {
            await s3.send(new HeadObjectCommand({ Bucket: bucketName, Key: targetFilename }));
            // If it exists
            if (autoRename) {
              targetFilename = `${parsedPath.name}-${Date.now().toString().slice(-6)}${parsedPath.ext}`;
            } else {
              return res.status(409).json({ error: "檔案名稱重複" });
            }
          } catch (headErr: any) {
            if (headErr.name !== "NotFound" && headErr.$metadata?.httpStatusCode !== 404) {
              throw headErr;
            }
          }

          await s3.send(new PutObjectCommand({
            Bucket: bucketName,
            Key: targetFilename,
            Body: file.buffer,
            ContentType: file.mimetype,
          }));
        } catch (s3Error: any) {
          console.error("S3 Upload Error:", s3Error);
          return res.status(500).json({ error: "Storage upload failed: " + s3Error.message });
        }
      } else {
        try {
          const uploadDir = path.join(DATA_DIR, "uploads");
          if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
          }
          if (fs.existsSync(path.join(uploadDir, targetFilename))) {
            if (autoRename) {
              targetFilename = `${parsedPath.name}-${Date.now().toString().slice(-6)}${parsedPath.ext}`;
            } else {
              return res.status(409).json({ error: "檔案名稱重複" });
            }
          }
          fs.writeFileSync(path.join(uploadDir, targetFilename), file.buffer);
        } catch (localError: any) {
          console.error("Local Upload Error:", localError);
          return res.status(500).json({ error: "Local file save failed" });
        }
      }
      
      res.json({ url: `/uploads/${encodeURIComponent(targetFilename)}` });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/admin/upload", authenticateToken, async (req, res) => {
    try {
      const { url } = req.body;
      if (!url) return res.status(400).json({ error: "No URL provided" });
      
      console.log("Attempting to delete image URL:", url);
      
      // Extract filename from URL (e.g. /uploads/filename.ext)
      const parts = url.split("/uploads/");
      if (parts.length < 2) return res.status(400).json({ error: "Invalid URL format" });
      
      // Handle the fact that parts might contain query strings like ?v=123
      const filenameMatch = decodeURIComponent(parts[1]).split("?")[0];
      const filename = filenameMatch.replace(/^\/+/, ""); // strip leading slash if any
      
      console.log("Parsed filename to delete:", filename);
      
      if (isS3) {
        const bucketName = process.env.R2_BUCKET!;
        console.log("Deleting from S3 bucket:", bucketName, "Key:", filename);
        await s3.send(new DeleteObjectCommand({
          Bucket: bucketName,
          Key: filename,
        }));
        console.log("S3 delete command sent successfully.");
      } else {
        const uploadDir = path.join(DATA_DIR, "uploads");
        const filePath = path.join(uploadDir, filename);
        console.log("Deleting local file:", filePath);
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          console.log("Local file deleted successfully.");
        } else {
          console.log("Local file does not exist:", filePath);
        }
      }
      res.json({ success: true, deleted: filename });
    } catch (error: any) {
      console.error("Delete image error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/uploads/:filename", async (req, res) => {
    try {
      const filename = req.params.filename;
      
      if (isS3) {
        const bucketName = process.env.R2_BUCKET!;
        const s3Response = await s3.send(new GetObjectCommand({
          Bucket: bucketName,
          Key: filename,
        }));
        
        if (s3Response.ContentType) {
          res.setHeader('Content-Type', s3Response.ContentType);
        }
        if (s3Response.ContentLength) {
          res.setHeader('Content-Length', s3Response.ContentLength);
        }
        
        const stream = s3Response.Body as NodeJS.ReadableStream;
        stream.pipe(res);
      } else {
        const uploadPath = path.join(DATA_DIR, "uploads", filename);
        if (fs.existsSync(uploadPath)) {
          res.sendFile(uploadPath);
        } else {
          res.status(404).send("File not found");
        }
      }
    } catch (error) {
      res.status(404).send("File not found");
    }
  });

  // Serve templates via S3 proxy route or fallback to local disk
  app.get("/templates/:filename", async (req, res) => {
    try {
      const filename = req.params.filename;
      
      if (isS3) {
        const bucketName = process.env.R2_BUCKET!;
        const s3Response = await s3.send(new GetObjectCommand({
          Bucket: bucketName,
          Key: filename,
        }));
        
        if (s3Response.ContentType) {
          res.setHeader('Content-Type', s3Response.ContentType);
        }
        if (s3Response.ContentLength) {
          res.setHeader('Content-Length', s3Response.ContentLength);
        }
        if (filename.endsWith('.svgz')) {
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Content-Type', 'image/svg+xml');
        }
        
        const stream = s3Response.Body as NodeJS.ReadableStream;
        stream.pipe(res);
      } else {
        const templatePath = path.join(DATA_DIR, "templates", filename);
        if (fs.existsSync(templatePath)) {
          if (filename.endsWith('.svgz')) {
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Content-Type', 'image/svg+xml');
          } else if (filename.endsWith('.png')) {
            res.setHeader('Content-Type', 'image/png');
          } else if (filename.endsWith('.jpg') || filename.endsWith('.jpeg')) {
            res.setHeader('Content-Type', 'image/jpeg');
          } else if (filename.endsWith('.pdf')) {
            res.setHeader('Content-Type', 'application/pdf');
          }
          const fileStream = fs.createReadStream(templatePath);
          fileStream.pipe(res);
        } else {
          res.status(404).send('Not Found');
        }
      }
    } catch (error: any) {
      if (error.name === 'NoSuchKey' || error.name === 'NotFound' || error.$metadata?.httpStatusCode === 404) {
        res.status(404).send('Not Found');
      } else {
        console.error("Storage Get Error:", error);
        res.status(500).send(`Storage Error: ${error.message || String(error)}`);
      }
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", async (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error("Express App Error:", err);
    if (!res.headersSent) {
      res.status(err.status || 500).json({ error: err.message || "Internal Server Error", code: err.code });
    }
  });

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
