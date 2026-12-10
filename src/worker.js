// 치카톡 — Cloudflare Workers + Durable Object 서버
// 웹소켓 연결은 전부 "main" Lobby 하나가 관리한다 (하이버네이션 API 사용).
import { DurableObject } from "cloudflare:workers";

const GENRES = ["왕도", "전파", "악곡파", "각코이", "라우드", "야미", "본토"];
const MAX_LEN = 500;
const REASONS = ["욕설·비방", "음란·성희롱", "개인정보 요구·노출", "사생 정보 공유", "광고·양도·거래 유도", "기타"];
const BAN_AT = 5;                 // 서로 다른 사람 5명에게 신고당하면 입장 금지
const RELAX = [3000, 6000, 10000]; // 매칭 기준을 낮추는 시점(ms)
const IP_BAN_MS = 7 * 24 * 60 * 60 * 1000; // IP 차단은 7일 (공용 와이파이·통신사 IP 공유 고려), 기기 차단은 영구

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") {
        return new Response("웹소켓으로 접속해 주세요", { status: 426 });
      }
      return env.LOBBY.get(env.LOBBY.idFromName("main")).fetch(req);
    }
    return env.ASSETS.fetch(req);
  },
};

const clean = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

async function sha(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// 장르 유사도 (겹치는 수 / 합친 수)
function similarity(a, b) {
  if (!a.genres.length || !b.genres.length) return 0;
  const inter = a.genres.filter((g) => b.genres.includes(g)).length;
  return inter / new Set([...a.genres, ...b.genres]).size;
}
// 오래 기다릴수록 기준을 낮춤: 완전히 같은 조합 → 절반 이상 → 하나라도 → 아무나
function threshold(u, now) {
  if (!u.genres.length) return 0;
  const w = now - u.since;
  if (w < RELAX[0]) return 1;
  if (w < RELAX[1]) return 0.5;
  if (w < RELAX[2]) return 0.01;
  return 0;
}

export class Lobby extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS blocks (a TEXT, b TEXT, PRIMARY KEY (a, b));
      CREATE TABLE IF NOT EXISTS reports (
        target_cid TEXT, target_ip TEXT, reporter_ip TEXT, at INTEGER,
        PRIMARY KEY (target_cid, reporter_ip)
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE INDEX IF NOT EXISTS reports_ip ON reports (target_ip);
      CREATE TABLE IF NOT EXISTS bans (key TEXT PRIMARY KEY, at INTEGER);
    `);
    // IP 변환용 비밀값: 처음 한 번 무작위로 만들어 서버 저장소에만 보관 (코드에 없음)
    const row = this.sql.exec("SELECT value FROM meta WHERE key = 'salt'").toArray()[0];
    if (row) this.salt = row.value;
    else {
      this.salt = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
      this.sql.exec("INSERT INTO meta (key, value) VALUES ('salt', ?)", this.salt);
    }
    // 클라이언트의 연결 유지용 ping에는 DO를 깨우지 않고 바로 응답
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---------- 연결 ----------
  async fetch(req) {
    const iph = await sha(this.salt + ":" + (req.headers.get("CF-Connecting-IP") || "local"));

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    if (this.isBanned("", iph)) {
      server.accept();
      server.send(JSON.stringify({ t: "banned" }));
      server.close(4003, "banned");
      return new Response(null, { status: 101, webSocket: client });
    }

    const id = crypto.randomUUID();
    this.ctx.acceptWebSocket(server, [id]);
    const u = {
      id, cid: id, iph, authed: false,
      nick: "익명의 오타쿠" + Math.floor(1000 + Math.random() * 9000),
      genres: [], state: "idle", partner: null, since: 0, sent: [],
    };
    server.serializeAttachment(u);
    this.send(server, { t: "hello", nick: u.nick });
    this.broadcastOnline();
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- 메시지 ----------
  async webSocketMessage(ws, raw) {
    try {
      if (typeof raw !== "string" || raw.length > 4000) return;
      let d;
      try { d = JSON.parse(raw); } catch (e) { return; }   // 깨진 메시지는 조용히 무시
      if (!d || typeof d !== "object") return;
      const u = ws.deserializeAttachment();

      switch (d.t) {
        case "auth": {
          if (u.authed) return;
          u.cid = clean(d.cid, 64) || u.id;
          u.authed = true;
          ws.serializeAttachment(u);
          if (this.isBanned(u.cid, u.iph)) {
            this.send(ws, { t: "banned" });
            ws.close(4003, "banned");
          }
          break;
        }
        case "find": {
          this.detach(ws, u);
          u.genres = Array.isArray(d.genres) ? [...new Set(d.genres.filter((g) => GENRES.includes(g)))] : [];
          u.state = "waiting";
          u.since = Date.now();
          ws.serializeAttachment(u);
          this.send(ws, { t: "waiting" });
          await this.match();
          break;
        }
        case "msg": {
          const ack = (ok, why) => this.send(ws, { t: "ack", id: d.id, ok, why });
          if (typeof d.text !== "string") return ack(false, "bad");
          const text = clean(d.text, MAX_LEN);
          if (!text) return ack(false, "bad");
          const peer = this.peer(u);
          if (!peer) return ack(false, "gone");
          const now = Date.now();
          u.sent = u.sent.filter((x) => now - x < 3000);
          if (u.sent.length >= 6) return ack(false, "slow"); // 도배 방지
          u.sent.push(now);
          ws.serializeAttachment(u);
          this.send(peer, { t: "msg", text });
          ack(true);
          break;
        }
        case "typing": {
          const peer = this.peer(u);
          if (peer) this.send(peer, { t: "typing", on: !!d.on });
          break;
        }
        case "leave": {
          const peer = this.peer(u);
          if (d.block && peer) this.block(u, peer.deserializeAttachment());
          this.detach(ws, u);
          break;
        }
        case "report": {
          const peer = this.peer(u);
          if (peer) this.report(u, peer, REASONS.includes(d.reason) ? d.reason : "기타");
          this.detach(ws, u);
          break;
        }
      }
    } catch (e) {
      console.error("[메시지 처리 오류]", e);
    }
  }

  async webSocketClose(ws) { this.gone(ws); }
  async webSocketError(ws) { this.gone(ws); }

  gone(ws) {
    try {
      this.detach(ws, ws.deserializeAttachment());
      try { ws.close(1000, "bye"); } catch (e) {}
    } catch (e) {}
    this.broadcastOnline(ws);
  }

  async alarm() { await this.match(); }

  // ---------- 매칭 ----------
  async match() {
    const now = Date.now();
    let waiting = this.sockets()
      .map((ws) => ({ ws, u: ws.deserializeAttachment() }))
      .filter((x) => x.u.state === "waiting")
      .sort((x, y) => x.u.since - y.u.since);

    let changed = true;
    while (changed) {
      changed = false;
      for (const a of waiting) {
        let best = null, bestScore = -1;
        for (const b of waiting) {
          if (a === b || a.u.cid === b.u.cid || this.isBlocked(a.u, b.u)) continue;
          const sc = similarity(a.u, b.u);
          if (sc < threshold(a.u, now) || sc < threshold(b.u, now)) continue;
          if (sc > bestScore) { best = b; bestScore = sc; }
        }
        if (best) {
          this.pair(a, best);
          waiting = waiting.filter((x) => x !== a && x !== best);
          changed = true;
          break;
        }
      }
    }

    // 두 명 이상 남아 있으면, 다음 기준 완화 시점에 다시 시도
    if (waiting.length >= 2) {
      const next = Math.min(...waiting.flatMap((x) => RELAX.map((r) => x.u.since + r)).filter((t) => t > now));
      if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next + 50);
    }
  }

  pair(a, b) {
    const common = a.u.genres.filter((g) => b.u.genres.includes(g));
    for (const [me, other] of [[a, b], [b, a]]) {
      me.u.partner = other.u.id;
      me.u.state = "chatting";
      me.ws.serializeAttachment(me.u);
      this.send(me.ws, { t: "matched", nick: other.u.nick, genres: other.u.genres, common });
    }
  }

  detach(ws, u) {
    const peer = this.peer(u);
    if (peer) {
      const p = peer.deserializeAttachment();
      p.partner = null;
      p.state = "ended";
      peer.serializeAttachment(p);
      this.send(peer, { t: "partner_left" });
    }
    u.partner = null;
    u.state = "idle";
    try { ws.serializeAttachment(u); } catch (e) {}
  }

  // ---------- 차단 · 신고 ----------
  block(u, p) {
    this.sql.exec("INSERT OR IGNORE INTO blocks (a, b) VALUES (?, ?)", u.cid, p.cid);
  }
  isBlocked(a, b) {
    return this.sql.exec(
      "SELECT 1 FROM blocks WHERE (a = ? AND b = ?) OR (a = ? AND b = ?) LIMIT 1",
      a.cid, b.cid, b.cid, a.cid
    ).toArray().length > 0;
  }
  isBanned(cid, iph) {
    return this.sql.exec(
      "SELECT 1 FROM bans WHERE key = ? OR (key = ? AND at > ?) LIMIT 1",
      "c:" + cid, "i:" + iph, Date.now() - IP_BAN_MS
    ).toArray().length > 0;
  }

  report(u, peer, reason) {
    const p = peer.deserializeAttachment();
    this.block(u, p);
    // 같은 사람(IP 기준)이 여러 번 신고해도 1회로 센다
    this.sql.exec(
      "INSERT OR IGNORE INTO reports (target_cid, target_ip, reporter_ip, at) VALUES (?, ?, ?, ?)",
      p.cid, p.iph, u.iph, Date.now()
    );
    const count = (col, val) =>
      this.sql.exec(`SELECT COUNT(DISTINCT reporter_ip) AS n FROM reports WHERE ${col} = ?`, val).one().n;
    const n = Math.max(count("target_cid", p.cid), count("target_ip", p.iph));
    console.log(`[신고] ${reason || "사유 없음"}`);   // 로그에는 사유만 남긴다

    if (n >= BAN_AT) {
      const now = Date.now();
      this.sql.exec("INSERT OR IGNORE INTO bans (key, at) VALUES (?, ?)", "c:" + p.cid, now);
      this.sql.exec("INSERT OR REPLACE INTO bans (key, at) VALUES (?, ?)", "i:" + p.iph, now);

      // 같은 사람이 열어 둔 다른 창까지 모두 내보낸다
      for (const ws of this.sockets()) {
        const x = ws.deserializeAttachment();
        if (x.cid === p.cid || x.iph === p.iph) {
          if (x.id !== p.id) this.detach(ws, x);
          this.send(ws, { t: "banned" });
          try { ws.close(4003, "banned"); } catch (e) {}
        }
      }
    }
  }

  // ---------- 유틸 ----------
  sockets(except) {
    return this.ctx.getWebSockets().filter((ws) => ws !== except && ws.readyState === 1);
  }
  // 지금 대화 중인 상대. 서로를 가리킬 때만 인정 (상대가 이미 다른 사람과 연결됐으면 무시)
  peer(u) {
    if (!u.partner) return null;
    const ws = this.ctx.getWebSockets(u.partner)[0];
    if (!ws || ws.readyState !== 1) return null;
    try { return ws.deserializeAttachment().partner === u.id ? ws : null; } catch (e) { return null; }
  }
  send(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch (e) {}
  }
  broadcastOnline(except) {
    const list = this.sockets(except);
    const msg = JSON.stringify({ t: "online", n: list.length });
    for (const ws of list) { try { ws.send(msg); } catch (e) {} }
  }
}
