const encoder = new TextEncoder();
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
const fail = (message, status = 400) => json({ error: message }, status);
const uid = (prefix = '') => prefix + crypto.randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase();
const now = () => new Date().toISOString();

async function digest(value) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function validPassword(password) { return typeof password === 'string' && password.length >= 8 && password.length <= 128; }
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw',encoder.encode(password),'PBKDF2',false,['deriveBits']);
  const bits = await crypto.subtle.deriveBits({name:'PBKDF2',salt,iterations:210000,hash:'SHA-256'},key,256);
  return `pbkdf2$210000$${b64url(salt)}$${b64url(bits)}`;
}
async function verifyPassword(password, stored) {
  if (!stored) return false;
  const [scheme, iterationsText, saltText, hashText] = stored.split('$');
  const iterations = Number(iterationsText);
  if (scheme !== 'pbkdf2' || !Number.isInteger(iterations) || iterations < 100000 || iterations > 1000000 || !saltText || !hashText) return false;
  const key = await crypto.subtle.importKey('raw',encoder.encode(password),'PBKDF2',false,['deriveBits']);
  const bits = await crypto.subtle.deriveBits({name:'PBKDF2',salt:decode64url(saltText),iterations,hash:'SHA-256'},key,256);
  return b64url(bits) === hashText;
}
function secret(env) {
  if (env.AUTH_SECRET) return env.AUTH_SECRET;
  if (env.APP_ENV === 'development') return 'local-only-secret-change-before-deploy';
  throw new Error('AUTH_SECRET is not configured');
}
function b64url(bytes) { return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', ''); }
function decode64url(value) { return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4)), c => c.charCodeAt(0)); }
async function sign(value, env) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, encoder.encode(value)));
}
async function issueToken(userId, env) {
  const payload = b64url(encoder.encode(JSON.stringify({ sub: userId, exp: Date.now() + 30 * 864e5 })));
  return payload + '.' + await sign(payload, env);
}
async function currentUser(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const token = cookie.match(/(?:^|;\s*)chat_session=([^;]+)/)?.[1];
  if (!token) return null;
  const [payload, signature] = token.split('.');
  if (!payload || !signature || signature !== await sign(payload, env)) return null;
  let claims;
  try { claims = JSON.parse(new TextDecoder().decode(decode64url(payload))); } catch { return null; }
  if (!claims.sub || claims.exp < Date.now()) return null;
  return env.DB.prepare('SELECT id,email,public_id AS publicId,name,avatar_data AS avatarData,password_hash IS NOT NULL AS hasPassword,created_at AS createdAt FROM users WHERE id = ?').bind(claims.sub).first();
}
function sessionCookie(token, env) {
  const secure = env.APP_ENV === 'development' ? '' : '; Secure';
  return `chat_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000${secure}`;
}
async function readJson(request) { try { return await request.json(); } catch { return null; } }
async function memberConversation(env, conversationId, userId) {
  return env.DB.prepare('SELECT id, user_a AS userA, user_b AS userB FROM conversations WHERE id = ? AND (user_a = ? OR user_b = ?)').bind(conversationId, userId, userId).first();
}
function otherId(c, userId) { return c.userA === userId ? c.userB : c.userA; }
async function pushEvent(env, conversationId, event) {
  const stub = env.CHAT_ROOMS.get(env.CHAT_ROOMS.idFromName(conversationId));
  await stub.fetch('https://chat-room.internal/broadcast', { method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-secret': secret(env) }, body: JSON.stringify(event) });
}
async function pushUserEvent(env, userId, event) {
  const stub = env.CHAT_ROOMS.get(env.CHAT_ROOMS.idFromName(`user:${userId}`));
  await stub.fetch('https://chat-room.internal/broadcast', { method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-secret': secret(env) }, body: JSON.stringify({ ...event, userId, targeted: true }) });
}

async function api(request, env) {
  const url = new URL(request.url), path = url.pathname;
  if (request.method === 'POST' && path === '/api/auth/request-code') {
    const body = await readJson(request); const email = String(body?.email || '').trim().toLowerCase(); const intent = body?.intent;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('请输入有效邮箱');
    if (!['signup', 'login', 'reset'].includes(intent)) return fail('无效的操作');
    const user = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
    if (intent === 'signup' && user) return fail('这个邮箱已经注册，请登录', 409);
    if ((intent === 'login' || intent === 'reset') && !user) return fail('这个邮箱还未注册，请先注册', 404);
    const prior = await env.DB.prepare('SELECT last_sent_at FROM verification_codes WHERE email = ?').bind(email).first();
    if (prior && Date.now() - prior.last_sent_at < 60_000) return fail('请稍等一分钟再获取验证码', 429);
    const code = env.APP_ENV === 'development' ? '123456' : String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');
    const codeHash = await digest(`${email}:${code}:${secret(env)}`);
    await env.DB.prepare(`INSERT INTO verification_codes(email, code_hash, intent, expires_at, attempts, last_sent_at) VALUES(?, ?, ?, ?, 0, ?) ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash, intent=excluded.intent, expires_at=excluded.expires_at, attempts=0, last_sent_at=excluded.last_sent_at`).bind(email, codeHash, intent, Date.now() + 10 * 60_000, Date.now()).run();
    if (env.APP_ENV === 'development') return json({ ok: true, devCode: '123456' });
    if (!env.EMAIL) return fail('邮箱服务尚未配置', 503);
    try {
      await env.EMAIL.send({ from: env.EMAIL_FROM, to: email, subject: '微聊邮箱验证码', text: `你的微聊验证码是 ${code}，10 分钟内有效。` });
    } catch (error) { return fail(`验证码邮件发送失败：${error.message || '请稍后重试'}`, 502); }
    return json({ ok: true });
  }
  if (request.method === 'POST' && path === '/api/auth/verify-code') {
    const body = await readJson(request), email = String(body?.email || '').trim().toLowerCase(), code = String(body?.code || '').trim();
    const record = await env.DB.prepare('SELECT * FROM verification_codes WHERE email = ?').bind(email).first();
    if (!record || record.expires_at < Date.now()) return fail('验证码已过期，请重新获取', 401);
    if (record.attempts >= 5) return fail('尝试次数过多，请重新获取验证码', 429);
    const correct = await digest(`${email}:${code}:${secret(env)}`);
    if (correct !== record.code_hash) {
      await env.DB.prepare('UPDATE verification_codes SET attempts = attempts + 1 WHERE email = ?').bind(email).run();
      return fail('验证码不正确', 401);
    }
    if (record.intent === 'reset') return fail('请使用找回密码流程');
    let user = await env.DB.prepare('SELECT id,email,public_id AS publicId,name,avatar_data AS avatarData,password_hash IS NOT NULL AS hasPassword,created_at AS createdAt FROM users WHERE email = ?').bind(email).first();
    if (!user && record.intent === 'signup') {
      const name = String(body?.name || '').trim().slice(0, 40);
      if (!name) return fail('请输入昵称');
      const password = String(body?.password || '');
      if (!validPassword(password)) return fail('密码长度须为 8–128 位');
      const passwordHash = await hashPassword(password);
      const id = uid('usr_'), publicId = uid('U-'), createdAt = now();
      await env.DB.prepare('INSERT INTO users(id,email,public_id,name,password_hash,created_at) VALUES(?,?,?,?,?,?)').bind(id, email, publicId, name, passwordHash, createdAt).run();
      user = { id, email, publicId, name, avatarData:null, hasPassword:1, createdAt };
    } else if (!user) return fail('账号不存在，请先注册', 404);
    await env.DB.prepare('DELETE FROM verification_codes WHERE email = ?').bind(email).run();
    const token = await issueToken(user.id, env);
    return json({ user }, 200, { 'set-cookie': sessionCookie(token, env) });
  }
  if (request.method === 'POST' && path === '/api/auth/password-login') {
    const body = await readJson(request), email = String(body?.email || '').trim().toLowerCase(), password = String(body?.password || '');
    if (password.length > 128) return fail('邮箱或密码不正确',401);
    const user = await env.DB.prepare('SELECT id,email,public_id AS publicId,name,avatar_data AS avatarData,password_hash AS passwordHash,password_hash IS NOT NULL AS hasPassword,created_at AS createdAt FROM users WHERE email=?').bind(email).first();
    if (!user) return fail('邮箱或密码不正确',401);
    if (!user.passwordHash) return fail('此账号尚未设置密码，请使用邮箱验证码登录后设置密码',409);
    if (!await verifyPassword(password,user.passwordHash)) return fail('邮箱或密码不正确',401);
    delete user.passwordHash;
    const token = await issueToken(user.id,env);
    return json({user},200,{'set-cookie':sessionCookie(token,env)});
  }
  if (request.method === 'POST' && path === '/api/auth/reset-password') {
    const body = await readJson(request), email = String(body?.email || '').trim().toLowerCase(), code = String(body?.code || '').trim(), password = String(body?.password || '');
    if (!validPassword(password)) return fail('密码长度须为 8–128 位');
    const record = await env.DB.prepare('SELECT * FROM verification_codes WHERE email=?').bind(email).first();
    if (!record || record.intent !== 'reset' || record.expires_at < Date.now()) return fail('验证码已过期，请重新获取',401);
    if (record.attempts >= 5) return fail('尝试次数过多，请重新获取验证码',429);
    if (await digest(`${email}:${code}:${secret(env)}`) !== record.code_hash) {
      await env.DB.prepare('UPDATE verification_codes SET attempts=attempts+1 WHERE email=?').bind(email).run();
      return fail('验证码不正确',401);
    }
    const passwordHash = await hashPassword(password);
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET password_hash=? WHERE email=?').bind(passwordHash,email),
      env.DB.prepare('DELETE FROM verification_codes WHERE email=?').bind(email)
    ]);
    return json({ok:true});
  }
  if (request.method === 'POST' && path === '/api/auth/logout') return json({ ok: true }, 200, { 'set-cookie': `chat_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${env.APP_ENV === 'development' ? '' : '; Secure'}` });

  const user = await currentUser(request, env);
  if (!user) return fail('请先登录', 401);
  if (request.method === 'GET' && path === '/api/notifications/ws') {
    if (request.headers.get('Upgrade') !== 'websocket') return fail('websocket upgrade required',426);
    const stub = env.CHAT_ROOMS.get(env.CHAT_ROOMS.idFromName(`user:${user.id}`));
    const headers = new Headers(request.headers); headers.set('x-chat-user-id',user.id);
    return stub.fetch(new Request('https://chat-room.internal/connect',{method:'GET',headers}));
  }
  if (request.method === 'GET' && path === '/api/me') return json({ user });
  if (request.method === 'PATCH' && path === '/api/me') {
    const body = await readJson(request), publicId = String(body?.publicId || '').trim(), name = String(body?.name || '').trim();
    const avatarData = body?.avatarData === null ? null : String(body?.avatarData ?? user.avatarData ?? '');
    if (!name || name.length > 40) return fail('昵称须为 1–40 个字符');
    if (!/^[A-Za-z0-9_-]{3,20}$/.test(publicId)) return fail('ID 须为 3–20 位字母、数字、下划线或连字符');
    if (avatarData && (avatarData.length > 250000 || !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(avatarData))) return fail('头像须为 180 KB 以内的 PNG、JPG 或 WebP 图片');
    const conflict = await env.DB.prepare('SELECT id FROM users WHERE public_id = ? COLLATE NOCASE AND id != ?').bind(publicId, user.id).first();
    if (conflict) return fail('这个用户 ID 已被使用', 409);
    await env.DB.prepare('UPDATE users SET public_id=?,name=?,avatar_data=? WHERE id=?').bind(publicId,name,avatarData || null,user.id).run();
    const updatedUser = await env.DB.prepare('SELECT id,email,public_id AS publicId,name,avatar_data AS avatarData,password_hash IS NOT NULL AS hasPassword,created_at AS createdAt FROM users WHERE id=?').bind(user.id).first();
    const sharedConversations = await env.DB.prepare('SELECT user_a AS userA,user_b AS userB FROM conversations WHERE user_a=? OR user_b=?').bind(user.id,user.id).all();
    for (const conversation of sharedConversations.results || []) await pushUserEvent(env,otherId(conversation,user.id),{type:'profile.updated'});
    return json({ user: updatedUser });
  }
  if (request.method === 'POST' && path === '/api/me/password') {
    const body = await readJson(request), currentPassword = String(body?.currentPassword || ''), newPassword = String(body?.newPassword || '');
    if (!validPassword(newPassword)) return fail('密码长度须为 8–128 位');
    const passwordRow = await env.DB.prepare('SELECT password_hash AS passwordHash FROM users WHERE id=?').bind(user.id).first();
    if (passwordRow.passwordHash && !await verifyPassword(currentPassword,passwordRow.passwordHash)) return fail('当前密码不正确',401);
    await env.DB.prepare('UPDATE users SET password_hash=? WHERE id=?').bind(await hashPassword(newPassword),user.id).run();
    return json({ok:true});
  }
  const noteMatch = path.match(/^\/api\/contacts\/([^/]+)\/note$/);
  if (noteMatch && request.method === 'PATCH') {
    const contactId = decodeURIComponent(noteMatch[1]), body = await readJson(request), note = String(body?.note || '').trim();
    if (contactId === user.id) return fail('不能给自己添加备注');
    if (note.length > 40) return fail('备注最多 40 个字符');
    const contact = await env.DB.prepare('SELECT id FROM users WHERE id=?').bind(contactId).first();
    if (!contact) return fail('用户不存在',404);
    if (!note) await env.DB.prepare('DELETE FROM contact_notes WHERE owner_id=? AND contact_id=?').bind(user.id,contactId).run();
    else await env.DB.prepare('INSERT INTO contact_notes(owner_id,contact_id,note,updated_at) VALUES(?,?,?,?) ON CONFLICT(owner_id,contact_id) DO UPDATE SET note=excluded.note,updated_at=excluded.updated_at').bind(user.id,contactId,note,now()).run();
    return json({note});
  }
  if (request.method === 'GET' && path === '/api/conversations') {
    const rows = await env.DB.prepare(`SELECT c.id, c.created_at AS createdAt,
      CASE WHEN c.user_a = ? THEN ub.id ELSE ua.id END AS peerId,
      CASE WHEN c.user_a = ? THEN ub.public_id ELSE ua.public_id END AS peerPublicId,
      CASE WHEN c.user_a = ? THEN ub.name ELSE ua.name END AS peerName,
      CASE WHEN c.user_a = ? THEN ub.avatar_data ELSE ua.avatar_data END AS peerAvatar,
      (SELECT n.note FROM contact_notes n WHERE n.owner_id=? AND n.contact_id=CASE WHEN c.user_a=? THEN ub.id ELSE ua.id END) AS peerNote,
      (SELECT CASE WHEN m.deleted_at IS NOT NULL THEN '消息已删除' WHEN m.image_key IS NOT NULL THEN '[图片]' ELSE m.body END FROM messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS lastBody,
      (SELECT m.created_at FROM messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS lastAt,
      (SELECT COUNT(*) FROM messages m LEFT JOIN message_user_state s ON s.message_id=m.id AND s.user_id=? WHERE m.conversation_id=c.id AND m.sender_id != ? AND m.deleted_at IS NULL AND COALESCE(s.deleted_for_self,0)=0 AND s.read_at IS NULL) AS unread
      FROM conversations c JOIN users ua ON ua.id=c.user_a JOIN users ub ON ub.id=c.user_b
      LEFT JOIN conversation_hides h ON h.conversation_id=c.id AND h.user_id=?
      WHERE (c.user_a=? OR c.user_b=?) AND h.user_id IS NULL
      ORDER BY COALESCE(lastAt,c.created_at) DESC`).bind(user.id,user.id,user.id,user.id,user.id,user.id,user.id,user.id,user.id,user.id,user.id).all();
    return json({ conversations: rows.results || [] });
  }
  if (request.method === 'POST' && path === '/api/conversations') {
    const body = await readJson(request), targetId = String(body?.publicId || '').trim();
    const target = await env.DB.prepare('SELECT id FROM users WHERE public_id = ? COLLATE NOCASE').bind(targetId).first();
    if (!target) return fail('找不到这个用户 ID', 404);
    if (target.id === user.id) return fail('不能和自己发起聊天');
    const [userA, userB] = [user.id, target.id].sort();
    let conversation = await env.DB.prepare('SELECT id FROM conversations WHERE user_a=? AND user_b=?').bind(userA,userB).first();
    if (!conversation) {
      const id = uid('c_');
      await env.DB.prepare('INSERT INTO conversations(id,user_a,user_b,created_at) VALUES(?,?,?,?)').bind(id,userA,userB,now()).run();
      conversation = { id };
    }
    await env.DB.prepare('DELETE FROM conversation_hides WHERE conversation_id=? AND user_id=?').bind(conversation.id,user.id).run();
    await pushUserEvent(env,target.id,{type:'conversation.updated',conversationId:conversation.id});
    return json({ conversationId: conversation.id });
  }
  const imageMatch = path.match(/^\/api\/messages\/([^/]+)\/image$/);
  if (imageMatch && request.method === 'GET') {
    const message = await env.DB.prepare('SELECT id,conversation_id AS conversationId,image_key AS imageKey,deleted_at AS deletedAt FROM messages WHERE id=?').bind(decodeURIComponent(imageMatch[1])).first();
    if (!message || !message.imageKey || message.deletedAt || !(await memberConversation(env,message.conversationId,user.id))) return fail('图片不存在',404);
    const state = await env.DB.prepare('SELECT deleted_for_self AS deletedForSelf FROM message_user_state WHERE message_id=? AND user_id=?').bind(message.id,user.id).first();
    if (state?.deletedForSelf) return fail('图片不存在',404);
    const object = await env.IMAGES.get(message.imageKey);
    if (!object) return fail('图片不存在',404);
    return new Response(object.body,{headers:{'content-type':object.httpMetadata?.contentType || 'application/octet-stream','cache-control':'private, max-age=300','x-content-type-options':'nosniff'}});
  }
  const convMatch = path.match(/^\/api\/conversations\/([^/]+)(?:\/(messages|read|hide|ws|images))?$/);
  if (convMatch) {
    const conversationId = decodeURIComponent(convMatch[1]), action = convMatch[2];
    const conversation = await memberConversation(env, conversationId, user.id);
    if (!conversation) return fail('会话不存在', 404);
    if (action === 'ws' && request.method === 'GET') {
      const stub = env.CHAT_ROOMS.get(env.CHAT_ROOMS.idFromName(conversationId));
      const headers = new Headers(request.headers); headers.set('x-chat-user-id', user.id);
      return stub.fetch(new Request('https://chat-room.internal/connect', { method: 'GET', headers }));
    }
    if (action === 'hide' && request.method === 'POST') {
      await env.DB.prepare('INSERT OR REPLACE INTO conversation_hides(conversation_id,user_id,hidden_at) VALUES(?,?,?)').bind(conversationId,user.id,now()).run();
      return json({ ok: true });
    }
    if (action === 'read' && request.method === 'POST') {
      await env.DB.prepare(`INSERT INTO message_user_state(message_id,user_id,read_at) SELECT id,?,? FROM messages WHERE conversation_id=? AND sender_id!=? AND deleted_at IS NULL AND 1=1 ON CONFLICT(message_id,user_id) DO UPDATE SET read_at=excluded.read_at`).bind(user.id,now(),conversationId,user.id).run();
      await pushEvent(env, conversationId, { type:'read', userId:user.id });
      await pushUserEvent(env,otherId(conversation,user.id),{type:'read',conversationId});
      return json({ ok: true });
    }
    if (action === 'messages' && request.method === 'GET') {
      const rows = await env.DB.prepare(`SELECT m.id,m.sender_id AS senderId,m.body AS body,m.created_at AS createdAt,m.deleted_at AS deletedAt,
        CASE WHEN m.image_key IS NOT NULL AND m.deleted_at IS NULL THEN '/api/messages/' || m.id || '/image' ELSE NULL END AS imageUrl,
        CASE WHEN EXISTS(SELECT 1 FROM message_user_state sr WHERE sr.message_id=m.id AND sr.user_id=? AND sr.read_at IS NOT NULL) THEN 1 ELSE 0 END AS isRead,
        COALESCE((SELECT deleted_for_self FROM message_user_state sd WHERE sd.message_id=m.id AND sd.user_id=?),0) AS deletedForSelf
        FROM messages m WHERE m.conversation_id=? AND COALESCE((SELECT deleted_for_self FROM message_user_state sx WHERE sx.message_id=m.id AND sx.user_id=?),0)=0 ORDER BY m.created_at ASC LIMIT 500`).bind(otherId(conversation,user.id),user.id,conversationId,user.id).all();
      return json({ messages: rows.results || [] });
    }
    if (action === 'images' && request.method === 'POST') {
      if (!env.IMAGES) return fail('图片存储尚未配置',503);
      let form;
      try { form = await request.formData(); } catch { return fail('图片数据无效'); }
      const file = form.get('image');
      if (!(file instanceof File) || !file.size || file.size > 8 * 1024 * 1024) return fail('图片大小须为 1 字节至 8 MB');
      const mimeExt = {'image/jpeg':'jpg','image/png':'png','image/webp':'webp'}, extension = mimeExt[file.type];
      if (!extension) return fail('仅支持 JPG、PNG 或 WebP 图片');
      const bytes = new Uint8Array(await file.slice(0,12).arrayBuffer());
      const valid = extension === 'jpg' ? bytes[0]===0xff && bytes[1]===0xd8 && bytes[2]===0xff : extension === 'png' ? [137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v) : String.fromCharCode(...bytes.slice(0,4))==='RIFF' && String.fromCharCode(...bytes.slice(8,12))==='WEBP';
      if (!valid) return fail('图片格式与文件内容不匹配');
      const id = uid('m_'), createdAt = now(), imageKey = `${conversationId}/${id}.${extension}`, recipientId = otherId(conversation,user.id);
      await env.IMAGES.put(imageKey,file.stream(),{httpMetadata:{contentType:file.type,cacheControl:'private, max-age=300'}});
      try {
        await env.DB.prepare('DELETE FROM conversation_hides WHERE conversation_id=? AND user_id=?').bind(conversationId,recipientId).run();
        await env.DB.prepare('INSERT INTO messages(id,conversation_id,sender_id,body,created_at,image_key) VALUES(?,?,?,?,?,?)').bind(id,conversationId,user.id,'',createdAt,imageKey).run();
      } catch (error) { await env.IMAGES.delete(imageKey); throw error; }
      const message = {id,conversationId,senderId:user.id,text:'',createdAt,imageUrl:`/api/messages/${id}/image`};
      await pushEvent(env,conversationId,{type:'message',message});
      await pushUserEvent(env,recipientId,{type:'message',conversationId});
      return json({message});
    }
    if (action === 'messages' && request.method === 'POST') {
      const body = await readJson(request), text = String(body?.text || '').trim();
      if (!text || text.length > 2000) return fail('消息须为 1–2000 个字符');
      const recipientId = otherId(conversation,user.id);
      await env.DB.prepare('DELETE FROM conversation_hides WHERE conversation_id=? AND user_id=?').bind(conversationId,recipientId).run();
      const id = uid('m_'), createdAt = now();
      await env.DB.prepare('INSERT INTO messages(id,conversation_id,sender_id,body,created_at) VALUES(?,?,?,?,?)').bind(id,conversationId,user.id,text,createdAt).run();
      const message = { id, conversationId, senderId:user.id, text, createdAt };
      await pushEvent(env, conversationId, { type:'message', message });
      await pushUserEvent(env,recipientId,{type:'message',conversationId});
      return json({ message });
    }
  }
  const deleteMatch = path.match(/^\/api\/messages\/([^/]+)\/delete$/);
  if (deleteMatch && request.method === 'POST') {
    const messageId = decodeURIComponent(deleteMatch[1]), body = await readJson(request);
    const message = await env.DB.prepare('SELECT id,conversation_id AS conversationId,sender_id AS senderId,image_key AS imageKey FROM messages WHERE id=?').bind(messageId).first();
    if (!message || !(await memberConversation(env,message.conversationId,user.id))) return fail('消息不存在',404);
    if (body?.scope === 'everyone') {
      if (message.senderId !== user.id) return fail('只能删除自己发送的消息',403);
      await env.DB.prepare('UPDATE messages SET deleted_at=? WHERE id=?').bind(now(),messageId).run();
      if (message.imageKey && env.IMAGES) await env.IMAGES.delete(message.imageKey);
    } else {
      await env.DB.prepare('INSERT INTO message_user_state(message_id,user_id,deleted_for_self) VALUES(?,?,1) ON CONFLICT(message_id,user_id) DO UPDATE SET deleted_for_self=1').bind(messageId,user.id).run();
    }
    await pushEvent(env,message.conversationId,{type:'delete',messageId,scope:body?.scope === 'everyone' ? 'everyone' : 'self',userId:user.id});
    if (body?.scope === 'everyone') await pushUserEvent(env,otherId(await memberConversation(env,message.conversationId,user.id),user.id),{type:'delete',conversationId:message.conversationId,messageId});
    return json({ok:true});
  }
  return fail('未找到接口',404);
}

export class ChatRoom {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/broadcast') {
      if (request.headers.get('x-internal-secret') !== secret(this.env)) return fail('forbidden',403);
      const event = await request.json();
      for (const ws of this.ctx.getWebSockets()) {
        const attachment = ws.deserializeAttachment();
        if (event.targeted || attachment?.userId !== event.userId || event.type !== 'read') {
          try { ws.send(JSON.stringify(event)); } catch { /* stale socket */ }
        }
      }
      return json({ok:true});
    }
    if (url.pathname !== '/connect' || request.headers.get('Upgrade') !== 'websocket') return fail('websocket upgrade required',426);
    const userId = request.headers.get('x-chat-user-id');
    if (!userId) return fail('unauthorized',401);
    const pair = new WebSocketPair(), client = pair[0], server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({userId});
    return new Response(null,{status:101,webSocket:client});
  }
  webSocketMessage(ws, message) {
    try { const value = JSON.parse(message); if (value.type === 'ping') ws.send(JSON.stringify({type:'pong'})); } catch { /* ignore invalid client events */ }
  }
  webSocketClose(ws, code, reason) { try { ws.close(code,reason); } catch { /* already closed */ } }
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/')) return await api(request,env);
      return env.ASSETS.fetch(request);
    } catch (error) {
      return json({error: env.APP_ENV === 'development' ? (error.stack || error.message) : '服务暂时不可用'},500);
    }
  }
};
