// 假 NapCat（2026-12-19，test-adapter.mjs 的消息入口用）：一个端口同时当 OneBot v11 的 WS 服务端与 HTTP 端点。
// 此前适配器测试只走试聊台（HTTP），消息入口 → 攒批 → 唤醒这条链路起不了——主人专属搜索要验证的恰恰是
// "哪一轮的请求带工具"，必须让一条消息真的从入口走一遍。
// WS：完成握手后可以往适配器推事件帧（服务端→客户端的文本帧不带掩码，自己拼够用）；客户端发来的帧一律忽略。
// HTTP：任何 POST /<action> 回 ok——引用解析的 get_msg 与出站的 send_* 都走它，出站调用记进 sends 供断言。
// 不依赖任何包（项目零依赖，Node 没有内置的 WS 服务端）
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

export function startFakeNapcat() {
  const sockets = new Set();
  const sends = []; // 出站 action：{ action, params }
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const action = String(req.url ?? '').split('?')[0].replace(/^\/+/, '');
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* 空体 */ }
      if (action.startsWith('send_')) sends.push({ action, params: body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 1000 + sends.length }, echo: body?.echo ?? null }));
    });
  });
  server.on('upgrade', (req, socket) => {
    const key = String(req.headers['sec-websocket-key'] ?? '');
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n'));
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', () => { /* 客户端帧一律忽略 */ });
    socket.on('close', () => sockets.delete(socket));
  });
  let seq = 0;
  const push = (event) => {
    const payload = Buffer.from(JSON.stringify(event));
    // 文本帧（0x81）+ 长度：事件远小于 64KB，两字节长度足够
    const head = Buffer.alloc(4);
    head[0] = 0x81;
    head[1] = 126;
    head.writeUInt16BE(payload.length, 2);
    for (const s of sockets) s.write(Buffer.concat([head, payload]));
  };
  const baseEvent = (userId, message, text, selfId) => ({
    time: Math.floor(Date.now() / 1000), self_id: Number(selfId), post_type: 'message', sub_type: 'normal',
    message_id: ++seq, user_id: Number(userId), message,
    raw_message: text, font: 0, sender: { user_id: Number(userId), nickname: '某人', card: '', role: 'member' },
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        baseUrl: base,
        wsUrl: base.replace('http://', 'ws://'),
        sends,
        connected: () => sockets.size > 0,
        // 群消息：@ 鱼（必回）+ 一段文本
        groupMsg: (userId, group, text, selfId) => push({ ...baseEvent(userId, [{ type: 'at', data: { qq: String(selfId) } }, { type: 'text', data: { text: ` ${text}` } }], text, selfId), message_type: 'group', group_id: Number(group) }),
        // 私聊消息：没有 @ 段、没有 group_id（一对一说话就是在叫她）
        privateMsg: (userId, text, selfId) => push({ ...baseEvent(userId, [{ type: 'text', data: { text } }], text, selfId), message_type: 'private', sub_type: 'friend' }),
        close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.closeAllConnections?.(); server.close(() => r()); }),
      });
    });
  });
}
