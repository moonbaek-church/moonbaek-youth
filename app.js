import { supabase, supabasePublishableKey } from './supabase-client.js?v=storage-50mb-20261208';

const MAX_PHOTO_SIZE_MB = 50;
const MAX_PHOTO_SIZE = MAX_PHOTO_SIZE_MB * 1024 * 1024;
const RESUMABLE_UPLOAD_THRESHOLD = 6 * 1024 * 1024;

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');
const todayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const currentSunday = () => {
  const d = new Date();
  d.setDate(d.getDate() - d.getDay());
  return iso(d);
};
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const nextSunday = (offset = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + ((7 - d.getDay()) % 7) + offset);
  return iso(d);
};
const fmt = (d, opts = { month: 'long', day: 'numeric', weekday: 'short' }) =>
  new Intl.DateTimeFormat('ko-KR', opts).format(new Date(`${d}T12:00:00`));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const emptyDb = () => ({ posts: [], meditations: [], events: [], profiles: [], sermons: [], submissions: [] });

async function uploadMeditationPhoto(path, file, onProgress = () => {}) {
  const standardUpload = () => supabase.storage.from('meditations').upload(path, file, { contentType: file.type, cacheControl: '3600', upsert: false });
  if (file.size <= RESUMABLE_UPLOAD_THRESHOLD) {
    return standardUpload();
  }

  const { data: { session }, error: sessionError } = await supabase.auth.getSession();
  if (sessionError || !session) return { error: sessionError || new Error('로그인이 필요해요.') };

  let resumableResult;
  try {
    const { Upload } = await import('https://esm.sh/tus-js-client@4');
    resumableResult = await new Promise((resolve) => {
      const upload = new Upload(file, {
        endpoint: 'https://elegzmisbutmfbggswax.storage.supabase.co/storage/v1/upload/resumable',
        retryDelays: [0, 3000, 5000, 10000, 20000],
        headers: {
          authorization: `Bearer ${session.access_token}`,
          apikey: supabasePublishableKey,
          'x-upsert': 'false',
        },
        uploadDataDuringCreation: true,
        removeFingerprintOnSuccess: true,
        chunkSize: RESUMABLE_UPLOAD_THRESHOLD,
        metadata: {
          bucketName: 'meditations',
          objectName: path,
          contentType: file.type,
          cacheControl: '3600',
        },
        onProgress: (bytesUploaded, bytesTotal) => onProgress(Math.round((bytesUploaded / bytesTotal) * 100)),
        onError: (error) => resolve({ error }),
        onSuccess: () => resolve({ data: { path }, error: null }),
      });

      upload.findPreviousUploads().then((previousUploads) => {
        if (previousUploads.length) upload.resumeFromPreviousUpload(previousUploads[0]);
        upload.start();
      }).catch((error) => resolve({ error }));
    });
  } catch (error) {
    resumableResult = { error };
  }

  if (!resumableResult?.error) return resumableResult;
  console.warn('Resumable photo upload failed; retrying with a standard upload.', resumableResult.error);
  return standardUpload();
}

let user = null;
let db = emptyDb();
let page = 'dashboard';
const initialSpace = new URLSearchParams(window.location.search).get('space');
if (['prayer', 'ideas'].includes(initialSpace)) page = initialSpace;
let monthCursor = new Date();
let toastTimer;
let recoveryMode = false;
let lastLoadedAt = null;

function toast(message) {
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

async function boot() {
  supabase.auth.onAuthStateChange((event, session) => {
    if (event === 'PASSWORD_RECOVERY') {
      recoveryMode = true;
      passwordRecovery();
      return;
    }
    if (event === 'SIGNED_OUT' || !session) {
      user = null;
      db = emptyDb();
      login();
    }
  });
  const { data, error } = await supabase.auth.getSession();
  if (error) {
    login(error.message);
    return;
  }
  if (recoveryMode) return;
  if (data.session?.user) {
    await openSession(data.session.user);
  } else if (['prayer', 'ideas'].includes(page)) {
    await openPublicSpace(page);
  } else {
    login();
  }
}

async function openSession(authUser) {
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('user_id, email, display_name, role, is_active')
    .eq('user_id', authUser.id)
    .maybeSingle();

  if (error || !profile) {
    login(error?.message || '계정 정보를 확인하지 못했어요.');
    return;
  }

  user = {
    id: authUser.id,
    email: profile.email,
    name: profile.display_name || authUser.email || '교사',
    role: profile.role,
    isActive: profile.is_active,
  };

  if (!user.isActive) {
    pendingApproval();
    return;
  }

  try {
    await loadData();
    render();
  } catch (loadError) {
    login(loadError.message || '공유 데이터를 불러오지 못했어요.');
  }
}

async function loadData() {
  const [postResult, commentResult, eventResult, sermonResult, submissionResult] = await Promise.all([
    supabase.from('board_posts').select('*').order('created_at', { ascending: false }),
    supabase.from('comments').select('*').order('created_at'),
    supabase.from('calendar_events').select('*').order('event_date'),
    supabase.from('sermon_resources').select('*').order('service_date', { ascending: false }),
    supabase.from('student_submissions').select('*').order('created_at', { ascending: false }),
  ]);
  for (const result of [postResult, commentResult, eventResult, sermonResult, submissionResult]) {
    if (result.error) throw result.error;
  }

  db = emptyDb();
  const commentsByPost = new Map();
  commentResult.data.forEach((comment) => {
    const list = commentsByPost.get(comment.post_id) || [];
    list.push({ id: comment.id, author: comment.author_name, content: comment.content });
    commentsByPost.set(comment.post_id, list);
  });

  const posts = await Promise.all(postResult.data.map(async (post) => {
    let image = '';
    if (post.image_path) {
      const { data: signed } = await supabase.storage
        .from('meditations')
        .createSignedUrl(post.image_path, 3600);
      image = signed?.signedUrl || '';
    }
    return {
      id: post.id,
      authorId: post.author_id,
      author: post.author_name,
      date: post.post_date,
      category: post.category,
      content: post.content,
      image,
      imagePath: post.image_path,
      comments: commentsByPost.get(post.id) || [],
    };
  }));
  db.posts = posts;
  db.meditations = posts.filter((post) => post.image);
  db.events = eventResult.data.map((event) => ({
    id: event.id,
    date: event.event_date,
    title: event.title,
    description: event.description,
    location: event.location,
  }));
  db.sermons = sermonResult.data;
  db.submissions = submissionResult.data;

  if (user.role === 'admin') {
    const { data: profiles, error: profileError } = await supabase
      .from('profiles')
      .select('user_id, email, display_name, role, is_active')
      .order('created_at');
    if (profileError) throw profileError;
    db.profiles = profiles;
  }
  lastLoadedAt = new Date();
}

async function loadPublicData() {
  const [sermonResult, submissionResult] = await Promise.all([
    supabase.from('sermon_resources').select('*').order('service_date', { ascending: false }),
    supabase.from('student_submissions').select('*').eq('status', 'approved').order('created_at', { ascending: false }),
  ]);
  if (sermonResult.error) throw sermonResult.error;
  if (submissionResult.error) throw submissionResult.error;
  db.sermons = sermonResult.data;
  db.submissions = submissionResult.data;
}

async function openPublicSpace(destination) {
  page = destination;
  window.history.replaceState(null, '', `${window.location.pathname}?space=${destination}`);
  try {
    await loadPublicData();
    render();
  } catch (error) {
    login('참여 공간을 불러오지 못했어요. 잠시 후 다시 시도해 주세요.');
  }
}

function login(errorMessage = '') {
  app.innerHTML = `<div class="login"><div class="login-card">
    <div class="brand"><div class="brand-mark">✳</div><div><strong>문백교회 청소년부</strong><small>함께 자라고, 함께 기록해요</small></div></div>
    <h1>함께 기록해요</h1>
    <p>학생과 교사가 함께 사용하는 공간입니다. 가입한 계정으로 로그인해 주세요.</p>
    ${errorMessage ? `<div class="login-hint" role="alert">${esc(errorMessage)}</div>` : ''}
    <form id="loginForm">
      <div class="field"><label for="email">이메일</label><input id="email" type="email" autocomplete="username" required placeholder="이메일 주소"></div>
      <div class="field"><label for="password">비밀번호</label><input id="password" type="password" autocomplete="current-password" required placeholder="비밀번호"></div>
      <button class="btn primary" type="submit" style="width:100%;margin-top:14px">로그인</button>
    </form>
    <button class="text-btn" id="forgotPassword" style="margin-top:14px">비밀번호를 잊으셨나요?</button><br>
    <button class="text-btn" id="showSignup" style="margin-top:16px">처음 오셨나요? 회원가입</button>
    <div class="login-student"><b>학생 참여 공간</b><p>짧은 기도 제목과 예배 아이디어를 이름 없이 남길 수 있어요.</p><div><button class="btn" id="openPrayerSpace">한 줄 기도 · 말씀</button><button class="btn" id="openIdeaSpace">찬양 · 간식 · 활동 의견</button></div></div>
    <div class="login-hint">가입하면 바로 이용할 수 있어요. 공용 기기에서는 사용 후 로그아웃해 주세요.</div>
  </div></div>`;

  document.getElementById('loginForm').onsubmit = async (event) => {
    event.preventDefault();
    const email = document.getElementById('email').value.trim();
    const password = document.getElementById('password').value;
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) {
      toast('이메일 또는 비밀번호를 확인해 주세요.');
      return;
    }
    await openSession(data.user);
  };
  document.getElementById('forgotPassword').onclick = () => requestPasswordReset();
  document.getElementById('showSignup').onclick = () => signup();
  document.getElementById('openPrayerSpace').onclick = () => openPublicSpace('prayer');
  document.getElementById('openIdeaSpace').onclick = () => openPublicSpace('ideas');
}

