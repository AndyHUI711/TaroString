/**
 * 穿线球拍使用记录 · Cloudflare Worker
 *
 * 一个 Worker 同时承担：
 *   1. /api/*   接口（D1 + 自建会话认证 + Open-Meteo 天气 + 二维码生成）
 *   2. 其余路径  静态资源（public/ 目录）
 *
 * 关键约束：
 *   - 匿名提交使用记录：/api/rackets/:uuid/logs 不做登录校验
 *   - 天气失败绝不阻塞写入：定位缺失 / 超时 / API 报错 -> temperature_c = NULL，记录照常入库
 *   - 认领用 UPDATE ... WHERE owner_id IS NULL 原子判断，并发下不会重复认领
 *   - JWT 存 httpOnly + secure + SameSite=Lax cookie，前端 JS 读不到
 *   - 密码不落明文：PBKDF2-SHA256 + 随机盐
 *   - UUID 服务端生成（crypto.randomUUID），前端不参与
 *   - 所有 SQL 均参数化（db.prepare(...).bind(...)）
 *   - 所有错误同时返回 error_code，前端据此做多语言提示（繁 / 简 / 英）
 */

import { SignJWT, jwtVerify } from 'jose';
import qrcode from 'qrcode-generator';

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

const SESSION_COOKIE = 'session';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 天

// 免费档每次请求只有 10ms CPU，bcryptjs 会超时；PBKDF2 用原生 WebCrypto。
// 25k 轮约几毫秒。升级到 Workers Paid 后可提高到 100000+。
const PBKDF2_ITERATIONS = 25000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_TENSION = 80;

const encoder = new TextEncoder();

/* ------------------------------------------------------------------ *
 * 响应工具
 * ------------------------------------------------------------------ */

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

/**
 * 统一错误：error_code 给前端做翻译，error 是中文兜底文案。
 * 前端遇到未知 code 时直接显示 error。
 */
function fail(code, status = 400, message = '请求参数有误', extra = {}) {
  return json({ error_code: code, error: message, ...extra }, status);
}

function now() {
  return new Date().toISOString();
}

/** 文本清洗：去首尾空格、超长截断，空字符串归一为 null */
function cleanText(value, maxLength) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.slice(0, maxLength);
}

/** 磅数解析：'' / null / undefined 视为「未填写」 */
function parseTension(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
}

/** 穿线状态：只有显式 pending 才算预约，其余一律已完成 */
function parseJobStatus(value) {
  return value === 'pending' ? 'pending' : 'done';
}

function b64encode(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
  return btoa(out);
}

