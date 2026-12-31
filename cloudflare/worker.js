const ALLOWED_ORIGIN = 'https://snazzykabazzy.github.io';
const CATEGORIES = new Set([
  'Mixed categories', 'Science', 'Geography', 'Math', 'English', 'History',
  'Sports', 'Gaming', 'Nature', 'Technology', 'Arts & Music'
]);
const ROOM_CODE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function allowedOrigin(origin) {
  return origin === ALLOWED_ORIGIN || /^http:\/\/localhost(?::\d+)?$/.test(origin);
}

function response(body, status, origin) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': allowedOrigin(origin) ? origin : 'null',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '86400',
      'vary': 'Origin',
      'x-content-type-options': 'nosniff'
    }
  });
}

function json(body, status, origin) {
  return response(JSON.stringify(body), status, origin);
}

function roomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return [...bytes].map(byte => ROOM_CODE_CHARS[byte % ROOM_CODE_CHARS.length]).join('');
}

function validQuestions(questions) {
  return Array.isArray(questions) && questions.length === 20 && questions.every(question =>
    question && typeof question.text === 'string' && question.text.length > 0 && question.text.length <= 500 &&
    typeof question.category === 'string' && CATEGORIES.has(question.category) &&
    typeof question.icon === 'string' && question.icon.length <= 12 &&
    Array.isArray(question.answers) && question.answers.length === 4 &&
    question.answers.every(answer => typeof answer === 'string' && answer.length > 0 && answer.length <= 160) &&
    Number.isInteger(question.correct) && question.correct >= 0 && question.correct < 4 &&
    typeof question.explanation === 'string' && question.explanation.length <= 500
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    if (request.method === 'OPTIONS') return response(null, 204, origin);
    if (origin && !allowedOrigin(origin)) return json({ error: 'Origin not allowed' }, 403, origin);

    if (url.pathname === '/api/scores') {
      if (request.method === 'GET') {
        const category = url.searchParams.get('category') || '';
        if (category && !CATEGORIES.has(category)) return json({ error: 'Invalid category' }, 400, origin);
        try {
          const query = category
            ? env.DB.prepare(
              'SELECT name, score, correct, category, created_at FROM scores WHERE category = ? ORDER BY score DESC, created_at ASC LIMIT 5'
            ).bind(category)
            : env.DB.prepare(
              'SELECT name, score, correct, category, created_at FROM scores ORDER BY score DESC, created_at ASC LIMIT 5'
            );
          const { results } = await query.all();
          return json({ scores: results }, 200, origin);
        } catch {
          return json({ error: 'Leaderboard is unavailable' }, 503, origin);
        }
      }

      if (request.method === 'POST') {
        const length = Number(request.headers.get('content-length') || 0);
        if (length > 2048) return json({ error: 'Request is too large' }, 413, origin);
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        const { success } = await env.SCORE_LIMITER.limit({ key: ip });
        if (!success) return json({ error: 'Too many score submissions. Try again in a minute.' }, 429, origin);
        let input;
        try { input = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400, origin); }
        const name = typeof input.name === 'string' ? input.name.trim().slice(0, 18) : '';
        const score = Number(input.score);
        const correct = Number(input.correct);
        const category = typeof input.category === 'string' ? input.category : '';
        if (!name || !Number.isInteger(score) || score < 0 || score > 2800 ||
            !Number.isInteger(correct) || correct < 0 || correct > 20 || !CATEGORIES.has(category)) {
          return json({ error: 'Invalid score entry' }, 400, origin);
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
          return json({ saved: true }, 201, origin);
        } catch {
          return json({ error: 'Could not save score' }, 503, origin);
        }
      }
      return json({ error: 'Method not allowed' }, 405, origin);
    }

    if (url.pathname === '/api/rooms' && request.method === 'POST') {
      const length = Number(request.headers.get('content-length') || 0);
      if (length > 40000) return json({ error: 'Room setup is too large' }, 413, origin);
      let input;
      try { input = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400, origin); }
      if (!input || typeof input !== 'object' || Array.isArray(input)) return json({ error: 'Invalid room setup' }, 400, origin);
      const hostId = typeof input.hostId === 'string' ? input.hostId.slice(0, 80) : '';
      const hostName = typeof input.hostName === 'string' ? input.hostName.trim().slice(0, 18) : '';
      const category = typeof input.category === 'string' ? input.category : '';
      if (!hostId || !hostName || !CATEGORIES.has(category) || !validQuestions(input.questions)) {
        return json({ error: 'Invalid room setup' }, 400, origin);
      }
      for (let attempt = 0; attempt < 24; attempt++) {
        const code = roomCode();
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const init = new Request('https://room.internal/init', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code, hostId, hostName, category, questions: input.questions })
        });
        const result = await stub.fetch(init);
        if (result.status === 201) return json({ code }, 201, origin);
        if (result.status !== 409) return json({ error: 'Could not create room' }, 503, origin);
      }
      return json({ error: 'Could not reserve a room code. Try again.' }, 503, origin);
    }

    const match = url.pathname.match(/^\/api\/rooms\/([A-Z]{4})$/i);
    if (match && request.method === 'GET') {
      const code = match[1].toUpperCase();
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      return stub.fetch(request);
    }
    return json({ error: 'Not found' }, 404, origin);
  }
};