function requestPasswordReset(errorMessage = '') {
  app.innerHTML = `<div class="login"><div class="login-card">
    <div class="brand"><div class="brand-mark">✳</div><div><strong>문백교회 청소년부</strong><small>비밀번호 재설정</small></div></div>
    <h1>새 비밀번호 받기</h1>
    <p>가입한 이메일로 재설정 링크를 보내 드립니다.</p>
    ${errorMessage ? `<div class="login-hint" role="alert">${esc(errorMessage)}</div>` : ''}
    <form id="resetRequestForm">
      <div class="field"><label for="resetEmail">이메일</label><input id="resetEmail" type="email" autocomplete="email" required value="${esc(user?.email || '')}"></div>
      <button class="btn primary" type="submit" style="width:100%;margin-top:14px">재설정 링크 보내기</button>
    </form>
    <button class="text-btn" id="backToLogin" style="margin-top:16px">로그인으로 돌아가기</button>
  </div></div>`;
  document.getElementById('backToLogin').onclick = () => login();
  document.getElementById('resetRequestForm').onsubmit = async (event) => {
    event.preventDefault();
    const email = document.getElementById('resetEmail').value.trim();
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.href,
    });
    if (error) {
      requestPasswordReset(error.message);
      return;
    }
    app.innerHTML = `<div class="login"><div class="login-card"><h1>메일을 확인해 주세요</h1><p>계정이 있으면 비밀번호 재설정 링크를 보냈습니다. 메일의 링크를 눌러 새 비밀번호를 정하세요.</p><button class="btn" id="backToLogin">로그인으로</button></div></div>`;
    document.getElementById('backToLogin').onclick = () => login();
  };
}

function passwordRecovery(errorMessage = '') {
  app.innerHTML = `<div class="login"><div class="login-card">
    <div class="brand"><div class="brand-mark">✳</div><div><strong>문백교회 청소년부</strong><small>비밀번호 재설정</small></div></div>
    <h1>새 비밀번호 설정</h1>
    <p>8자 이상으로 새 비밀번호를 입력해 주세요.</p>
    ${errorMessage ? `<div class="login-hint" role="alert">${esc(errorMessage)}</div>` : ''}
    <form id="newPasswordForm">
      <div class="field"><label for="newPassword">새 비밀번호</label><input id="newPassword" type="password" autocomplete="new-password" minlength="8" required></div>
      <button class="btn primary" type="submit" style="width:100%;margin-top:14px">비밀번호 변경</button>
    </form>
  </div></div>`;
  document.getElementById('newPasswordForm').onsubmit = async (event) => {
    event.preventDefault();
    const password = document.getElementById('newPassword').value;
    const { data, error } = await supabase.auth.updateUser({ password });
    if (error) {
      passwordRecovery(error.message);
      return;
    }
    recoveryMode = false;
    await openSession(data.user);
  };
}

function signup(errorMessage = '') {
  app.innerHTML = `<div class="login"><div class="login-card">
    <div class="brand"><div class="brand-mark">✳</div><div><strong>문백교회 청소년부</strong><small>회원가입</small></div></div>
    <h1>회원가입</h1>
    <p>학생과 교사 모두 가입할 수 있으며, 가입 후 바로 이용할 수 있어요.</p>
    ${errorMessage ? `<div class="login-hint" role="alert">${esc(errorMessage)}</div>` : ''}
    <form id="signupForm">
      <div class="field"><label for="displayName">이름</label><input id="displayName" required maxlength="80" autocomplete="name"></div>
      <div class="field"><label for="email">이메일</label><input id="email" type="email" autocomplete="email" required></div>
      <div class="field"><label for="password">비밀번호 (8자 이상)</label><input id="password" type="password" autocomplete="new-password" minlength="8" required></div>
      <button class="btn primary" type="submit" style="width:100%;margin-top:14px">가입하기</button>
    </form>
    <button class="text-btn" id="backToLogin" style="margin-top:16px">로그인으로 돌아가기</button>
  </div></div>`;
  document.getElementById('backToLogin').onclick = () => login();
  document.getElementById('signupForm').onsubmit = async (event) => {
    event.preventDefault();
    const displayName = document.getElementById('displayName').value.trim();
    const email = document.getElementById('email').value.trim();
    const password = document.getElementById('password').value;
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: { name: displayName },
        emailRedirectTo: window.location.href,
      },
    });
    if (error) {
      signup(error.message);
      return;
    }
    if (data.session?.user) {
      await openSession(data.session.user);
    } else {
      app.innerHTML = `<div class="login"><div class="login-card"><h1>가입이 완료됐어요</h1><p>로그인하면 바로 이용할 수 있어요.</p><button class="btn" id="backToLogin">로그인으로</button></div></div>`;
      document.getElementById('backToLogin').onclick = () => login();
    }
  };
}

function pendingApproval() {
  app.innerHTML = `<div class="login"><div class="login-card"><div class="brand-mark">◷</div>
    <h1>계정 사용이 중지되어 있어요</h1>
    <p>${esc(user.email)} 계정은 현재 사이트에 접근할 수 없어요. 관리자에게 문의해 주세요.</p>
    <button class="btn" id="pendingLogout">로그아웃</button>
  </div></div>`;
  document.getElementById('pendingLogout').onclick = () => supabase.auth.signOut();
}

function nav() {
  const items = [
    ['dashboard', '⌂', '대시보드'],
    ['board', '▤', '큐티 나눔'], ['prayer', '♡', '기도·말씀'], ['ideas', '✎', '의견함'], ['photos', '▧', '사진 게시판'], ['calendar', '▦', '캘린더'],
  ];
  if (user?.role === 'admin') items.push(['admin', '⚙', '관리']);
  return items.map(([id, icon, label]) => `<button class="${page === id ? 'active' : ''}" data-page="${id}"><span class="ico">${icon}</span>${label}</button>`).join('');
}