function b64decode(value) {
  const raw = atob(value);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/** 长度恒定比较，避免通过响应时间猜口令 */
function constantTimeEqual(a, b) {
  const left = encoder.encode(String(a));
  const right = encoder.encode(String(b));
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  header.split(';').forEach((part) => {
    const index = part.indexOf('=');
    if (index < 0) return;
    const key = part.slice(0, index).trim();
    if (!key) return;
    out[key] = decodeURIComponent(part.slice(index + 1).trim());
  });
  return out;
}

/* ------------------------------------------------------------------ *
 * 密码 / 会话
 * ------------------------------------------------------------------ */

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    256,
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64encode(salt)}$${b64encode(bits)}`;
}

async function verifyPassword(password, stored) {
  try {
    const parts = String(stored).split('$');
    if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
    const iterations = Number(parts[1]);
    if (!Number.isFinite(iterations) || iterations <= 0) return false;
    const salt = b64decode(parts[2]);
    const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      key,
      256,
    );
    return constantTimeEqual(b64encode(bits), parts[3]);
  } catch {
    return false;
  }
}

function sessionSecret(env) {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 16) {
    throw new Error('服务器未配置 SESSION_SECRET（至少 32 位随机字符串）');
  }
  return encoder.encode(env.SESSION_SECRET);
}

async function issueSessionCookie(env, user, url) {
  const token = await new SignJWT({
    uid: user.id,
    email: user.email,
    name: user.display_name || null,
    stringer: Boolean(user.is_stringer),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_TTL_SECONDS}s`)
    .sign(sessionSecret(env));

  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${secure}`;
}

function clearSessionCookie(url) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

async function getSession(request, env) {
  const token = parseCookies(request.headers.get('cookie'))[SESSION_COOKIE];
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, sessionSecret(env));
    if (!payload || typeof payload.uid !== 'number') return null;
    return {
      id: payload.uid,
      email: String(payload.email || ''),
      name: payload.name ? String(payload.name) : null,
      is_stringer: Boolean(payload.stringer),
    };
  } catch {
    return null;
  }
}

/** 展示用认领人邮箱：保留前缀前两位，其余打码 */
function maskEmail(email) {
  if (!email) return null;
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  return `${local.slice(0, Math.min(2, local.length))}***`;
}

/* ------------------------------------------------------------------ *
 * 天气（不阻塞主流程）
 * ------------------------------------------------------------------ */

async function fetchTemperature(latitude, longitude) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const endpoint = new URL('https://api.open-meteo.com/v1/forecast');
    endpoint.searchParams.set('latitude', String(latitude));
    endpoint.searchParams.set('longitude', String(longitude));
    endpoint.searchParams.set('current', 'temperature_2m');
    const response = await fetch(endpoint.toString(), { signal: controller.signal });
    if (!response.ok) return null;
    const data = await response.json();
    const value = data?.current?.temperature_2m;
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * 数据访问
 * ------------------------------------------------------------------ */

// 球拍 + 最新一条穿线（不限 is_current，这样「预约待穿」也能被取到并标注）。
// 旧字段名保持平铺，前端不用大改。
const RACKET_COLUMNS = `r.id AS racket_id, r.uuid, r.racket_brand, r.racket_model,
                        r.custom_name, r.owner_id, r.claimed_at, r.created_at,
                        j.id AS job_id, j.main_brand, j.main_model, j.main_tension,
                        j.cross_brand, j.cross_model, j.cross_tension, j.pre_stretch, j.strung_at,
                        j.status, j.is_current`;

const RACKET_FROM = `FROM rackets r
       LEFT JOIN string_jobs j ON j.id = (
         SELECT id FROM string_jobs WHERE racket_id = r.id
         ORDER BY strung_at DESC, id DESC LIMIT 1
       )`;

function mapStatus(value) {
  return value === 'pending' ? 'pending' : 'done';
}

function mapRacketRow(row) {
  return {
    uuid: row.uuid,
    racket_brand: row.racket_brand,
    racket_model: row.racket_model,
    custom_name: row.custom_name || null,
    job_id: row.job_id,
    main_brand: row.main_brand,
    main_model: row.main_model,
    main_tension: row.main_tension === null ? null : Number(row.main_tension),
    cross_brand: row.cross_brand,
    cross_model: row.cross_model,
    cross_tension: row.cross_tension === null ? null : Number(row.cross_tension),
    pre_stretch: row.pre_stretch === null || row.pre_stretch === undefined ? 0 : Number(row.pre_stretch),
    strung_at: row.strung_at,
    status: mapStatus(row.status),
    is_current: Boolean(row.is_current),
    claimed: Boolean(row.owner_id),
    claimed_at: row.claimed_at,
    created_at: row.created_at,
  };
}

function mapJobRow(row) {
  return {
    id: row.id,
    main_brand: row.main_brand,
    main_model: row.main_model,
    main_tension: row.main_tension === null ? null : Number(row.main_tension),
    cross_brand: row.cross_brand,
    cross_model: row.cross_model,
    cross_tension: row.cross_tension === null ? null : Number(row.cross_tension),
    pre_stretch: row.pre_stretch === null || row.pre_stretch === undefined ? 0 : Number(row.pre_stretch),
    strung_at: row.strung_at,
    stringer_name: row.stringer_name || null,
    is_current: Boolean(row.is_current),
    status: mapStatus(row.status),
    total_hours: Number(row.total_hours) || 0,
    log_count: Number(row.log_count) || 0,
  };
}

async function getRacket(env, uuid) {
  return env.DB.prepare(
    `SELECT ${RACKET_COLUMNS}, u.email AS owner_email_raw
       ${RACKET_FROM}
       LEFT JOIN users u ON u.id = r.owner_id
      WHERE r.uuid = ?`,
  )
    .bind(uuid)
    .first();
}

async function getLogs(env, uuid) {
  const result = await env.DB.prepare(
    `SELECT duration_hours, feedback, temperature_c, logged_at, string_job_id
       FROM usage_logs
      WHERE racket_uuid = ?
      ORDER BY logged_at DESC, id DESC
      LIMIT 200`,
  )
    .bind(uuid)
    .all();
  return result.results || [];
}

/** 这支拍的所有穿线，按时间倒序，带每次的累计用量 */
async function getJobs(env, racketId) {
  const result = await env.DB.prepare(
    `SELECT sj.id, sj.main_brand, sj.main_model, sj.main_tension,
            sj.cross_brand, sj.cross_model, sj.cross_tension, sj.pre_stretch,
            sj.strung_at, sj.stringer_name, sj.is_current, sj.status,
            COALESCE(SUM(l.duration_hours), 0) AS total_hours,
            COUNT(l.id) AS log_count
       FROM string_jobs sj
       LEFT JOIN usage_logs l ON l.string_job_id = sj.id
      WHERE sj.racket_id = ?
      GROUP BY sj.id
      ORDER BY sj.strung_at DESC, sj.id DESC`,
  )
    .bind(racketId)
    .all();
  return (result.results || []).map(mapJobRow);
}

/** 当前拍上这一根线（新记录要挂到它上面；预约待穿的不算） */
async function getCurrentJob(env, racketId) {
  return env.DB.prepare(
    `SELECT id FROM string_jobs WHERE racket_id = ? AND is_current = 1 AND status = 'done' LIMIT 1`,
  )
    .bind(racketId)
    .first();
}

/**
 * 穿线日期允许回填。
 *  - 不传 -> 用现在
 *  - "YYYY-MM-DD" -> 存当天香港正午（04:00Z），避免时区把日期推到前一天/后一天
 *  - 完整 ISO -> 原样用
 * 只挡明显不合理的：2005 年以前、或未来一天以后。
 */
function parseStrungAt(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;

  const raw = String(value).trim();
  let ms;

  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    ms = Date.parse(`${raw}T04:00:00.000Z`);
  } else {
    ms = Date.parse(raw);
  }

  if (!Number.isFinite(ms)) return { code: 'STRUNG_AT_INVALID', message: '穿线日期看不懂' };

  const earliest = Date.parse('2005-01-01T00:00:00.000Z');
  if (ms < earliest) return { code: 'STRUNG_AT_INVALID', message: '穿线日期太早了' };
  if (ms > Date.now() + 36 * 60 * 60 * 1000) {
    return { code: 'STRUNG_AT_INVALID', message: '穿线日期不能是未来' };
  }

  return new Date(ms).toISOString();
}

/** 线参数校验：新建球拍与「再穿一次」共用 */
function readJobFields(body, defaultStrungAt) {
  const mainBrand = cleanText(body?.main_brand, 40);
  const mainModel = cleanText(body?.main_model ?? body?.string_model, 80);
  const mainTension = parseTension(body?.main_tension ?? body?.tension);
  const crossBrand = cleanText(body?.cross_brand, 40);
  const crossModel = cleanText(body?.cross_model, 80);
  const crossTension = parseTension(body?.cross_tension);
  const preStretchRaw = body?.pre_stretch;
  const preStretch = preStretchRaw === undefined || preStretchRaw === null || String(preStretchRaw).trim() === ''
    ? 0
    : Number(preStretchRaw);
  if (!Number.isFinite(preStretch) || preStretch < 0 || preStretch > 100) {
    return { code: 'PRE_STRETCH_INVALID', message: '预拉伸必须是 0-100 之间的数字' };
  }
  // 不同线（子母线）：横线型号有值；同线不同磅：只给了横线磅数，品牌型号跟随主线
  const crossDifferentLine = Boolean(crossModel);
  const crossOwnTension = crossTension !== null;

  if (!mainModel) return { code: 'MAIN_STRING_REQUIRED', message: '主（竖）线型号必须填写' };
  if (mainTension === null) return { code: 'MAIN_TENSION_REQUIRED', message: '主（竖）线磅数必须填写' };
  if (!Number.isFinite(mainTension) || mainTension <= 0 || mainTension > MAX_TENSION) {
    return { code: 'MAIN_TENSION_INVALID', message: `主（竖）线磅数必须是 0-${MAX_TENSION} 之间的数字` };
  }
  if (crossDifferentLine) {
    if (crossTension === null) return { code: 'CROSS_TENSION_REQUIRED', message: '子母线需要填写横线磅数' };
  }
  if (crossOwnTension) {
    if (!Number.isFinite(crossTension) || crossTension <= 0 || crossTension > MAX_TENSION) {
      return { code: 'CROSS_TENSION_INVALID', message: `横线磅数必须是 0-${MAX_TENSION} 之间的数字` };
    }
  }

  const strungAt = parseStrungAt(body?.strung_at, defaultStrungAt ?? now());
  if (typeof strungAt === 'object' && strungAt?.code) return strungAt;

  return {
    values: {
      strungAt,
      mainBrand,
      mainModel,
      mainTension,
      crossBrand: crossDifferentLine ? crossBrand : null,
      crossModel: crossDifferentLine ? crossModel : null,
      crossTension: crossOwnTension ? crossTension : null,
      preStretch,
    },
  };
}

/* ------------------------------------------------------------------ *
 * 接口
 * ------------------------------------------------------------------ */

/**
 * 谁在操作穿线台：
 *   1. 登录用户且 is_stringer = 1 -> 用账号（会话 cookie，不用每次输口令）
 *   2. 否则看有没有传 admin_token -> 老办法，兼容还没注册的装置
 * 两者都不满足返回 null（调用方回 401 UNAUTHORIZED）。
 */
async function resolveStringer(request, env, body) {
  const session = await getSession(request, env);
  if (session && session.is_stringer) {
    return {
      id: session.id,
      name: session.name || session.email.split('@')[0] || '穿線師',
    };
  }
  if (env.ADMIN_TOKEN && constantTimeEqual(body?.admin_token ?? '', env.ADMIN_TOKEN)) {
    return { id: null, name: '穿線師' };
  }
  return null;
}

async function stringerOverview(request, env) {
  const session = await getSession(request, env);
  if (!session || !session.is_stringer) return fail('OVERVIEW_FORBIDDEN', 403, '请先以穿线师身份登录');

  if (request.method === 'PUT') {
    let body;
    try {
      body = await request.json();
    } catch {
      return fail('BAD_JSON', 400, '请求体必须是 JSON');
    }
    if (!Number.isSafeInteger(body?.historical_count) || body.historical_count < 0 || body.historical_count > 1000000) {
      return fail('OVERVIEW_OFFSET_INVALID', 400, '历史数量须为 0 至 1000000 的整数');
    }
    const saved = await env.DB.prepare(
      `INSERT INTO stringer_overview_settings (user_id, historical_count)
       SELECT id, ? FROM users WHERE id = ? AND is_stringer = 1
       ON CONFLICT(user_id) DO UPDATE SET historical_count = excluded.historical_count
       RETURNING historical_count`,
    ).bind(body.historical_count, session.id).first();
    if (!saved) return fail('OVERVIEW_FORBIDDEN', 403, '请先以穿线师身份登录');
    return json({ historical_count: saved.historical_count }, 200, { 'cache-control': 'no-store' });
  }

  const user = await env.DB.prepare(
    `SELECT s.historical_count FROM users u
     LEFT JOIN stringer_overview_settings s ON s.user_id = u.id
     WHERE u.id = ? AND u.is_stringer = 1`,
  ).bind(session.id).first();
  if (!user) return fail('OVERVIEW_FORBIDDEN', 403, '请先以穿线师身份登录');

  const totals = await env.DB.prepare(
    `SELECT COUNT(*) AS jobs, COUNT(DISTINCT racket_id) AS rackets
     FROM string_jobs WHERE stringer_id = ? AND status = 'done'`,
  ).bind(session.id).first();
  const racketBrands = await env.DB.prepare(
    `SELECT NULLIF(trim(r.racket_brand), '') AS brand, COUNT(*) AS jobs
     FROM string_jobs j JOIN rackets r ON r.id = j.racket_id
     WHERE j.stringer_id = ? AND j.status = 'done'
     GROUP BY NULLIF(trim(r.racket_brand), '') COLLATE NOCASE
     ORDER BY jobs DESC, brand COLLATE NOCASE`,
  ).bind(session.id).all();
  const stringBrands = await env.DB.prepare(
    `WITH job_brands AS (
       SELECT id, NULLIF(trim(main_brand), '') COLLATE NOCASE AS brand
       FROM string_jobs WHERE stringer_id = ? AND status = 'done'
       UNION
       SELECT id, NULLIF(trim(cross_brand), '') COLLATE NOCASE AS brand
       FROM string_jobs WHERE stringer_id = ? AND cross_model IS NOT NULL AND status = 'done'
     )
     SELECT brand, COUNT(*) AS jobs FROM job_brands
     GROUP BY brand COLLATE NOCASE ORDER BY jobs DESC, brand COLLATE NOCASE`,
  ).bind(session.id, session.id).all();
  const recent = await env.DB.prepare(
    `SELECT r.uuid, r.racket_brand, r.racket_model,
            j.main_brand, j.main_model, j.cross_brand, j.cross_model, j.strung_at
     FROM string_jobs j JOIN rackets r ON r.id = j.racket_id
     WHERE j.stringer_id = ? AND j.status = 'done'
     ORDER BY j.strung_at DESC, j.id DESC LIMIT 10`,
  ).bind(session.id).all();

  const monthly = await env.DB.prepare(
    `SELECT strftime('%Y-%m', strung_at) AS month, COUNT(*) AS jobs
       FROM string_jobs
      WHERE stringer_id = ? AND status = 'done'
      GROUP BY month
      ORDER BY month DESC
      LIMIT 12`,
  ).bind(session.id).all();

  const topRackets = await env.DB.prepare(
    `SELECT NULLIF(trim(r.racket_brand), '') AS brand, NULLIF(trim(r.racket_model), '') AS model,
            COUNT(*) AS jobs
       FROM string_jobs j JOIN rackets r ON r.id = j.racket_id
      WHERE j.stringer_id = ? AND j.status = 'done'
      GROUP BY lower(trim(COALESCE(r.racket_brand, ''))),
               lower(trim(COALESCE(r.racket_model, '')))
      ORDER BY jobs DESC, lower(trim(COALESCE(r.racket_brand, ''))) COLLATE NOCASE,
               lower(trim(COALESCE(r.racket_model, ''))) COLLATE NOCASE
      LIMIT 8`,
  ).bind(session.id).all();

  const historicalCount = user.historical_count ?? 0;
  return json({
    historical_count: historicalCount,
    offset_configured: user.historical_count !== null,
    recorded_jobs: totals.jobs,
    recorded_rackets: totals.rackets,
    lifetime_jobs: totals.jobs + historicalCount,
    racket_brands: racketBrands.results,
    string_brands: stringBrands.results,
    recent_jobs: recent.results,
    monthly: monthly.results,
    top_rackets: topRackets.results,
  }, 200, { 'cache-control': 'no-store' });
}

async function getCatalog(env) {
  const brands = await env.DB.prepare(
    'SELECT id, kind, name FROM brands ORDER BY name COLLATE NOCASE',
  ).all();
  const models = await env.DB.prepare(
    `SELECT m.id, m.brand_id, b.name AS brand, m.name, m.power, m.control, m.spin, m.durability
       FROM string_models m JOIN brands b ON b.id = m.brand_id
      WHERE b.kind = 'string'
      ORDER BY b.name COLLATE NOCASE, m.name COLLATE NOCASE`,
  ).all();
  return json({ brands: brands.results, models: models.results });
}

async function searchStrings(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return fail('BAD_JSON', 400, '请求体必须是 JSON');
  }
  const keyword = cleanText(body?.keyword, 80);
  const brand = cleanText(body?.brand, 40);
  const material = cleanText(body?.material, 40);
  const minOverall = Number(body?.min_overall);
  const limit = Math.min(Math.max(Number(body?.limit) || 50, 1), 2000);

  const conditions = [];
  const params = [];
  if (keyword) {
    conditions.push('name LIKE ?');
    params.push(`%${keyword}%`);
  }
  if (brand) {
    // 品牌是名称的第一个词（资料来自 String.csv），用前缀匹配
    conditions.push('name LIKE ?');
    params.push(`${brand}%`);
  }
  if (material) {
    conditions.push('material = ?');
    params.push(material);
  }
  if (Number.isInteger(minOverall) && minOverall >= 1 && minOverall <= 5) {
    conditions.push('overall IS NOT NULL AND overall >= ?');
    params.push(minOverall);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(limit);

  const result = await env.DB.prepare(
    `SELECT name, material, gauge, test_lbs, stiffness, comfort,
            tension_loss, tension_retention, energy_return, power,
            spin_potential, spin, s2s_cof, ss_cof_rating, s2b_cof, sb_cof_rating,
            feel, control_v2, overall
       FROM string_performance
      ${where}
      ORDER BY overall DESC, name COLLATE NOCASE
      LIMIT ?`,
  ).bind(...params).all();

  return json({ strings: result.results, count: result.results.length });
}

/**
 * 穿线师新增 / 调整一条球线（写入 string_performance，即 String.csv 建库的同一张表）。
 * 以 name 为唯一键做 upsert：同名胜过就更新，没有就新增。保存后立刻能被 /api/catalog/strings 搜到。
 */
async function saveString(request, env) {
  const session = await getSession(request, env);
  if (!session || !session.is_stringer) return fail('CATALOG_FORBIDDEN', 403, '请先以穿线师身份登录');

  let body;
  try {
    body = await request.json();
  } catch {
    return fail('BAD_JSON', 400, '请求体必须是 JSON');
  }

  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 120) {
    return fail('CATALOG_NAME_INVALID', 400, '名称为空或过长');
  }

  const optionalReal = (value) => {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  };
  const optionalStar = (value) => {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const num = Number(value);
    return Number.isInteger(num) && num >= 1 && num <= 5 ? num : null;
  };

  const values = {
    material: cleanText(body?.material, 40),
    gauge: optionalReal(body?.gauge),
    test_lbs: optionalReal(body?.test_lbs),
    stiffness: optionalReal(body?.stiffness),
    comfort: optionalStar(body?.comfort),
    tension_loss: optionalReal(body?.tension_loss),
    tension_retention: optionalStar(body?.tension_retention),
    energy_return: optionalReal(body?.energy_return),
    power: optionalStar(body?.power),
    spin_potential: optionalReal(body?.spin_potential),
    spin: optionalStar(body?.spin),
    s2s_cof: optionalReal(body?.s2s_cof),
    ss_cof_rating: optionalStar(body?.ss_cof_rating),
    s2b_cof: optionalReal(body?.s2b_cof),
    sb_cof_rating: optionalStar(body?.sb_cof_rating),
    feel: optionalStar(body?.feel),
    control_v2: optionalStar(body?.control_v2),
    overall: optionalStar(body?.overall),
  };

  const saved = await env.DB.prepare(
    `INSERT INTO string_performance
       (name, material, gauge, test_lbs, stiffness, comfort, tension_loss,
        tension_retention, energy_return, power, spin_potential, spin,
        s2s_cof, ss_cof_rating, s2b_cof, sb_cof_rating, feel, control_v2, overall)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       material = excluded.material, gauge = excluded.gauge, test_lbs = excluded.test_lbs,
       stiffness = excluded.stiffness, comfort = excluded.comfort,
       tension_loss = excluded.tension_loss, tension_retention = excluded.tension_retention,
       energy_return = excluded.energy_return, power = excluded.power,
       spin_potential = excluded.spin_potential, spin = excluded.spin,
       s2s_cof = excluded.s2s_cof, ss_cof_rating = excluded.ss_cof_rating,
       s2b_cof = excluded.s2b_cof, sb_cof_rating = excluded.sb_cof_rating,
       feel = excluded.feel, control_v2 = excluded.control_v2, overall = excluded.overall
     RETURNING id, name, material, gauge, test_lbs, stiffness, comfort, tension_loss,
       tension_retention, energy_return, power, spin_potential, spin,
       s2s_cof, ss_cof_rating, s2b_cof, sb_cof_rating, feel, control_v2, overall`,
  )
    .bind(
      name, values.material, values.gauge, values.test_lbs, values.stiffness,
      values.comfort, values.tension_loss, values.tension_retention, values.energy_return,
      values.power, values.spin_potential, values.spin, values.s2s_cof,
      values.ss_cof_rating, values.s2b_cof, values.sb_cof_rating, values.feel,
      values.control_v2, values.overall,
    )
    .first();

  return json({ string: saved });
}

async function updateCatalog(request, env, type) {
  const session = await getSession(request, env);
  if (!session || !session.is_stringer) return fail('CATALOG_FORBIDDEN', 403, '请先以穿线师身份登录');

  let body;
  try {
    body = await request.json();
  } catch {
    return fail('BAD_JSON', 400, '请求体必须是 JSON');
  }
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  const maxLength = type === 'brand' ? 40 : 80;
  if (!name || name.length > maxLength) {
    return fail('CATALOG_NAME_INVALID', 400, '名称为空或过长');
  }

  if (type === 'brand') {
    if (!['racket', 'string'].includes(body.kind)) return fail('CATALOG_KIND_INVALID', 400, '品牌类型无效');
    const inserted = await env.DB.prepare(
      'INSERT INTO brands (kind, name) VALUES (?, ?) ON CONFLICT(kind, name) DO NOTHING RETURNING id, kind, name',
    ).bind(body.kind, name).first();
    if (!inserted) return fail('CATALOG_BRAND_EXISTS', 409, '品牌已存在');
    return json({ brand: inserted }, 201);
  }

  if (!Number.isSafeInteger(body.brand_id) || body.brand_id <= 0) {
    return fail('CATALOG_BRAND_INVALID', 400, '请选择球线品牌');
  }
  const brand = await env.DB.prepare("SELECT id FROM brands WHERE id = ? AND kind = 'string'")
    .bind(body.brand_id).first();
  if (!brand) return fail('CATALOG_BRAND_INVALID', 400, '请选择球线品牌');

  const ratings = [];
  for (const key of ['power', 'control', 'spin', 'durability']) {
    const value = body[key];
    if (value !== null && value !== undefined && (!Number.isInteger(value) || value < 1 || value > 5)) {
      return fail('CATALOG_RATING_INVALID', 400, '评分须为 1 至 5 的整数或留空');
    }
    ratings.push(value ?? null);
  }
  const model = await env.DB.prepare(
    `INSERT INTO string_models (brand_id, name, power, control, spin, durability)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(brand_id, name) DO UPDATE SET
       power = excluded.power, control = excluded.control,
       spin = excluded.spin, durability = excluded.durability
     RETURNING id, brand_id, name, power, control, spin, durability`,
  ).bind(body.brand_id, name, ...ratings).first();
  return json({ model });
}

async function createRacket(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return fail('BAD_JSON', 400, '请求体必须是 JSON');
  }

  const stringer = await resolveStringer(request, env, body);
  if (!stringer) {
    return fail('UNAUTHORIZED', 401, '请先以穿线师身份登录', {
      hint: 'register_stringer',
    });
  }

  const racketBrand = cleanText(body?.racket_brand, 40);
  const racketModel = cleanText(body?.racket_model, 80);
  if (!racketModel) return fail('RACKET_MODEL_REQUIRED', 400, '球拍型号必须填写');

  const job = readJobFields(body);
  if (!job.values) return fail(job.code, 400, job.message);

  // 球拍码（永久）与穿线 id（每次一条）在这里同时产生
  const uuid = crypto.randomUUID();
  const strungAt = job.values.strungAt;
  const createdAt = now();

  const racket = await env.DB.prepare(
    `INSERT INTO rackets (uuid, racket_brand, racket_model, created_at)
     VALUES (?, ?, ?, ?)
     RETURNING id`,
  )
    .bind(uuid, racketBrand, racketModel, createdAt)
    .first();

  const v = job.values;
  const status = parseJobStatus(body?.status);
  // 预约待穿：不是「现在拍上这根」，先不占 current；完成时间等标记完成时再写
  const isCurrent = status === 'pending' ? 0 : 1;
  const inserted = await env.DB.prepare(
    `INSERT INTO string_jobs (racket_id, main_brand, main_model, main_tension,
                              cross_brand, cross_model, cross_tension, pre_stretch, strung_at,
                              stringer_id, stringer_name, is_current, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING id`,
  )
    .bind(racket.id, v.mainBrand, v.mainModel, v.mainTension,
          v.crossBrand, v.crossModel, v.crossTension, v.preStretch, strungAt,
          stringer.id, stringer.name, isCurrent, status, createdAt)
    .first();

  return json({ uuid, job_id: inserted.id, job_index: 1, strung_at: strungAt, status, is_current: Boolean(isCurrent) });
}

/**
 * 再穿一次：球拍码不变，新增一条穿线。
 * 穿线师扫上一次的码进来，填新线新磅数，走的就是这个接口。
 */
async function createJob(request, env, uuid) {
  if (!UUID_RE.test(uuid)) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');

  let body;
  try {
    body = await request.json();
  } catch {
    return fail('BAD_JSON', 400, '请求体必须是 JSON');
  }

  const stringer = await resolveStringer(request, env, body);
  if (!stringer) {
    return fail('UNAUTHORIZED', 401, '请先以穿线师身份登录', {
      hint: 'register_stringer',
    });
  }

  const racket = await getRacket(env, uuid);
  if (!racket) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');

  const job = readJobFields(body);
  if (!job.values) return fail(job.code, 400, job.message);

  const strungAt = job.values.strungAt;
  const createdAt = now();
  const v = job.values;
  const status = parseJobStatus(body?.status);

  // 补记旧日期时不要盖掉「现在拍上这一根」：比当前那次更早的，只当历史记录加进去
  const currentJob = await env.DB.prepare(
    `SELECT id, strung_at FROM string_jobs WHERE racket_id = ? AND is_current = 1 AND status = 'done' LIMIT 1`,
  )
    .bind(racket.racket_id)
    .first();
  const isBackdated = Boolean(
    currentJob && Date.parse(strungAt) < Date.parse(currentJob.strung_at),
  );

  // 预约待穿不占 current，也不退掉旧的这根线
  const isCurrent = status === 'pending' ? 0 : (isBackdated ? 0 : 1);

  if (status === 'done' && !isBackdated) {
    // 旧的这次退成历史，新的成为「现在拍上这一根」
    await env.DB.prepare(`UPDATE string_jobs SET is_current = 0 WHERE racket_id = ?`)
      .bind(racket.racket_id)
      .run();
  }

  const inserted = await env.DB.prepare(
    `INSERT INTO string_jobs (racket_id, main_brand, main_model, main_tension,
                              cross_brand, cross_model, cross_tension, pre_stretch, strung_at,
                              stringer_id, stringer_name, is_current, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING id`,
  )
    .bind(racket.racket_id, v.mainBrand, v.mainModel, v.mainTension,
          v.crossBrand, v.crossModel, v.crossTension, v.preStretch, strungAt,
          stringer.id, stringer.name, isCurrent, status, createdAt)
    .first();

  // 顺手允许修正球拍身份信息（扫旧码进来时型号可能写错过）
  const racketBrand = cleanText(body?.racket_brand, 40);
  const racketModel = cleanText(body?.racket_model, 80);
  if (racketModel && (racketModel !== racket.racket_model || racketBrand !== racket.racket_brand)) {
    await env.DB.prepare(`UPDATE rackets SET racket_brand = ?, racket_model = ? WHERE id = ?`)
      .bind(racketBrand, racketModel, racket.racket_id)
      .run();
  }

  // 第几次按日期算，不是按插入顺序：补记旧日期时不会报成「第 3 次」
  const count = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM string_jobs
      WHERE racket_id = ? AND (strung_at < ? OR (strung_at = ? AND id <= ?))`,
  )
    .bind(racket.racket_id, strungAt, strungAt, inserted.id)
    .first();

  return json({
    uuid,
    job_id: inserted.id,
    job_index: Number(count.n) || 1,
    strung_at: strungAt,
    status,
    is_current: Boolean(isCurrent),
  });
}