export class QuickfireRoom {
  constructor(ctx) {
    this.ctx = ctx;
    this.room = null;
    this.loaded = false;
    this.sockets = new Map();
    this.queue = Promise.resolve();
  }

  enqueue(task) {
    const result = this.queue.then(task, task);
    this.queue = result.catch(() => {});
    return result;
  }

  async load() {
    if (!this.loaded) {
      this.room = await this.ctx.storage.get('room') || null;
      this.loaded = true;
    }
  }

  async fetch(request) {
    return this.enqueue(async () => {
      await this.load();
      const url = new URL(request.url);
      if (url.pathname === '/init' && request.method === 'POST') return this.initialize(request);
      if (url.pathname !== '/api/rooms/' + (this.room?.code || '') || request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Not found', { status: 404 });
      }
      if (!this.room || this.room.status === 'finished') return new Response('Room is closed', { status: 410 });

      await this.advanceIfDue();
      const playerId = (url.searchParams.get('playerId') || '').slice(0, 80);
      const name = (url.searchParams.get('name') || 'Player').trim().slice(0, 18) || 'Player';
      if (!playerId) return new Response('Player id is required', { status: 400 });
      if (!this.room.players[playerId] && Object.keys(this.room.players).length >= 16) {
        return new Response('This room is full', { status: 403 });
      }
      if (!this.room.players[playerId]) {
        this.room.players[playerId] = { id: playerId, name, score: 0, correct: 0, answered: false, lastAnswer: null };
      } else {
        this.room.players[playerId].name = name;
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();
      const previous = this.sockets.get(playerId);
      if (previous) previous.close(4000, 'Reconnected from another tab');
      this.sockets.set(playerId, server);
      if (this.room.status === 'lobby' && !this.room.hostId) {
        const nextHost = Object.values(this.room.players).find(player => this.sockets.has(player.id));
        this.room.hostId = nextHost?.id || playerId;
      }
      server.addEventListener('message', event => {
        this.enqueue(() => this.handleMessage(server, playerId, event.data));
      });
      server.addEventListener('close', () => {
        this.enqueue(async () => {
          if (this.sockets.get(playerId) === server) {
            this.sockets.delete(playerId);
            if (this.room?.status === 'lobby' && this.room.hostId === playerId) {
              const nextHost = Object.values(this.room.players).find(player => this.sockets.has(player.id));
              this.room.hostId = nextHost?.id || null;
            }
            const resolved = await this.resolveAllMissed();
            if (!resolved) {
              await this.persist();
              await this.broadcast();
            }
          }
        });
      });
      await this.persist();
      await this.broadcast();
      return new Response(null, { status: 101, webSocket: client });
    });
  }

  async initialize(request) {
    if (this.room) return json({ error: 'Room code already exists' }, 409, '');
    let input;
    try { input = await request.json(); } catch { return json({ error: 'Invalid room setup' }, 400, ''); }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return json({ error: 'Invalid room setup' }, 400, '');
    if (!validQuestions(input.questions) || !input.hostId || !input.hostName || !CATEGORIES.has(input.category)) {
      return json({ error: 'Invalid room setup' }, 400, '');
    }
    this.room = {
      code: input.code,
      hostId: input.hostId,
      category: input.category,
      questions: input.questions,
      status: 'lobby',
      questionIndex: 0,
      phase: 'question',
      deadline: null,
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      outcome: null,
      players: {
        [input.hostId]: { id: input.hostId, name: input.hostName, score: 0, correct: 0, answered: false, lastAnswer: null }
      }
    };
    await this.persist();
    await this.ctx.storage.setAlarm(this.room.expiresAt);
    return json({ created: true }, 201, '');
  }

  async handleMessage(socket, playerId, raw) {
    await this.load();
    if (!this.room || this.sockets.get(playerId) !== socket) return;
    await this.advanceIfDue();
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.type === 'start') {
      if (this.room.status !== 'lobby' || playerId !== this.room.hostId) return;
      this.room.status = 'playing';
      this.room.phase = 'question';
      this.room.questionIndex = 0;
      this.room.deadline = Date.now() + 15000;
      this.room.expiresAt = null;
      this.room.outcome = null;
      await this.ctx.storage.setAlarm(this.room.deadline);
      await this.persist();
      await this.broadcast();
      return;
    }
    if (message.type !== 'answer' || this.room.status !== 'playing' || this.room.phase !== 'question') return;
    const player = this.room.players[playerId];
    const answer = Number(message.answer);
    if (!player || player.answered || !Number.isInteger(answer) || answer < 0 || answer > 3) return;
    const question = this.room.questions[this.room.questionIndex];
    player.answered = true;
    player.lastAnswer = answer;
    if (answer === question.correct) {
      const points = 100 + Math.max(0, Math.ceil((this.room.deadline - Date.now()) / 1000));
      player.score += points;
      player.correct++;
      this.room.phase = 'reveal';
      this.room.deadline = Date.now() + 4000;
      this.room.outcome = { type: 'correct', winnerId: playerId, points };
      await this.ctx.storage.setAlarm(this.room.deadline);
    } else if (await this.resolveAllMissed()) {
      return;
    }
    await this.persist();
    await this.broadcast();
  }