function pageTitle() {
  return ({ dashboard: '대시보드', board: '큐티 나눔', prayer: '기도·말씀', ideas: '의견함', photos: '사진 게시판', calendar: '캘린더', admin: '관리' })[page];
}

function shell(content) {
  app.innerHTML = `<div class="site-shell">
    <div class="announcement"><div class="site-width"><span class="announcement-tag">함께</span><span>문백교회 청소년부 · 함께 자라고, 함께 기록해요</span><span class="announcement-date">예배와 말씀, 청소년부 소식을 한곳에서</span></div></div>
    <div class="utility"><div class="site-width"><span>문백교회 <b>/</b> 청소년부</span><div class="user-chip"><span class="sync-time">${lastLoadedAt ? `최근 갱신 ${new Intl.DateTimeFormat('ko-KR', { hour: '2-digit', minute: '2-digit' }).format(lastLoadedAt)}` : '공유 자료'}</span><button class="text-btn refresh-btn" id="refreshData" aria-label="최신 데이터 새로고침" title="최신 데이터 새로고침">↻ 새로고침</button><div class="avatar">${esc(user.name.slice(0, 1))}</div><span class="name">${esc(user.name)} · ${user.role === 'admin' ? '관리자' : '학생·교사'}</span><button class="text-btn" id="logout">로그아웃</button></div></div></div>
    <header class="site-header"><div class="site-width"><div class="brand"><div class="brand-mark">✳</div><div><strong>문백교회 청소년부</strong><small>함께 자라고, 함께 기록해요</small></div></div><nav class="nav">${nav()}</nav><div class="approval-mark">● 사용 중 계정</div></div></header>
    <main class="main"><section class="content site-width">${content}</section></main>
  </div>`;
  document.querySelectorAll('[data-page]').forEach((button) => {
    button.onclick = () => {
      page = button.dataset.page;
      const query = ['prayer', 'ideas'].includes(page) ? `?space=${page}` : '';
      window.history.replaceState(null, '', `${window.location.pathname}${query}`);
      render();
    };
  });
  document.getElementById('logout').onclick = () => supabase.auth.signOut();
  document.getElementById('refreshData').onclick = async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.classList.add('is-refreshing');
    try {
      await refreshAndRender('최신 공유 데이터를 불러왔어요.');
    } finally {
      button.disabled = false;
      button.classList.remove('is-refreshing');
    }
  };
}

function heading(eyebrow, title, description, actions = '') {
  return `<div class="heading"><div><div class="eyebrow">${eyebrow}</div><h1>${title}</h1><p>${description}</p></div><div class="actions">${actions}</div></div>`;
}

function stat(label, note, value, icon) {
  return `<div class="stat"><div class="stat-top">${label}<span class="stat-icon">${icon}</span></div><div class="stat-num">${value}</div><div class="stat-note">${note}</div></div>`;
}

function dashboard() {
  const upcoming = db.events.filter((event) => event.date >= todayISO()).sort((a,b) => a.date.localeCompare(b.date)).slice(0,2);
  const recent = [...db.posts].sort((a,b) => (b.date+'-'+b.id).localeCompare(a.date+'-'+a.id)).slice(0,3);
  const emoji = (icon) => '<span class="tossface" aria-hidden="true">'+icon+'</span>';
  const links = [
    ['board','🕊️','큐티 나눔','말씀을 함께 나눠요','collage-qt'],
    ['photos','📸','사진 게시판','함께한 순간을 모아요','collage-photos'],
    ['ideas','🎨','의견함','빛나는 아이디어!','collage-ideas'],
    ['calendar','🗓️','예배 일정','모임 날짜를 확인해요','collage-calendar'],
  ];
  const linkCards = links.map(([pageId,icon,title,description,cls]) => '<button class="collage-card collage-link '+cls+'" data-page="'+pageId+'">'+emoji(icon)+'<b>'+title+'</b><small>'+description+'</small><span class="collage-arrow">↗</span></button>').join('');
  const eventCards = upcoming.map((event) => '<div class="upcoming-item"><span class="tossface" aria-hidden="true">🌷</span><div><b>'+esc(event.title)+'</b><small>'+fmt(event.date,{month:'long',day:'numeric',weekday:'short'})+(event.location?' · '+esc(event.location):'')+'</small></div></div>').join('');
  const recentCards = recent.map((post) => { const photoPost = post.category === '사진 나눔'; return '<button class="recent-card" data-page="'+(photoPost?'photos':'board')+'">'+emoji(photoPost?'📸':'💬')+'<span><b>'+esc(post.author)+'의 '+(photoPost?'사진 나눔':'큐티 나눔')+'</b><small>'+esc(post.content.replace(/\s+/g,' ').slice(0,64))+'</small></span></button>'; }).join('');
  return '<div class="dashboard-intro"><span>'+emoji('🌼')+' 문백교회 청소년부</span><h1>하나님의 사랑을 나누는 우리</h1><p>함께 예배하고, 서로를 아끼며 자라요.</p></div>'+
    '<div class="dashboard-collage">'+
      '<div class="collage-card collage-brand">'+emoji('✝️')+'<b>문백교회</b><small>청소년부</small></div>'+ 
      '<div class="collage-card collage-welcome">'+emoji('🧡')+'<div><strong>사랑 안에서 함께 자라요</strong><p>한 사람 한 사람을 소중히 기억해요.</p><button class="collage-button" data-page="prayer">기도와 말씀 나누기 <span>↗</span></button></div><img class="collage-jesus" src="jesus-youth.jpg" alt="예수님과 함께 웃는 어린이들"></div>'+
      '<div class="collage-card collage-light">'+emoji('✨')+'<small>우리의 약속</small><b>세상의 빛으로</b><span>거룩한 다음 세대</span></div>'+
      '<button class="collage-card collage-prayer" data-page="prayer">'+emoji('🙏')+'<b>기도와 말씀</b><small>마음을 나누고<br>말씀을 기억해요</small><span class="collage-pill">한 줄 기도 · 성경 퀴즈</span></button>'+
      '<div class="collage-card collage-center">'+emoji('🕊️')+'<small>사랑 · 믿음 · 소망</small><strong>문백교회 청소년부</strong><p>하나님의 사랑을 배우고,<br>서로에게 따뜻한 친구가 되어가요.</p></div>'+ 
      '<div class="collage-card collage-event"><div class="collage-card-title">'+emoji('🗓️')+'<b>다가오는 소식</b><button data-page="calendar">일정 보기 ↗</button></div>'+(eventCards||'<p class="collage-empty">새로운 모임 소식을 기다리고 있어요.</p>')+'</div>'+ 
      linkCards+
      '<div class="collage-card collage-latest"><div class="collage-card-title">'+emoji('💌')+'<b>함께 나눈 이야기</b><button data-page="board">모두 보기 ↗</button></div><div class="recent-list">'+(recentCards||'<p class="collage-empty">첫 번째 이야기를 기다리고 있어요.</p>')+'</div></div>'+
    '</div>';
}

