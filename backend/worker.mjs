// Bind a D1 database as DB and apply schema.sql before serving requests.
const pagesOrigin = 'https://yxc200506-commits.github.io';
const homepage = pagesOrigin + '/free-time-poll/';

class InputError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function check(condition, message, status = 400) {
  if (!condition) throw new InputError(message, status);
}

async function digest(code, role, token) {
  check(typeof token === 'string' && token.length >= 24 && token.length <= 128,
    '修改凭据无效，请使用原链接或原浏览器。', 403);
  const bytes = new TextEncoder().encode(JSON.stringify([code, role, token]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
}

function nameOf(value, max) {
  check(typeof value === 'string' && value.trim() && value.trim().length <= max,
    '请填写名称并检查长度。');
  return value.trim();
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function slotsOf(values, allowed) {
  check(Array.isArray(values) && values.length <= 20160 && values.every(k => allowed(k)),
    '所选时间超出候选范围，请刷新后重新选择。');
  return [...new Set(values)].sort((a, b) => a - b);
}

function settingsOf(p) {
  const dates = p.p_dates;
  const description = p.p_description ?? '';
  check(typeof description === 'string' && description.length <= 300, '说明最多 300 字。');
  check(Array.isArray(dates) && dates.length >= 1 && dates.length <= 14 &&
    dates.every(validDate) && new Set(dates).size === dates.length, '请选 1 到 14 个不同日期。');
  const start = p.p_start_min, end = p.p_end_min;
  const granularity = p.p_granularity, duration = p.p_duration_min;
  check(Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end &&
    end <= 1440 && [15, 30, 60].includes(granularity), '请检查时间范围和粒度。');
  check(Number.isInteger(duration) && duration >= 15 && duration <= 1440, '请检查活动时长。');

  let segments = null;
  const starts = new Set();
  if (p.p_segments != null) {
    check(Array.isArray(p.p_segments) && p.p_segments.length > 0 && p.p_segments.length <= 1440,
      '请检查课程节次。');
    let cursor = start;
    segments = p.p_segments.map(segment => {
      check(segment && segment.start === cursor && Number.isInteger(segment.end) &&
        segment.end > cursor && segment.end <= end &&
        typeof segment.label === 'string' && /^(第\d+节|课间|休息)$/.test(segment.label),
        '课程和课间须依次排列，且时间不能重叠。');
      starts.add(cursor);
      cursor = segment.end;
      return {start: segment.start, end: cursor, label: segment.label};
    });
    check(cursor === end, '最后一节的结束时间有误。');
  } else {
    check(duration % granularity === 0, '活动时长须为时间粒度的整数倍。');
    for (let m = start; m + granularity <= end; m += granularity) starts.add(m);
  }
  const organizer_slots = slotsOf(p.p_organizer_slots, k =>
    Number.isInteger(k) && k >= 0 && k < dates.length * 1440 && starts.has(k % 1440));
  check(organizer_slots.length, '请至少选择一个候选时段。');
  return {code: p.p_code, name: nameOf(p.p_name, 60), description, dates,
    start_min: start, end_min: end, granularity, duration_min: duration, organizer_slots, segments};
}

async function handle(db, action, p) {
  const code = p?.p_code;
  check(typeof code === 'string' && /^[0-9a-f]{32}$/.test(code), '活动链接无效，请核对完整链接。');
  if (action === 'create_event') {
    const event = settingsOf(p);
    const hash = await digest(code, 'manager', p.p_manage_token);
    const result = await db.prepare(
      'INSERT INTO events(code,settings,manager_hash) VALUES(?,?,?) ON CONFLICT(code) DO NOTHING'
    ).bind(code, JSON.stringify(event), hash).run();
    check(result.meta.changes, '活动编号重复，请重新创建。', 409);
    return {event};
  }

  const row = await db.prepare('SELECT settings,manager_hash FROM events WHERE code=?').bind(code).first();
  check(row, '找不到活动，请检查链接或联系组织者。', 404);
  const event = JSON.parse(row.settings);
  if (action === 'get_event') return {event};
  if (action === 'get_responses') {
    const {results} = await db.prepare(
      'SELECT name,slots,updated_at FROM responses WHERE event_code=? ORDER BY updated_at,name'
    ).bind(code).all();
    return {responses: results.map(r => ({...r, slots: JSON.parse(r.slots)}))};
  }
  if (action === 'save_response' || action === 'delete_response') {
    const name = nameOf(p.p_name, 30);
    const hash = await digest(code, 'participant', p.p_token);
    if (action === 'delete_response') {
      const result = await db.prepare(
        'DELETE FROM responses WHERE event_code=? AND name=? AND owner_hash=?'
      ).bind(code, name, hash).run();
      check(result.meta.changes, '请使用原浏览器删除自己的提交。', 403);
      return {};
    }
    const allowed = new Set(event.organizer_slots);
    const slots = slotsOf(p.p_slots, k => allowed.has(k));
    // Match the exact schedule used for validation, even if the organizer edits concurrently.
    const saved = await db.prepare(`
      INSERT INTO responses(event_code,name,slots,owner_hash,updated_at)
      SELECT code,?,?,?,? FROM events WHERE code=? AND settings=?
      ON CONFLICT(event_code,name) DO UPDATE SET
        slots=excluded.slots, updated_at=excluded.updated_at, revision=responses.revision+1
      WHERE responses.owner_hash=excluded.owner_hash
      RETURNING revision
    `).bind(name, JSON.stringify(slots), hash, new Date().toISOString(), code, row.settings).first();
    check(saved, '昵称已被使用或活动刚有调整，请刷新后用原浏览器修改，或换一个昵称。', 409);
    return {created: saved.revision === 1};
  }

  check(['verify_manager', 'update_event', 'delete_event'].includes(action), '找不到该操作。', 404);
  const hash = await digest(code, 'manager', p.p_manage_token);
  check(hash === row.manager_hash, '管理链接无效，请使用创建活动时保存的链接。', 403);
  if (action === 'verify_manager') return {};
  if (action === 'delete_event') {
    await db.prepare('DELETE FROM events WHERE code=? AND manager_hash=?').bind(code, hash).run();
    return {};
  }
  const next = settingsOf(p);
  check(JSON.stringify(event.dates) === JSON.stringify(next.dates) &&
    JSON.stringify(event.segments) === JSON.stringify(next.segments), '创建后不能修改日期或课程结构。');
  const result = await db.prepare(
    'UPDATE events SET settings=? WHERE code=? AND manager_hash=? AND settings=?'
  ).bind(JSON.stringify(next), code, hash, row.settings).run();
  check(result.meta.changes, '活动刚有变动，请刷新后重试。', 409);
  return {event: next};
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/') return Response.redirect(homepage, 302);
    const origin = request.headers.get('Origin');
    const headers = {'Cache-Control': 'no-store', Vary: 'Origin'};
    const reply = (data, status) => Response.json(data, {status, headers});
    try {
      if (origin) {
        check(origin === pagesOrigin || origin === url.origin, '请从活动网站打开。', 403);
        headers['Access-Control-Allow-Origin'] = origin;
      }
      const route = /^\/api\/([a-z_]+)$/.exec(url.pathname);
      check(route, '找不到接口。', 404);
      if (request.method === 'OPTIONS') {
        return new Response(null, {status: 204, headers: {...headers,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '600'}});
      }
      check(request.method === 'POST', '请使用 POST。', 405);
      check(/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') || ''),
        '请发送 JSON 数据。', 415);
      check(Number(request.headers.get('Content-Length')) <= 262144, '提交内容过大。', 413);
      const body = await request.text();
      check(body.length <= 262144, '提交内容过大。', 413);
      let params;
      try { params = JSON.parse(body); }
      catch { throw new InputError('提交格式有误。', 400); }
      return reply({ok: true, ...await handle(env.DB, route[1], params)}, 200);
    } catch (error) {
      if (error instanceof InputError) return reply({ok: false, error: error.message}, error.status);
      return reply({ok: false, error: '暂时无法读写活动，请稍后重试。'}, 500);
    }
  }
};