/**
 * 把一条预约（pending）标记为完成。
 * 完成时刻写入 strung_at（默认现在；可带 strung_at 回填日期），并按日期决定是否成为「现在这根」。
 */
async function completeJob(request, env, uuid, jobId) {
  if (!UUID_RE.test(uuid)) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');
  const jobIdNum = Number(jobId);
  if (!Number.isInteger(jobIdNum) || jobIdNum <= 0) return fail('JOB_NOT_FOUND', 404, '穿线记录不存在');

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const stringer = await resolveStringer(request, env, body);
  if (!stringer) {
    return fail('UNAUTHORIZED', 401, '请先以穿线师身份登录', {
      hint: 'register_stringer',
    });
  }

  const racket = await getRacket(env, uuid);
  if (!racket) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');

  const job = await env.DB.prepare(
    `SELECT id, status, strung_at, is_current FROM string_jobs WHERE id = ? AND racket_id = ?`,
  )
    .bind(jobIdNum, racket.racket_id)
    .first();
  if (!job) return fail('JOB_NOT_FOUND', 404, '穿线记录不存在');
  if (job.status === 'done') return fail('JOB_ALREADY_DONE', 409, '这条穿线已经完成');

  const strungAt = parseStrungAt(body?.strung_at, now());
  if (typeof strungAt === 'object' && strungAt?.code) return fail(strungAt.code, 400, strungAt.message);

  // 完成日期若早于现在那根，只当历史；否则顶替为当前这根
  const currentJob = await env.DB.prepare(
    `SELECT id, strung_at FROM string_jobs WHERE racket_id = ? AND is_current = 1 AND status = 'done' LIMIT 1`,
  )
    .bind(racket.racket_id)
    .first();
  const isBackdated = Boolean(
    currentJob && Date.parse(strungAt) < Date.parse(currentJob.strung_at),
  );

  if (!isBackdated) {
    await env.DB.prepare(`UPDATE string_jobs SET is_current = 0 WHERE racket_id = ?`)
      .bind(racket.racket_id)
      .run();
  }

  await env.DB.prepare(
    `UPDATE string_jobs
        SET status = 'done', strung_at = ?, is_current = ?, stringer_id = ?, stringer_name = ?
      WHERE id = ?`,
  )
    .bind(strungAt, isBackdated ? 0 : 1, stringer.id, stringer.name, jobIdNum)
    .run();

  const count = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM string_jobs
      WHERE racket_id = ? AND (strung_at < ? OR (strung_at = ? AND id <= ?))`,
  )
    .bind(racket.racket_id, strungAt, strungAt, jobIdNum)
    .first();

  return json({
    uuid,
    job_id: jobIdNum,
    job_index: Number(count.n) || 1,
    strung_at: strungAt,
    status: 'done',
    is_current: !isBackdated,
  });
}

async function updatePendingJob(request, env, uuid, jobId) {
  if (!UUID_RE.test(uuid)) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');
  const jobIdNum = Number(jobId);
  if (!Number.isInteger(jobIdNum) || jobIdNum <= 0) return fail('JOB_NOT_FOUND', 404, '穿线记录不存在');

  let body;
  try { body = await request.json(); } catch { return fail('BAD_JSON', 400, '请求体必须是 JSON'); }

  const stringer = await resolveStringer(request, env, body);
  if (!stringer) return fail('UNAUTHORIZED', 401, '请先以穿线师身份登录', { hint: 'register_stringer' });

  const racket = await getRacket(env, uuid);
  if (!racket) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');
  const job = await env.DB.prepare(
    `SELECT id, status FROM string_jobs WHERE id = ? AND racket_id = ?`,
  ).bind(jobIdNum, racket.racket_id).first();
  if (!job) return fail('JOB_NOT_FOUND', 404, '穿线记录不存在');
  if (job.status !== 'pending') return fail('JOB_NOT_PENDING', 409, '只有待穿预约可以编辑');

  const fields = readJobFields(body);
  if (!fields.values) return fail(fields.code, 400, fields.message);
  const v = fields.values;
  await env.DB.prepare(
    `UPDATE string_jobs
        SET main_brand = ?, main_model = ?, main_tension = ?,
            cross_brand = ?, cross_model = ?, cross_tension = ?, pre_stretch = ?
      WHERE id = ?`,
  ).bind(v.mainBrand, v.mainModel, v.mainTension, v.crossBrand, v.crossModel,
          v.crossTension, v.preStretch, jobIdNum).run();

  const racketBrand = cleanText(body?.racket_brand, 40);
  const racketModel = cleanText(body?.racket_model, 80);
  if (racketModel) {
    await env.DB.prepare(`UPDATE rackets SET racket_brand = ?, racket_model = ? WHERE id = ?`)
      .bind(racketBrand, racketModel, racket.racket_id).run();
  }
  return json({ ok: true, uuid, job_id: jobIdNum, status: 'pending' });
}

async function deletePendingJob(request, env, uuid, jobId) {
  if (!UUID_RE.test(uuid)) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');
  const jobIdNum = Number(jobId);
  if (!Number.isInteger(jobIdNum) || jobIdNum <= 0) return fail('JOB_NOT_FOUND', 404, '穿线记录不存在');

  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const stringer = await resolveStringer(request, env, body);
  if (!stringer) return fail('UNAUTHORIZED', 401, '请先以穿线师身份登录', { hint: 'register_stringer' });

  const racket = await getRacket(env, uuid);
  if (!racket) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');
  const job = await env.DB.prepare(
    `SELECT id, status FROM string_jobs WHERE id = ? AND racket_id = ?`,
  ).bind(jobIdNum, racket.racket_id).first();
  if (!job) return fail('JOB_NOT_FOUND', 404, '穿线记录不存在');
  if (job.status !== 'pending') return fail('JOB_NOT_PENDING', 409, '只有待穿预约可以删除');

  await env.DB.prepare(`DELETE FROM string_jobs WHERE id = ?`).bind(jobIdNum).run();
  const remaining = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM string_jobs WHERE racket_id = ?`,
  ).bind(racket.racket_id).first();
  if (!remaining || Number(remaining.n) === 0) {
    await env.DB.prepare(`DELETE FROM rackets WHERE id = ?`).bind(racket.racket_id).run();
  }
  return json({ ok: true, uuid, job_id: jobIdNum, deleted: true });
}

