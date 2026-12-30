const ALLOWED_ORIGIN = 'https://snazzykabazzy.github.io';
const CATEGORIES = new Set([
  'Mixed categories', 'Science', 'Geography', 'Math', 'English', 'History',
  'Sports', 'Gaming', 'Nature', 'Technology', 'Arts & Music'
]);

function response(body, status, origin) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': origin === ALLOWED_ORIGIN ? origin : 'null',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '86400',
      'vary': 'Origin',
      'x-content-type-options': 'nosniff'
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    if (url.pathname !== '/api/scores') return response(JSON.stringify({ error: 'Not found' }), 404, origin);
    if (request.method === 'OPTIONS') return response(null, 204, origin);
    if (origin && origin !== ALLOWED_ORIGIN) return response(JSON.stringify({ error: 'Origin not allowed' }), 403, origin);

    if (request.method === 'GET') {
      try {
        const { results } = await env.DB.prepare(
          'SELECT name, score, correct, category, created_at FROM scores ORDER BY score DESC, created_at ASC LIMIT 5'
        ).all();
        return response(JSON.stringify({ scores: results }), 200, origin);
      } catch {
        return response(JSON.stringify({ error: 'Leaderboard is unavailable' }), 503, origin);
      }
    }

    if (request.method === 'POST') {
      const length = Number(request.headers.get('content-length') || 0);
      if (length > 2048) return response(JSON.stringify({ error: 'Request is too large' }), 413, origin);
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const { success } = await env.SCORE_LIMITER.limit({ key: ip });
      if (!success) return response(JSON.stringify({ error: 'Too many score submissions. Try again in a minute.' }), 429, origin);
      let input;
      try { input = await request.json(); } catch { return response(JSON.stringify({ error: 'Invalid JSON' }), 400, origin); }
      const name = typeof input.name === 'string' ? input.name.trim().slice(0, 18) : '';
      const score = Number(input.score);
      const correct = Number(input.correct);
      const category = typeof input.category === 'string' ? input.category : '';
      if (!name || !Number.isInteger(score) || score < 0 || score > 2800 ||
          !Number.isInteger(correct) || correct < 0 || correct > 20 || !CATEGORIES.has(category)) {
        return response(JSON.stringify({ error: 'Invalid score entry' }), 400, origin);
      }
      try {
        await env.DB.batch([
          env.DB.prepare(
            'INSERT INTO scores (name, score, correct, category, created_at) VALUES (?, ?, ?, ?, ?)'
          ).bind(name, score, correct, category, Date.now()),
          env.DB.prepare(
            'DELETE FROM scores WHERE id NOT IN (SELECT id FROM scores ORDER BY score DESC, created_at ASC LIMIT 100)'
          )
        ]);
        return response(JSON.stringify({ saved: true }), 201, origin);
      } catch {
        return response(JSON.stringify({ error: 'Could not save score' }), 503, origin);
      }
    }

    return response(JSON.stringify({ error: 'Method not allowed' }), 405, origin);
  }
};