function boardPage() {
  const posts = [...db.posts].sort((a, b) => `${b.date}-${b.id}`.localeCompare(`${a.date}-${a.id}`));
  const qtPosts = posts.filter((post) => post.category !== '사진 나눔');
  const qtCards = qtPosts.map((post) => `<article class="qt-post"><div class="qt-post-meta"><span class="pill">${esc(post.category)}</span><span>${fmt(post.date, { year: 'numeric', month: 'long', day: 'numeric' })}</span></div><h3>${esc(post.author)}의 말씀 나눔</h3>${post.image ? `<img class="qt-post-image" src="${esc(post.image)}" alt="큐티 나눔에 첨부된 사진">` : ''}<p class="qt-post-content">${esc(post.content)}</p><div class="qt-post-bottom"><span>함께 나눈 댓글 ${post.comments.length}개</span><div><button class="text-btn" data-post-detail="${post.id}">댓글 보기</button><button class="text-btn" data-comment="${post.id}">댓글 달기 ↗</button>${(post.authorId === user.id || user.role === 'admin') ? `<button class="text-btn delete-post-btn" data-delete-post="${post.id}">삭제</button>` : ''}</div></div>${post.comments.length ? `<div class="qt-comments">${post.comments.slice(-2).map((comment) => `<div><b>${esc(comment.author)}</b><span>${esc(comment.content)}</span></div>`).join('')}</div>` : ''}</article>`).join('');
  const qtView = `<div class="qt-intro"><div><span class="feature-kicker">읽고 · 묵상하고 · 나누기</span><h2>말씀을 읽고,<br>마음을 나누어요</h2><p>오늘 마음에 남은 말씀과 삶의 이야기를 함께 나눠요.</p></div><div class="qt-intro-side"><span>함께하는 묵상</span><b>작은 나눔이<br>서로의 믿음을 세워요</b><span class="qt-cross" aria-hidden="true">✳</span></div></div><div class="board-section-head"><div><span class="eyebrow">우리의 큐티</span><h2>우리의 묵상 나눔</h2><p>말씀과 삶을 나누고, 서로를 위해 기도해요.</p></div><button class="btn primary" id="newPost">＋ 큐티 쓰기</button></div><div class="qt-feed">${qtCards || '<div class="empty">첫 번째 큐티 나눔을 기다리고 있어요.</div>'}</div>`;
  return `${heading('큐티 나눔', '큐티 나눔', '오늘 마음에 남은 말씀과 삶의 이야기를 함께 나눠요.')}${qtView}`;
}

function photoBoardPage() {
  const photoPosts = [...db.posts].filter((post) => post.category === '사진 나눔' && post.image).sort((a, b) => `${b.date}-${b.id}`.localeCompare(`${a.date}-${a.id}`));
  const photos = photoPosts.map((post) => `<article class="photo-post"><button type="button" class="photo-post-image" data-post-detail="${post.id}" aria-label="${esc(post.author)}의 사진 게시글 보기"><img src="${esc(post.image)}" alt="${esc(post.author)}이(가) 올린 사진"><span>사진과 나눔 보기 ↗</span></button><div class="photo-post-copy"><div class="qt-post-meta"><span>${fmt(post.date, { month: 'long', day: 'numeric' })}</span><span>${post.comments.length}개 댓글</span></div><h3>${esc(post.author)}의 사진 나눔</h3><p>${esc(post.content)}</p><div class="photo-post-actions"><button class="text-btn" data-comment="${post.id}">댓글 달기 ↗</button>${(post.authorId === user.id || user.role === 'admin') ? `<button class="text-btn delete-post-btn" data-delete-post="${post.id}">삭제</button>` : ''}</div></div></article>`).join('');
  return `${heading('함께한 순간', '사진 게시판', '청소년부의 소중한 순간을 사진과 이야기로 나눠요.', '<button class="btn primary" id="newPhotoPost">＋ 사진 올리기</button>')}<div class="qt-intro photo-intro"><div><span class="feature-kicker">사진 게시판</span><h2>함께한 순간을<br>사진으로 나눠요</h2><p>사진을 눌러 자세한 이야기와 댓글을 확인해 보세요.</p></div><div class="qt-intro-side"><span>우리의 기록</span><b>함께 웃고<br>함께 자라는 시간</b><span class="qt-cross" aria-hidden="true">✳</span></div></div><div class="photo-board-grid">${photos || '<div class="empty">아직 올라온 사진이 없어요.</div>'}</div>`;
}

function guestShell(content) {
  app.innerHTML = `<div class="guest-shell"><header class="guest-header"><div class="brand"><div class="brand-mark">✳</div><div><strong>문백교회 청소년부</strong><small>학생 참여 공간</small></div></div><button class="btn" id="backToLogin">계정 로그인</button></header><nav class="guest-nav"><button data-guest-page="prayer" class="${page === 'prayer' ? 'active' : ''}">한 줄 기도 · 설교 말씀</button><button data-guest-page="ideas" class="${page === 'ideas' ? 'active' : ''}">찬양 · 간식 · 활동 의견</button></nav><main class="guest-content">${content}<p class="guest-privacy">이름 없이 올릴 수 있어요. 주소·전화번호 등 개인정보나 지금 도움이 필요한 급한 이야기는 적지 말고 교사에게 직접 알려 주세요.</p></main></div>`;
  document.getElementById('backToLogin').onclick = () => { page = 'dashboard'; window.history.replaceState(null, '', window.location.pathname); login(); };
  document.querySelectorAll('[data-guest-page]').forEach((button) => button.onclick = () => openPublicSpace(button.dataset.guestPage));
  bindCommunityForms();
}

const submissionTypeNames = { prayer: '한 줄 기도', song: '찬양 신청곡', snack: '간식 의견', activity: '활동 의견' };

function submissionCard(item, adminMode = false) {
  const review = adminMode ? `<div class="submission-review"><span class="pill ${item.status === 'approved' ? 'present' : ''}">${item.status === 'approved' ? '공개 중' : item.status === 'pending' ? '확인 대기' : '숨김'}</span>${item.status !== 'approved' ? `<button class="text-btn" data-review-submission="${item.id}" data-status="approved">공개</button>` : ''}${item.status !== 'hidden' ? `<button class="text-btn" data-review-submission="${item.id}" data-status="hidden">숨김</button>` : ''}<button class="text-btn delete-post-btn" data-delete-submission="${item.id}">삭제</button></div>` : '';
  const date = item.created_at ? fmt(item.created_at.slice(0, 10), { month: 'long', day: 'numeric' }) : '';
  return `<article class="submission-card"><div class="submission-meta"><span>${esc(submissionTypeNames[item.kind] || '참여 글')}</span><time>${date}</time></div><p>${esc(item.content)}</p>${review}</article>`;
}

function prayerPage() {
  const adminMode = user?.role === 'admin';
  const prayers = db.submissions.filter((item) => item.kind === 'prayer' && (item.status === 'approved' || adminMode));
  const sermons = db.sermons || [];
  const manageButton = adminMode ? '<button class="btn primary" id="newSermon">＋ 설교 요약 올리기</button>' : '';
  const sermonCards = sermons.map((sermon) => `<article class="sermon-card"><div class="submission-meta"><span>${esc(sermon.scripture)}</span><time>${fmt(sermon.service_date, { year: 'numeric', month: 'long', day: 'numeric' })}</time></div><h3>${esc(sermon.title || '주일 설교')}</h3><ol class="sermon-points"><li>${esc(sermon.summary_1)}</li><li>${esc(sermon.summary_2)}</li><li>${esc(sermon.summary_3)}</li></ol><section class="sermon-quiz"><span class="eyebrow">성경 퀴즈</span><p>${esc(sermon.quiz_question)}</p><details><summary>정답 확인</summary><p>${esc(sermon.quiz_answer)}</p></details></section>${adminMode ? `<div class="sermon-actions"><button class="text-btn" data-edit-sermon="${sermon.id}">수정</button><button class="text-btn delete-post-btn" data-delete-sermon="${sermon.id}">삭제</button></div>` : ''}</article>`).join('');
  const form = `<form id="prayerForm" class="community-form"><label for="prayerText">한 줄 기도 제목</label><p>길게 쓰지 않아도 괜찮아요. 마음을 한 문장으로 적어 주세요.</p><div class="community-form-row"><input id="prayerText" name="content" maxlength="160" required placeholder="예: 친구 관계가 힘들어요"><button class="btn primary" type="submit">기도 제목 올리기</button></div><small><span id="prayerCount">0</span>/160자 · 이름 없이 게시되며 선생님이 확인한 뒤 공개돼요.</small></form>`;
  const prayerFeed = prayers.length ? prayers.map((item) => submissionCard(item, adminMode)).join('') : '<div class="empty">함께 기도할 제목이 아직 없어요.</div>';
  return `${heading('기도와 말씀', '기도와 말씀', '짧은 기도 한 줄과 주일 말씀을 주중에도 함께 기억해요.')}${form}<section class="community-section"><div class="section-title"><div><span class="eyebrow">한 줄 기도</span><h2>함께 기도해요</h2><p>개인정보 없이 나눌 수 있는 짧은 기도 제목이에요.</p></div></div><div class="submission-list">${prayerFeed}</div></section><section class="community-section"><div class="section-title"><div><span class="eyebrow">주일 말씀</span><h2>설교 요약 & 성경 퀴즈</h2><p>주일 설교 핵심 세 줄과 본문 퀴즈 한 문제를 다시 떠올려요.</p></div>${manageButton}</div><div class="sermon-list">${sermonCards || '<div class="empty">이번 주 설교 요약을 기다리고 있어요.</div>'}</div></section>${user ? '<div class="community-foot-link">말씀을 더 나누고 싶다면 <button class="text-btn" data-page="board">큐티 나눔 보기 →</button></div>' : ''}`;
}