/** 穿线师总览：所有球拍 + 每支的穿线历史 */
async function listAllRackets(request, env) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const stringer = await resolveStringer(request, env, body);
  if (!stringer) {
    return fail('UNAUTHORIZED', 401, '请先以穿线师身份登录', {
      hint: 'register_stringer',
    });
  }

  const limit = Math.min(Math.max(Number(body?.limit) || 100, 1), 300);

  const rows = await env.DB.prepare(
    `SELECT ${RACKET_COLUMNS},
            u.email AS owner_email_raw,
            (SELECT COUNT(*) FROM string_jobs sj WHERE sj.racket_id = r.id) AS job_count,
            COALESCE(SUM(l.duration_hours), 0) AS total_hours,
            COUNT(l.id) AS log_count,
            MAX(l.logged_at) AS last_log_at
       ${RACKET_FROM}
       LEFT JOIN users u ON u.id = r.owner_id
       LEFT JOIN usage_logs l ON l.racket_uuid = r.uuid
      GROUP BY r.id
      ORDER BY COALESCE(j.strung_at, r.created_at) DESC
      LIMIT ?`,
  )
    .bind(limit)
    .all();

  const rackets = (rows.results || []).map((row) => ({
    ...mapRacketRow(row),
    owner_email: maskEmail(row.owner_email_raw),
    job_count: Number(row.job_count) || 0,
    total_hours: Number(row.total_hours) || 0,
    log_count: Number(row.log_count) || 0,
    last_log_at: row.last_log_at || null,
  }));

  // 所有穿线一次取回，前端按 racket_id 分组（个人用量，几百条以内很快）
  const jobRows = await env.DB.prepare(
    `SELECT sj.racket_id, sj.id, sj.main_brand, sj.main_model, sj.main_tension,
            sj.cross_brand, sj.cross_model, sj.cross_tension, sj.pre_stretch, sj.strung_at,
            sj.stringer_name, sj.is_current, sj.status,
            COALESCE(SUM(l.duration_hours), 0) AS total_hours,
            COUNT(l.id) AS log_count
       FROM string_jobs sj
       LEFT JOIN usage_logs l ON l.string_job_id = sj.id
      GROUP BY sj.id
      ORDER BY sj.strung_at DESC, sj.id DESC`,
  ).all();

  // 用球拍码（uuid）作 key，前端拿到就能直接查
  const idToUuid = {};
  (rows.results || []).forEach((row) => { idToUuid[String(row.racket_id)] = row.uuid; });

  const jobsByRacket = {};
  (jobRows.results || []).forEach((row) => {
    const uuid = idToUuid[String(row.racket_id)];
    if (!uuid) return;
    if (!jobsByRacket[uuid]) jobsByRacket[uuid] = [];
    jobsByRacket[uuid].push(mapJobRow(row));
  });

  return json({ rackets, jobs_by_racket: jobsByRacket });
}