  async resolveAllMissed() {
    if (!this.room || this.room.status !== 'playing' || this.room.phase !== 'question') return false;
    const activePlayers = Object.values(this.room.players).filter(player => this.sockets.has(player.id));
    const correct = this.room.questions[this.room.questionIndex].correct;
    if (!activePlayers.length || !activePlayers.every(player => player.answered && player.lastAnswer !== correct)) return false;
    this.room.phase = 'reveal';
    this.room.deadline = Date.now() + 4000;
    this.room.outcome = { type: 'missed', winnerId: null, points: 0 };
    await this.ctx.storage.setAlarm(this.room.deadline);
    await this.persist();
    await this.broadcast();
    return true;
  }

  async advanceIfDue() {
    if (!this.room || this.room.status !== 'playing' || Date.now() < this.room.deadline) return;
    if (this.room.phase === 'question') {
      this.room.phase = 'reveal';
      this.room.deadline = Date.now() + 4000;
      this.room.outcome = { type: 'timeout', winnerId: null, points: 0 };
      await this.ctx.storage.setAlarm(this.room.deadline);
    } else {
      this.room.questionIndex++;
      if (this.room.questionIndex >= this.room.questions.length) {
        this.room.status = 'finished';
        this.room.outcome = null;
        this.room.expiresAt = Date.now() + 24 * 60 * 60 * 1000;
        await this.ctx.storage.setAlarm(this.room.expiresAt);
      } else {
        this.room.phase = 'question';
        this.room.deadline = Date.now() + 15000;
        this.room.outcome = null;
        for (const player of Object.values(this.room.players)) {
          player.answered = false;
          player.lastAnswer = null;
        }
        await this.ctx.storage.setAlarm(this.room.deadline);
      }
    }
    await this.persist();
    await this.broadcast();
  }

  async alarm() {
    await this.enqueue(async () => {
      await this.load();
      if (this.room && (this.room.status === 'lobby' || this.room.status === 'finished') &&
          this.room.expiresAt && Date.now() >= this.room.expiresAt) {
        await this.ctx.storage.delete('room');
        await this.ctx.storage.deleteAlarm();
        this.room = null;
        for (const socket of this.sockets.values()) {
          try { socket.send(JSON.stringify({ type: 'error', message: 'This room has expired.' })); socket.close(4001, 'Room expired'); } catch { /* The player may already be disconnected. */ }
        }
        this.sockets.clear();
        return;
      }
      await this.advanceIfDue();
    });
  }

  async persist() {
    await this.ctx.storage.put('room', this.room);
  }

  snapshot(playerId) {
    const room = this.room;
    if (!room) return { type: 'error', message: 'Room not found' };
    const reveal = room.phase === 'reveal' || room.status === 'finished';
    const question = room.status === 'lobby' ? null : room.questions[room.questionIndex];
    return {
      type: 'state',
      code: room.code,
      category: room.category,
      status: room.status,
      phase: room.phase,
      hostId: room.hostId,
      questionIndex: room.questionIndex,
      total: room.questions.length,
      deadline: room.deadline,
      serverNow: Date.now(),
      question: question ? {
        text: question.text,
        category: question.category,
        icon: question.icon,
        answers: question.answers,
        ...(reveal ? { correct: question.correct, explanation: question.explanation } : {})
      } : null,
      outcome: room.outcome,
      wrongSelections: reveal && question ? Object.values(room.players)
        .filter(player => player.answered && player.lastAnswer !== question.correct)
        .map(player => ({ id: player.id, name: player.name, answer: player.lastAnswer })) : [],
      players: Object.values(room.players).map(player => ({
        id: player.id,
        name: player.name,
        score: player.score,
        correct: player.correct,
        answered: player.answered,
        connected: this.sockets.has(player.id)
      })),
      you: room.players[playerId] ? {
        id: playerId,
        isHost: playerId === room.hostId,
        answered: room.players[playerId].answered,
        answer: room.players[playerId].lastAnswer
      } : null
    };
  }

  async broadcast() {
    for (const [playerId, socket] of this.sockets) {
      try { socket.send(JSON.stringify(this.snapshot(playerId))); } catch { this.sockets.delete(playerId); }
    }
  }
}