function ideasPage() {
  const adminMode = user?.role === 'admin';
  const ideas = db.submissions.filter((item) => ['song', 'snack', 'activity'].includes(item.kind) && (item.status === 'approved' || adminMode));
  const form = `<form id="ideaForm" class="community-form"><label for="ideaKind">무엇을 제안하고 싶나요?</label><p>예배 찬양이나 모임 간식, 함께하고 싶은 활동을 남겨 주세요.</p><div class="community-form-row"><select id="ideaKind" name="kind"><option value="song">찬양 신청곡</option><option value="snack">간식 의견</option><option value="activity">활동 의견</option></select><input id="ideaText" name="content" maxlength="160" required placeholder="예: 이번 주 찬양으로 ... 듣고 싶어요"><button class="btn primary" type="submit">의견 보내기</button></div><small><span id="ideaCount">0</span>/160자 · 이름 없이 제출되고, 모두에게 바로 공개돼요.</small></form>`;
  const list = ideas.length ? ideas.map((item) => submissionCard(item, adminMode)).join('') : '<div class="empty">새로운 의견을 기다리고 있어요.</div>';
  return `${heading('학생 의견', '찬양 · 간식 · 활동 의견함', '함께 예배하고 즐길 아이디어를 편하게 남겨 주세요.')}${form}<section class="community-section"><div class="section-title"><div><span class="eyebrow">여러분의 의견</span><h2>함께 모은 의견</h2><p>올라온 의견을 모두가 함께 볼 수 있어요.</p></div></div><div class="submission-list">${list}</div></section>`;
}

function bindCommunityForms() {
  const prayerInput = document.getElementById('prayerText');
  const ideaInput = document.getElementById('ideaText');
  if (prayerInput) prayerInput.oninput = () => { document.getElementById('prayerCount').textContent = prayerInput.value.length; };
  if (ideaInput) ideaInput.oninput = () => { document.getElementById('ideaCount').textContent = ideaInput.value.length; };
  document.getElementById('prayerForm')?.addEventListener('submit', (event) => submitStudentIdea(event, 'prayer'));
  document.getElementById('ideaForm')?.addEventListener('submit', (event) => submitStudentIdea(event));
  document.querySelectorAll('[data-review-submission]').forEach((button) => button.onclick = async () => {
    const { error } = await supabase.from('student_submissions').update({ status: button.dataset.status }).eq('id', button.dataset.reviewSubmission);
    if (error) { toast('의견 공개 상태를 바꾸지 못했어요.'); return; }
    await refreshAndRender(button.dataset.status === 'approved' ? '의견을 게시했어요.' : '의견을 숨겼어요.');
  });
  document.querySelectorAll('[data-delete-submission]').forEach((button) => button.onclick = async () => {
    if (!confirm('이 제출 내용을 삭제할까요?')) return;
    const { error } = await supabase.from('student_submissions').delete().eq('id', button.dataset.deleteSubmission);
    if (error) { toast('의견을 삭제하지 못했어요.'); return; }
    await refreshAndRender('제출 내용을 삭제했어요.');
  });
  document.getElementById('newSermon')?.addEventListener('click', () => sermonModal());
  document.querySelectorAll('[data-edit-sermon]').forEach((button) => button.onclick = () => sermonModal(button.dataset.editSermon));
  document.querySelectorAll('[data-delete-sermon]').forEach((button) => button.onclick = async () => {
    if (!confirm('이 설교 요약을 삭제할까요?')) return;
    const { error } = await supabase.from('sermon_resources').delete().eq('id', button.dataset.deleteSermon);
    if (error) { toast('설교 요약을 삭제하지 못했어요.'); return; }
    await refreshAndRender('설교 요약을 삭제했어요.');
  });
}

async function submitStudentIdea(event, fixedKind = '') {
  event.preventDefault();
  const form = event.currentTarget;
  const content = String(new FormData(form).get('content') || '').trim();
  const kind = fixedKind || String(new FormData(form).get('kind') || '');
  if (!content || content.length > 160 || !Object.hasOwn(submissionTypeNames, kind)) return;
  const cooldownKey = `youth-submission-${kind}`;
  const lastSent = Number(localStorage.getItem(cooldownKey) || 0);
  if (Date.now() - lastSent < 30000) { toast('잠시 기다린 뒤 다시 올려 주세요.'); return; }
  const status = kind === 'prayer' ? 'pending' : 'approved';
  const { error } = await supabase.from('student_submissions').insert({ kind, content, status });
  if (error) { toast('제출하지 못했어요. 잠시 후 다시 시도해 주세요.'); return; }
  localStorage.setItem(cooldownKey, String(Date.now()));
  await refreshAndRender(kind === 'prayer' ? '고마워요. 선생님이 확인한 뒤 공개할게요.' : '고마워요. 의견을 모두와 나눴어요.');
}

function sermonModal(id = '') {
  if (user?.role !== 'admin') return;
  const sermon = db.sermons.find((item) => item.id === id) || {};
  modal(id ? '설교 요약 수정' : '설교 요약 올리기', `<form id="sermonForm" class="form"><div class="field"><label>예배 날짜 *</label><input name="service_date" type="date" required value="${sermon.service_date || currentSunday()}"></div><div class="field"><label>설교 제목</label><input name="title" maxlength="160" value="${esc(sermon.title || '')}"></div><div class="field"><label>성경 본문 *</label><input name="scripture" maxlength="160" required value="${esc(sermon.scripture || '')}" placeholder="예: 누가복음 15:11-24"></div><div class="field full"><label>설교 핵심 1 *</label><input name="summary_1" maxlength="300" required value="${esc(sermon.summary_1 || '')}"></div><div class="field full"><label>설교 핵심 2 *</label><input name="summary_2" maxlength="300" required value="${esc(sermon.summary_2 || '')}"></div><div class="field full"><label>설교 핵심 3 *</label><input name="summary_3" maxlength="300" required value="${esc(sermon.summary_3 || '')}"></div><div class="field full"><label>성경 퀴즈 *</label><textarea name="quiz_question" maxlength="500" required>${esc(sermon.quiz_question || '')}</textarea></div><div class="field full"><label>정답 *</label><input name="quiz_answer" maxlength="300" required value="${esc(sermon.quiz_answer || '')}"></div></form>`, '<button class="btn" data-close>취소</button><button class="btn primary" id="saveSermon">저장</button>');
  document.getElementById('saveSermon').onclick = async () => {
    const sermonForm = document.getElementById('sermonForm');
    if (!sermonForm.reportValidity()) return;
    const form = new FormData(sermonForm);
    const values = Object.fromEntries(['service_date', 'title', 'scripture', 'summary_1', 'summary_2', 'summary_3', 'quiz_question', 'quiz_answer'].map((key) => [key, String(form.get(key) || '').trim()]));
    const result = id
      ? await supabase.from('sermon_resources').update(values).eq('id', id)
      : await supabase.from('sermon_resources').insert({ ...values, created_by: user.id });
    if (result.error) { toast('설교 요약을 저장하지 못했어요.'); return; }
    closeModal();
    await refreshAndRender(id ? '설교 요약을 수정했어요.' : '설교 요약을 올렸어요.');
  };
}