async function readRacket(request, env, url, uuid) {
  if (!UUID_RE.test(uuid)) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');

  const racket = await getRacket(env, uuid);
  if (!racket) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');

  const [logs, jobs] = await Promise.all([
    getLogs(env, uuid),
    getJobs(env, racket.racket_id),
  ]);

  return json({
    racket: { ...mapRacketRow(racket), owner_email: maskEmail(racket.owner_email_raw) },
    jobs,
    job_count: jobs.length,
    current_job_id: racket.job_id,
    logs: logs.map((row) => ({
      duration_hours: Number(row.duration_hours),
      feedback: row.feedback,
      temperature_c: row.temperature_c === null ? null : Number(row.temperature_c),
      logged_at: row.logged_at,
      string_job_id: row.string_job_id === null ? null : Number(row.string_job_id),
    })),
    scan_url: `${url.origin}/r/${racket.uuid}`,
  });
}

async function createLog(request, env, uuid) {
  if (!UUID_RE.test(uuid)) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');

  const racket = await getRacket(env, uuid);
  if (!racket) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');

  let body;
  try {
    body = await request.json();
  } catch {
    return fail('BAD_JSON', 400, '请求体必须是 JSON');
  }

  const duration = Number(body?.duration_hours);
  if (!Number.isFinite(duration) || duration <= 0) {
    return fail('DURATION_INVALID', 400, '使用时长必须是大于 0 的数字');
  }
  if (duration > 24) return fail('DURATION_TOO_LONG', 400, '单次使用时长不能超过 24 小时');

  // 预约待穿的拍子还没穿线，不能先记使用时长
  if (racket.status === 'pending') {
    return fail('JOB_PENDING', 400, '这支球拍还在预约待穿，完成穿线后才能记录使用');
  }

  const feedback = typeof body?.feedback === 'string' ? body.feedback.trim().slice(0, 500) : null;

  const latitude = Number(body?.latitude);
  const longitude = Number(body?.longitude);
  const hasCoords =
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180;

  const temperature = hasCoords ? await fetchTemperature(latitude, longitude) : null;
  const loggedAt = now();

  // 记录挂到「现在拍上这一根线」上，健康度才能只看这一次穿线的数据
  const currentJob = await getCurrentJob(env, racket.racket_id);

  await env.DB.prepare(
    `INSERT INTO usage_logs (racket_uuid, string_job_id, duration_hours, feedback, temperature_c, logged_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(uuid, currentJob ? currentJob.id : null, duration, feedback && feedback.length ? feedback : null,
          temperature, loggedAt)
    .run();

  return json({
    ok: true,
    log: {
      duration_hours: duration,
      feedback: feedback && feedback.length ? feedback : null,
      temperature_c: temperature,
      logged_at: loggedAt,
      string_job_id: currentJob ? currentJob.id : null,
    },
  });
}

async function claimRacket(request, env, uuid) {
  const session = await getSession(request, env);
  if (!session) return fail('UNAUTHORIZED', 401, '请先登录');

  if (!UUID_RE.test(uuid)) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');

  // 原子判断：只有 owner_id 仍为 NULL 才会写入，并发下第二个请求 changes=0
  const claimedAt = now();
  const result = await env.DB.prepare(
    `UPDATE rackets
        SET owner_id = ?, claimed_at = ?
      WHERE uuid = ? AND owner_id IS NULL`,
  )
    .bind(session.id, claimedAt, uuid)
    .run();

  if ((result?.meta?.changes ?? 0) > 0) return json({ ok: true, claimed_at: claimedAt });

  const racket = await getRacket(env, uuid);
  if (!racket) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');
  return fail('CLAIM_TAKEN', 409, '这支球拍已被认领', { claimed: true });
}

async function updateRacketCustomName(request, env, uuid) {
  const session = await getSession(request, env);
  if (!session) return fail('UNAUTHORIZED', 401, '请先登录');
  if (!UUID_RE.test(uuid)) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');

  let body;
  try {
    body = await request.json();
  } catch {
    return fail('BAD_JSON', 400, '请求体必须是 JSON');
  }

  const customName = typeof body?.custom_name === 'string'
    ? cleanText(body.custom_name, 80)
    : null;
  const racket = await env.DB.prepare(
    `SELECT id FROM rackets WHERE uuid = ? AND owner_id = ?`,
  ).bind(uuid, session.id).first();
  if (!racket) return fail('RACKET_NOT_OWNER', 403, '只有球拍主人可以修改自定义名称');

  await env.DB.prepare(`UPDATE rackets SET custom_name = ? WHERE id = ?`)
    .bind(customName || null, racket.id).run();
  return json({ ok: true, uuid, custom_name: customName || null });
}

async function listRacketSuggestions(env) {
  const brands = await env.DB.prepare(
    `SELECT NULLIF(trim(racket_brand), '') AS name
       FROM rackets
      WHERE NULLIF(trim(racket_brand), '') IS NOT NULL
      GROUP BY lower(trim(racket_brand))
      ORDER BY lower(trim(racket_brand)) COLLATE NOCASE`,
  ).all();
  const models = await env.DB.prepare(
    `SELECT NULLIF(
              trim(
                CASE
                  WHEN NULLIF(trim(racket_brand), '') IS NULL THEN trim(racket_model)
                  ELSE trim(racket_brand) || ' ' || trim(racket_model)
                END
              ), '') AS name
       FROM rackets
      WHERE NULLIF(trim(racket_model), '') IS NOT NULL
      GROUP BY lower(
        trim(
          CASE
            WHEN NULLIF(trim(racket_brand), '') IS NULL THEN trim(racket_model)
            ELSE trim(racket_brand) || ' ' || trim(racket_model)
          END
        )
      )
      ORDER BY lower(trim(racket_brand) || ' ' || trim(racket_model)) COLLATE NOCASE
      LIMIT 500`,
  ).all();
  return json({
    brands: (brands.results || []).map((row) => row.name),
    models: (models.results || []).map((row) => row.name),
  });
}

async function listMyRackets(request, env) {
  const session = await getSession(request, env);
  if (!session) return fail('UNAUTHORIZED', 401, '请先登录');

  const result = await env.DB.prepare(
    `SELECT ${RACKET_COLUMNS},
            COALESCE(SUM(l.duration_hours), 0) AS total_hours,
            COUNT(l.id) AS log_count
       ${RACKET_FROM}
       LEFT JOIN usage_logs l ON l.racket_uuid = r.uuid
      WHERE r.owner_id = ?
      GROUP BY r.id
      ORDER BY r.claimed_at DESC`,
  )
    .bind(session.id)
    .all();

  return json({
    email: session.email,
    rackets: (result.results || []).map((row) => ({
      ...mapRacketRow(row),
      total_hours: Number(row.total_hours) || 0,
      log_count: Number(row.log_count) || 0,
    })),
  });
}

/** 本机记录（cookie / localStorage 里存下的球拍）批量查摘要，无需登录 */
async function lookupRackets(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return fail('BAD_JSON', 400, '请求体必须是 JSON');
  }

  const raw = Array.isArray(body?.uuids) ? body.uuids : [];
  const uuids = [...new Set(raw.filter((item) => typeof item === 'string' && UUID_RE.test(item)))].slice(0, 20);
  if (!uuids.length) return json({ rackets: [] });

  const placeholders = uuids.map(() => '?').join(', ');
  const result = await env.DB.prepare(
    `SELECT ${RACKET_COLUMNS},
            COALESCE(SUM(l.duration_hours), 0) AS total_hours,
            COUNT(l.id) AS log_count
       ${RACKET_FROM}
       LEFT JOIN usage_logs l ON l.racket_uuid = r.uuid
      WHERE r.uuid IN (${placeholders})
      GROUP BY r.id`,
  )
    .bind(...uuids)
    .all();

  return json({
    rackets: (result.results || []).map((row) => ({
      ...mapRacketRow(row),
      total_hours: Number(row.total_hours) || 0,
      log_count: Number(row.log_count) || 0,
    })),
  });
}

async function register(request, env, url) {
  let body;
  try {
    body = await request.json();
  } catch {
    return fail('BAD_JSON', 400, '请求体必须是 JSON');
  }

  const email = String(body?.email ?? '').trim().toLowerCase();
  const password = String(body?.password ?? '');

  if (!EMAIL_RE.test(email)) return fail('EMAIL_INVALID', 400, '邮箱格式不正确');
  if (password.length < 6) return fail('PASSWORD_SHORT', 400, '密码至少 6 位');
  if (password.length > 72) return fail('PASSWORD_LONG', 400, '密码过长');

  // 勾了「我是穿线师」就必须带对后台口令，否则谁都能给自己发穿线权限
  const wantsStringer = Boolean(body?.is_stringer ?? body?.stringer);
  if (wantsStringer) {
    if (!env.ADMIN_TOKEN) return fail('SERVER_MISCONFIGURED', 500, '服务器未配置 ADMIN_TOKEN');
    if (!constantTimeEqual(body?.admin_token ?? '', env.ADMIN_TOKEN)) {
      return fail('TOKEN_INVALID', 401, '后台口令错误', { hint: 'stringer_token' });
    }
  }

  const displayName = cleanText(
    body?.display_name ?? body?.name,
    40,
  ) || email.split('@')[0];

  const passwordHash = await hashPassword(password);

  let inserted;
  try {
    inserted = await env.DB.prepare(
      `INSERT INTO users (email, password_hash, display_name, is_stringer)
       VALUES (?, ?, ?, ?)
       RETURNING id, email, display_name, is_stringer`,
    )
      .bind(email, passwordHash, displayName, wantsStringer ? 1 : 0)
      .first();
  } catch (error) {
    if (String(error?.message || error).toUpperCase().includes('UNIQUE')) {
      return fail('EMAIL_TAKEN', 409, '该邮箱已注册');
    }
    throw error;
  }

  const cookie = await issueSessionCookie(env, inserted, url);
  return json({
    ok: true,
    email: inserted.email,
    display_name: inserted.display_name,
    is_stringer: Boolean(inserted.is_stringer),
  }, 201, { 'set-cookie': cookie });
}

async function login(request, env, url) {
  let body;
  try {
    body = await request.json();
  } catch {
    return fail('BAD_JSON', 400, '请求体必须是 JSON');
  }

  const email = String(body?.email ?? '').trim().toLowerCase();
  const password = String(body?.password ?? '');
  if (!email || !password) return fail('CREDENTIALS_REQUIRED', 400, '邮箱和密码都必须填写');

  const user = await env.DB.prepare(
    `SELECT id, email, password_hash, display_name, is_stringer FROM users WHERE email = ?`,
  )
    .bind(email)
    .first();

  // 用户不存在与密码错误返回同一结果，避免被枚举邮箱
  if (!user) return fail('BAD_CREDENTIALS', 401, '邮箱或密码错误');
  if (!(await verifyPassword(password, user.password_hash))) {
    return fail('BAD_CREDENTIALS', 401, '邮箱或密码错误');
  }

  const cookie = await issueSessionCookie(env, user, url);
  return json({
    ok: true,
    email: user.email,
    display_name: user.display_name,
    is_stringer: Boolean(user.is_stringer),
  }, 200, { 'set-cookie': cookie });
}

async function whoAmI(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ logged_in: false, is_stringer: false });
  return json({
    logged_in: true,
    email: session.email,
    display_name: session.name || session.email.split('@')[0],
    is_stringer: Boolean(session.is_stringer),
  });
}

/**
 * 自检：部署后打不开 / 保存失败时先看这里。
 * 只暴露「配了没配」的布尔值，不泄露任何密钥内容。
 */
async function diagHandler(env) {
  const checks = {
    admin_token_configured: Boolean(env.ADMIN_TOKEN),
    session_secret_configured: Boolean(env.SESSION_SECRET && env.SESSION_SECRET.length >= 16),
    rackets_table: false,
    string_jobs_table: false,
    users_v4: false,
    jobs_v4: false,
    catalog_v6: false,
    overview_v7: false,
    jobs_v8: false,
    schema_version: null,
  };

  async function probe(sql) {
    try {
      await env.DB.prepare(sql).first();
      return true;
    } catch {
      return false;
    }
  }

  checks.rackets_table = await probe('SELECT uuid FROM rackets LIMIT 1');
  checks.string_jobs_table = await probe('SELECT id FROM string_jobs LIMIT 1');
  checks.users_v4 = await probe('SELECT display_name FROM users LIMIT 1');
  checks.jobs_v4 = await probe('SELECT stringer_name FROM string_jobs LIMIT 1');
  checks.catalog_v6 = (await probe('SELECT id, kind, name FROM brands LIMIT 1'))
    && (await probe('SELECT id, brand_id, power, control, spin, durability FROM string_models LIMIT 1'));
  checks.overview_v7 = await probe('SELECT user_id, historical_count FROM stringer_overview_settings LIMIT 1');
  checks.jobs_v8 = await probe('SELECT status FROM string_jobs LIMIT 1');

  if (!checks.rackets_table) checks.schema_version = 0;
  else if (!checks.string_jobs_table) checks.schema_version = 2;
  else if (!checks.users_v4 || !checks.jobs_v4) checks.schema_version = 3;
  else if (!checks.catalog_v6) checks.schema_version = 4;
  else if (!checks.overview_v7) checks.schema_version = 6;
  else checks.schema_version = checks.jobs_v8 ? 8 : 7;

  checks.ok = checks.schema_version === 8 && checks.session_secret_configured;
  return json(checks);
}

async function qrcodeHandler(env, url) {
  const uuid = url.searchParams.get('uuid') || '';
  if (!UUID_RE.test(uuid)) return fail('UUID_INVALID', 400, 'uuid 不合法');

  const racket = await getRacket(env, uuid);
  if (!racket) return fail('RACKET_NOT_FOUND', 404, '球拍不存在');

  const scanUrl = `${url.origin}/r/${uuid}`;

  let dataUrl = '';
  try {
    const qr = qrcode(0, 'M');
    qr.addData(scanUrl);
    qr.make();
    dataUrl = qr.createDataURL(8, 4);
  } catch (error) {
    console.error('qrcode_error', error?.message || error);
    return fail('QRCODE_FAILED', 500, '二维码生成失败', {
      scan_url: scanUrl,
    });
  }

  return json({ uuid, scan_url: scanUrl, data_url: dataUrl });
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

async function handleApi(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/health') return json({ ok: true });
  if (path === '/api/diag' && method === 'GET') return diagHandler(env);
  if (path === '/api/me' && method === 'GET') return whoAmI(request, env);
  if (path === '/api/qrcode' && method === 'GET') return qrcodeHandler(env, url);
  if (path === '/api/my' && method === 'GET') return listMyRackets(request, env);
  if (path === '/api/overview' && (method === 'GET' || method === 'PUT')) return stringerOverview(request, env);
  if (path === '/api/catalog' && method === 'GET') return getCatalog(env);
  if (path === '/api/catalog/strings' && method === 'POST') return searchStrings(request, env);
  if (path === '/api/catalog/strings/save' && method === 'POST') return saveString(request, env);
  if (path === '/api/catalog/brands' && method === 'POST') return updateCatalog(request, env, 'brand');
  if (path === '/api/catalog/models' && method === 'POST') return updateCatalog(request, env, 'model');
  if (path === '/api/rackets' && method === 'POST') return createRacket(request, env);
  if (path === '/api/rackets/lookup' && method === 'POST') return lookupRackets(request, env);
  if (path === '/api/rackets/list' && method === 'POST') return listAllRackets(request, env);
  if (path === '/api/rackets/suggestions' && method === 'GET') return listRacketSuggestions(env);

  if (path === '/api/auth/register' && method === 'POST') return register(request, env, url);
  if (path === '/api/auth/login' && method === 'POST') return login(request, env, url);
  if (path === '/api/auth/logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'set-cookie': clearSessionCookie(url) });
  }

  const completeMatch = path.match(/^\/api\/rackets\/([^/]+)\/jobs\/([^/]+)\/complete$/);
  if (completeMatch && method === 'POST') {
    return completeJob(request, env, decodeURIComponent(completeMatch[1]), completeMatch[2]);
  }

  const pendingJobMatch = path.match(/^\/api\/rackets\/([^/]+)\/jobs\/([^/]+)$/);
  if (pendingJobMatch && (method === 'PUT' || method === 'DELETE')) {
    const uuid = decodeURIComponent(pendingJobMatch[1]);
    const jobId = pendingJobMatch[2];
    return method === 'PUT'
      ? updatePendingJob(request, env, uuid, jobId)
      : deletePendingJob(request, env, uuid, jobId);
  }

  const customNameMatch = path.match(/^\/api\/rackets\/([^/]+)\/custom-name$/);
  if (customNameMatch && method === 'PUT') {
    return updateRacketCustomName(request, env, decodeURIComponent(customNameMatch[1]));
  }

  const match = path.match(/^\/api\/rackets\/([^/]+)(?:\/(logs|claim|jobs))?$/);
  if (match) {
    const uuid = decodeURIComponent(match[1]);
    const action = match[2];
    if (!action && method === 'GET') return readRacket(request, env, url, uuid);
    if (action === 'logs' && method === 'POST') return createLog(request, env, uuid);
    if (action === 'claim' && method === 'POST') return claimRacket(request, env, uuid);
    if (action === 'jobs' && method === 'POST') return createJob(request, env, uuid);
    return fail('METHOD_NOT_ALLOWED', 405, '方法不被允许');
  }

  return fail('NOT_FOUND', 404, '接口不存在');
}

async function handlePage(request, env, url) {
  const path = url.pathname;

  // html_handling = "none" 下必须显式映射干净路径
  const pages = {
    '/': '/index.html',
    '/login': '/login.html',
    '/my': '/my.html',
    '/local': '/local.html',
    '/list': '/list.html',
    '/catalog': '/catalog.html',
    // 搜尋已合併進 /catalog；保留 /search 讓舊連結 / 書籤還能開
    '/search': '/catalog.html',
    '/overview': '/overview.html',
  };

  const target = path === '/r' || path.startsWith('/r/') ? '/r.html' : pages[path];
  if (!target) return env.ASSETS.fetch(request);

  const assetUrl = new URL(url.toString());
  assetUrl.pathname = target;
  return env.ASSETS.fetch(new Request(assetUrl.toString(), request));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env, url);
      } catch (error) {
        const message = String(error?.message || error);
        console.error('api_error', url.pathname, message);

        // 最常见的一种「全部接口都挂」：代码升级了但迁移没跑
        if (/no such table|no such column/i.test(message)) {
          return fail('SCHEMA_OUTDATED', 500, '数据库结构还没升级，请先执行所需迁移（包括 007）', {
            hint: 'run_migrations',
            diag: '/api/diag',
          });
        }

        return fail('INTERNAL', 500, '服务器内部错误');
      }
    }

    return handlePage(request, env, url);
  },
};
