(() => {
  const root = document.querySelector('#app');
  const authDialog = document.querySelector('#auth-dialog');
  const colors = ['blue', 'green', 'gold', 'pink'];
  let authMode = 'signup', authEmail = '', avatarDraft = null, currentUser = null, conversations = [], activeConversation = null, messages = [], socket = null, notificationSocket = null, toastTimer;

  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const timeLabel = iso => new Date(iso).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
  const displayName = conversation => conversation?.peerNote || conversation?.peerName || '新用户';
  function avatarMarkup(name, image, variant = '') {
    return `<div class="avatar ${variant}">${image?`<img src="${escapeHtml(image)}" alt="" />`:escapeHtml((name||'微').slice(0,1))}</div>`;
  }
  async function api(path, options = {}) {
    const headers={...(options.headers||{})};
    if(!(options.body instanceof FormData)) headers['content-type'] ||= 'application/json';
    const response = await fetch(path,{credentials:'same-origin',...options,headers});
    const data = await response.json().catch(()=>({}));
    if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
    return data;
  }
  function toast(message) {
    const el = document.querySelector('#toast'); el.textContent = message; el.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(()=>el.classList.remove('show'),2600);
  }
  function showAuth(mode = 'signup') {
    authMode = mode;
    const codeMode = ['signup','login-code','reset'].includes(mode);
    document.querySelector('#auth-title').textContent = ({signup:'欢迎来到微聊',login:'欢迎回来', 'login-code':'邮箱验证码登录',reset:'重设密码'})[mode];
    document.querySelector('#auth-subtitle').textContent = ({signup:'简单 易用 安全 · Simple, easy and secure',login:'微聊 · WeTalk', 'login-code':'通过已验证邮箱登录。',reset:'验证邮箱后设置新密码。'})[mode];
    document.querySelector('#auth-name-row').hidden = mode !== 'signup';
    document.querySelector('#auth-code-row').hidden = !codeMode;
    document.querySelector('#auth-password-row').hidden = mode === 'login-code';
    document.querySelector('#auth-confirm-row').hidden = !['signup','reset'].includes(mode);
    document.querySelector('#send-code').hidden = !codeMode;
    document.querySelector('#demo-note').hidden = true;
    document.querySelector('#forgot-password').hidden = mode !== 'login';
    document.querySelector('#code-login').hidden = mode !== 'login';
    document.querySelector('#auth-submit').textContent = ({signup:'注册并进入',login:'登录','login-code':'登录',reset:'重设密码'})[mode];
    document.querySelector('#switch-auth').textContent = mode === 'signup' ? '已有账号？登录' : mode === 'login' ? '还没有账号？注册' : mode === 'login-code' ? '使用密码登录' : '返回登录';
    document.querySelector('#auth-error').textContent = '';
    document.querySelector('#auth-form').reset();
    document.querySelector('#send-code').textContent = '获取验证码';
    document.querySelector('[name="code"]').required = codeMode;
    document.querySelector('[name="password"]').required = mode !== 'login-code';
    document.querySelector('[name="password"]').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
    document.querySelector('[name="confirmPassword"]').required = ['signup','reset'].includes(mode);
    authEmail = '';
    if (!authDialog.open) authDialog.showModal();
  }
  async function boot() {
    try { currentUser = (await api('/api/me')).user; await refreshConversations(); }
    catch { currentUser = null; }
    render();
    if (currentUser) connectNotificationSocket();
    if (!currentUser) showAuth('signup');
    else if (!activeConversation && conversations.length) await selectConversation(conversations[0].id);
  }
  async function refreshConversations() { conversations = (await api('/api/conversations')).conversations; }
  function active() { return conversations.find(c => c.id === activeConversation); }
  function closeSocket() { if (socket) { socket.onclose = null; socket.close(); socket = null; } }
  function closeNotificationSocket() { if (notificationSocket) { notificationSocket.onclose = null; notificationSocket.close(); notificationSocket = null; } }
  function connectNotificationSocket() {
    closeNotificationSocket();
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    notificationSocket = new WebSocket(`${scheme}//${location.host}/api/notifications/ws`);
    notificationSocket.onmessage = async event => {
      try {
        const update = JSON.parse(event.data);
        await refreshConversations();
        const selected = update.conversationId === activeConversation;
        if (selected) {
          if (update.type === 'message') await api(`/api/conversations/${encodeURIComponent(activeConversation)}/read`,{method:'POST',body:'{}'});
          messages = (await api(`/api/conversations/${encodeURIComponent(activeConversation)}/messages`)).messages;
          if (update.type === 'message') await refreshConversations();
        }
        render();
        if (update.type === 'message' && !selected) {
          const conversation = conversations.find(c => c.id === update.conversationId);
          toast(`收到 ${displayName(conversation)} 的新消息`);
        } else if (update.type === 'conversation.updated' && !selected) {
          const conversation = conversations.find(c => c.id === update.conversationId);
          toast(`收到来自 ${displayName(conversation)} 的聊天请求`);
        } else if (update.type === 'profile.updated') {
          toast('联系人资料已更新');
        }
      } catch { /* ignore malformed events or stale conversations */ }
    };
    notificationSocket.onclose = () => { if (currentUser) setTimeout(()=>{ if(currentUser) connectNotificationSocket(); },1800); };
  }
  function connectSocket(conversationId) {
    closeSocket();
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${scheme}//${location.host}/api/conversations/${encodeURIComponent(conversationId)}/ws`);
    socket.onmessage = async event => {
      try {
        const data = JSON.parse(event.data);
        if (['message','read','delete'].includes(data.type) && activeConversation === conversationId) await refreshActive();
        await refreshConversations(); renderSidebar();
      } catch { /* ignore malformed events */ }
    };
    socket.onclose = () => { if (activeConversation === conversationId && currentUser) setTimeout(()=>{ if(activeConversation===conversationId) connectSocket(conversationId); },1800); };
  }
  async function refreshActive(markRead = false) {
    if (!activeConversation) return;
    if (markRead) await api(`/api/conversations/${encodeURIComponent(activeConversation)}/read`,{method:'POST',body:'{}'});
    messages = (await api(`/api/conversations/${encodeURIComponent(activeConversation)}/messages`)).messages;
    await refreshConversations(); render();
  }
  async function selectConversation(id) {
    activeConversation = id; messages = []; render(); connectSocket(id);
    try { await refreshActive(true); } catch (error) { toast(error.message); }
  }
  function render() {
    if (!currentUser) {
      closeSocket(); closeNotificationSocket();
      root.innerHTML = `<section class="start-panel"><div class="empty-state"><div class="brand-mark large" style="margin:0 auto">微</div><p class="eyebrow">微聊 · WeTalk</p><div class="empty-title">简单 易用 安全</div><div class="empty-copy">Simple, easy and secure<br/>使用邮箱创建账号，开始一对一聊天。</div><button class="primary-button" style="margin-top:20px" id="start-auth">注册 / 登录</button></div></section>`;
      document.querySelector('#start-auth').onclick = ()=>showAuth('signup'); return;
    }
    root.innerHTML = `<section class="chat-window"><aside class="sidebar"><div class="side-top"><div class="brand-row"><div class="brand-mark">微</div><div><div class="brand-title">微聊</div><div class="brand-sub">WeTalk · 简单 易用 安全</div></div></div><div class="side-actions"><div class="searchbox"><span>⌕</span><input id="search" placeholder="搜索会话" /></div><button id="new-chat" class="icon-button" title="通过用户 ID 开始聊天">＋</button></div></div>
      <div class="section-label"><span>最近消息</span><span>${conversations.length} 个会话</span></div><div class="conversation-list" id="conversation-list">${sidebarItems()}</div>
      <div class="profile">${avatarMarkup(currentUser.name,currentUser.avatarData)}<div class="profile-info"><div class="profile-name">${escapeHtml(currentUser.name)}</div><div class="profile-id">ID · ${escapeHtml(currentUser.publicId)}</div></div><button class="logout" id="profile-settings">资料</button><button class="logout" id="logout">退出</button></div></aside>
      <section class="main-panel">${active() ? renderChat(active()) : `<div class="start-panel"><div class="empty-state"><div class="empty-illustration">✉</div><div class="empty-title">你的对话空间</div><div class="empty-copy">选择一个会话继续聊天，<br/>或通过对方的用户 ID 开始新对话。</div><button id="empty-new-chat" class="primary-button" style="margin-top:18px">开始新聊天</button></div></div>`}</section></section>`;
    bindEvents();
  }
  function sidebarItems() {
    if (!conversations.length) return '<div class="empty-copy" style="padding:18px">还没有会话，点击 ＋ 输入对方 ID。</div>';
    return conversations.map((c,i)=>`<button class="conversation ${activeConversation===c.id?'active':''}" data-conversation="${escapeHtml(c.id)}">${avatarMarkup(displayName(c),c.peerAvatar,colors[i%colors.length])}<div class="conversation-copy"><div class="conversation-top"><span class="conversation-name">${escapeHtml(displayName(c))}</span><span class="conversation-time">${c.lastAt?timeLabel(c.lastAt):''}</span></div><div class="conversation-bottom"><span class="conversation-preview">${escapeHtml(c.lastBody || '开始一段新对话')}</span>${c.unread?`<span class="unread">${c.unread}</span>`:''}</div></div></button>`).join('');
  }
  function renderSidebar() {
    const list = document.querySelector('#conversation-list'); if (list) list.innerHTML = sidebarItems();
    document.querySelectorAll('[data-conversation]').forEach(b=>b.onclick=()=>selectConversation(b.dataset.conversation));
  }
  function renderChat(c) {
    const peer = displayName(c);
    return `<header class="chat-header">${avatarMarkup(peer,c.peerAvatar,'green')}<div class="header-copy"><div class="header-name">${escapeHtml(peer)}</div><div class="header-status">● ID · ${escapeHtml(c.peerPublicId)}</div></div><div class="header-actions"><button class="small-action" id="edit-note">备注</button><button class="small-action" id="copy-id" data-id="${escapeHtml(c.peerPublicId)}">复制 ID</button><button class="small-action" id="clear-chat">清除</button></div></header><div class="messages" id="messages"><div class="day-divider">聊天记录</div>${messages.length?messages.map(messageMarkup).join(''):`<div class="empty-state"><div class="empty-illustration">✦</div><div class="empty-title">和 ${escapeHtml(peer)} 打个招呼</div><div class="empty-copy">消息会实时送达，离线后也能查看。</div></div>`}</div><div class="composer-wrap"><form class="composer" id="composer"><button class="attach-button" type="button" id="attach-image" aria-label="发送图片" title="发送图片">▧</button><input id="image-input" type="file" accept="image/jpeg,image/png,image/webp" hidden /><textarea id="message-input" rows="1" maxlength="2000" placeholder="输入消息…"></textarea><button class="send-button" aria-label="发送">➤</button></form><div class="composer-hint">Enter 发送 · Shift + Enter 换行 · 图片最大 8 MB</div></div>`;
  }
  function messageMarkup(m) {
    const mine = m.senderId === currentUser.id;
    const removed = Boolean(m.deletedAt);
    const peer = active();
    const content=removed?'此消息已被删除':m.imageUrl?`<a class="image-link" href="${escapeHtml(m.imageUrl)}" target="_blank" rel="noopener"><img class="message-image" src="${escapeHtml(m.imageUrl)}" alt="聊天图片" loading="lazy" /></a>`:escapeHtml(m.body);
    return `<div class="message-row ${mine?'mine':''}">${mine?'':`<div class="message-avatar">${peer?.peerAvatar?`<img src="${escapeHtml(peer.peerAvatar)}" alt="" />`:escapeHtml(displayName(peer).slice(0,1))}</div>`}<div class="bubble-wrap"><div class="bubble ${removed?'deleted-bubble':''} ${m.imageUrl&&!removed?'image-bubble':''}">${content}</div><div class="message-meta"><span>${timeLabel(m.createdAt)}</span>${mine&&!removed?`<span class="${m.isRead?'read-mark':''}">${m.isRead?'✓✓ 已读':'✓ 已发送'}</span><button class="text-button delete-message" data-message="${escapeHtml(m.id)}">删除</button>`:''}</div></div></div>`;
  }
  function bindEvents() {
    document.querySelectorAll('[data-conversation]').forEach(b=>b.onclick=()=>selectConversation(b.dataset.conversation));
    document.querySelector('#new-chat')?.addEventListener('click',newChatDialog);
    document.querySelector('#empty-new-chat')?.addEventListener('click',newChatDialog);
    document.querySelector('#logout')?.addEventListener('click',logout);
    document.querySelector('#profile-settings')?.addEventListener('click',openProfile);
    document.querySelector('#edit-note')?.addEventListener('click',editContactNote);
    document.querySelector('#copy-id')?.addEventListener('click',async e=>{try{await navigator.clipboard.writeText(e.currentTarget.dataset.id);toast('用户 ID 已复制')}catch{toast(e.currentTarget.dataset.id)}});
    document.querySelector('#composer')?.addEventListener('submit',sendMessage);
    document.querySelector('#attach-image')?.addEventListener('click',()=>document.querySelector('#image-input').click());
    document.querySelector('#image-input')?.addEventListener('change',sendImage);
    document.querySelector('#message-input')?.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();document.querySelector('#composer').requestSubmit()}});
    document.querySelectorAll('.delete-message').forEach(b=>b.onclick=()=>deleteMessage(b.dataset.message));
    document.querySelector('#clear-chat')?.addEventListener('click',hideConversation);
    document.querySelector('#search')?.addEventListener('input',e=>document.querySelectorAll('.conversation').forEach(item=>item.hidden=!item.textContent.toLowerCase().includes(e.target.value.toLowerCase())));
    const pane=document.querySelector('#messages'); if(pane)pane.scrollTop=pane.scrollHeight;
  }
  async function sendMessage(event) {
    event.preventDefault(); const input=document.querySelector('#message-input'), text=input.value.trim(); if(!text||!activeConversation)return;
    try { await api(`/api/conversations/${encodeURIComponent(activeConversation)}/messages`,{method:'POST',body:JSON.stringify({text})}); await refreshActive(); document.querySelector('#message-input')?.focus(); }
    catch(error){toast(error.message)}
  }
  async function sendImage(event) {
    const input=event.currentTarget,file=input.files?.[0];if(!file||!activeConversation)return;
    try{
      if(!['image/jpeg','image/png','image/webp'].includes(file.type))throw new Error('请选择 JPG、PNG 或 WebP 图片');
      if(file.size>8*1024*1024)throw new Error('图片不能超过 8 MB');
      const form=new FormData();form.append('image',file,file.name);
      await api(`/api/conversations/${encodeURIComponent(activeConversation)}/images`,{method:'POST',body:form});
      await refreshActive();toast('图片已发送');
    }catch(error){toast(error.message)}finally{input.value=''}
  }
  async function deleteMessage(messageId) {
    const both=confirm('确定为双方删除这条消息？\n选择“取消”则只从自己的记录中删除。');
    try { await api(`/api/messages/${encodeURIComponent(messageId)}/delete`,{method:'POST',body:JSON.stringify({scope:both?'everyone':'self'})}); await refreshActive(); toast(both?'已为双方删除':'已从你的记录中删除'); }
    catch(error){toast(error.message)}
  }
  async function hideConversation() {
    if(!confirm('从你的会话列表中隐藏？对方记录不受影响。'))return;
    try { await api(`/api/conversations/${encodeURIComponent(activeConversation)}/hide`,{method:'POST',body:'{}'}); activeConversation=null; messages=[]; closeSocket(); await refreshConversations(); render(); }
    catch(error){toast(error.message)}
  }
  function openProfile() {
    const dialog=document.querySelector('#profile-dialog'),form=document.querySelector('#profile-form');
    form.elements.profileName.value=currentUser.name;
    form.elements.publicId.value=currentUser.publicId;
    avatarDraft=currentUser.avatarData||null;
    setAvatarPreview(avatarDraft);
    document.querySelector('#current-password-row').hidden=!currentUser.hasPassword;
    document.querySelector('#password-help').textContent=currentUser.hasPassword?'至少 8 位。修改密码时需要填写当前密码。':'此账号尚未设置密码。设置密码后，也可用密码登录。';
    document.querySelector('#profile-error').textContent='';
    document.querySelector('#password-error').textContent='';
    document.querySelector('#password-form').reset();
    dialog.showModal();
  }
  function setAvatarPreview(image) {
    const preview=document.querySelector('#avatar-preview');
    preview.innerHTML=image?`<img src="${escapeHtml(image)}" alt="头像预览" />`:escapeHtml(currentUser?.name?.slice(0,1)||'微');
  }
  async function makeAvatarData(file) {
    if(!file || !['image/png','image/jpeg','image/webp'].includes(file.type)) throw new Error('请选择 PNG、JPG 或 WebP 图片');
    if(file.size>8*1024*1024) throw new Error('原图不能超过 8 MB');
    const bitmap=await createImageBitmap(file),canvas=document.createElement('canvas'),size=256;
    canvas.width=size;canvas.height=size;
    const scale=Math.max(size/bitmap.width,size/bitmap.height),width=bitmap.width*scale,height=bitmap.height*scale;
    canvas.getContext('2d').drawImage(bitmap,(size-width)/2,(size-height)/2,width,height);bitmap.close();
    let image=canvas.toDataURL('image/jpeg',0.82);
    if(image.length>245000) image=canvas.toDataURL('image/jpeg',0.62);
    if(image.length>250000) throw new Error('图片压缩后仍过大，请选择更简单的图片');
    return image;
  }
  async function editContactNote() {
    const conversation=active();if(!conversation)return;
    const note=prompt('设置这个联系人的备注（最多 40 个字；留空可清除）：',conversation.peerNote||'');
    if(note===null)return;
    try{await api(`/api/contacts/${encodeURIComponent(conversation.peerId)}/note`,{method:'PATCH',body:JSON.stringify({note})});await refreshConversations();render();toast('备注已保存')}
    catch(error){toast(error.message)}
  }
  async function logout() {
    try{await api('/api/auth/logout',{method:'POST',body:'{}'})}catch{}
    currentUser=null; conversations=[]; messages=[]; activeConversation=null; closeSocket(); closeNotificationSocket(); render(); showAuth('signup');
  }
  function newChatDialog() {
    const dialog=document.createElement('dialog'); dialog.className='new-chat-dialog';
    dialog.innerHTML=`<form method="dialog" id="new-chat-form"><h2>通过 ID 开始聊天</h2><p>输入对方的微聊用户 ID。你的 ID 是 <strong>${escapeHtml(currentUser.publicId)}</strong>。</p><input name="userId" placeholder="输入对方用户 ID" autocomplete="off" required /><div class="modal-actions"><button class="secondary-button" value="cancel">取消</button><button class="confirm-button" value="start">打开聊天</button></div><div class="auth-error"></div></form>`;
    document.body.append(dialog);dialog.showModal();dialog.addEventListener('close',async()=>{if(dialog.returnValue!=='start'){dialog.remove();return}try{const result=await api('/api/conversations',{method:'POST',body:JSON.stringify({publicId:dialog.querySelector('[name="userId"]').value.trim()})});dialog.remove();await refreshConversations();await selectConversation(result.conversationId)}catch(error){dialog.remove();toast(error.message)}},{once:true});
  }

  document.querySelector('[data-close]').onclick=()=>authDialog.close();
  document.querySelector('#switch-auth').onclick=()=>showAuth(authMode==='signup'?'login':authMode==='login'?'signup':'login');
  document.querySelector('#forgot-password').onclick=()=>showAuth('reset');
  document.querySelector('#code-login').onclick=()=>showAuth('login-code');
  document.querySelector('#send-code').onclick=async()=>{
    const email=document.querySelector('[name="email"]').value.trim().toLowerCase(),error=document.querySelector('#auth-error');
    if(!email){error.textContent='请先输入有效邮箱。';return}
    error.textContent='正在发送验证码…';
    const intent=authMode==='login-code'?'login':authMode;
    try{const result=await api('/api/auth/request-code',{method:'POST',body:JSON.stringify({email,intent})});authEmail=email;error.textContent=result.devCode?`本地开发验证码：${result.devCode}`:'验证码已发送，请检查邮箱。';if(result.devCode){document.querySelector('#demo-note').hidden=false;document.querySelector('#demo-note').innerHTML=`本地演示验证码：<strong>${escapeHtml(result.devCode)}</strong>`}document.querySelector('#send-code').textContent='重新获取'}catch(e){error.textContent=e.message}
  };
  document.querySelector('#switch-auth').addEventListener('click',()=>{document.querySelector('#auth-error').textContent=''});
  document.querySelector('#auth-form').addEventListener('submit',async e=>{
    e.preventDefault();const form=new FormData(e.currentTarget),email=String(form.get('email')).trim().toLowerCase(),code=String(form.get('code')||'').trim(),name=String(form.get('name')||'').trim(),password=String(form.get('password')||''),confirmPassword=String(form.get('confirmPassword')||''),error=document.querySelector('#auth-error');
    error.textContent='';
    try{
      if(authMode==='login'){
        error.textContent='正在登录…';const result=await api('/api/auth/password-login',{method:'POST',body:JSON.stringify({email,password})});await enterUser(result.user);return;
      }
      if(['signup','reset'].includes(authMode)&&password!==confirmPassword){error.textContent='两次输入的密码不一致。';return}
      if(authMode==='reset'){
        if(!authEmail||authEmail!==email){error.textContent='请先为这个邮箱获取验证码。';return}
        error.textContent='正在重设密码…';await api('/api/auth/reset-password',{method:'POST',body:JSON.stringify({email,code,password})});showAuth('login');document.querySelector('#auth-error').textContent='密码已重设，请登录。';return;
      }
      if(!authEmail||authEmail!==email){error.textContent='请先为这个邮箱获取验证码。';return}
      error.textContent='正在验证…';const result=await api('/api/auth/verify-code',{method:'POST',body:JSON.stringify({email,code,name,password})});await enterUser(result.user);
    }catch(err){error.textContent=err.message}
  });
  async function enterUser(user){currentUser=user;activeConversation=null;messages=[];await refreshConversations();authDialog.close();render();connectNotificationSocket();if(conversations.length)await selectConversation(conversations[0].id)}
  document.querySelector('#profile-close').onclick=()=>document.querySelector('#profile-dialog').close();
  document.querySelector('#avatar-file').addEventListener('change',async e=>{
    const file=e.target.files?.[0];if(!file)return;
    try{avatarDraft=await makeAvatarData(file);setAvatarPreview(avatarDraft)}catch(error){toast(error.message);e.target.value=''}
  });
  document.querySelector('#profile-form').addEventListener('submit',async e=>{
    e.preventDefault();const form=new FormData(e.currentTarget),name=String(form.get('profileName')).trim(),publicId=String(form.get('publicId')).trim(),error=document.querySelector('#profile-error');
    error.textContent='正在保存…';
    try{currentUser=(await api('/api/me',{method:'PATCH',body:JSON.stringify({name,publicId,avatarData:avatarDraft})})).user;await refreshConversations();document.querySelector('#profile-dialog').close();render();toast('个人资料已更新')}
    catch(err){error.textContent=err.message}
  });
  document.querySelector('#password-form').addEventListener('submit',async e=>{
    e.preventDefault();const form=new FormData(e.currentTarget),currentPassword=String(form.get('currentPassword')||''),newPassword=String(form.get('newPassword')||''),confirmNewPassword=String(form.get('confirmNewPassword')||''),error=document.querySelector('#password-error');
    if(newPassword!==confirmNewPassword){error.textContent='两次输入的新密码不一致。';return}
    error.textContent='正在修改…';
    try{await api('/api/me/password',{method:'POST',body:JSON.stringify({currentPassword,newPassword})});currentUser.hasPassword=1;e.currentTarget.reset();document.querySelector('#current-password-row').hidden=false;document.querySelector('#password-help').textContent='至少 8 位。修改密码时需要填写当前密码。';error.textContent='密码已更新。'}
    catch(err){error.textContent=err.message}
  });
  boot();
})();