function eventRows(events, canManage = false) {
  return events.map((event) => `<div class="event-row"><div class="event-date"><strong>${new Date(`${event.date}T12:00:00`).getDate()}</strong>${fmt(event.date, { month: 'short' })}</div><div class="event-main"><strong>${esc(event.title)}</strong><small>${esc(event.description || '')}${event.location ? ` · ${esc(event.location)}` : ''}</small></div>${canManage ? `<div class="event-actions"><button class="text-btn" data-edit-event="${event.id}">수정</button><button class="text-btn event-delete" data-delete-event="${event.id}">삭제</button></div>` : ''}</div>`).join('');
}

function calendarPage() {
  const year = monthCursor.getFullYear();
  const month = monthCursor.getMonth();
  const offset = new Date(year, month, 1).getDay();
  const days = new Date(year, month + 1, 0).getDate();
  const cells = Array.from({ length: offset }, () => '<div class="cal-empty" aria-hidden="true"></div>');
  for (let day = 1; day <= days; day += 1) {
    const date = iso(new Date(year, month, day));
    const events = db.events.filter((event) => event.date === date);
    const weekday = new Date(year, month, day).getDay();
    const classes = ['cal-day', weekday === 0 ? 'sunday' : '', weekday === 6 ? 'saturday' : '', date === todayISO() ? 'today' : '', events.length ? 'event' : ''].filter(Boolean).join(' ');
    cells.push(`<div class="${classes}" aria-label="${year}년 ${month + 1}월 ${day}일${events.length ? ` 일정 ${events.length}개` : ''}"><span class="cal-number">${day}</span><span class="cal-events">${events.slice(0, 2).map((event) => `<small title="${esc(event.title)}">${esc(event.title)}</small>`).join('')}${events.length > 2 ? `<small class="more-events">+${events.length - 2}개 일정</small>` : ''}</span></div>`);
  }
  while (cells.length < 42) cells.push('<div class="cal-empty" aria-hidden="true"></div>');
  const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`;
  const monthEvents = db.events.filter((event) => event.date.startsWith(monthKey)).sort((a, b) => a.date.localeCompare(b.date));
  const addButton = user.role === 'admin' ? '<button class="btn primary" id="addEvent">＋ 일정 추가</button>' : '';
  return `${heading('예배 달력', '함께하는 일정', '예배와 청소년부 일정을 확인해요.', `<button class="btn" id="prevMonth">←</button><button class="btn" id="nextMonth">→</button>${addButton}`)}
    <div class="grid-two calendar-layout"><div class="panel calendar-panel"><div class="panel-head"><div><h2>${year}년 ${month + 1}월</h2><p>날짜별 예배와 청소년부 일정</p></div></div><div class="month-calendar" role="grid" aria-label="${year}년 ${month + 1}월 달력">${['일', '월', '화', '수', '목', '금', '토'].map((d, i) => `<div class="cal-label ${i === 0 ? 'sunday' : ''} ${i === 6 ? 'saturday' : ''}" role="columnheader">${d}</div>`).join('')}${cells.join('')}</div></div>
    <div class="panel"><div class="panel-head"><div><h2>일정 목록</h2><p>${year}년 ${month + 1}월 · 관리자만 일정을 수정할 수 있어요.</p></div></div>${eventRows(monthEvents, user.role === 'admin') || '<div class="empty">이번 달 일정이 없어요.</div>'}</div></div>`;
}

function adminPage() {
  if (user.role !== 'admin') return '<div class="panel"><div class="empty">관리자만 접근할 수 있어요.</div></div>';
  const rows = db.profiles.map((profile) => `<tr><td>${esc(profile.display_name || '이름 미입력')}</td><td>${esc(profile.email)}</td><td><select class="select" data-role="${profile.user_id}" aria-label="${esc(profile.email)} 권한"><option value="teacher" ${profile.role === 'teacher' ? 'selected' : ''}>학생·교사</option><option value="admin" ${profile.role === 'admin' ? 'selected' : ''}>관리자</option></select></td><td><span class="pill ${profile.is_active ? 'present' : 'unknown'}">${profile.is_active ? '사용 중' : '중지됨'}</span></td><td><button class="btn small ${profile.is_active ? '' : 'primary'}" data-approve="${profile.user_id}" data-active="${profile.is_active}">${profile.is_active ? '접근 중지' : '접근 허용'}</button></td></tr>`).join('');
  return `${heading('계정 관리', '관리자 설정', '회원가입 후 바로 이용할 수 있습니다. 필요하면 계정 접근을 중지할 수 있어요.')}
    <div class="panel"><div class="panel-head"><div><h2>사용자 계정</h2><p>가입한 학생·교사 계정은 바로 이용할 수 있으며, 필요하면 접근을 중지할 수 있습니다.</p></div></div><div class="table-wrap"><table><thead><tr><th>이름</th><th>이메일</th><th>권한</th><th>상태</th><th>관리</th></tr></thead><tbody>${rows}</tbody></table></div><p class="notice">최초 관리자 계정은 Supabase SQL Editor에서 한 번 활성화해야 합니다.</p></div>`;
}

function modal(title, body, footer) {
  document.querySelector('.modal-back')?.remove();
  document.body.insertAdjacentHTML('beforeend', `<div class="modal-back"><div class="modal"><h2>${title}</h2>${body}<div class="modal-foot">${footer}</div></div></div>`);
  document.querySelectorAll('[data-close]').forEach((button) => { button.onclick = closeModal; });
  document.querySelector('.modal-back').onclick = (event) => { if (event.target.classList.contains('modal-back')) closeModal(); };
}

function closeModal() {
  document.querySelector('.modal-back')?.remove();
}

function postDetailModal(id) {
  const post = db.posts.find((item) => item.id === id);
  if (!post) return;
  const comments = post.comments.map((comment) => `<div class="comment-row"><b>${esc(comment.author)}</b><p>${esc(comment.content)}</p></div>`).join('');
  const image = post.image ? `<img class="post-detail-image" src="${esc(post.image)}" alt="${esc(post.author)}의 게시 사진">` : '';
  const canManage = post.authorId === user.id || user.role === 'admin';
  const isPhotoPost = post.category === '사진 나눔';
  modal(`${isPhotoPost ? '사진 나눔' : '큐티 나눔'}`, `<div class="post-detail">${image}<div class="qt-post-meta"><span>${esc(post.author)}</span><span>${fmt(post.date, { year: 'numeric', month: 'long', day: 'numeric' })}</span></div><p class="post-detail-content">${esc(post.content)}</p><section class="comment-thread"><h3>댓글 ${post.comments.length}개</h3>${comments || '<p class="muted">첫 댓글을 남겨 보세요.</p>'}</section></div>`, `<button class="btn" data-close>닫기</button><button class="btn primary" id="detailComment">댓글 달기</button>${post.image && canManage ? '<button class="btn" id="editMeditation">수정</button>' : ''}${canManage ? '<button class="btn danger" id="deletePost">삭제</button>' : ''}`);
  document.getElementById('detailComment')?.addEventListener('click', () => commentModal(id));
  document.getElementById('editMeditation')?.addEventListener('click', () => editMeditationModal(id));
  document.getElementById('deletePost')?.addEventListener('click', () => deletePostModal(id));
}

function deletePostModal(id) {
  const post = db.posts.find((item) => item.id === id);
  if (!post || (post.authorId !== user.id && user.role !== 'admin')) return;
  const kind = post.category === '사진 나눔' ? '사진 게시글' : '큐티 나눔';
  modal(`${kind} 삭제`, `<p class="delete-confirm-copy">이 ${kind}과 댓글 ${post.comments.length}개가 함께 삭제됩니다.${post.image ? ' 게시 사진도 함께 정리합니다.' : ''}<br>삭제한 내용은 복구할 수 없어요.</p>`, '<button class="btn" data-close>취소</button><button class="btn danger" id="confirmDeletePost">삭제하기</button>');
  document.getElementById('confirmDeletePost').onclick = async () => {
    const { error } = await supabase.from('board_posts').delete().eq('id', post.id);
    if (error) { toast('삭제하지 못했어요. 작성자나 관리자 계정인지 확인해 주세요.'); return; }
    let imageCleanupFailed = false;
    if (post.imagePath) {
      const { error: storageError } = await supabase.storage.from('meditations').remove([post.imagePath]);
      imageCleanupFailed = Boolean(storageError);
    }
    closeModal();
    await refreshAndRender(imageCleanupFailed ? '게시글과 댓글은 삭제했지만 사진 파일 정리에 실패했어요.' : '게시글과 댓글을 삭제했어요.');
  };
}

function commentModal(postId) {
  modal('댓글 남기기', `<form id="commentForm" class="form"><div class="field full"><label for="commentText">함께 나눌 말 *</label><textarea id="commentText" name="content" required maxlength="3000" placeholder="따뜻한 응원과 나눔을 적어 주세요."></textarea></div></form>`, '<button class="btn" data-close>취소</button><button class="btn primary" id="saveComment">댓글 등록</button>');
  document.getElementById('saveComment').onclick = async () => {
    const content = document.getElementById('commentText').value.trim();
    if (!content) return;
    const { error } = await supabase.from('comments').insert({ post_id: postId, author_id: user.id, author_name: user.name, content });
    if (error) { toast('댓글을 저장하지 못했어요.'); return; }
    closeModal();
    await refreshAndRender('댓글을 남겼어요.');
  };
}

function qtPostModal() {
  modal('오늘의 큐티 나눔', `<form id="qtPostForm" class="form"><div class="field"><label for="qtCategory">나눔 주제</label><select id="qtCategory" name="category"><option>오늘의 묵상</option><option>함께 기도해요</option><option>감사 나눔</option></select></div><div class="field"><label for="qtVerse">말씀 본문 (선택)</label><input id="qtVerse" name="verse" maxlength="160" placeholder="예: 시편 23편 1절"></div><div class="field full"><label for="qtReflection">말씀을 읽고 마음에 남은 점 *</label><textarea id="qtReflection" name="reflection" required maxlength="7500" placeholder="오늘 말씀을 통해 느낀 점이나 삶의 이야기를 나눠 주세요."></textarea></div><div class="field full"><label for="qtPrayer">함께 나눌 기도 (선택)</label><textarea id="qtPrayer" name="prayer" maxlength="2000" placeholder="함께 기도하고 싶은 내용을 적어 주세요."></textarea></div><div class="field full"><label for="qtImage">사진 자료 (선택 · JPG, PNG, WebP ${MAX_PHOTO_SIZE_MB}MB 이하)</label><input id="qtImage" name="image" type="file" accept="image/jpeg,image/png,image/webp"><small class="helper">말씀 구절이나 묵상과 함께 나눌 사진을 첨부할 수 있어요.</small><small id="qtUploadProgress" class="helper" aria-live="polite"></small></div></form>`, '<button class="btn" data-close>취소</button><button class="btn primary" id="saveQtPost">나눔 올리기</button>');
  document.getElementById('saveQtPost').onclick = async () => {
    const form = new FormData(document.getElementById('qtPostForm'));
    const qtForm = document.getElementById('qtPostForm');
    if (!qtForm.reportValidity()) return;
    const reflection = String(form.get('reflection')).trim();
    if (!reflection) return;
    const file = form.get('image');
    if (file?.size && (file.size > MAX_PHOTO_SIZE || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type))) {
      toast(`JPG, PNG, WebP 형식의 ${MAX_PHOTO_SIZE_MB}MB 이하 사진을 선택해 주세요.`);
      return;
    }
    const verse = String(form.get('verse')).trim();
    const prayer = String(form.get('prayer')).trim();
    const content = `${verse ? `말씀 본문: ${verse}\n\n` : ''}묵상 나눔\n${reflection}${prayer ? `\n\n함께 기도해요\n${prayer}` : ''}`;
    let imagePath = null;
    if (file?.size) {
      const extension = file.type.split('/')[1].replace('jpeg', 'jpg');
      imagePath = `${user.id}/${crypto.randomUUID()}.${extension}`;
      const { error: uploadError } = await uploadMeditationPhoto(imagePath, file, (percent) => { document.getElementById('qtUploadProgress').textContent = `사진을 올리고 있어요 · ${percent}%`; });
      if (uploadError) { toast('사진을 올리지 못했어요. 사진 형식과 저장 공간 권한을 확인해 주세요.'); return; }
    }
    const { error } = await supabase.from('board_posts').insert({ author_id: user.id, author_name: user.name, post_date: todayISO(), category: form.get('category'), content, image_path: imagePath });
    if (error && imagePath) await supabase.storage.from('meditations').remove([imagePath]);
    if (error) { toast('큐티 나눔을 저장하지 못했어요.'); return; }
    closeModal();
    await refreshAndRender('큐티 나눔을 올렸어요.');
  };
}

function photoPostModal() {
  modal('사진 게시판에 올리기', `<form id="photoPostForm" class="form"><div class="field full"><label for="photoUpload">사진 선택 (JPG·PNG·WebP, ${MAX_PHOTO_SIZE_MB}MB 이하) *</label><input id="photoUpload" name="image" type="file" accept="image/jpeg,image/png,image/webp" required><small id="photoUploadProgress" class="helper" aria-live="polite"></small></div><div class="field full"><label for="photoCaption">사진 이야기 *</label><textarea id="photoCaption" name="content" required maxlength="10000" placeholder="이 사진에 담긴 순간을 나눠 주세요."></textarea></div></form>`, '<button class="btn" data-close>취소</button><button class="btn primary" id="savePhotoPost">사진 올리기</button>');
  document.getElementById('savePhotoPost').onclick = async () => {
    const form = document.getElementById('photoPostForm');
    const file = form.elements.image.files[0];
    const content = form.elements.content.value.trim();
    if (!file || !content) { form.reportValidity(); return; }
    if (file.size > MAX_PHOTO_SIZE || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      toast(`JPG, PNG, WebP 형식의 ${MAX_PHOTO_SIZE_MB}MB 이하 사진을 선택해 주세요.`);
      return;
    }
    const extension = file.type.split('/')[1].replace('jpeg', 'jpg');
    const imagePath = `${user.id}/${crypto.randomUUID()}.${extension}`;
    const { error: uploadError } = await uploadMeditationPhoto(imagePath, file, (percent) => { document.getElementById('photoUploadProgress').textContent = `사진을 올리고 있어요 · ${percent}%`; });
    if (uploadError) { console.error('Photo upload failed:', uploadError); toast('사진을 올리지 못했어요. 저장 공간 한도나 연결을 확인해 주세요.'); return; }
    const { error } = await supabase.from('board_posts').insert({ author_id: user.id, author_name: user.name, post_date: todayISO(), category: '사진 나눔', content, image_path: imagePath });
    if (error) {
      await supabase.storage.from('meditations').remove([imagePath]);
      toast('사진 게시글을 저장하지 못했어요.');
      return;
    }
    closeModal();
    await refreshAndRender('사진을 게시판에 올렸어요.');
  };
}

function editMeditationModal(id) {
  const meditation = db.meditations.find((item) => item.id === id);
  if (!meditation) return;
  modal('묵상 수정', `<form id="editMedForm" class="form"><div class="field full"><label for="editMedText">묵상 내용 *</label><textarea id="editMedText" name="content" required maxlength="10000">${esc(meditation.content)}</textarea></div><div class="field full"><label for="editMedImage">사진 바꾸기 (선택, JPG·PNG·WebP ${MAX_PHOTO_SIZE_MB}MB 이하)</label><input id="editMedImage" name="image" type="file" accept="image/jpeg,image/png,image/webp"><small class="muted">새 사진을 고르지 않으면 기존 사진을 유지합니다.</small><small id="editMedUploadProgress" class="helper" aria-live="polite"></small></div></form>`, '<button class="btn" data-close>취소</button><button class="btn primary" id="saveMedEdit">저장</button>');
  document.getElementById('saveMedEdit').onclick = async () => {
    const content = document.getElementById('editMedText').value.trim();
    const file = document.getElementById('editMedImage').files[0];
    if (!content) return;
    let newImagePath = meditation.imagePath;
    let uploadedPath = null;
    if (file) {
      if (file.size > MAX_PHOTO_SIZE || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
        toast(`JPG, PNG, WebP 형식의 ${MAX_PHOTO_SIZE_MB}MB 이하 사진을 선택해 주세요.`);
        return;
      }
      const extension = file.type.split('/')[1].replace('jpeg', 'jpg');
      uploadedPath = `${user.id}/${crypto.randomUUID()}.${extension}`;
      const { error: uploadError } = await uploadMeditationPhoto(uploadedPath, file, (percent) => { document.getElementById('editMedUploadProgress').textContent = `새 사진을 올리고 있어요 · ${percent}%`; });
      if (uploadError) { toast('새 사진을 올리지 못했어요.'); return; }
      newImagePath = uploadedPath;
    }
    const { error } = await supabase.from('board_posts').update({ content, image_path: newImagePath }).eq('id', id);
    if (error) {
      if (uploadedPath) await supabase.storage.from('meditations').remove([uploadedPath]);
      toast('수정하지 못했어요. 게시글 작성자나 관리자 계정인지 확인해 주세요.');
      return;
    }
    if (uploadedPath && meditation.imagePath) await supabase.storage.from('meditations').remove([meditation.imagePath]);
    closeModal();
    await refreshAndRender('묵상을 수정했어요.');
  };
}

function eventModal(id = '') {
  if (user.role !== 'admin') return;
  const event = db.events.find((item) => item.id === id) || {};
  modal(id ? '일정 수정' : '일정 추가', `<form id="eventForm" class="form"><div class="field full"><label>일정 이름 *</label><input name="title" required maxlength="200" value="${esc(event.title || '')}"></div><div class="field"><label>날짜 *</label><input name="date" type="date" required value="${event.date || nextSunday()}"></div><div class="field"><label>장소</label><input name="location" maxlength="200" value="${esc(event.location || '')}"></div><div class="field full"><label>설명</label><input name="description" maxlength="1000" value="${esc(event.description || '')}"></div></form>`, '<button class="btn" data-close>취소</button><button class="btn primary" id="saveEvent">저장</button>');
  document.getElementById('saveEvent').onclick = async () => {
    const eventForm = document.getElementById('eventForm');
    if (!eventForm.reportValidity()) return;
    const form = new FormData(eventForm);
    const title = String(form.get('title')).trim();
    if (!title) return;
    const values = { title, event_date: form.get('date'), location: String(form.get('location')).trim(), description: String(form.get('description')).trim() };
    const result = id
      ? await supabase.from('calendar_events').update(values).eq('id', id)
      : await supabase.from('calendar_events').insert({ ...values, created_by: user.id });
    if (result.error) { toast('일정을 저장하지 못했어요. 관리자 권한과 연결을 확인해 주세요.'); return; }
    closeModal();
    await refreshAndRender(id ? '일정을 수정했어요.' : '일정을 추가했어요.');
  };
}

function deleteEventModal(id) {
  if (user.role !== 'admin') return;
  const event = db.events.find((item) => item.id === id);
  if (!event) return;
  modal('일정 삭제', `<p class="delete-confirm-copy"><b>${esc(event.title)}</b> 일정을 삭제할까요?<br>삭제하면 복구할 수 없습니다.</p>`, '<button class="btn" data-close>취소</button><button class="btn danger" id="confirmDeleteEvent">삭제하기</button>');
  document.getElementById('confirmDeleteEvent').onclick = async () => {
    const { error } = await supabase.from('calendar_events').delete().eq('id', id);
    if (error) { toast('일정을 삭제하지 못했어요. 관리자 권한을 확인해 주세요.'); return; }
    closeModal();
    await refreshAndRender('일정을 삭제했어요.');
  };
}

async function refreshAndRender(message = '') {
  try {
    if (user) await loadData();
    else await loadPublicData();
    render();
    if (message) toast(message);
  } catch (error) {
    toast(error.message || '데이터를 새로고침하지 못했어요.');
  }
}

function render() {
  if (!user && !['prayer', 'ideas'].includes(page)) { login(); return; }
  if (user && !user.isActive) { pendingApproval(); return; }
  const validPages = ['dashboard','board','prayer','ideas','photos','calendar','admin'];
  if (!validPages.includes(page) || (page === 'admin' && user.role !== 'admin')) page = 'dashboard';
  const views = { dashboard, board: boardPage, prayer: prayerPage, ideas: ideasPage, photos: photoBoardPage, calendar: calendarPage, admin: adminPage };
  const content = views[page]();
  if (user) shell(content);
  else guestShell(content);
  if (user) bind();
}

function bind() {
  document.getElementById('prevMonth')?.addEventListener('click', () => { monthCursor = new Date(monthCursor.getFullYear(), monthCursor.getMonth() - 1, 1); render(); });
  document.getElementById('nextMonth')?.addEventListener('click', () => { monthCursor = new Date(monthCursor.getFullYear(), monthCursor.getMonth() + 1, 1); render(); });
  document.getElementById('addEvent')?.addEventListener('click', () => eventModal());
  document.querySelectorAll('[data-edit-event]').forEach((button) => { button.onclick = () => eventModal(button.dataset.editEvent); });
  document.querySelectorAll('[data-delete-event]').forEach((button) => { button.onclick = () => deleteEventModal(button.dataset.deleteEvent); });

  document.querySelectorAll('[data-approve]').forEach((button) => {
    button.onclick = async () => {
      const isActive = button.dataset.active !== 'true';
      const { error } = await supabase.from('profiles').update({ is_active: isActive }).eq('user_id', button.dataset.approve);
      if (error) { toast('계정 상태를 변경하지 못했어요.'); return; }
      await refreshAndRender(isActive ? '계정 접근을 허용했어요.' : '계정 접근을 중지했어요.');
    };
  });
  document.querySelectorAll('[data-role]').forEach((select) => {
    select.onchange = async () => {
      const { error } = await supabase.from('profiles').update({ role: select.value }).eq('user_id', select.dataset.role);
      if (error) { toast('권한을 변경하지 못했어요.'); return; }
      await refreshAndRender('권한을 변경했어요.');
    };
  });

  document.getElementById('newPost')?.addEventListener('click', qtPostModal);
  document.getElementById('newPhotoPost')?.addEventListener('click', photoPostModal);
  if (page === 'prayer' || page === 'ideas') bindCommunityForms();

  document.querySelectorAll('[data-comment]').forEach((button) => {
    button.onclick = () => commentModal(button.dataset.comment);
  });

  document.querySelectorAll('[data-post-detail]').forEach((card) => {
    card.onclick = () => postDetailModal(card.dataset.postDetail);
  });
  document.querySelectorAll('[data-delete-post]').forEach((button) => {
    button.onclick = () => deletePostModal(button.dataset.deletePost);
  });

}

boot();
