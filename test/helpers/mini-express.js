'use strict';
// Минимальная замена Express ТОЛЬКО для тестов: позволяет запускать настоящий src/app.js по HTTP там, где пакет express не установлен.
// Поддерживает то, что использует app.js: use/get/post/put, параметры :name, цепочки обработчиков (в т.ч. async), обработчик ошибок,
// json()/raw(), req.ip/headers/path/params/body, res.status/json/send/sendStatus/set.
const http = require('node:http');

function parseLimit(l) { const m = /^(\d+)(kb|mb)?$/i.exec(String(l || '100kb')); return Number(m[1]) * (m[2] && m[2].toLowerCase() === 'mb' ? 1048576 : 1024); }

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { const e = new Error('too large'); e.type = 'entity.too.large'; reject(e); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function compile(path) {
  const keys = [];
  const re = new RegExp('^' + path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
  return { re, keys };
}

function express() {
  const stack = [];
  const settings = {};
  const app = {
    disable() {}, set(k, v) { settings[k] = v; },
    use(...h) { stack.push({ method: null, path: null, handlers: h }); },
  };
  for (const m of ['get', 'post', 'put', 'delete']) app[m] = (path, ...h) => stack.push({ method: m.toUpperCase(), path: compile(path), handlers: h });

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    req.path = url.pathname; req.query = Object.fromEntries(url.searchParams); req.params = {};
    req.ip = (settings['trust proxy'] && req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.socket.remoteAddress) || '';
    res.status = c => { res.statusCode = c; return res; };
    res.set = (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) res.setHeader(a, b); else res.setHeader(k, v); return res; };
    res.json = o => { if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
    res.send = b => res.end(b);
    res.sendStatus = c => { res.statusCode = c; res.end(); };

    const chain = [];
    for (const layer of stack) {
      if (layer.method === null) { for (const h of layer.handlers) chain.push(h); continue; }
      if (layer.method !== req.method) continue;
      const m = layer.path.re.exec(req.path);
      if (!m) continue;
      layer.handlers.forEach((h, i) => chain.push(i === 0 ? (rq, rs, nx) => { layer.path.keys.forEach((k, j) => { rq.params[k] = decodeURIComponent(m[j + 1]); }); return h(rq, rs, nx); } : h));
    }
    let i = 0, err = null;
    const next = e => { if (e) err = e; step(); };
    const step = async () => {
      while (i < chain.length) {
        const h = chain[i++];
        if (err ? h.length !== 4 : h.length === 4) continue;
        try { await (err ? h(err, req, res, next) : h(req, res, next)); } catch (e) { err = e; continue; }
        return; // обработчик сам вызовет next() или ответит
      }
      if (!res.writableEnded) { res.statusCode = err ? 500 : 404; res.end(); }
    };
    step();
  }
  app.listen = (port, cb) => { const s = http.createServer((q, r) => handle(q, r)); s.listen(port, '127.0.0.1', cb); return s; };
  return app;
}

function bodyParser(kind) {
  return (opts = {}) => async (req, res, next) => {
    if (req.body !== undefined) return next();
    try {
      const buf = await readBody(req, parseLimit(opts.limit));
      if (kind === 'raw') { req.body = buf; return next(); }
      if (!buf.length) { req.body = {}; return next(); }
      try { req.body = JSON.parse(buf.toString('utf8')); } catch (e) { const er = new Error('bad json'); er.type = 'entity.parse.failed'; return next(er); }
      next();
    } catch (e) { next(e); }
  };
}
express.json = bodyParser('json');
express.raw = bodyParser('raw');

module.exports = express;
